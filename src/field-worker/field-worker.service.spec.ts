// TEMPORARY(field-worker): part of the temporary worker dashboard.
// Remove when that feature is removed (pp-dashboard /field-worker).
import { BadRequestException, NotFoundException } from '@nestjs/common';
import type { DataSource } from 'typeorm';
import type { GeoEntityService } from '../geo-entities/geo-entity.service';
import { FieldWorkerService } from './field-worker.service';

const BLOCK = '11111111-1111-4111-8111-111111111111';
const WORKER = '22222222-2222-4222-8222-222222222222';
const PERSON = '33333333-3333-4333-8333-333333333333';
const OTHER = '44444444-4444-4444-8444-444444444444';

// Answers each query by the /* tag */ (or text) it contains.
function make(answers: Record<string, unknown[]>, geo = {}) {
  const query = jest.fn((sql: string, _params?: unknown[]) => {
    const key = Object.keys(answers).find((k) => sql.includes(k));
    return Promise.resolve(key ? answers[key] : []);
  });
  const geoService = {
    getById: jest.fn().mockResolvedValue({
      id: BLOCK,
      type: 'block',
      name: 'KAKORI',
      deleted_at: null,
    }),
    ancestors: jest
      .fn()
      .mockResolvedValue([{ type: 'district', name: 'LUCKNOW' }]),
    children: jest.fn().mockResolvedValue({ items: [], next_cursor: null }),
    ...geo,
  };
  const service = new FieldWorkerService(
    { query } as unknown as DataSource,
    geoService as unknown as GeoEntityService,
  );
  const paramsOf = (tag: string) =>
    query.mock.calls.find(([sql]) => sql.includes(tag))?.[1];
  return { service, query, geoService, paramsOf };
}

describe('FieldWorkerService.contacts', () => {
  it('returns the block, every page of schools and the lists', async () => {
    const school = (id: string) => ({
      id,
      code: `c-${id}`,
      name: id,
      lat: 26.8,
      lng: 80.7,
    });
    const children = jest
      .fn()
      .mockResolvedValueOnce({ items: [school('sc1')], next_cursor: 'sc1' })
      .mockResolvedValueOnce({ items: [school('sc2')], next_cursor: null });
    const { service, paramsOf } = make(
      {
        'field-worker:last-run': [{ started_at: '2026-12-20T18:45:00Z' }],
        'field-worker:teachers': [
          {
            id: 't1',
            name: 'Asha',
            external_id: '911',
            created_at: 'x',
            school_id: 'sc1',
            school_name: 'sc1',
          },
        ],
        'field-worker:students': [
          {
            id: 's1',
            name: 'Ravi',
            external_id: '912',
            created_at: 'x',
            teacher_id: 't1',
            minutes_total: 400,
            minutes_7d: 10,
            minutes_prev_7d: 0,
            days_active: 5,
            last_active: '2026-12-18',
            recently_active: true,
          },
        ],
      },
      { children },
    );
    const res = await service.contacts(BLOCK);
    // 00:15 IST on the 21st
    expect(res.as_of).toBe('2026-12-21');
    expect(paramsOf('field-worker:students')).toEqual([
      ['t1'],
      '2026-12-21',
      3,
    ]);
    expect(res.block).toEqual({
      id: BLOCK,
      name: 'KAKORI',
      district: 'LUCKNOW',
    });
    expect(res.schools.map((s) => [s.id, s.students, s.minutes_total])).toEqual(
      [
        ['sc1', 1, 400],
        ['sc2', 0, 0],
      ],
    );
    expect(res.contacts.map((c) => [c.id, c.list, c.phone])).toEqual([
      ['t1', 'struggling-teachers', '911'],
      ['s1', 'top-students', '912'],
    ]);
  });

  it('works before the first nightly run and without teachers', async () => {
    const { service, paramsOf } = make(
      {},
      { ancestors: jest.fn().mockResolvedValue([]) },
    );
    const res = await service.contacts(BLOCK);
    expect(res).toMatchObject({ as_of: null, contacts: [], schools: [] });
    expect(res.block.district).toBeNull();
    expect(paramsOf('field-worker:students')).toBeUndefined();
  });

  it.each([
    ['unknown', null],
    ['a district', { type: 'district', deleted_at: null }],
    ['deleted', { type: 'block', deleted_at: new Date() }],
  ])('404s when the area is %s', async (_label, entity) => {
    const { service } = make(
      {},
      { getById: jest.fn().mockResolvedValue(entity) },
    );
    await expect(service.contacts(BLOCK)).rejects.toThrow(NotFoundException);
  });
});

describe('FieldWorkerService.saveRecords', () => {
  const record = (over = {}) => ({
    record_id: 'r1',
    kind: 'plan' as const,
    payload: { v: 1 },
    occurred_at: '2026-12-21T10:00:00Z',
    ...over,
  });

  it('writes one row per record, the last version of a repeat winning', async () => {
    const { service, paramsOf } = make({ 'SELECT 1 FROM users': [{}] });
    const res = await service.saveRecords(WORKER, [
      record(),
      record({ payload: { v: 2 } }),
      record({ kind: 'claim' }),
    ]);
    expect(res).toEqual({ saved: 2 });
    const [worker, json, mutable] = paramsOf('field-worker:save') as [
      string,
      string,
      string[],
    ];
    expect(worker).toBe(WORKER);
    expect(
      (JSON.parse(json) as { kind: string; payload: unknown }[]).map((r) => [
        r.kind,
        r.payload,
      ]),
    ).toEqual([
      ['plan', { v: 2 }],
      ['claim', { v: 1 }],
    ]);
    // a claim can never be rewritten after it was answered
    expect(mutable).toEqual(['plan', 'decision']);
  });

  it('404s for an unknown worker and 400s for a huge payload', async () => {
    const { service, paramsOf } = make({});
    await expect(service.saveRecords(WORKER, [record()])).rejects.toThrow(
      NotFoundException,
    );
    await expect(
      service.saveRecords(WORKER, [
        record({ payload: { x: 'y'.repeat(10_001) } }),
      ]),
    ).rejects.toThrow(BadRequestException);
    expect(paramsOf('field-worker:save')).toBeUndefined();
  });
});

describe('FieldWorkerService.listRecords', () => {
  const window = { from: new Date(0), to: new Date(1) };

  it('returns only the summaries when no worker is named', async () => {
    const { service, query } = make({ 'field-worker:workers': [{ id: 'w' }] });
    const res = await service.listRecords({
      workerUserId: null,
      kind: null,
      ...window,
    });
    expect(res).toEqual({ workers: [{ id: 'w' }], records: [], people: {} });
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('looks up the names of people in clicks and plans', async () => {
    const { service, paramsOf } = make({
      'field-worker:records': [
        { kind: 'click', payload: { person_id: PERSON } },
        {
          kind: 'plan',
          payload: { rows: [{ person_ids: [OTHER, 'junk', 5] }, null, {}] },
        },
        { kind: 'location', payload: {} },
      ],
      'field-worker:people': [{ id: PERSON, name: 'Ravi' }],
    });
    const res = await service.listRecords({
      workerUserId: WORKER,
      kind: null,
      ...window,
    });
    expect(paramsOf('field-worker:people')).toEqual([[PERSON, OTHER]]);
    expect(res.people).toEqual({ [PERSON]: 'Ravi' });
    expect(res.records).toHaveLength(3);
  });

  it('skips the name lookup when nobody is mentioned', async () => {
    const { service, paramsOf } = make({ 'field-worker:records': [] });
    const res = await service.listRecords({
      workerUserId: WORKER,
      kind: 'decision',
      ...window,
    });
    expect(res.people).toEqual({});
    expect(paramsOf('field-worker:people')).toBeUndefined();
  });
});
