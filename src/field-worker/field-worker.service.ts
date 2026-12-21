// TEMPORARY(field-worker): part of the temporary worker dashboard.
// Remove when that feature is removed (pp-dashboard /field-worker).
import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { DataSource } from 'typeorm';
import { isUuid } from '../auth/viewer';
import {
  DESCENDANTS_MAX_LIMIT,
  type GeoEntityDescendantRow,
} from '../geo-entities/geo-entity.dto';
import { GeoEntityService } from '../geo-entities/geo-entity.service';
import { istDateIso } from '../notifier/report-card/report-card.utils';
import {
  buildContacts,
  usageBySchool,
  type StudentUsageRow,
  type TeacherRow,
} from './contact-lists';
import {
  FieldWorkerContactsResponse,
  FieldWorkerRecordDto,
  FieldWorkerRecordKind,
  FieldWorkerRecordRow,
  FieldWorkerRecordsResponse,
  FieldWorkerSummary,
  MAX_PAYLOAD_CHARS,
  MUTABLE_RECORD_KINDS,
  RECORDS_LIMIT,
  STRUGGLING_STUDENT_IDLE_DAYS,
} from './field-worker.dto';

@Injectable()
export class FieldWorkerService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly geoEntityService: GeoEntityService,
  ) {}

  // ─── Call lists ────────────────────────────────────────────────────────────

  // The block's schools and the people on its four call lists, names and
  // phone numbers in full. Deliberately NOT masked by PiiAccessService: only
  // admin/dev sessions reach this through the dashboard proxy.
  async contacts(blockId: string): Promise<FieldWorkerContactsResponse> {
    const block = await this.geoEntityService.getById(blockId);
    if (!block || block.type !== 'block' || block.deleted_at !== null) {
      throw new NotFoundException('Block not found');
    }
    const [ancestors, schools, runs] = await Promise.all([
      this.geoEntityService.ancestors(blockId),
      this.schoolsOf(blockId),
      this.dataSource.query<{ started_at: string | Date }[]>(
        `/* field-worker:last-run */
         SELECT started_at FROM test_runs
         WHERE status = 'ok' ORDER BY started_at DESC LIMIT 1`,
      ),
    ]);
    const asOf = runs[0] ? istDateIso(new Date(runs[0].started_at)) : null;

    const teachers: TeacherRow[] = await this.dataSource.query(
      `/* field-worker:teachers */
       SELECT u.id, u.name, u.external_id, u.created_at,
              g.id AS school_id, g.name AS school_name
       FROM users u
       JOIN geo_entity g ON g.id = u.geo_entity_id
       WHERE g.parent_id = $1 AND g.type = 'school' AND g.deleted_at IS NULL
         AND u.role = 'education_official' AND u.deleted_at IS NULL`,
      [blockId],
    );
    const students = await this.studentsOf(teachers, asOf);
    const usage = usageBySchool(students);

    return {
      as_of: asOf,
      block: {
        id: block.id,
        name: block.name,
        district: ancestors.find((a) => a.type === 'district')?.name ?? null,
      },
      schools: schools.map((s) => ({
        id: s.id,
        code: s.code,
        name: s.name,
        lat: s.lat,
        lng: s.lng,
        ...(usage.get(s.id) ?? {
          students: 0,
          minutes_total: 0,
          minutes_7d: 0,
          minutes_prev_7d: 0,
        }),
      })),
      contacts: buildContacts(teachers, students),
    };
  }

  // children(), not descendants(): schools sit directly under a block, and
  // the recursive form is slow on the 1.7 M-row table.
  private async schoolsOf(blockId: string): Promise<GeoEntityDescendantRow[]> {
    const out: GeoEntityDescendantRow[] = [];
    let cursor: string | null = null;
    do {
      const page = await this.geoEntityService.children(blockId, 'school', {
        cursor,
        limit: DESCENDANTS_MAX_LIMIT,
      });
      out.push(...page.items);
      cursor = page.next_cursor;
    } while (cursor);
    return out;
  }

  // The teachers' students with their stored minutes (test_results_student:
  // one row per student per day of use, dated the day AFTER the use).
  private async studentsOf(
    teachers: readonly TeacherRow[],
    asOf: string | null,
  ): Promise<StudentUsageRow[]> {
    if (teachers.length === 0) return [];
    const rows: Omit<StudentUsageRow, 'school_id' | 'school_name'>[] =
      await this.dataSource.query(
        `/* field-worker:students */
         SELECT u.id, u.name, u.external_id, u.created_at,
                u.referrer_user_id AS teacher_id,
                COALESCE(m.minutes_total, 0)::float8 AS minutes_total,
                COALESCE(m.minutes_7d, 0)::float8 AS minutes_7d,
                COALESCE(m.minutes_prev_7d, 0)::float8 AS minutes_prev_7d,
                COALESCE(m.days_active, 0)::int AS days_active,
                m.last_active::text AS last_active,
                COALESCE(m.recently_active, false) AS recently_active
         FROM users u
         LEFT JOIN LATERAL (
           SELECT SUM(t.usage_score) AS minutes_total,
                  SUM(t.usage_score) FILTER (
                    WHERE t.computed_for > $2::date - 7) AS minutes_7d,
                  SUM(t.usage_score) FILTER (
                    WHERE t.computed_for > $2::date - 14
                      AND t.computed_for <= $2::date - 7) AS minutes_prev_7d,
                  COUNT(*) AS days_active,
                  MAX(t.computed_for) - 1 AS last_active,
                  BOOL_OR(t.computed_for > $2::date - $3::int) AS recently_active
           FROM test_results_student t
           WHERE t.student_id = u.id AND t.usage_score > 0
         ) m ON true
         WHERE u.referrer_user_id = ANY($1::uuid[])
           AND u.role = 'student' AND u.deleted_at IS NULL`,
        [teachers.map((t) => t.id), asOf, STRUGGLING_STUDENT_IDLE_DAYS],
      );
    const schoolOf = new Map(teachers.map((t) => [t.id, t]));
    return rows.map((r) => {
      const teacher = schoolOf.get(r.teacher_id)!;
      return {
        ...r,
        school_id: teacher.school_id,
        school_name: teacher.school_name,
      };
    });
  }

  // ─── Activity records ──────────────────────────────────────────────────────

  // Safe to resend. A plan or a decision is replaced by its newer version;
  // every other kind keeps the first one (MUTABLE_RECORD_KINDS).
  async saveRecords(
    workerUserId: string,
    records: readonly FieldWorkerRecordDto[],
  ): Promise<{ saved: number }> {
    for (const r of records) {
      if (JSON.stringify(r.payload).length > MAX_PAYLOAD_CHARS) {
        throw new BadRequestException(`payload too large: ${r.kind}`);
      }
    }
    const worker: unknown[] = await this.dataSource.query(
      `SELECT 1 FROM users WHERE id = $1 AND deleted_at IS NULL`,
      [workerUserId],
    );
    if (worker.length === 0) throw new NotFoundException('Worker not found');

    // One statement may not touch the same row twice: last version wins.
    const unique = [
      ...new Map(records.map((r) => [`${r.kind}\n${r.record_id}`, r])).values(),
    ];
    await this.dataSource.query(
      `/* field-worker:save */
       INSERT INTO field_worker_records AS f
         (worker_user_id, kind, record_id, payload, occurred_at)
       SELECT $1::uuid, r.kind, r.record_id, r.payload, r.occurred_at
       FROM jsonb_to_recordset($2::jsonb)
         AS r(kind text, record_id text, payload jsonb, occurred_at timestamptz)
       ON CONFLICT (worker_user_id, kind, record_id) DO UPDATE
         SET payload = EXCLUDED.payload, occurred_at = EXCLUDED.occurred_at
         WHERE f.kind = ANY($3::text[])`,
      [workerUserId, JSON.stringify(unique), [...MUTABLE_RECORD_KINDS]],
    );
    return { saved: unique.length };
  }

  // Every worker's summary; with `workerUserId`, that worker's summary and
  // records in [from, to). Claims, leave and their answers ignore the window
  // so that an old request can never drop out of sight unanswered.
  async listRecords(options: {
    workerUserId: string | null;
    kind: FieldWorkerRecordKind | null;
    from: Date;
    to: Date;
  }): Promise<FieldWorkerRecordsResponse> {
    const { workerUserId, kind, from, to } = options;
    const workers: FieldWorkerSummary[] = await this.dataSource.query(
      `/* field-worker:workers */
       SELECT u.id, u.name, u.external_id,
              (SELECT b.payload->>'name' FROM field_worker_records b
               WHERE b.worker_user_id = u.id AND b.kind = 'block'
               ORDER BY b.occurred_at DESC LIMIT 1) AS block_name,
              a.last_active_at, c.occurred_at AS last_clock_in_at,
              c.payload->>'place' AS last_clock_in_place,
              a.clicks_today, a.clicks_7d, a.pending
       FROM (
         SELECT f.worker_user_id,
                MAX(f.occurred_at) FILTER (WHERE f.kind <> 'decision')
                  AS last_active_at,
                (COUNT(*) FILTER (WHERE f.kind = 'click'
                  AND (f.occurred_at AT TIME ZONE 'Asia/Kolkata')::date
                    = (now() AT TIME ZONE 'Asia/Kolkata')::date))::int
                  AS clicks_today,
                (COUNT(*) FILTER (WHERE f.kind = 'click'
                  AND f.occurred_at > now() - interval '7 days'))::int
                  AS clicks_7d,
                (COUNT(*) FILTER (WHERE f.kind IN ('claim', 'leave')
                  AND NOT EXISTS (
                    SELECT 1 FROM field_worker_records d
                    WHERE d.worker_user_id = f.worker_user_id
                      AND ((d.kind = 'decision'
                            AND d.record_id = f.kind || ':' || f.record_id)
                        OR (f.kind = 'leave' AND d.kind = 'leave_cancel'
                            AND d.record_id = f.record_id)))))::int
                  AS pending
         FROM field_worker_records f
         WHERE $1::uuid IS NULL OR f.worker_user_id = $1::uuid
         GROUP BY f.worker_user_id
       ) a
       JOIN users u ON u.id = a.worker_user_id AND u.deleted_at IS NULL
       LEFT JOIN LATERAL (
         SELECT i.occurred_at, i.payload FROM field_worker_records i
         WHERE i.worker_user_id = u.id AND i.kind = 'clock_in'
           AND i.payload->>'type' <> 'end'
         ORDER BY i.occurred_at DESC LIMIT 1
       ) c ON true
       ORDER BY a.last_active_at DESC NULLS LAST`,
      [workerUserId],
    );
    if (!workerUserId) return { workers, records: [], people: {} };

    const records: FieldWorkerRecordRow[] = await this.dataSource.query(
      `/* field-worker:records */
       SELECT record_id, kind, payload, occurred_at
       FROM field_worker_records
       WHERE worker_user_id = $1
         AND ($2::text IS NULL OR kind = $2)
         AND (kind IN ('claim', 'leave', 'leave_cancel', 'decision')
              OR (occurred_at >= $3 AND occurred_at < $4))
       ORDER BY occurred_at DESC
       LIMIT $5`,
      [workerUserId, kind, from, to, RECORDS_LIMIT],
    );
    return { workers, records, people: await this.peopleIn(records) };
  }

  // Names for the ids in clicks and planned calls, read at view time so the
  // records themselves never hold one.
  private async peopleIn(
    records: readonly FieldWorkerRecordRow[],
  ): Promise<Record<string, string | null>> {
    const ids = new Set<string>();
    const add = (v: unknown) => {
      if (typeof v === 'string' && isUuid(v)) ids.add(v);
    };
    for (const { payload } of records) {
      add(payload.person_id);
      if (!Array.isArray(payload.rows)) continue;
      for (const row of payload.rows as { person_ids?: unknown }[]) {
        if (Array.isArray(row?.person_ids)) row.person_ids.forEach(add);
      }
    }
    if (ids.size === 0) return {};
    const rows: { id: string; name: string | null }[] =
      await this.dataSource.query(
        `/* field-worker:people */
         SELECT id, name FROM users
         WHERE id = ANY($1::uuid[]) AND deleted_at IS NULL`,
        [[...ids]],
      );
    return Object.fromEntries(rows.map((r) => [r.id, r.name]));
  }
}
