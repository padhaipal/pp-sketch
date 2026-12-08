import sharp from 'sharp';
import {
  formatSweepSummary,
  sweepMediaFormat,
  SWEEP_SELECT_SQL,
  type SweepMediaDeps,
  type SweepMediaRow,
} from './media-format-sweep';

function row(id: string, stid: string, media_type = 'image'): SweepMediaRow {
  return {
    id,
    state_transition_id: stid,
    media_type,
    source: 'dashboard',
    s3_key: `s3-${id}`,
    mime_type: 'image/jpeg',
    created_at: '2026-07-07 10:53:00+00',
  };
}

async function image(cmyk: boolean): Promise<Buffer> {
  let img = sharp({
    create: { width: 64, height: 64, channels: 3, background: '#a0522d' },
  });
  if (cmyk) img = img.toColourspace('cmyk');
  return img.jpeg().toBuffer();
}

async function setup(
  rows: SweepMediaRow[],
  files: Record<string, Buffer | Error>,
) {
  const deps = {
    query: jest.fn().mockResolvedValue(rows),
    getBuffer: jest.fn(async (key: string) => {
      const f = files[key];
      if (f instanceof Error) throw f;
      return { buffer: f, content_type: 'image/jpeg' };
    }),
    markMediaFailed: jest.fn().mockResolvedValue(undefined),
    markRolledBack: jest.fn().mockResolvedValue(undefined),
    log: jest.fn(),
    concurrency: 2,
  };
  return deps as SweepMediaDeps & typeof deps;
}

describe('sweepMediaFormat', () => {
  it('targets only live, hosted, sendable library media', async () => {
    const deps = await setup([], {});
    await sweepMediaFormat(deps, 'report', 't');
    expect(deps.query).toHaveBeenCalledWith(SWEEP_SELECT_SQL);
    for (const clause of [
      "status = 'ready'",
      'rolled_back = false',
      's3_key IS NOT NULL',
      'user_id IS NULL',
      "media_type IN ('image', 'sticker', 'video', 'audio')",
    ]) {
      expect(SWEEP_SELECT_SQL).toContain(clause);
    }
  });

  it('report mode: lists bad media with reasons and never writes', async () => {
    const deps = await setup(
      [
        row('a', 'ा-image-letterImage-correct'),
        row('b', 'क-image-letterImage-correct'),
      ],
      { 's3-a': await image(true), 's3-b': await image(false) },
    );

    const report = await sweepMediaFormat(
      deps,
      'report',
      '2026-12-08T00:00:00Z',
    );

    expect(report).toEqual(
      expect.objectContaining({
        scanned: 2,
        passed: 1,
        bad_count: 1,
        unchecked_count: 0,
      }),
    );
    expect(report.bad[0]).toEqual(
      expect.objectContaining({
        id: 'a',
        state_transition_id: 'ा-image-letterImage-correct',
        reasons: [expect.stringMatching(/CMYK/)],
        leaves_stid_without_type: true,
        action: 'none',
      }),
    );
    expect(report.bad_by_type_and_source).toEqual({ 'image/dashboard': 1 });
    expect(deps.markMediaFailed).not.toHaveBeenCalled();
    expect(deps.markRolledBack).not.toHaveBeenCalled();
    // The only SQL issued in report mode is the SELECT.
    expect(deps.query).toHaveBeenCalledTimes(1);
  });

  it('flags only stids left without a passing row of that type', async () => {
    const stid = 'ा-image-letterImage-correct';
    const deps = await setup([row('bad', stid), row('good', stid)], {
      's3-bad': await image(true),
      's3-good': await image(false),
    });
    const report = await sweepMediaFormat(deps, 'report', 't');
    expect(report.bad[0].leaves_stid_without_type).toBe(false);
  });

  it('execute mode: records the reasons, then soft-deletes each bad row', async () => {
    const deps = await setup([row('a', 's')], { 's3-a': await image(true) });

    const report = await sweepMediaFormat(deps, 'execute', 'T');

    expect(deps.markMediaFailed).toHaveBeenCalledWith(
      'a',
      expect.objectContaining({
        source: 'format-check',
        reasons: [expect.stringMatching(/CMYK/)],
        details: expect.objectContaining({
          swept_at: 'T',
          color_space: 'cmyk',
        }),
      }),
    );
    expect(deps.markRolledBack).toHaveBeenCalledWith('a');
    expect(report.bad[0].action).toBe('failed_and_rolled_back');
  });

  it('execute mode: a failing write is reported, not fatal', async () => {
    const deps = await setup([row('a', 's'), row('b', 's2')], {
      's3-a': await image(true),
      's3-b': await image(true),
    });
    deps.markRolledBack.mockRejectedValueOnce(new Error('db down'));

    const report = await sweepMediaFormat(deps, 'execute', 'T');

    expect(report.bad.map((b) => b.action)).toEqual([
      'error',
      'failed_and_rolled_back',
    ]);
    expect(report.bad[0].action_error).toBe('db down');
  });

  it('download failures are listed as unchecked, never as bad', async () => {
    const deps = await setup([row('a', 's')], {
      's3-a': new Error('NoSuchKey'),
    });
    const report = await sweepMediaFormat(deps, 'execute', 'T');
    expect(report.bad_count).toBe(0);
    expect(report.unchecked).toEqual([
      { id: 'a', state_transition_id: 's', error: 'NoSuchKey' },
    ]);
    expect(deps.markMediaFailed).not.toHaveBeenCalled();
  });

  it('summary names every bad row and its reasons', async () => {
    const deps = await setup([row('a', 'ा-image-letterImage-correct')], {
      's3-a': await image(true),
    });
    const text = formatSweepSummary(
      await sweepMediaFormat(deps, 'report', 'T'),
    );
    expect(text).toContain('bad=1');
    expect(text).toContain(
      'a | ा-image-letterImage-correct | image | dashboard | image/jpeg | none',
    );
    expect(text).toContain('LAST OF ITS TYPE FOR THIS STID');
    expect(text).toMatch(/CMYK/);
  });
});
