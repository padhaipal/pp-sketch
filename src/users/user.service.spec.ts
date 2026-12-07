// uuid is ESM-only — provide a CJS-shaped mock. validate uses the loose
// hex-shape regex (no version/variant nibble checks) so test fixtures with
// arbitrary hex bytes still classify as uuids.
jest.mock('uuid', () => ({
  v4: jest.fn(() => 'gen-uuid'),
  validate: (s: unknown): boolean =>
    typeof s === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s),
}));

import { BadRequestException } from '@nestjs/common';
import type { DataSource, Repository } from 'typeorm';
import { UserService } from './user.service';
import type { UserEntity } from './user.entity';
import type { CacheService } from '../interfaces/redis/cache';
import type { ScoreService } from '../literacy/score/score.service';
import type { MediaBucketService } from '../interfaces/media-bucket/outbound/outbound.service';

type RepoMock = {
  findOneBy: jest.Mock;
  create: jest.Mock;
  save: jest.Mock;
  remove: jest.Mock;
};
type CacheMock = { get: jest.Mock; set: jest.Mock; del: jest.Mock };
type ScoreMock = { createSeedScores: jest.Mock };
type BucketMock = { delete: jest.Mock };

function makeRepo(): RepoMock {
  return {
    findOneBy: jest.fn(),
    create: jest.fn((row) => ({ ...row })),
    save: jest.fn(),
    remove: jest.fn(),
  };
}
function makeCache(): CacheMock {
  return {
    get: jest.fn(),
    set: jest.fn().mockResolvedValue(undefined),
    del: jest.fn().mockResolvedValue(undefined),
  };
}
function makeScore(): ScoreMock {
  return { createSeedScores: jest.fn().mockResolvedValue(undefined) };
}
function makeBucket(): BucketMock {
  return { delete: jest.fn().mockResolvedValue(undefined) };
}
function makeDataSource(
  query: jest.Mock,
  transactionImpl?: (
    cb: (m: { query: jest.Mock }) => Promise<unknown>,
  ) => Promise<unknown>,
): DataSource {
  const transaction =
    transactionImpl ??
    ((cb: (m: { query: jest.Mock }) => Promise<unknown>) => cb({ query }));
  return { query, transaction } as unknown as DataSource;
}
function makeService(
  repo: RepoMock,
  dsQuery: jest.Mock,
  cache: CacheMock,
  score: ScoreMock,
  bucket: BucketMock = makeBucket(),
  transactionImpl?: (
    cb: (m: { query: jest.Mock }) => Promise<unknown>,
  ) => Promise<unknown>,
): UserService {
  return new UserService(
    repo as unknown as Repository<UserEntity>,
    makeDataSource(dsQuery, transactionImpl),
    cache as unknown as CacheService,
    score as unknown as ScoreService,
    bucket as unknown as MediaBucketService,
  );
}

describe('UserService.find', () => {
  it('returns the cached user without hitting the repo', async () => {
    const repo = makeRepo();
    const cache = makeCache();
    const cached = { id: 'u1', external_id: '919999990001' };
    cache.get.mockResolvedValue(cached);

    const svc = makeService(repo, jest.fn(), cache, makeScore());
    await expect(svc.find({ id: 'u1' })).resolves.toBe(cached);
    expect(repo.findOneBy).not.toHaveBeenCalled();
  });

  it('loads by id from repo and writes both cache keys on hit', async () => {
    const repo = makeRepo();
    const cache = makeCache();
    const user = { id: 'u1', external_id: '919999990001' };
    repo.findOneBy.mockResolvedValue(user);
    cache.get.mockResolvedValue(null);

    const svc = makeService(repo, jest.fn(), cache, makeScore());
    await expect(svc.find({ id: 'u1' })).resolves.toBe(user);
    expect(repo.findOneBy).toHaveBeenCalledWith({ id: 'u1' });
    expect(cache.set).toHaveBeenCalledWith('user:id:u1', user, 3600);
    expect(cache.set).toHaveBeenCalledWith('user:ext:919999990001', user, 3600);
  });

  it('loads by external_id (E.164 normalized) when id is not given', async () => {
    const repo = makeRepo();
    const cache = makeCache();
    cache.get.mockResolvedValue(null);
    const user = { id: 'u1', external_id: '919999990001' };
    repo.findOneBy.mockResolvedValue(user);

    const svc = makeService(repo, jest.fn(), cache, makeScore());
    const out = await svc.find({ external_id: '919999990001' });

    expect(repo.findOneBy).toHaveBeenCalledWith({
      external_id: '919999990001',
    });
    expect(out).toBe(user);
  });

  it('returns null when repo misses', async () => {
    const repo = makeRepo();
    const cache = makeCache();
    cache.get.mockResolvedValue(null);
    repo.findOneBy.mockResolvedValue(null);

    const svc = makeService(repo, jest.fn(), cache, makeScore());
    await expect(svc.find({ id: 'u1' })).resolves.toBeNull();
    expect(cache.set).not.toHaveBeenCalled();
  });

  it('rejects invalid find options up-front', async () => {
    const svc = makeService(makeRepo(), jest.fn(), makeCache(), makeScore());
    await expect(svc.find({} as never)).rejects.toThrow(BadRequestException);
  });
});

describe('UserService.update', () => {
  it('returns null when the user is not found', async () => {
    const repo = makeRepo();
    repo.findOneBy.mockResolvedValue(null);

    const svc = makeService(repo, jest.fn(), makeCache(), makeScore());
    await expect(
      svc.update({ id: 'u1', new_name: 'Alice' }),
    ).resolves.toBeNull();
    expect(repo.save).not.toHaveBeenCalled();
  });

  it('updates only the name when new_name is provided', async () => {
    const repo = makeRepo();
    const cache = makeCache();
    const existing = { id: 'u1', external_id: '919999990001', name: 'Old' };
    repo.findOneBy.mockResolvedValue(existing);
    repo.save.mockImplementation(async (u) => u);

    const svc = makeService(repo, jest.fn(), cache, makeScore());
    const out = await svc.update({ id: 'u1', new_name: 'Alice' });

    expect(out).toEqual({ ...existing, name: 'Alice' });
    expect(cache.del).toHaveBeenCalledWith([
      'user:id:u1',
      'user:ext:919999990001',
    ]);
  });

  it('also evicts the OLD external_id cache key when external_id changes', async () => {
    const repo = makeRepo();
    const cache = makeCache();
    const existing = { id: 'u1', external_id: '919999990001' };
    repo.findOneBy.mockResolvedValue(existing);
    repo.save.mockImplementation(async (u) => u);

    const svc = makeService(repo, jest.fn(), cache, makeScore());
    await svc.update({
      external_id: '919999990001',
      new_external_id: '918888880002',
    });

    const delKeys = cache.del.mock.calls[0][0] as string[];
    expect(delKeys).toEqual(
      expect.arrayContaining([
        'user:id:u1',
        'user:ext:918888880002',
        'user:ext:919999990001',
      ]),
    );
  });

  it('resolves new_referrer_external_id to the corresponding user id', async () => {
    const repo = makeRepo();
    const existing = { id: 'u1', external_id: '919999990001' };
    const refUser = { id: 'ref-1', external_id: '917777770003' };
    repo.findOneBy
      .mockResolvedValueOnce(refUser) // referrer lookup
      .mockResolvedValueOnce(existing); // self
    repo.save.mockImplementation(async (u) => u);
    const ds = jest.fn().mockResolvedValue([]); // no cycle

    const svc = makeService(repo, ds, makeCache(), makeScore());
    const out = await svc.update({
      id: 'u1',
      new_referrer_external_id: '917777770003',
    });

    expect(out?.referrer_user_id).toBe('ref-1');
  });

  it('sets referrer_user_id to null when the new referrer external_id is unknown', async () => {
    const repo = makeRepo();
    const existing = { id: 'u1', external_id: '919999990001' };
    repo.findOneBy
      .mockResolvedValueOnce(null) // referrer lookup misses
      .mockResolvedValueOnce(existing);
    repo.save.mockImplementation(async (u) => u);

    const svc = makeService(repo, jest.fn(), makeCache(), makeScore());
    const out = await svc.update({
      id: 'u1',
      new_referrer_external_id: '917777770003',
    });

    expect(out?.referrer_user_id).toBeNull();
  });

  it('rolls back and throws BadRequest on a detected referral cycle', async () => {
    const repo = makeRepo();
    const existing = { id: 'u1', external_id: '919999990001' };
    repo.findOneBy.mockResolvedValue(existing);
    // first save sets referrer; subsequent save rolls back
    repo.save.mockImplementation(async (u) => u);
    const ds = jest.fn().mockResolvedValue([{ ['1']: 1 }]); // cycle row found

    const svc = makeService(repo, ds, makeCache(), makeScore());
    await expect(
      svc.update({ id: 'u1', new_referrer_user_id: 'ref-1' }),
    ).rejects.toThrow(BadRequestException);
    // second save is the rollback (referrer_user_id reset to null)
    expect(repo.save).toHaveBeenCalledTimes(2);
    const rolledBack = repo.save.mock.calls[1][0] as {
      referrer_user_id: null;
    };
    expect(rolledBack.referrer_user_id).toBeNull();
  });
});

describe('UserService.create', () => {
  it('creates a basic user (no referrer), seeds scores, populates cache', async () => {
    const repo = makeRepo();
    const cache = makeCache();
    const score = makeScore();
    const saved = { id: 'u1', external_id: '919999990001', name: null };
    repo.save.mockResolvedValue(saved);

    const svc = makeService(repo, jest.fn(), cache, score);
    const out = await svc.create({ external_id: '919999990001' });

    expect(out).toBe(saved);
    expect(repo.create).toHaveBeenCalledWith({
      external_id: '919999990001',
      name: null,
      role: 'student',
    });
    expect(score.createSeedScores).toHaveBeenCalledWith('u1');
    expect(cache.set).toHaveBeenCalledWith('user:id:u1', saved, 3600);
    expect(cache.set).toHaveBeenCalledWith(
      'user:ext:919999990001',
      saved,
      3600,
    );
  });

  it('with referrer_user_id: cycle detected → remove + BadRequestException', async () => {
    const repo = makeRepo();
    const score = makeScore();
    const saved = {
      id: 'u2',
      external_id: '918888880002',
      referrer_user_id: 'ref-1',
    };
    repo.save.mockResolvedValue(saved);
    const ds = jest.fn().mockResolvedValue([{ ['1']: 1 }]); // cycle

    const svc = makeService(repo, ds, makeCache(), score);
    await expect(
      svc.create({ external_id: '918888880002', referrer_user_id: 'ref-1' }),
    ).rejects.toThrow(BadRequestException);

    expect(repo.remove).toHaveBeenCalledWith(saved);
    expect(score.createSeedScores).not.toHaveBeenCalled();
  });

  it('with referrer_user_id: no cycle → seeds + caches', async () => {
    const repo = makeRepo();
    const score = makeScore();
    const saved = {
      id: 'u2',
      external_id: '918888880002',
      referrer_user_id: 'ref-1',
    };
    repo.save.mockResolvedValue(saved);
    const ds = jest.fn().mockResolvedValue([]); // no cycle

    const svc = makeService(repo, ds, makeCache(), score);
    const out = await svc.create({
      external_id: '918888880002',
      referrer_user_id: 'ref-1',
    });

    expect(out).toBe(saved);
    expect(score.createSeedScores).toHaveBeenCalledWith('u2');
  });

  it('with referrer_external_id: referrer found → uses INSERT…SELECT row', async () => {
    const repo = makeRepo();
    const score = makeScore();
    const inserted = {
      id: 'u3',
      external_id: '917777770003',
      referrer_user_id: 'ref-1',
    };
    const ds = jest
      .fn()
      .mockResolvedValueOnce([inserted]) // INSERT...SELECT returns the new row
      .mockResolvedValueOnce([]); // cycle check — clean

    const svc = makeService(repo, ds, makeCache(), score);
    const out = await svc.create({
      external_id: '917777770003',
      referrer_external_id: '919999990001',
    });

    expect(out).toBe(inserted);
    expect(score.createSeedScores).toHaveBeenCalledWith('u3');
  });

  it('with referrer_external_id: referrer not found → falls back to no-referrer insert', async () => {
    const repo = makeRepo();
    const score = makeScore();
    const saved = { id: 'u4', external_id: '917777770003' };
    repo.save.mockResolvedValue(saved);
    const ds = jest.fn().mockResolvedValueOnce([]); // INSERT…SELECT returns no rows

    const svc = makeService(repo, ds, makeCache(), score);
    const out = await svc.create({
      external_id: '917777770003',
      referrer_external_id: '919999990001',
    });

    expect(out).toBe(saved);
    expect(score.createSeedScores).toHaveBeenCalledWith('u4');
  });

  it('with referrer_external_id: cycle detected → DELETEs via raw SQL and throws', async () => {
    const repo = makeRepo();
    const score = makeScore();
    const inserted = {
      id: 'u5',
      external_id: '917777770003',
      referrer_user_id: 'ref-1',
    };
    const ds = jest
      .fn()
      .mockResolvedValueOnce([inserted]) // INSERT
      .mockResolvedValueOnce([{ ['1']: 1 }]) // cycle row
      .mockResolvedValueOnce(undefined); // DELETE

    const svc = makeService(repo, ds, makeCache(), score);
    await expect(
      svc.create({
        external_id: '917777770003',
        referrer_external_id: '919999990001',
      }),
    ).rejects.toThrow(BadRequestException);

    expect(ds).toHaveBeenLastCalledWith('DELETE FROM users WHERE id = $1', [
      'u5',
    ]);
    expect(score.createSeedScores).not.toHaveBeenCalled();
  });

  it('rejects invalid create options up-front', async () => {
    const svc = makeService(makeRepo(), jest.fn(), makeCache(), makeScore());
    await expect(svc.create({} as never)).rejects.toThrow(BadRequestException);
  });
});

// ─── mutation hardening ──────────────────────────────────────────────────

describe('UserService — exact SQL + where-clause shapes', () => {
  it('update: cycle-check uses the WITH RECURSIVE chain query with [referrer_user_id, user.id] params', async () => {
    const repo = makeRepo();
    repo.findOneBy.mockResolvedValue({ id: 'u1', external_id: 'x' });
    repo.save.mockImplementation(async (u) => ({
      ...u,
      referrer_user_id: 'ref-1',
    }));
    const ds = jest.fn().mockResolvedValue([]); // no cycle row
    const svc = makeService(repo, ds, makeCache(), makeScore());
    await svc.update({ id: 'u1', new_referrer_user_id: 'ref-1' });
    expect(ds).toHaveBeenCalledTimes(1);
    expect(ds.mock.calls[0][0]).toContain('WITH RECURSIVE chain');
    expect(ds.mock.calls[0][0]).toContain(
      'SELECT id, referrer_user_id FROM users WHERE id = $1',
    );
    expect(ds.mock.calls[0][0]).toContain(
      'JOIN chain c ON u.id = c.referrer_user_id',
    );
    expect(ds.mock.calls[0][0]).toContain('SELECT 1 FROM chain WHERE id = $2');
    expect(ds.mock.calls[0][1]).toEqual(['ref-1', 'u1']);
  });

  it('update: lookup uses { id } when id is given, { external_id } otherwise', async () => {
    const repoA = makeRepo();
    repoA.findOneBy.mockResolvedValue(null);
    await makeService(repoA, jest.fn(), makeCache(), makeScore()).update({
      id: 'u1',
      new_name: 'A',
    });
    expect(repoA.findOneBy).toHaveBeenLastCalledWith({ id: 'u1' });

    const repoB = makeRepo();
    repoB.findOneBy.mockResolvedValue(null);
    await makeService(repoB, jest.fn(), makeCache(), makeScore()).update({
      external_id: '919999990001',
      new_name: 'B',
    });
    expect(repoB.findOneBy).toHaveBeenLastCalledWith({
      external_id: '919999990001',
    });
  });

  it('update: a new_name-only update reaches save AND repopulates both cache keys', async () => {
    const repo = makeRepo();
    const cache = makeCache();
    const existing = { id: 'u1', external_id: '919999990001', name: 'Old' };
    repo.findOneBy.mockResolvedValue(existing);
    repo.save.mockImplementation(async (u) => u);
    const svc = makeService(repo, jest.fn(), cache, makeScore());
    const out = await svc.update({ id: 'u1', new_name: 'New' });
    expect(out!.name).toBe('New');
    expect(repo.save).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'New' }),
    );
    expect(cache.set).toHaveBeenCalledWith(
      'user:id:u1',
      expect.anything(),
      3600,
    );
    expect(cache.set).toHaveBeenCalledWith(
      'user:ext:919999990001',
      expect.anything(),
      3600,
    );
  });

  it('update: only evicts the OLD external_id cache key when BOTH new_external_id and external_id are given', async () => {
    const repo = makeRepo();
    const cache = makeCache();
    const existing = { id: 'u1', external_id: '919999990001' };
    repo.findOneBy.mockResolvedValue(existing);
    repo.save.mockImplementation(async (u) => ({
      ...u,
      external_id: '918888880002',
    }));
    const svc = makeService(repo, jest.fn(), cache, makeScore());
    // The new_external_id branch alone (no `external_id` field) must NOT evict
    // the old key — both must be present.
    await svc.update({ id: 'u1', new_external_id: '918888880002' });
    expect(cache.del).toHaveBeenCalledTimes(1);
    const delArg = (cache.del.mock.calls[0][0] as string[]) ?? [];
    expect(delArg).toEqual([
      'user:id:u1',
      'user:ext:918888880002', // the NEW external_id, not the old one
    ]);
  });

  it('create with referrer_user_id: cycle-check SQL + params, no cycle path', async () => {
    const repo = makeRepo();
    const saved = {
      id: 'u-new',
      external_id: '919999990001',
      referrer_user_id: 'ref-1',
    };
    repo.save.mockResolvedValue(saved);
    const ds = jest.fn().mockResolvedValue([]); // no cycle
    const svc = makeService(repo, ds, makeCache(), makeScore());
    await svc.create({
      external_id: '919999990001',
      referrer_user_id: 'ref-1',
    });
    expect(ds).toHaveBeenCalledTimes(1);
    expect(ds.mock.calls[0][0]).toContain('WITH RECURSIVE chain');
    expect(ds.mock.calls[0][1]).toEqual(['ref-1', 'u-new']);
  });

  it('create with referrer_external_id: INSERT...SELECT params + null-default for missing name', async () => {
    const repo = makeRepo();
    const ds = jest
      .fn()
      // INSERT row
      .mockResolvedValueOnce([
        {
          id: 'u-new',
          external_id: '919999990001',
          referrer_user_id: 'ref-1',
        },
      ])
      // cycle check
      .mockResolvedValueOnce([]);
    const svc = makeService(repo, ds, makeCache(), makeScore());
    await svc.create({
      external_id: '919999990001',
      referrer_external_id: '918888880002',
    });
    // INSERT call
    expect(ds.mock.calls[0][0]).toContain(
      'INSERT INTO users (external_id, name, referrer_user_id, role)',
    );
    expect(ds.mock.calls[0][0]).toContain(
      "SELECT $1, $2, id, 'student' FROM users WHERE external_id = $3",
    );
    expect(ds.mock.calls[0][0]).toContain('RETURNING *');
    expect(ds.mock.calls[0][1]).toEqual(['919999990001', null, '918888880002']);
    // Cycle-check call
    expect(ds.mock.calls[1][0]).toContain('WITH RECURSIVE chain');
    expect(ds.mock.calls[1][1]).toEqual(['ref-1', 'u-new']);
  });

  it('create with referrer_external_id: cycle detected → DELETE FROM users WHERE id = $1', async () => {
    const repo = makeRepo();
    const ds = jest
      .fn()
      .mockResolvedValueOnce([
        {
          id: 'u-new',
          external_id: '919999990001',
          referrer_user_id: 'ref-1',
        },
      ]) // INSERT
      .mockResolvedValueOnce([{ '1': 1 }]) // cycle hit
      .mockResolvedValueOnce(undefined); // DELETE
    const svc = makeService(repo, ds, makeCache(), makeScore());
    await expect(
      svc.create({
        external_id: '919999990001',
        referrer_external_id: '918888880002',
      }),
    ).rejects.toThrow(BadRequestException);
    expect(ds.mock.calls[2]).toEqual([
      'DELETE FROM users WHERE id = $1',
      ['u-new'],
    ]);
  });
});

describe('UserService.update — referrer resolution + assignments', () => {
  it('skips the cycle-check entirely when neither referrer field is provided', async () => {
    const repo = makeRepo();
    repo.findOneBy.mockResolvedValue({ id: 'u1', external_id: 'x' });
    repo.save.mockImplementation(async (u) => u);
    const ds = jest.fn();
    const svc = makeService(repo, ds, makeCache(), makeScore());
    await svc.update({ id: 'u1', new_name: 'just a name' });
    expect(ds).not.toHaveBeenCalled();
  });
});

describe('UserService.findByIdOrExternalId', () => {
  const UUID = '11111111-2222-3333-4444-555555555555';

  it('routes a uuid-shaped input to find({id})', async () => {
    const repo = makeRepo();
    const cache = makeCache();
    const user = { id: UUID, external_id: '919999990001' };
    cache.get.mockResolvedValue(null);
    repo.findOneBy.mockResolvedValue(user);

    const svc = makeService(repo, jest.fn(), cache, makeScore());
    await expect(svc.findByIdOrExternalId(UUID)).resolves.toBe(user);
    expect(repo.findOneBy).toHaveBeenCalledWith({ id: UUID });
  });

  it('routes a non-uuid input through find({external_id}), normalizing E.164', async () => {
    const repo = makeRepo();
    const cache = makeCache();
    cache.get.mockResolvedValue(null);
    const user = { id: UUID, external_id: '919999990001' };
    repo.findOneBy.mockResolvedValue(user);

    const svc = makeService(repo, jest.fn(), cache, makeScore());
    await expect(svc.findByIdOrExternalId('+91 999 999 0001')).resolves.toBe(
      user,
    );
    // find() normalizes through validateE164PhoneNumber → canonical form.
    expect(repo.findOneBy).toHaveBeenCalledWith({
      external_id: '919999990001',
    });
  });

  it('returns null when the well-shaped identifier matches no user', async () => {
    const repo = makeRepo();
    const cache = makeCache();
    cache.get.mockResolvedValue(null);
    repo.findOneBy.mockResolvedValue(null);

    const svc = makeService(repo, jest.fn(), cache, makeScore());
    await expect(svc.findByIdOrExternalId(UUID)).resolves.toBeNull();
  });

  it('throws BadRequestException when the input is neither a uuid nor a valid E.164', async () => {
    const repo = makeRepo();
    const svc = makeService(repo, jest.fn(), makeCache(), makeScore());
    await expect(
      svc.findByIdOrExternalId('not-a-uuid-not-a-phone'),
    ).rejects.toThrow(BadRequestException);
    expect(repo.findOneBy).not.toHaveBeenCalled();
  });
});

describe('UserService.partitionIdentifiers', () => {
  const UUID = '11111111-2222-3333-4444-555555555555';

  function svc(): UserService {
    return makeService(makeRepo(), jest.fn(), makeCache(), makeScore());
  }

  it('splits uuids into ids and E.164 inputs into externalIds', () => {
    expect(svc().partitionIdentifiers([UUID, '919999990001'])).toEqual({
      ids: [UUID],
      externalIds: ['919999990001'],
      canonical: [UUID, '919999990001'],
    });
  });

  it('normalizes E.164 inputs (strips the + and spaces)', () => {
    const out = svc().partitionIdentifiers(['+91 999 999 0001']);
    expect(out.externalIds).toEqual(['919999990001']);
    expect(out.canonical).toEqual(['919999990001']);
  });

  it('throws BadRequestException listing every bad item at once', () => {
    expect(() =>
      svc().partitionIdentifiers(['garbage-a', 'garbage-b']),
    ).toThrow(/garbage-a.*garbage-b/);
  });
});

// ─── delete() — cascade w/ per-user atomic txn ───────────────────────────────

describe('UserService.delete', () => {
  // Helper: a fake `dataSource` whose top-level `query` handles the resolve
  // SELECT, and whose `transaction(cb)` runs `cb` with a `manager.query` that
  // dispatches DELETE/UPDATE/SELECT calls through `scriptedTxn`.
  type TxnCall = { sql: string; params: unknown[] };
  function txnRunner(scripted: unknown[]): {
    calls: TxnCall[];
    run: (
      cb: (m: { query: jest.Mock }) => Promise<unknown>,
    ) => Promise<unknown>;
  } {
    const calls: TxnCall[] = [];
    let i = 0;
    const managerQuery = jest.fn(async (sql: string, params: unknown[]) => {
      calls.push({ sql, params });
      const step = scripted[i++];
      if (typeof step === 'function') {
        return (step as (sql: string, params: unknown[]) => unknown)(
          sql,
          params,
        );
      }
      return step;
    });
    return {
      calls,
      run: (cb) => cb({ query: managerQuery }),
    };
  }

  it('resolves a single id input, cascades via DELETE FROM users, post-commit cache del + S3 cleanup', async () => {
    const repo = makeRepo();
    const cache = makeCache();
    const bucket = makeBucket();
    const resolveSql = jest
      .fn()
      .mockResolvedValueOnce([{ id: 'u1', external_id: '919999990001' }]);
    const txn = txnRunner([
      [{ s3_key: 'k1' }, { s3_key: 'k2' }], // media s3_keys
      [], // UPDATE referrer RETURNING (no chain)
      [{ id: 'u1' }], // DELETE users RETURNING
    ]);

    const svc = makeService(
      repo,
      resolveSql,
      cache,
      makeScore(),
      bucket,
      txn.run,
    );

    const out = await svc.delete('u1');
    expect(out).toEqual({ deleted: ['u1'], failed: [] });

    // Resolve query
    expect(resolveSql.mock.calls[0][0]).toContain(
      'SELECT id, external_id FROM users',
    );
    expect(resolveSql.mock.calls[0][1]).toEqual([['u1']]);

    // Pre-write cache del throws on Redis failure
    expect(cache.del).toHaveBeenNthCalledWith(
      1,
      ['user:id:u1', 'user:ext:919999990001'],
      { throwOnError: true },
    );
    // Post-commit cache del (no options)
    expect(cache.del).toHaveBeenNthCalledWith(2, [
      'user:id:u1',
      'user:ext:919999990001',
    ]);

    // S3 keys both deleted
    expect(bucket.delete).toHaveBeenCalledWith('k1');
    expect(bucket.delete).toHaveBeenCalledWith('k2');

    // Txn SQL shape
    const sqls = txn.calls.map((c) => c.sql.replace(/\s+/g, ' ').trim());
    expect(sqls[0]).toContain('SELECT s3_key FROM media_metadata');
    expect(sqls[1]).toContain('UPDATE users SET referrer_user_id = NULL');
    expect(sqls[1]).toContain('RETURNING id, external_id');
    // Child rows (media, scores, lesson/onboarding states, outbound audit)
    // go via ON DELETE CASCADE — no explicit child DELETEs.
    expect(sqls[2]).toContain('DELETE FROM users WHERE id = $1 RETURNING id');
    expect(sqls).toHaveLength(3);
  });

  it('resolves a single external_id input', async () => {
    const repo = makeRepo();
    const resolveSql = jest
      .fn()
      .mockResolvedValueOnce([{ id: 'u1', external_id: '919999990001' }]);
    const txn = txnRunner([[], [], [{ id: 'u1' }]]);

    const svc = makeService(
      repo,
      resolveSql,
      makeCache(),
      makeScore(),
      makeBucket(),
      txn.run,
    );

    const out = await svc.delete('919999990001');
    expect(out.deleted).toEqual(['919999990001']);
    expect(out.failed).toEqual([]);
  });

  it('partitions a mixed array into deleted + failed', async () => {
    const repo = makeRepo();
    const resolveSql = jest.fn().mockResolvedValueOnce([
      { id: 'u1', external_id: '919999990001' },
      { id: 'u2', external_id: '918888880002' },
    ]);
    const txn = txnRunner([
      [],
      [],
      [{ id: 'u1' }], // user 1
      [],
      [],
      [{ id: 'u2' }], // user 2
    ]);

    const svc = makeService(
      repo,
      resolveSql,
      makeCache(),
      makeScore(),
      makeBucket(),
      txn.run,
    );

    const out = await svc.delete(['u1', 'unknown-input', '918888880002']);
    expect(out.deleted.sort()).toEqual(['918888880002', 'u1']);
    expect(out.failed).toEqual([
      { input: 'unknown-input', reason: 'user not found' },
    ]);
  });

  it('records a not-found input as failed without throwing', async () => {
    const repo = makeRepo();
    const resolveSql = jest.fn().mockResolvedValueOnce([]); // nothing resolves

    const svc = makeService(repo, resolveSql, makeCache(), makeScore());

    const out = await svc.delete('nope');
    expect(out).toEqual({
      deleted: [],
      failed: [{ input: 'nope', reason: 'user not found' }],
    });
  });

  it('per-user mid-batch error: that user fails, others still delete', async () => {
    const repo = makeRepo();
    const resolveSql = jest.fn().mockResolvedValueOnce([
      { id: 'u1', external_id: 'ext1' },
      { id: 'u2', external_id: 'ext2' },
    ]);
    // user 1: media SELECT throws; user 2: clean
    const calls: { sql: string; params: unknown[] }[] = [];
    let userCallIndex = 0;
    const scripts: Array<Array<unknown>> = [
      [
        () => {
          throw new Error('boom from user 1');
        },
      ],
      [[], [], [{ id: 'u2' }]],
    ];
    const transaction = (cb: (m: { query: jest.Mock }) => Promise<unknown>) => {
      const script = scripts[userCallIndex++];
      let i = 0;
      const q = jest.fn(async (sql: string, params: unknown[]) => {
        calls.push({ sql, params });
        const step = script[i++];
        if (typeof step === 'function') return step();
        return step;
      });
      return cb({ query: q });
    };

    const svc = makeService(
      repo,
      resolveSql,
      makeCache(),
      makeScore(),
      makeBucket(),
      transaction,
    );

    const out = await svc.delete(['u1', 'u2']);
    expect(out.deleted).toEqual(['u2']);
    expect(out.failed).toEqual([{ input: 'u1', reason: 'boom from user 1' }]);
  });

  it('S3 delete failure does not roll back: user still in deleted + warn', async () => {
    const repo = makeRepo();
    const bucket = makeBucket();
    bucket.delete.mockRejectedValue(new Error('s3 down'));
    const resolveSql = jest
      .fn()
      .mockResolvedValueOnce([{ id: 'u1', external_id: 'ext1' }]);
    const txn = txnRunner([[{ s3_key: 'k1' }], [], [{ id: 'u1' }]]);
    const warn = jest
      .spyOn(require('@nestjs/common').Logger.prototype, 'warn')
      .mockImplementation(() => undefined);

    const svc = makeService(
      repo,
      resolveSql,
      makeCache(),
      makeScore(),
      bucket,
      txn.run,
    );

    const out = await svc.delete('u1');
    expect(out).toEqual({ deleted: ['u1'], failed: [] });
    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(/S3 delete failed for key k1.*s3 down/),
    );
    warn.mockRestore();
  });

  it('pre-write cache del throwing aborts that user → failed, no DB writes', async () => {
    const repo = makeRepo();
    const cache = makeCache();
    cache.del.mockImplementation(
      (_keys: unknown, opts?: { throwOnError?: boolean }) => {
        if (opts?.throwOnError) return Promise.reject(new Error('redis down'));
        return Promise.resolve(undefined);
      },
    );
    const resolveSql = jest
      .fn()
      .mockResolvedValueOnce([{ id: 'u1', external_id: 'ext1' }]);
    // Only the media SELECT runs before pre-write cache del. After cache
    // del throws, no further txn SQL must execute.
    const txn = txnRunner([[]]);

    const svc = makeService(
      repo,
      resolveSql,
      cache,
      makeScore(),
      makeBucket(),
      txn.run,
    );

    const out = await svc.delete('u1');
    expect(out.deleted).toEqual([]);
    expect(out.failed).toEqual([{ input: 'u1', reason: 'redis down' }]);
    // Only the media SELECT ran; no UPDATE/DELETE statements.
    expect(txn.calls).toHaveLength(1);
    expect(txn.calls[0].sql).toContain('SELECT s3_key FROM media_metadata');
  });

  it('post-commit cache del failure: user still in deleted + warn', async () => {
    const repo = makeRepo();
    const cache = makeCache();
    let delCall = 0;
    cache.del.mockImplementation(() => {
      delCall += 1;
      if (delCall === 2) return Promise.reject(new Error('post-commit fail'));
      return Promise.resolve(undefined);
    });
    const resolveSql = jest
      .fn()
      .mockResolvedValueOnce([{ id: 'u1', external_id: 'ext1' }]);
    const txn = txnRunner([[], [], [{ id: 'u1' }]]);
    const warn = jest
      .spyOn(require('@nestjs/common').Logger.prototype, 'warn')
      .mockImplementation(() => undefined);

    const svc = makeService(
      repo,
      resolveSql,
      cache,
      makeScore(),
      makeBucket(),
      txn.run,
    );

    const out = await svc.delete('u1');
    expect(out.deleted).toEqual(['u1']);
    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(
        /Post-commit cache del failed for user u1.*post-commit fail/,
      ),
    );
    warn.mockRestore();
  });

  it('referrer chain: invalidates cache keys for each nulled referrer', async () => {
    const repo = makeRepo();
    const cache = makeCache();
    const resolveSql = jest
      .fn()
      .mockResolvedValueOnce([{ id: 'u1', external_id: 'ext1' }]);
    const txn = txnRunner([
      [],
      [
        { id: 'ref-a', external_id: 'phone-a' },
        { id: 'ref-b', external_id: 'phone-b' },
      ],
      [{ id: 'u1' }],
    ]);

    const svc = makeService(
      repo,
      resolveSql,
      cache,
      makeScore(),
      makeBucket(),
      txn.run,
    );

    await svc.delete('u1');

    expect(cache.del).toHaveBeenCalledWith([
      'user:id:ref-a',
      'user:ext:phone-a',
    ]);
    expect(cache.del).toHaveBeenCalledWith([
      'user:id:ref-b',
      'user:ext:phone-b',
    ]);
  });

  it('DELETE FROM users returning zero rows → NotFoundException surfaced as failed', async () => {
    const repo = makeRepo();
    const resolveSql = jest
      .fn()
      .mockResolvedValueOnce([{ id: 'u1', external_id: 'ext1' }]);
    const txn = txnRunner([
      [],
      [],
      [], // 0 rows from RETURNING
    ]);

    const svc = makeService(
      repo,
      resolveSql,
      makeCache(),
      makeScore(),
      makeBucket(),
      txn.run,
    );

    const out = await svc.delete('u1');
    expect(out.deleted).toEqual([]);
    expect(out.failed[0].input).toBe('u1');
    expect(out.failed[0].reason).toMatch(/vanished mid-transaction/);
  });

  it('empty array input returns empty result without DB hits', async () => {
    const repo = makeRepo();
    const resolveSql = jest.fn();
    const svc = makeService(repo, resolveSql, makeCache(), makeScore());
    await expect(svc.delete([])).resolves.toEqual({
      deleted: [],
      failed: [],
    });
    expect(resolveSql).not.toHaveBeenCalled();
  });

  it('de-duplicates the same user passed twice (id + external_id)', async () => {
    const repo = makeRepo();
    const resolveSql = jest
      .fn()
      .mockResolvedValueOnce([{ id: 'u1', external_id: 'ext1' }]);
    const txn = txnRunner([[], [], [{ id: 'u1' }]]);

    const svc = makeService(
      repo,
      resolveSql,
      makeCache(),
      makeScore(),
      makeBucket(),
      txn.run,
    );

    const out = await svc.delete(['u1', 'ext1']);
    // Only one user processed; the second input is silently absorbed.
    expect(out.deleted).toEqual(['u1']);
    expect(out.failed).toEqual([]);
  });
});

// ─── getLiteracyTestScores (2026-07, reworked 2026-08) ───────────────────────

describe('UserService.getLiteracyTestScores', () => {
  const USER_ID = '123e4567-e89b-42d3-a456-426614174000';
  const userRow = { id: USER_ID, external_id: '+919999990001' };

  const day = (n: number) => new Date(2026, 6, n);

  // One comprehension-answer row as returned by the comprehension query. question_id
  // defaults to a per-day unique id; pass it explicitly to model repeats.
  function answer(
    n: number,
    correct: boolean,
    level: number,
    questionType: string,
    questionId = `q${n}`,
  ) {
    return {
      created_at: day(n),
      answer_correct: correct,
      question_id: questionId,
      question_type: questionType,
      level,
    };
  }
  // Bulk MPL-B rows: one answer per type entry, days startDay, startDay+1, …
  // correct/level are per-index functions so mixes stay one-liners.
  function answers(
    types: string[],
    opts: {
      correct?: (i: number) => boolean;
      level?: (i: number) => number;
      startDay?: number;
    } = {},
  ) {
    const { correct = () => true, level = () => 11, startDay = 1 } = opts;
    return types.map((t, i) => answer(startDay + i, correct(i), level(i), t));
  }
  const rep = (type: string, count: number) => Array<string>(count).fill(type);

  function scoreService(opts: { answers?: unknown[]; user?: unknown }) {
    const repo = makeRepo();
    repo.findOneBy.mockResolvedValue(
      opts.user === undefined ? userRow : opts.user,
    );
    const cache = makeCache();
    cache.get.mockResolvedValue(null);
    const dsQuery = jest.fn().mockImplementation(async (sql: string) => {
      if (sql.includes('comprehension-complete')) return opts.answers ?? [];
      return [];
    });
    return { svc: makeService(repo, dsQuery, cache, makeScore()), dsQuery };
  }

  it('returns null for an unknown user', async () => {
    const { svc } = scoreService({ user: null });
    expect(await svc.getLiteracyTestScores(USER_ID)).toBeNull();
  });

  it('comprehension answers query joins WITHOUT rolled_back filters (retro quality culls must not erase earned history)', async () => {
    const { svc, dsQuery } = scoreService({});
    await svc.getLiteracyTestScores(USER_ID);
    const answersSql = dsQuery.mock.calls
      .map((c: unknown[]) => c[0] as string)
      .find((sql) => sql.includes('comprehension-complete'))!;
    expect(answersSql).toContain('JOIN media_metadata o');
    expect(answersSql).toContain('JOIN media_metadata q');
    expect(answersSql).toContain('JOIN media_metadata p');
    // The word appears in an explanatory SQL comment — the PREDICATE must
    // be gone from all three joins.
    expect(answersSql).not.toContain('rolled_back = false');
  });

  it('reports insufficient data across the board for a fresh user', async () => {
    const { svc } = scoreService({});
    const scores = (await svc.getLiteracyTestScores(USER_ID))!;
    expect(scores.nipun_grade_2.status).toBe('insufficient_data');
    expect(scores.nipun_grade_2.attempts_available).toBe(0);
    expect(scores.nipun_grade_3.status).toBe('insufficient_data');
    expect(scores.mpl_b.status).toBe('insufficient_data');
    expect(scores.mpl_b.attempts_available).toBe(0);
    expect(scores.nipun_grade_1.status).toBe('insufficient_data');
    // The response contract: four snapshot tests (nipun_grade_1 is back
    // since 2026-10, scored over level-8 lessons) + the four ASER tests.
    expect(Object.keys(scores).sort()).toEqual([
      'aser_l1',
      'aser_l2',
      'aser_l3',
      'aser_l4',
      'aser_levels',
      'mpl_b',
      'nipun_grade_1',
      'nipun_grade_2',
      'nipun_grade_3',
    ]);
    expect(scores.aser_l1).toEqual({
      status: 'insufficient_data',
      runs_available: 0,
    });
  });

  it('ASER: each finished run’s counts per test (kept when undecided), timestamped by the answer that ended the run', async () => {
    const repo = makeRepo();
    repo.findOneBy.mockResolvedValue(userRow);
    const cache = makeCache();
    cache.get.mockResolvedValue(null);
    const zero = { correct: 0, incorrect: 0 };
    const st = (run: number, status: string, extra = {}) => ({
      run,
      status,
      outcomes: {},
      counts: { letter: zero, word: zero, paragraph: zero, story: zero },
      ...extra,
    });
    const allWrong = {
      outcomes: { letter: 'failed' },
      counts: {
        letter: { correct: 0, incorrect: 7 },
        word: { correct: 0, incorrect: 2 },
        paragraph: zero,
        story: zero,
      },
    };
    const dsQuery = jest.fn().mockImplementation(async (sql: string) => {
      if (!sql.includes('aser:rows')) return [];
      return [
        { user_id: USER_ID, created_at: day(1), aser: st(1, 'in_progress') },
        { user_id: USER_ID, created_at: day(2), aser: st(1, 'done', allWrong) },
        { user_id: USER_ID, created_at: day(3), aser: st(1, 'done', allWrong) },
        { user_id: USER_ID, created_at: day(9), aser: st(2, 'in_progress') },
      ];
    });
    const svc = makeService(repo, dsQuery, cache, makeScore());
    const scores = (await svc.getLiteracyTestScores(USER_ID))!;
    expect(scores.aser_l1?.latest).toEqual({
      run: 1,
      at: day(2),
      correct: 0,
      incorrect: 7,
      passed: false,
    });
    expect(scores.aser_l2?.latest).toEqual({
      run: 1,
      at: day(2),
      correct: 0,
      incorrect: 2,
      passed: null,
    });
    expect(scores.aser_l3?.status).toBe('insufficient_data');
    expect(scores.aser_l4?.status).toBe('insufficient_data');
  });

  it('counts only the FIRST attempt at each question — repeats never count', async () => {
    const { svc } = scoreService({
      answers: [
        answer(1, false, 10, 'R1.1', 'q-repeat'),
        answer(2, true, 10, 'R1.1', 'q-repeat'), // repeat — ignored entirely
        answer(3, true, 10, 'R1.2'),
        answer(4, true, 10, 'R1.3'),
        answer(5, true, 10, 'R1.1'),
      ],
    });
    const scores = (await svc.getLiteracyTestScores(USER_ID))!;
    const g2 = scores.nipun_grade_2;
    // Pool = 4 deduped attempts; the first (wrong) attempt at q-repeat wins.
    expect(g2.status).toBe('ok');
    expect(g2.attempts_available).toBe(4);
    expect(g2.latest!.score).toBe(0.75); // f,t,t,t — not 1.0
    // NIPUN passes only with all four right (> 0.8)
    expect(g2.latest!.passed).toBe(true); // 3 of 4 passes at the ≥ 0.75 mark
  });

  it('computes NIPUN grade 2 from level-10 R1.x first attempts only', async () => {
    const { svc } = scoreService({
      answers: [
        answer(1, true, 10, 'R1.1'),
        answer(2, true, 10, 'R1.2'),
        answer(3, true, 10, 'R1.3'),
        answer(4, true, 10, 'R1.1'),
        answer(5, false, 10, 'R1.2'),
        answer(6, true, 10, 'R2.1'), // wrong type — ignored
        answer(7, true, 11, 'R1.1'), // wrong level for g2
      ],
    });
    const scores = (await svc.getLiteracyTestScores(USER_ID))!;
    const g2 = scores.nipun_grade_2;
    expect(g2.status).toBe('ok');
    expect(g2.attempts_available).toBe(5);
    // Snapshot = most recent 4 of the pool at each qualifying prefix
    // (prefix-recomputed, same method as MPL-B).
    expect(g2.history).toEqual([
      { at: day(4), score: 1, passed: true },
      { at: day(5), score: 0.75, passed: true },
    ]);
    expect(g2.latest).toEqual({ at: day(5), score: 0.75, passed: true });
    expect(g2.latest).toBe(g2.history![g2.history!.length - 1]);
  });

  it('reports grade 2 insufficient data below four pooled attempts', async () => {
    const { svc } = scoreService({
      answers: [
        answer(1, true, 10, 'R1.1'),
        answer(2, true, 10, 'R1.2'),
        answer(3, true, 10, 'R1.3'),
      ],
    });
    const scores = (await svc.getLiteracyTestScores(USER_ID))!;
    expect(scores.nipun_grade_2.status).toBe('insufficient_data');
    expect(scores.nipun_grade_2.attempts_available).toBe(3);
    expect(scores.nipun_grade_2.latest).toBeUndefined();
  });

  it('pools levels 11 and 12 together for NIPUN grade 3', async () => {
    const { svc } = scoreService({
      answers: [
        answer(1, true, 11, 'R1.1'),
        answer(2, false, 12, 'R1.2'),
        answer(3, true, 11, 'R1.3'),
        answer(4, true, 12, 'R1.1'),
        answer(5, true, 10, 'R1.1'), // level 10 — grade 2, not grade 3
      ],
    });
    const scores = (await svc.getLiteracyTestScores(USER_ID))!;
    const g3 = scores.nipun_grade_3;
    expect(g3.status).toBe('ok');
    expect(g3.attempts_available).toBe(4);
    expect(g3.latest).toEqual({ at: day(4), score: 0.75, passed: true });
    expect(scores.nipun_grade_2.attempts_available).toBe(1);
  });

  it('recomputes NIPUN grade 3 history over each prefix, latest = final entry', async () => {
    const { svc } = scoreService({
      answers: [
        answer(1, true, 11, 'R1.1'),
        answer(2, false, 12, 'R1.2'),
        answer(3, true, 11, 'R1.3'),
        answer(4, true, 12, 'R1.1'),
        answer(5, false, 11, 'R1.2'),
        answer(6, false, 12, 'R1.3'),
      ],
    });
    const scores = (await svc.getLiteracyTestScores(USER_ID))!;
    const g3 = scores.nipun_grade_3;
    expect(g3.status).toBe('ok');
    // Prefix-recomputed snapshots (most recent 4 at each qualifying prefix,
    // same method as MPL-B): t,f,t,t → t/f,t,t,f → t,t,f,f.
    expect(g3.history).toEqual([
      { at: day(4), score: 0.75, passed: true },
      { at: day(5), score: 0.5, passed: false },
      { at: day(6), score: 0.5, passed: false },
    ]);
    expect(g3.latest).toBe(g3.history![g3.history!.length - 1]);
  });

  // A 20-row MPL-B pool that satisfies every filter: R1.x ×14 (≥5),
  // R2.x ×5 (≥5), R3.x ×1 (≥1), 6 distinct types (≥4).
  const mplHappyTypes = [
    ...rep('R1.1', 3),
    ...rep('R1.2', 2),
    ...rep('R2.1', 3),
    ...rep('R2.2', 2),
    'R3.1',
    ...rep('R1.3', 9),
  ];

  it('computes MPL-B over exactly 20 level-11/12 first attempts', async () => {
    const { svc } = scoreService({
      answers: answers(mplHappyTypes, {
        correct: (i) => i >= 5, // first 5 wrong → 15/20
        level: (i) => (i % 2 === 0 ? 11 : 12),
      }),
    });
    const scores = (await svc.getLiteracyTestScores(USER_ID))!;
    const mpl = scores.mpl_b;
    expect(mpl.status).toBe('ok');
    expect(mpl.attempts_available).toBe(20);
    expect(mpl.latest!.score).toBe(15 / 20);
    expect(mpl.latest!.passed).toBe(true);
    expect(mpl.latest!.at).toEqual(day(20));
    // Only the full-pool prefix qualifies; latest is the last history entry.
    expect(mpl.history).toHaveLength(1);
    expect(mpl.latest).toBe(mpl.history![mpl.history!.length - 1]);
  });

  it('passes MPL-B only on a score STRICTLY greater than 0.5', async () => {
    const { svc } = scoreService({
      answers: answers(mplHappyTypes, { correct: (i) => i < 10 }), // 10/20
    });
    const scores = (await svc.getLiteracyTestScores(USER_ID))!;
    expect(scores.mpl_b.status).toBe('ok');
    expect(scores.mpl_b.latest!.score).toBe(0.5);
    expect(scores.mpl_b.latest!.passed).toBe(false);
  });

  it('reports MPL-B insufficient data below 20 pooled attempts', async () => {
    const { svc } = scoreService({
      answers: answers(mplHappyTypes.slice(0, 19)),
    });
    const scores = (await svc.getLiteracyTestScores(USER_ID))!;
    expect(scores.mpl_b.status).toBe('insufficient_data');
    expect(scores.mpl_b.attempts_available).toBe(19);
    expect(scores.mpl_b.history).toBeUndefined();
  });

  it('reports MPL-B insufficient data with 20 attempts but only 3 distinct types', async () => {
    const { svc } = scoreService({
      answers: answers([
        ...rep('R1.1', 7),
        ...rep('R1.2', 7),
        ...rep('R1.3', 6),
      ]),
    });
    const scores = (await svc.getLiteracyTestScores(USER_ID))!;
    expect(scores.mpl_b.status).toBe('insufficient_data');
    expect(scores.mpl_b.attempts_available).toBe(20);
  });

  it('reports MPL-B insufficient data when a batch quota is unmeetable (4 R1.x)', async () => {
    // 4 distinct types and 20 attempts, but only 4 R1.x rows exist — the
    // R1 batch needs 5 selected, so filter three can never be satisfied.
    const { svc } = scoreService({
      answers: answers([
        ...rep('R1.1', 4),
        ...rep('R2.1', 5),
        ...rep('R2.2', 4),
        ...rep('R3.1', 7),
      ]),
    });
    const scores = (await svc.getLiteracyTestScores(USER_ID))!;
    expect(scores.mpl_b.status).toBe('insufficient_data');
    expect(scores.mpl_b.attempts_available).toBe(20);
  });

  it('excludes level-13 answers from every pool', async () => {
    const { svc } = scoreService({
      answers: [
        ...answers(mplHappyTypes, { level: () => 13 }),
        answer(21, true, 11, 'R1.1'),
        answer(22, true, 11, 'R1.2'),
        answer(23, true, 12, 'R1.3'),
      ],
    });
    const scores = (await svc.getLiteracyTestScores(USER_ID))!;
    // Only the three level-11/12 rows count anywhere.
    expect(scores.mpl_b.status).toBe('insufficient_data');
    expect(scores.mpl_b.attempts_available).toBe(3);
    expect(scores.nipun_grade_3.status).toBe('insufficient_data');
    expect(scores.nipun_grade_3.attempts_available).toBe(3);
    expect(scores.nipun_grade_2.attempts_available).toBe(0);
  });
});

describe('UserService.findInteractionsPage', () => {
  const to = new Date('2026-08-31T00:00:00Z');
  const from = new Date('2026-08-01T00:00:00Z');

  function svcWith(dsQuery: jest.Mock) {
    const cache = makeCache();
    cache.get.mockResolvedValue(null);
    return makeService(makeRepo(), dsQuery, cache, makeScore());
  }

  it('keyset page: ordering, bounds, cursor and limit params', async () => {
    const rows = [{ lesson_state_id: 'a' }];
    const dsQuery = jest.fn().mockResolvedValue(rows);
    const svc = svcWith(dsQuery);
    const cursor = { created_at: new Date('2026-08-15T00:00:00Z'), id: 'c1' };
    await expect(
      svc.findInteractionsPage({ from, to, cursor, limit: 5000 }),
    ).resolves.toEqual([expect.objectContaining({ lesson_state_id: 'a' })]);
    const [sql, params] = dsQuery.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('ORDER BY l.created_at, l.id');
    expect(sql).toContain('l.created_at <= $1');
    expect(sql).toContain('(l.created_at, l.id) > ($3, $4::uuid)');
    expect(sql).toContain('LIMIT $5');
    expect(params).toEqual([to, from, cursor.created_at, 'c1', 5000]);
  });

  // Privacy: ids only leave the service; the names are read solely to
  // censor the transcripts (same pass as users/:id/media) and then dropped.
  it('anonymises: drops names, censors transcripts, never selects a phone', async () => {
    const dsQuery = jest.fn().mockResolvedValue([
      {
        lesson_state_id: 'a',
        student_id: 'u-s',
        referred_by_id: 'u-t',
        geo_entity_type: 'school',
        geo_entity_name: 'PS Kupwara',
        student_name: 'Rani Devi',
        referred_by_name: 'Asha Kumari',
        sarvam_transcript: 'Rani ne padha, Asha madam ke saath',
        azure_transcript: 'mera number 98765 43210',
        reverie_transcript: null,
        bodhan_transcript: null,
      },
    ]);
    const svc = svcWith(dsQuery);
    const [row] = await svc.findInteractionsPage({
      from: null,
      to,
      cursor: null,
      limit: 1,
    });
    expect(row).not.toHaveProperty('student_name');
    expect(row).not.toHaveProperty('referred_by_name');
    expect(row).not.toHaveProperty('phone');
    expect(row.student_id).toBe('u-s');
    expect(row.referred_by_id).toBe('u-t');
    expect(row.geo_entity_name).toBe('PS Kupwara');
    expect(row.sarvam_transcript).toBe(
      '[removed] ne padha, [removed] madam ke saath',
    );
    expect(row.azure_transcript).toBe('mera number [removed]');
    expect(row.reverie_transcript).toBeNull();
    const sql = (dsQuery.mock.calls[0] as [string])[0];
    expect(sql).not.toContain('external_id');
    expect(sql).toContain('l.user_id AS student_id');
    expect(sql).toContain('u.referrer_user_id AS referred_by_id');
    expect(sql).toContain('LEFT JOIN geo_entity g ON g.id = r.geo_entity_id');
  });

  it('first page (no cursor, no from) passes nulls', async () => {
    const dsQuery = jest.fn().mockResolvedValue([]);
    const svc = svcWith(dsQuery);
    await svc.findInteractionsPage({ from: null, to, cursor: null, limit: 10 });
    expect((dsQuery.mock.calls[0] as unknown[])[1]).toEqual([
      to,
      null,
      null,
      null,
      10,
    ]);
  });

  it('re-derives visibility + pivots transcripts + IST timestamps in SQL', async () => {
    const dsQuery = jest.fn().mockResolvedValue([]);
    const svc = svcWith(dsQuery);
    await svc.findInteractionsPage({ from: null, to, cursor: null, limit: 1 });
    const sql = (dsQuery.mock.calls[0] as [string])[0];
    expect(sql).toContain('m.rolled_back = false'); // convention: inline reads re-derive
    expect(sql).toContain("FILTER (WHERE m.source = 'sarvam')");
    expect(sql).toContain("FILTER (WHERE m.source = 'azure')");
    expect(sql).toContain("FILTER (WHERE m.source = 'reverie')");
    expect(sql).toContain("FILTER (WHERE m.source = 'bodhan')");
    expect(sql).toContain("AT TIME ZONE 'Asia/Kolkata'");
    expect(sql).toContain('r.id = u.referrer_user_id');
    expect(sql).toContain("l.snapshot->'context'->>'stateTransitionId'");
    // Real container-parsed voice-note length, straight off the audio row.
    expect(sql).toContain(
      'LEFT JOIN media_metadata um ON um.id = l.user_message_id',
    );
    expect(sql).toContain(
      "(um.media_details->>'duration_ms')::int AS audio_duration_ms",
    );
  });
});

// ─── Parent onboarding (2026-09) ─────────────────────────────────────────────

describe('UserService.isOnboarded', () => {
  const base = {
    id: 'u1',
    external_id: '919999990001',
    referrer_user_id: null,
    name: null,
    password_hash: null,
    role: null,
    birth_year: null,
    birth_month: null,
    recording_permissions_obtained_at: null,
    created_at: new Date('2026-09-20T00:00:00Z'),
  };
  const svc = () =>
    makeService(makeRepo(), jest.fn(), makeCache(), makeScore());

  beforeEach(() => {
    process.env.ONBOARDING_CUTOFF = '2026-09-15T00:00:00Z';
  });
  afterEach(() => {
    delete process.env.ONBOARDING_CUTOFF;
  });

  it('false for a fresh post-cutoff student with nothing recorded', () => {
    expect(svc().isOnboarded(base)).toBe(false);
  });

  it('true for a non-student role (admin/dev accounts never onboard)', () => {
    expect(svc().isOnboarded({ ...base, role: 'admin' })).toBe(true);
    expect(svc().isOnboarded({ ...base, role: 'dev' })).toBe(true);
    // A field device never sees the onboarding questions.
    expect(svc().isOnboarded({ ...base, role: 'field_device' })).toBe(true);
    expect(svc().isOnboarded({ ...base, role: 'student' })).toBe(false);
  });

  it('true for a user created before ONBOARDING_CUTOFF (grandfathered) — also when created_at is a cached ISO string', () => {
    expect(
      svc().isOnboarded({ ...base, created_at: new Date('2026-09-01') }),
    ).toBe(true);
    expect(
      svc().isOnboarded({
        ...base,
        created_at: '2026-09-01T00:00:00.000Z' as unknown as Date,
      }),
    ).toBe(true);
    expect(
      svc().isOnboarded({
        ...base,
        created_at: '2026-09-15T00:00:00.000Z' as unknown as Date,
      }),
    ).toBe(false);
  });

  it('true once birth_year AND recording permission are both recorded', () => {
    expect(svc().isOnboarded({ ...base, birth_year: 2018 })).toBe(false);
    expect(
      svc().isOnboarded({
        ...base,
        recording_permissions_obtained_at: new Date(),
      }),
    ).toBe(false);
    expect(
      svc().isOnboarded({
        ...base,
        birth_year: 2018,
        recording_permissions_obtained_at: new Date(),
      }),
    ).toBe(true);
  });

  it('throws when ONBOARDING_CUTOFF is unset or unparseable', () => {
    delete process.env.ONBOARDING_CUTOFF;
    expect(() => svc().isOnboarded(base)).toThrow(/ONBOARDING_CUTOFF/);
    process.env.ONBOARDING_CUTOFF = 'yesterday';
    expect(() => svc().isOnboarded(base)).toThrow(/ONBOARDING_CUTOFF/);
  });
});

describe('UserService.update — onboarding columns and transaction manager', () => {
  it('writes birth_year / birth_month / recording_permissions_obtained_at and null clears them', async () => {
    const repo = makeRepo();
    const existing = { id: 'u1', external_id: '919999990001' };
    repo.findOneBy.mockResolvedValue(existing);
    repo.save.mockImplementation(async (u) => u);
    const svc = makeService(repo, jest.fn(), makeCache(), makeScore());

    const at = new Date('2026-09-21T10:00:00Z');
    const out = await svc.update({
      id: 'u1',
      new_birth_year: 2018,
      new_birth_month: 7,
      new_recording_permissions_obtained_at: at,
    });
    expect(out).toEqual({
      ...existing,
      birth_year: 2018,
      birth_month: 7,
      recording_permissions_obtained_at: at,
    });

    const cleared = await svc.update({
      id: 'u1',
      new_birth_year: null,
      new_birth_month: null,
      new_recording_permissions_obtained_at: null,
    });
    expect(cleared).toEqual({
      ...existing,
      birth_year: null,
      birth_month: null,
      recording_permissions_obtained_at: null,
    });
  });

  it('with a manager: reads/writes through the manager repository and only evicts the cache (never sets)', async () => {
    const repo = makeRepo(); // the injected repo must NOT be touched
    const cache = makeCache();
    const svc = makeService(repo, jest.fn(), cache, makeScore());

    const existing = { id: 'u1', external_id: '919999990001', name: null };
    const txnRepo = {
      findOneBy: jest.fn().mockResolvedValue(existing),
      save: jest.fn(async (u: unknown) => u),
    };
    const manager = {
      getRepository: jest.fn().mockReturnValue(txnRepo),
      query: jest.fn().mockResolvedValue([]),
    };

    const out = await svc.update(
      { id: 'u1', new_name: 'राम', new_birth_year: 2018 },
      manager as any,
    );

    expect(manager.getRepository).toHaveBeenCalled();
    expect(txnRepo.findOneBy).toHaveBeenCalledWith({ id: 'u1' });
    expect(txnRepo.save).toHaveBeenCalledWith({
      ...existing,
      name: 'राम',
      birth_year: 2018,
    });
    expect(repo.findOneBy).not.toHaveBeenCalled();
    expect(repo.save).not.toHaveBeenCalled();
    expect(out).toEqual({ ...existing, name: 'राम', birth_year: 2018 });

    expect(cache.del).toHaveBeenCalledWith([
      'user:id:u1',
      'user:ext:919999990001',
    ]);
    expect(cache.set).not.toHaveBeenCalled();
  });

  it('with a manager: the referral cycle check runs through manager.query', async () => {
    const cache = makeCache();
    const svc = makeService(makeRepo(), jest.fn(), cache, makeScore());
    const existing = { id: 'u1', external_id: '919999990001' };
    const txnRepo = {
      findOneBy: jest.fn().mockResolvedValue(existing),
      save: jest.fn(async (u: unknown) => u),
    };
    const manager = {
      getRepository: jest.fn().mockReturnValue(txnRepo),
      query: jest.fn().mockResolvedValue([{ 1: 1 }]), // cycle!
    };
    await expect(
      svc.update({ id: 'u1', new_referrer_user_id: 'ref-1' }, manager as any),
    ).rejects.toThrow(/referral cycle/);
    expect(manager.query).toHaveBeenCalledWith(
      expect.stringContaining('WITH RECURSIVE chain'),
      ['ref-1', 'u1'],
    );
  });
});

describe('UserService.invalidateCache', () => {
  it('evicts both keys', async () => {
    const cache = makeCache();
    const svc = makeService(makeRepo(), jest.fn(), cache, makeScore());
    await svc.invalidateCache({ id: 'u1', external_id: '919999990001' });
    expect(cache.del).toHaveBeenCalledWith([
      'user:id:u1',
      'user:ext:919999990001',
    ]);
  });
});

// ─── Staff accounts (education officials) ────────────────────────────────────

describe('UserService.createStaff', () => {
  it('409s when the phone exists in any role', async () => {
    const repo = makeRepo();
    repo.findOneBy.mockResolvedValue({ id: 'x', role: 'student' });
    const svc = makeService(repo, jest.fn(), makeCache(), makeScore());
    await expect(
      svc.createStaff({
        name: 'Asha',
        external_id: '919876543210',
        geo_entity_id: 'g1',
        role_title: 'Teacher',
      }),
    ).rejects.toThrow(/already exists/);
    expect(repo.save).not.toHaveBeenCalled();
  });

  it('creates an education_official with avatar_seed = its own id, seeds scores and caches', async () => {
    const repo = makeRepo();
    const cache = makeCache();
    const score = makeScore();
    repo.findOneBy.mockResolvedValue(null);
    repo.create.mockImplementation((u: unknown) => u);
    repo.save.mockImplementation(async (u: unknown) => u);
    const svc = makeService(repo, jest.fn(), cache, score);

    const out = await svc.createStaff({
      name: 'Asha',
      external_id: '919876543210',
      geo_entity_id: 'g1',
      role_title: 'Teacher',
      staff_notes: null,
    });
    expect(repo.create).toHaveBeenCalledWith({
      id: 'gen-uuid',
      external_id: '919876543210',
      name: 'Asha',
      role: 'education_official',
      geo_entity_id: 'g1',
      role_title: 'Teacher',
      staff_notes: null,
      avatar_seed: 'gen-uuid',
    });
    expect(out.avatar_seed).toBe('gen-uuid');
    expect(score.createSeedScores).toHaveBeenCalledWith('gen-uuid');
    expect(cache.set).toHaveBeenCalledWith(
      'user:id:gen-uuid',
      out,
      expect.any(Number),
    );
  });

  it('creates a field_device with no geo entity or role title when asked, seeded like any account', async () => {
    const repo = makeRepo();
    const score = makeScore();
    repo.findOneBy.mockResolvedValue(null);
    repo.create.mockImplementation((u: unknown) => u);
    repo.save.mockImplementation(async (u: unknown) => u);
    const svc = makeService(repo, jest.fn(), makeCache(), score);

    await svc.createStaff({
      role: 'field_device',
      name: 'Field device 3210',
      external_id: '919876543210',
      geo_entity_id: null,
      role_title: null,
    });
    expect(repo.create).toHaveBeenCalledWith({
      id: 'gen-uuid',
      external_id: '919876543210',
      name: 'Field device 3210',
      role: 'field_device',
      geo_entity_id: null,
      role_title: null,
      staff_notes: null,
      avatar_seed: 'gen-uuid',
    });
    expect(score.createSeedScores).toHaveBeenCalledWith('gen-uuid');
  });
});

describe('UserService.lookupStaff / getStaff', () => {
  it('lookupStaff searches staff roles only, soft-deleted included, by name or phone digits', async () => {
    const ds = jest.fn().mockResolvedValue([{ id: 'u1' }]);
    const svc = makeService(makeRepo(), ds, makeCache(), makeScore());
    const out = await svc.lookupStaff(' Asha 98765 ');
    expect(out).toEqual([{ id: 'u1' }]);
    const [sql, params] = ds.mock.calls[0];
    expect(sql).toMatch(/u\.role = ANY\(\$1::text\[\]\)/);
    expect(sql).not.toMatch(/deleted_at IS NULL/);
    expect(sql).toMatch(/LEFT JOIN geo_entity g/);
    expect(params).toEqual([
      ['education_official', 'staff'],
      'Asha 98765',
      '98765',
      20,
    ]);
  });

  it('lookupStaff searches the given roles, NULL role included, when `roles` is passed', async () => {
    const ds = jest.fn().mockResolvedValue([]);
    const svc = makeService(makeRepo(), ds, makeCache(), makeScore());
    await svc.lookupStaff('98765', 20, ['student', 'dev']);
    const [sql, params] = ds.mock.calls[0];
    expect(sql).toMatch(
      /\(u\.role = ANY\(\$1::text\[\]\) OR u\.role IS NULL\)/,
    );
    expect(params[0]).toEqual(['student', 'dev']);
  });

  it('lookupStaff returns [] for a blank query without a query', async () => {
    const ds = jest.fn();
    const svc = makeService(makeRepo(), ds, makeCache(), makeScore());
    expect(await svc.lookupStaff('  ')).toEqual([]);
    expect(ds).not.toHaveBeenCalled();
  });

  it('getStaff: null for a non-uuid, else the staff row (any deleted_at)', async () => {
    const ds = jest
      .fn()
      .mockResolvedValue([{ id: 'u1', deleted_at: new Date() }]);
    const svc = makeService(makeRepo(), ds, makeCache(), makeScore());
    expect(await svc.getStaff('nope')).toBeNull();
    expect(ds).not.toHaveBeenCalled();
    const row = await svc.getStaff('11111111-1111-4111-8111-111111111111');
    expect(row?.deleted_at).toBeInstanceOf(Date);
    expect(ds.mock.calls[0][1]).toEqual([
      '11111111-1111-4111-8111-111111111111',
      ['education_official', 'staff', 'field_device'],
    ]);
  });
});

describe('UserService.update — staff fields', () => {
  function setup() {
    const repo = makeRepo();
    const existing: Record<string, unknown> = {
      id: 'u1',
      external_id: '919999990001',
      role: 'education_official',
      deleted_at: null,
    };
    repo.findOneBy.mockResolvedValue(existing);
    repo.save.mockImplementation(async (u: unknown) => u);
    return {
      repo,
      svc: makeService(repo, jest.fn(), makeCache(), makeScore()),
    };
  }

  it('deactivate sets deleted_at, reactivate clears it', async () => {
    const { svc } = setup();
    const before = Date.now();
    const off = await svc.update({ id: 'u1', deactivate: true });
    expect((off!.deleted_at as Date).getTime()).toBeGreaterThanOrEqual(before);
    const on = await svc.update({ id: 'u1', reactivate: true });
    expect(on!.deleted_at).toBeNull();
    await expect(
      svc.update({ id: 'u1', deactivate: true, reactivate: true }),
    ).rejects.toThrow(/at most one of deactivate or reactivate/);
  });

  it('writes geo/title/notes/role/password_hash and validates them', async () => {
    const { svc } = setup();
    const out = await svc.update({
      id: 'u1',
      new_geo_entity_id: '11111111-1111-4111-8111-111111111111',
      new_role_title: 'BEO',
      new_staff_notes: null,
      new_role: 'staff',
      new_password_hash: 'h',
    });
    expect(out).toEqual(
      expect.objectContaining({
        geo_entity_id: '11111111-1111-4111-8111-111111111111',
        role_title: 'BEO',
        staff_notes: null,
        role: 'staff',
        password_hash: 'h',
      }),
    );
    await expect(
      svc.update({ id: 'u1', new_role: 'king' as never }),
    ).rejects.toThrow(/new_role must be one of/);
    await expect(
      svc.update({ id: 'u1', new_geo_entity_id: 'x' }),
    ).rejects.toThrow(/uuid or null/);
  });
});

describe('UserService.find — soft delete is NOT applied', () => {
  it('returns a deactivated account (the inbound processor must still resolve it)', async () => {
    const repo = makeRepo();
    const cache = makeCache();
    cache.get.mockResolvedValue(null);
    const user = {
      id: 'u1',
      external_id: '919999990001',
      deleted_at: new Date(),
    };
    repo.findOneBy.mockResolvedValue(user);
    const svc = makeService(repo, jest.fn(), cache, makeScore());
    expect(await svc.find({ id: 'u1' })).toEqual(user);
    expect(repo.findOneBy).toHaveBeenCalledWith({ id: 'u1' });
  });
});

describe('UserService.getPublicProfileRow', () => {
  it('reads active staff-role accounts only, null for a non-uuid', async () => {
    const ds = jest.fn().mockResolvedValue([{ id: 'u1' }]);
    const svc = makeService(makeRepo(), ds, makeCache(), makeScore());
    expect(await svc.getPublicProfileRow('nope')).toBeNull();
    expect(ds).not.toHaveBeenCalled();
    expect(
      await svc.getPublicProfileRow('11111111-1111-4111-8111-111111111111'),
    ).toEqual({ id: 'u1' });
    const [sql, params] = ds.mock.calls[0];
    expect(sql).toMatch(/u\.deleted_at IS NULL/);
    expect(sql).toMatch(/u\.role = ANY\(\$2::text\[\]\)/);
    expect(sql).not.toMatch(/staff_notes|password_hash/);
    expect(params).toEqual([
      '11111111-1111-4111-8111-111111111111',
      ['education_official', 'staff'],
    ]);
  });

  it('update() writes spotlight_message and avatar_seed and validates the seed', async () => {
    const repo = makeRepo();
    const existing: Record<string, unknown> = {
      id: 'u1',
      external_id: '919999990001',
    };
    repo.findOneBy.mockResolvedValue(existing);
    repo.save.mockImplementation(async (u: unknown) => u);
    const svc = makeService(repo, jest.fn(), makeCache(), makeScore());
    const out = await svc.update({
      id: 'u1',
      new_spotlight_message: 'hi',
      new_avatar_seed: 'abc-1',
    });
    expect(out).toEqual(
      expect.objectContaining({
        spotlight_message: 'hi',
        avatar_seed: 'abc-1',
      }),
    );
    await expect(
      svc.update({ id: 'u1', new_avatar_seed: 'no spaces' }),
    ).rejects.toThrow(/new_avatar_seed/);
  });
});

describe('UserService.listStaff', () => {
  it('searches name / role title / geo name / code prefix / phone digits, escapes LIKE metacharacters, and splits off the total', async () => {
    const query = jest
      .fn()
      .mockResolvedValue([{ id: 'u1', name: 'A', students: 3, total: 41 }]);
    const svc = new UserService(
      {} as never,
      { query } as never,
      { get: jest.fn(), set: jest.fn(), del: jest.fn() } as never,
      {} as never,
      {} as never,
    );
    const out = await svc.listStaff(' 50%_x ', 100, 100);
    expect(out).toEqual({
      total: 41,
      rows: [{ id: 'u1', name: 'A', students: 3 }],
    });
    const [sql, params] = query.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('users:staff-list');
    expect(sql).toMatch(/g\.code LIKE \$2/);
    expect(sql).toMatch(/u\.role_title ILIKE/);
    expect(sql).toMatch(/g\.name ILIKE/);
    expect(params).toEqual([
      ['education_official', 'staff', 'field_device'],
      '50\\%\\_x',
      '50',
      100,
      100,
    ]);
    query.mockResolvedValueOnce([]);
    await expect(svc.listStaff('', 0, 100)).resolves.toEqual({
      total: 0,
      rows: [],
    });
  });
});
