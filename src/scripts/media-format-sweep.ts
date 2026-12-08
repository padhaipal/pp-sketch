/**
 * One-off sweep: find live library media that WhatsApp cannot deliver.
 *
 *   npm run media-format-sweep               # report (default, read-only)
 *   npm run media-format-sweep -- --execute  # also take bad rows out of service
 *
 * Context: WhatsApp's /media upload accepts almost any bytes and only fails
 * at delivery (status 131053). Until 2026-12 the upload path trusted the
 * browser's MIME label, so files like the CMYK matra JPEGs went live. The
 * upload/preload guards (media-format.validator.ts) stop new ones; this
 * sweep finds what is already live. Delete this script once it has run.
 *
 * Targets every row that lessons can send and that we host: status 'ready',
 * rolled_back = false, s3_key set, media_type image/sticker/video/audio, and
 * no owner (user_id IS NULL — library media, not student recordings or
 * per-user report cards).
 *
 * --report is STRICTLY READ-ONLY on the database (pinned by spec): it
 * downloads each file from the bucket and runs the shared validator.
 * --execute additionally, per bad row: records the reasons via
 * MediaMetaDataService.markMediaFailed (status 'failed',
 * media_details.failure, stid cache dropped) and soft-deletes it via
 * markRolledBack. Bucket files are never deleted.
 *
 * Core logic is the exported `sweepMediaFormat(deps, mode, generatedAt)`;
 * the Nest bootstrap lives in media-format-sweep.main.ts.
 */
import {
  inspectMediaFormat,
  isCheckedMediaType,
  type MediaFormatDetails,
} from '../media-meta-data/media-format.validator';
import type { MediaFailure } from '../media-meta-data/media-meta-data.dto';

export interface SweepMediaRow {
  id: string;
  state_transition_id: string | null;
  media_type: string;
  source: string;
  s3_key: string;
  mime_type: string | null;
  created_at: string;
}

export interface SweepMediaDeps {
  query: (sql: string, params?: unknown[]) => Promise<unknown[]>;
  getBuffer: (
    s3_key: string,
  ) => Promise<{ buffer: Buffer; content_type: string }>;
  markMediaFailed: (id: string, failure: MediaFailure) => Promise<void>;
  markRolledBack: (id: string) => Promise<void>;
  log: (message: string) => void;
  concurrency?: number;
}

export interface BadMedia {
  id: string;
  state_transition_id: string | null;
  media_type: string;
  source: string;
  declared_mime: string;
  created_at: string;
  reasons: string[];
  details: MediaFormatDetails;
  // True when no other live, passing row of the same type serves this stid:
  // taking it out of service leaves that lesson step without this media type
  // until a fixed file is uploaded.
  leaves_stid_without_type: boolean;
  action: 'none' | 'failed_and_rolled_back' | 'error';
  action_error?: string;
}

export interface UncheckedMedia {
  id: string;
  state_transition_id: string | null;
  error: string;
}

export interface MediaSweepReport {
  mode: 'report' | 'execute';
  generated_at: string;
  scanned: number;
  passed: number;
  bad_count: number;
  unchecked_count: number;
  bad_by_type_and_source: Record<string, number>;
  bad: BadMedia[];
  unchecked: UncheckedMedia[];
}

export const SWEEP_SELECT_SQL = `SELECT id, state_transition_id, media_type, source, s3_key,
       media_details->>'mime_type' AS mime_type, created_at::text AS created_at
  FROM media_metadata
 WHERE status = 'ready'
   AND rolled_back = false
   AND s3_key IS NOT NULL
   AND user_id IS NULL
   AND media_type IN ('image', 'sticker', 'video', 'audio')
 ORDER BY created_at`;

async function mapPool<T>(
  items: T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<void>,
): Promise<void> {
  let next = 0;
  const workers = Array.from(
    { length: Math.min(concurrency, items.length) },
    async () => {
      for (;;) {
        const i = next++;
        if (i >= items.length) return;
        await fn(items[i], i);
      }
    },
  );
  await Promise.all(workers);
}

export async function sweepMediaFormat(
  deps: SweepMediaDeps,
  mode: 'report' | 'execute',
  generatedAt: string,
): Promise<MediaSweepReport> {
  const rows = (await deps.query(SWEEP_SELECT_SQL)) as SweepMediaRow[];
  deps.log(
    `media-format-sweep: ${rows.length} live library media rows to check (${mode})`,
  );

  const bad: BadMedia[] = [];
  const unchecked: UncheckedMedia[] = [];
  // stid|media_type → number of rows that PASS, to flag steps a removal empties.
  const passingPerStidType = new Map<string, number>();
  let done = 0;

  await mapPool(rows, deps.concurrency ?? 8, async (row) => {
    const key = `${row.state_transition_id ?? ''}|${row.media_type}`;
    try {
      if (!isCheckedMediaType(row.media_type)) return;
      const { buffer, content_type } = await deps.getBuffer(row.s3_key);
      // The preload worker sends the bucket's content type to WhatsApp, so
      // that is the label that matters; fall back to the recorded one.
      const declared =
        content_type && content_type !== 'application/octet-stream'
          ? content_type
          : (row.mime_type ?? content_type);
      const result = await inspectMediaFormat(buffer, declared, row.media_type);
      if (result.ok) {
        passingPerStidType.set(key, (passingPerStidType.get(key) ?? 0) + 1);
      } else {
        bad.push({
          id: row.id,
          state_transition_id: row.state_transition_id,
          media_type: row.media_type,
          source: row.source,
          declared_mime: declared,
          created_at: row.created_at,
          reasons: result.reasons,
          details: result.details,
          leaves_stid_without_type: false,
          action: 'none',
        });
      }
    } catch (err) {
      unchecked.push({
        id: row.id,
        state_transition_id: row.state_transition_id,
        error: (err as Error).message,
      });
    } finally {
      done++;
      if (done % 500 === 0) deps.log(`  … ${done}/${rows.length} checked`);
    }
  });

  for (const b of bad) {
    const key = `${b.state_transition_id ?? ''}|${b.media_type}`;
    b.leaves_stid_without_type = (passingPerStidType.get(key) ?? 0) === 0;
  }
  bad.sort(
    (a, b) =>
      (a.state_transition_id ?? '').localeCompare(
        b.state_transition_id ?? '',
      ) || a.id.localeCompare(b.id),
  );

  if (mode === 'execute') {
    for (const b of bad) {
      try {
        await deps.markMediaFailed(b.id, {
          source: 'format-check',
          reasons: b.reasons,
          details: { ...b.details, swept_at: generatedAt },
        });
        await deps.markRolledBack(b.id);
        b.action = 'failed_and_rolled_back';
      } catch (err) {
        b.action = 'error';
        b.action_error = (err as Error).message;
      }
    }
  }

  const byTypeSource: Record<string, number> = {};
  for (const b of bad) {
    const k = `${b.media_type}/${b.source}`;
    byTypeSource[k] = (byTypeSource[k] ?? 0) + 1;
  }

  return {
    mode,
    generated_at: generatedAt,
    scanned: rows.length,
    passed: rows.length - bad.length - unchecked.length,
    bad_count: bad.length,
    unchecked_count: unchecked.length,
    bad_by_type_and_source: byTypeSource,
    bad,
    unchecked,
  };
}

// Human-readable summary for stdout (the JSON file has every field).
export function formatSweepSummary(report: MediaSweepReport): string {
  const lines = [
    `media-format-sweep ${report.mode} @ ${report.generated_at}`,
    `scanned=${report.scanned} passed=${report.passed} bad=${report.bad_count} unchecked=${report.unchecked_count}`,
  ];
  for (const [k, n] of Object.entries(report.bad_by_type_and_source)) {
    lines.push(`  ${k}: ${n}`);
  }
  if (report.bad.length > 0) {
    lines.push('', 'BAD MEDIA (id | stid | type | source | label | action):');
    for (const b of report.bad) {
      lines.push(
        `- ${b.id} | ${b.state_transition_id ?? '(no stid)'} | ${b.media_type} | ${b.source} | ${b.declared_mime} | ${b.action}${b.leaves_stid_without_type ? ' | LAST OF ITS TYPE FOR THIS STID' : ''}`,
        `    ${b.reasons.join('; ')}`,
      );
    }
  }
  if (report.unchecked.length > 0) {
    lines.push('', 'UNCHECKED (could not download/read):');
    for (const u of report.unchecked) {
      lines.push(
        `- ${u.id} | ${u.state_transition_id ?? '(no stid)'} | ${u.error}`,
      );
    }
  }
  return lines.join('\n');
}
