process.env.LOG_PII_HMAC_KEY =
  '0000000000000000000000000000000000000000000000000000000000000000';
process.env.DASHBOARD_PUBLIC_URL = 'https://dashboard.lifteracy.ai';

jest.mock('bcrypt', () => ({
  compare: jest.fn(),
  hash: jest.fn(),
}));

// uuid is ESM-only — transitively imported via UserService.
jest.mock('uuid', () => ({
  v4: jest.fn(() => 'gen-uuid'),
  validate: (s: unknown): boolean =>
    typeof s === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s),
}));

import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Logger,
  NotFoundException,
  UnauthorizedException,
  UnprocessableEntityException,
} from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import type { Repository } from 'typeorm';
import { UserController, statesOfStid } from './user.controller';
import { INTERACTIONS_BATCH_SIZE } from './interactions-csv';
import type { UserEntity } from './user.entity';
import type { MediaMetaDataEntity } from '../media-meta-data/media-meta-data.entity';
import type { ScoreEntity } from '../literacy/score/score.entity';
import type { LiteracyLessonStateEntity } from '../literacy/literacy-lesson/literacy-lesson-state.entity';
import type { UserActivityService } from './user-activity.service';
import type { UserService } from './user.service';
import type { GeoEntityService } from '../geo-entities/geo-entity.service';
import type { PiiAccessService } from './pii-access.service';
import type { TractionService } from './traction.service';
import type { InteractionStreamService } from './interaction-stream.service';
import { STAFF, type ViewerContext } from '../auth/viewer';

type SimpleRepo = {
  findOneBy: jest.Mock;
  find: jest.Mock;
  save: jest.Mock;
  remove: jest.Mock;
  createQueryBuilder: jest.Mock;
  manager: { query: jest.Mock };
};

function makeQB(
  rows: unknown[] | ((args: unknown) => unknown[]),
): Record<string, jest.Mock> {
  const qb: Record<string, jest.Mock> = {
    select: jest.fn(),
    addSelect: jest.fn(),
    where: jest.fn(),
    andWhere: jest.fn(),
    whereInIds: jest.fn(),
    groupBy: jest.fn(),
    orderBy: jest.fn(),
    offset: jest.fn(),
    limit: jest.fn(),
    getRawMany: jest
      .fn()
      .mockImplementation(async () =>
        typeof rows === 'function' ? rows(undefined) : rows,
      ),
    getMany: jest
      .fn()
      .mockImplementation(async () =>
        typeof rows === 'function' ? rows(undefined) : rows,
      ),
  };
  for (const k of Object.keys(qb)) {
    if (!['getRawMany', 'getMany'].includes(k)) qb[k].mockReturnValue(qb);
  }
  return qb;
}

function makeRepo(opts: Partial<SimpleRepo> = {}): SimpleRepo {
  return {
    findOneBy: opts.findOneBy ?? jest.fn(),
    find: opts.find ?? jest.fn(),
    save: opts.save ?? jest.fn(),
    remove: opts.remove ?? jest.fn(),
    createQueryBuilder: opts.createQueryBuilder ?? jest.fn(),
    manager: opts.manager ?? { query: jest.fn() },
  };
}

function makeController(opts: {
  userRepo?: SimpleRepo;
  mediaRepo?: SimpleRepo;
  scoreRepo?: SimpleRepo;
  lessonStateRepo?: SimpleRepo;
  activitySvc?: Partial<UserActivityService>;
  userSvc?: Partial<UserService>;
  geoSvc?: Partial<GeoEntityService>;
  // Default: the viewer may see everything (the staff /user/[id] page); the
  // PII tests override it.
  piiAccess?: Partial<PiiAccessService>;
  tractionSvc?: Partial<TractionService>;
  streamSvc?: Partial<InteractionStreamService>;
}): UserController {
  return new UserController(
    (opts.userRepo ?? makeRepo()) as unknown as Repository<UserEntity>,
    (opts.mediaRepo ??
      makeRepo()) as unknown as Repository<MediaMetaDataEntity>,
    (opts.scoreRepo ?? makeRepo()) as unknown as Repository<ScoreEntity>,
    (opts.lessonStateRepo ??
      makeRepo()) as unknown as Repository<LiteracyLessonStateEntity>,
    (opts.activitySvc ?? {}) as UserActivityService,
    (opts.userSvc ?? {
      delete: jest.fn(),
      isOnboarded: () => true,
    }) as unknown as UserService,
    (opts.geoSvc ?? {}) as GeoEntityService,
    (opts.piiAccess ?? {
      canSee: jest.fn().mockResolvedValue(true),
      visibleTo: jest.fn(
        async (_v: ViewerContext, ids: string[]) => new Set(ids),
      ),
    }) as unknown as PiiAccessService,
    (opts.tractionSvc ?? {}) as TractionService,
    (opts.streamSvc ?? {}) as InteractionStreamService,
  );
}

// mediaRepo.manager for users/:id/media: dispatches on the SQL tag — the
// interaction rows, the tapped options and the user's onboarding rows.
function mediaManager(
  rows: unknown[],
  extra: { taps?: unknown[]; onboarding?: unknown[] } = {},
): { query: jest.Mock } {
  return {
    query: jest.fn(async (sql: string) => {
      if (sql.includes('user-media:rows')) return rows;
      if (sql.includes('user-media:taps')) return extra.taps ?? [];
      if (sql.includes('user-media:onboarding')) return extra.onboarding ?? [];
      throw new Error(`unexpected SQL ${sql.slice(0, 40)}`);
    }),
  };
}

// A UserService.update mock that applies the options to `user` the way the
// real service does (enough for the controller's response mapping).
function updateMock(user: Record<string, unknown>) {
  return jest.fn(async (options: Record<string, unknown>) => {
    if (options.new_external_id !== undefined)
      user.external_id = options.new_external_id;
    if (options.new_name !== undefined) user.name = options.new_name;
    if (options.new_role !== undefined) user.role = options.new_role;
    if (options.new_password_hash !== undefined)
      user.password_hash = options.new_password_hash;
    return user;
  });
}

describe('UserController.activityTime', () => {
  it('delegates to UserActivityService.getActivityTime', async () => {
    const getActivityTime = jest.fn().mockResolvedValue({ results: [] });
    const ctrl = makeController({ activitySvc: { getActivityTime } });
    const body = { users: ['u1'], windows: [] } as never;

    await ctrl.activityTime(body);
    expect(getActivityTime).toHaveBeenCalledWith(body);
  });
});

describe('UserController.dashboard', () => {
  it('returns [] when no active users are found', async () => {
    const mediaRepo = makeRepo({
      createQueryBuilder: jest.fn().mockReturnValue(makeQB([])),
    });
    const ctrl = makeController({ mediaRepo });
    await expect(ctrl.dashboard()).resolves.toEqual([]);
  });

  it('clamps a negative offset to 0', async () => {
    const qb = makeQB([]);
    const mediaRepo = makeRepo({
      createQueryBuilder: jest.fn().mockReturnValue(qb),
    });
    const ctrl = makeController({ mediaRepo });
    await ctrl.dashboard('-50');
    expect(qb.offset).toHaveBeenCalledWith(0);
  });

  it('clamps a non-numeric offset to 0', async () => {
    const qb = makeQB([]);
    const mediaRepo = makeRepo({
      createQueryBuilder: jest.fn().mockReturnValue(qb),
    });
    const ctrl = makeController({ mediaRepo });
    await ctrl.dashboard('abc');
    expect(qb.offset).toHaveBeenCalledWith(0);
  });

  it('returns the merged dashboard row shape (users + referrers + activity)', async () => {
    const activeUsers = [
      { user_id: 'u1', last_active: new Date('2026-04-27T10:00:00Z') },
    ];
    const users = [
      {
        id: 'u1',
        name: 'Alice',
        external_id: '919999990001',
        referrer_user_id: 'ref-1',
      },
    ];
    const referrers = [
      { id: 'ref-1', name: 'Ref', external_id: '917777770003' },
    ];
    // 3 separate createQueryBuilder calls: active users (raw), users (typed), referrers (typed)
    const mediaQB = makeQB(activeUsers);
    const userQB1 = makeQB(users);
    const userQB2 = makeQB(referrers);
    const mediaRepo = makeRepo({
      createQueryBuilder: jest.fn().mockReturnValue(mediaQB),
    });
    const userRepo = makeRepo({
      createQueryBuilder: jest
        .fn()
        .mockReturnValueOnce(userQB1)
        .mockReturnValueOnce(userQB2),
    });
    const getActivityTime = jest.fn().mockResolvedValue({
      results: [
        {
          user_id: 'u1',
          external_id: '919999990001',
          windows: Array(7)
            .fill(null)
            .map((_, i) => ({ start: '', end: '', active_ms: i * 1000 })),
        },
      ],
    });
    const ctrl = makeController({
      userRepo,
      mediaRepo,
      activitySvc: { getActivityTime },
    });

    const out = await ctrl.dashboard();
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      id: 'u1',
      name: 'Alice',
      external_id: '919999990001',
      referrer: { name: 'Ref', external_id: '917777770003' },
    });
    expect(out[0].activity).toHaveLength(7);
    expect(out[0].activity[2].active_ms).toBe(2000);
  });

  it('falls back to null referrer when the referrer fetch would be empty (no referrer ids)', async () => {
    const activeUsers = [{ user_id: 'u1', last_active: new Date() }];
    const users = [
      {
        id: 'u1',
        name: null,
        external_id: '919999990001',
        referrer_user_id: null,
      },
    ];
    const mediaQB = makeQB(activeUsers);
    const userQB1 = makeQB(users);
    const userRepo = makeRepo({
      createQueryBuilder: jest.fn().mockReturnValue(userQB1),
    });
    const mediaRepo = makeRepo({
      createQueryBuilder: jest.fn().mockReturnValue(mediaQB),
    });
    const getActivityTime = jest.fn().mockResolvedValue({
      results: [],
    });

    const ctrl = makeController({
      userRepo,
      mediaRepo,
      activitySvc: { getActivityTime },
    });
    const out = await ctrl.dashboard();
    expect(out[0].referrer).toBeNull();
    expect(out[0].name).toBeNull();
    // No activity result for this user → active_ms defaults to 0
    expect(out[0].activity.every((a) => a.active_ms === 0)).toBe(true);
  });
});

describe('UserController.userMetrics', () => {
  it('throws NotFoundException when the user does not exist', async () => {
    const userRepo = makeRepo({ findOneBy: jest.fn().mockResolvedValue(null) });
    const ctrl = makeController({ userRepo });
    await expect(ctrl.userMetrics('u1')).rejects.toThrow(NotFoundException);
  });

  it('builds one IST-day window per day from signup through today and aggregates', async () => {
    // Signed up 3 IST-days ago → 4 windows (days 0..3 inclusive).
    const threeDaysAgo = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
    const userRepo = makeRepo({
      findOneBy: jest.fn().mockResolvedValue({
        id: 'u1',
        created_at: threeDaysAgo,
      }),
    });
    // Two days over the 5-min (300_000 ms) threshold, one just under, one idle.
    const getActivityTime = jest.fn().mockResolvedValue({
      results: [
        {
          user_id: 'u1',
          windows: [
            { active_ms: 600_000 },
            { active_ms: 300_000 }, // exactly 5 min → NOT counted (strict >)
            { active_ms: 400_000 },
            { active_ms: 0 },
          ],
        },
      ],
    });
    const ctrl = makeController({ userRepo, activitySvc: { getActivityTime } });

    const out = await ctrl.userMetrics('u1');

    // 4 windows requested for [signup .. today] inclusive.
    const [{ users, windows }] = getActivityTime.mock.calls[0];
    expect(users).toEqual(['u1']);
    expect(windows).toHaveLength(4);
    expect(out).toEqual({
      days_since_signup: 3,
      total_active_ms: 1_300_000,
      days_over_five_min: 2,
    });
  });

  it('defaults to zeroes when the user has no activity results', async () => {
    const userRepo = makeRepo({
      findOneBy: jest
        .fn()
        .mockResolvedValue({ id: 'u1', created_at: new Date() }),
    });
    const getActivityTime = jest.fn().mockResolvedValue({ results: [] });
    const ctrl = makeController({ userRepo, activitySvc: { getActivityTime } });

    const out = await ctrl.userMetrics('u1');
    expect(out).toEqual({
      days_since_signup: 0,
      total_active_ms: 0,
      days_over_five_min: 0,
    });
  });
});

describe('UserController.userMedia', () => {
  it('throws NotFoundException when the user does not exist', async () => {
    const userRepo = makeRepo({ findOneBy: jest.fn().mockResolvedValue(null) });
    const ctrl = makeController({ userRepo });
    await expect(ctrl.userMedia('u1')).rejects.toThrow(NotFoundException);
  });

  it('returns user info with empty media when the user has no whatsapp audio', async () => {
    const userRepo = makeRepo({
      findOneBy: jest.fn().mockResolvedValue({
        id: 'u1',
        name: 'Alice',
        external_id: '919999990001',
      }),
    });
    const mediaRepo = makeRepo({ manager: mediaManager([]) });
    const ctrl = makeController({ userRepo, mediaRepo });

    const out = await ctrl.userMedia('u1');
    expect(out).toEqual({
      user: { name: 'Alice', phone: '919999990001', pii: 'full' },
      media: [],
    });
  });

  it('happy path: merges transcripts + lessons + score changes; word-boundary answer logic', async () => {
    const user = { id: 'u1', name: 'A', external_id: '919999990001' };
    // Media ordered created_at DESC (controller-supplied via repo.find).
    const media = [
      {
        id: 'm3',
        created_at: new Date('2026-04-27T12:00:00Z'),
        s3_key: 's3-3',
      },
      { id: 'm2', created_at: new Date('2026-04-27T11:00:00Z'), s3_key: null },
      {
        id: 'm1',
        created_at: new Date('2026-04-27T10:00:00Z'),
        s3_key: 's3-1',
      },
    ];
    const transcripts = [
      {
        id: 't1',
        input_media_id: 'm1',
        text: 'hi',
        source: 'whisper',
        created_at: new Date(),
      },
      {
        id: 't-orphan',
        input_media_id: null, // skip path: continue
        text: 'orphan',
        source: 'whisper',
        created_at: new Date(),
      },
    ];
    const lessonStates = [
      {
        user_message_id: 'm1',
        word: 'mama',
        answer: 'ma',
        answer_correct: true,
        snapshot: { context: { stateTransitionId: 'lesson-A-B-C' } },
        level: 2,
      },
      // Two states with same user_message_id — second is the "start fresh" dup and should be ignored.
      {
        user_message_id: 'm2',
        word: 'mama',
        answer: 'ma',
        answer_correct: true,
        snapshot: {},
        level: 3,
      },
      {
        user_message_id: 'm2',
        word: 'mama2',
        answer: 'next',
        answer_correct: true,
        snapshot: {},
        level: 9, // dup row — must be ignored in favour of the first (level 3)
      },
      {
        user_message_id: 'm3',
        word: 'papa',
        answer: 'pa',
        answer_correct: false,
        snapshot: { context: { stateTransitionId: 'short' } }, // <3 parts → no transition split
        level: null, // pre-migration row → surfaces as null
      },
    ];
    const scoreRows = [
      {
        user_message_id: 'm1',
        grapheme: 'क',
        score: 2,
        prev_score: 0,
      },
      {
        user_message_id: 'm3',
        grapheme: 'क',
        score: 3,
        prev_score: 2,
      },
    ];

    const userRepo = makeRepo({ findOneBy: jest.fn().mockResolvedValue(user) });
    const mediaRepo = makeRepo({
      manager: mediaManager(media),
      createQueryBuilder: jest.fn().mockReturnValue(makeQB(transcripts)),
    });
    const lessonStateRepo = makeRepo({
      createQueryBuilder: jest.fn().mockReturnValue(makeQB(lessonStates)),
    });
    const scoreRepo = makeRepo({
      manager: { query: jest.fn().mockResolvedValue(scoreRows) },
    });

    const ctrl = makeController({
      userRepo,
      mediaRepo,
      scoreRepo,
      lessonStateRepo,
    });

    const out = await ctrl.userMedia('u1');

    expect(out.user).toEqual({
      name: 'A',
      phone: '919999990001',
      pii: 'full',
    });
    expect(out.media).toHaveLength(3);
    // m1 has audio + transcript + lesson + score; starting/final states from "lesson-A-B-C"
    const m1 = out.media.find((m) => m.id === 'm1')!;
    expect(m1.has_audio).toBe(true);
    // transitionId 'lesson-A-B-C' → parts = ['lesson','A','B','C'] → parts[1]=A, parts[2]=B
    expect(m1.starting_state).toBe('A');
    expect(m1.final_state).toBe('B');
    expect(m1.answer).toBe('mama'); // first row → uses lesson.word
    expect(m1.level).toBe(2);
    expect(m1.score_changes).toEqual([
      { grapheme: 'क', score: 2, prev_score: 0 },
    ]);
    // m2 keeps the FIRST lesson row only (word='mama', answer='ma', level=3)
    const m2 = out.media.find((m) => m.id === 'm2')!;
    expect(m2.word).toBe('mama');
    // m2 same word as m1 → uses prevAnswer ('ma')
    expect(m2.answer).toBe('ma');
    expect(m2.level).toBe(3); // first row's level, not the ignored dup's 9
    // m3 different word → uses lesson.word ('papa'); short transitionId → states null
    const m3 = out.media.find((m) => m.id === 'm3')!;
    expect(m3.word).toBe('papa');
    expect(m3.starting_state).toBeNull();
    expect(m3.answer).toBe('papa');
    expect(m3.level).toBeNull(); // pre-migration row surfaces as null
    // No passage read in this fixture → wpm null everywhere.
    expect(out.media.map((m) => m.wpm)).toEqual([null, null, null]);
  });

  it('wpm: words ÷ container-parsed duration for passage reads; null for single words and missing duration', async () => {
    const user = { id: 'u1', name: 'A', external_id: '919999990001' };
    const media = [
      // 4-word sentence read in 12s → 20 wpm.
      {
        id: 'm-passage',
        created_at: new Date('2026-04-27T12:00:00Z'),
        s3_key: 's3',
        media_details: { duration_ms: 12_000 },
      },
      // Sentence but no duration captured (old row) → null, never estimated.
      {
        id: 'm-no-duration',
        created_at: new Date('2026-04-27T11:00:00Z'),
        s3_key: 's3',
        media_details: {},
      },
      // Single word with duration → null (not a passage read).
      {
        id: 'm-word',
        created_at: new Date('2026-04-27T10:00:00Z'),
        s3_key: 's3',
        media_details: { duration_ms: 5_000 },
      },
    ];
    const lessonStates = [
      {
        user_message_id: 'm-passage',
        word: 'अब कमल इधर आ',
        answer: null,
        answer_correct: true,
        snapshot: {},
        level: 8,
      },
      {
        user_message_id: 'm-no-duration',
        word: 'अब कमल इधर आ',
        answer: null,
        answer_correct: true,
        snapshot: {},
        level: 8,
      },
      {
        user_message_id: 'm-word',
        word: 'कमल',
        answer: null,
        answer_correct: true,
        snapshot: {},
        level: 4,
      },
    ];
    const ctrl = makeController({
      userRepo: makeRepo({ findOneBy: jest.fn().mockResolvedValue(user) }),
      mediaRepo: makeRepo({
        manager: mediaManager(media),
        createQueryBuilder: jest.fn().mockReturnValue(makeQB([])),
      }),
      lessonStateRepo: makeRepo({
        createQueryBuilder: jest.fn().mockReturnValue(makeQB(lessonStates)),
      }),
      scoreRepo: makeRepo({
        manager: { query: jest.fn().mockResolvedValue([]) },
      }),
    });

    const out = await ctrl.userMedia('u1');
    const byId = new Map(out.media.map((m) => [m.id, m.wpm]));
    expect(byId.get('m-passage')).toBe(20);
    expect(byId.get('m-no-duration')).toBeNull();
    expect(byId.get('m-word')).toBeNull();
  });
});

describe('UserController.userScores', () => {
  it('maps rows: is_seed=true when user_message_id is null, coerces score to number', async () => {
    const rows = [
      {
        score: '1.5',
        created_at: new Date(),
        letter_id: 'l1',
        user_message_id: null,
        grapheme: 'क',
      },
      {
        score: 2,
        created_at: new Date(),
        letter_id: 'l1',
        user_message_id: 'mm-1',
        grapheme: 'क',
      },
    ];
    const scoreRepo = makeRepo({
      manager: { query: jest.fn().mockResolvedValue(rows) },
    });
    const ctrl = makeController({ scoreRepo });

    const out = await ctrl.userScores('u1');
    expect(out).toHaveLength(2);
    expect(out[0].is_seed).toBe(true);
    expect(out[0].score).toBe(1.5);
    expect(out[1].is_seed).toBe(false);
  });
});

describe('UserController.login', () => {
  it('throws BadRequestException when phone is missing', async () => {
    const ctrl = makeController({});
    await expect(
      ctrl.login({ phone: '', password: 'pw' } as never),
    ).rejects.toThrow(BadRequestException);
  });

  it('throws BadRequestException when password is missing', async () => {
    const ctrl = makeController({});
    await expect(
      ctrl.login({ phone: '919999990001', password: '' } as never),
    ).rejects.toThrow(BadRequestException);
  });

  it('throws Unauthorized when the user is not found', async () => {
    const userRepo = makeRepo({ findOneBy: jest.fn().mockResolvedValue(null) });
    const ctrl = makeController({ userRepo });
    await expect(
      ctrl.login({ phone: '919999990001', password: 'pw' }),
    ).rejects.toThrow(UnauthorizedException);
  });

  it('throws Unauthorized when the user has no password_hash', async () => {
    const userRepo = makeRepo({
      findOneBy: jest.fn().mockResolvedValue({
        id: 'u1',
        external_id: '919999990001',
        role: 'dev',
        password_hash: null,
      }),
    });
    const ctrl = makeController({ userRepo });
    await expect(
      ctrl.login({ phone: '919999990001', password: 'pw' }),
    ).rejects.toThrow(UnauthorizedException);
  });

  it('throws Unauthorized when the user has no role', async () => {
    const userRepo = makeRepo({
      findOneBy: jest.fn().mockResolvedValue({
        id: 'u1',
        external_id: '919999990001',
        role: null,
        password_hash: 'h',
      }),
    });
    const ctrl = makeController({ userRepo });
    await expect(
      ctrl.login({ phone: '919999990001', password: 'pw' }),
    ).rejects.toThrow(UnauthorizedException);
  });

  it('throws Unauthorized when bcrypt.compare returns false', async () => {
    (bcrypt.compare as jest.Mock).mockResolvedValueOnce(false);
    const userRepo = makeRepo({
      findOneBy: jest.fn().mockResolvedValue({
        id: 'u1',
        external_id: '919999990001',
        role: 'dev',
        password_hash: 'h',
      }),
    });
    const ctrl = makeController({ userRepo });
    await expect(
      ctrl.login({ phone: '919999990001', password: 'pw' }),
    ).rejects.toThrow(UnauthorizedException);
  });

  it('returns id/external_id/role on success', async () => {
    (bcrypt.compare as jest.Mock).mockResolvedValueOnce(true);
    const user = {
      id: 'u1',
      external_id: '919999990001',
      role: 'dev',
      password_hash: 'h',
    };
    const userRepo = makeRepo({
      findOneBy: jest.fn().mockResolvedValue(user),
    });
    const ctrl = makeController({ userRepo });

    await expect(
      ctrl.login({ phone: '919999990001', password: 'pw' }),
    ).resolves.toEqual({
      id: 'u1',
      external_id: '919999990001',
      role: 'dev',
    });
  });
});

describe('UserController.patchUser', () => {
  it('throws BadRequest when no fields are provided', async () => {
    const ctrl = makeController({});
    await expect(ctrl.patchUser('u1', {} as never)).rejects.toThrow(
      BadRequestException,
    );
  });

  it('throws NotFoundException when the user does not exist', async () => {
    const userRepo = makeRepo({ findOneBy: jest.fn().mockResolvedValue(null) });
    const ctrl = makeController({ userRepo });
    await expect(ctrl.patchUser('u1', { name: 'Alice' })).rejects.toThrow(
      NotFoundException,
    );
  });

  it('applies each provided field through UserService.update (cache-evicting path) and bcrypt-hashes password', async () => {
    (bcrypt.hash as jest.Mock).mockResolvedValueOnce('hashed-pw');
    const user = {
      id: 'u1',
      external_id: 'old',
      name: 'Old',
      role: null,
      password_hash: null,
    };
    const userRepo = makeRepo({
      findOneBy: jest.fn().mockResolvedValue(user),
    });
    const update = updateMock(user);
    const ctrl = makeController({ userRepo, userSvc: { update } });

    const out = await ctrl.patchUser('u1', {
      phone: 'new-phone',
      name: 'Alice',
      password: 'pw',
      role: 'admin',
    });

    expect(bcrypt.hash).toHaveBeenCalledWith('pw', 10);
    expect(update).toHaveBeenCalledWith({
      id: 'u1',
      new_external_id: 'new-phone',
      new_name: 'Alice',
      new_password_hash: 'hashed-pw',
      new_role: 'admin',
    });
    // Never the direct repo write that skipped cache eviction.
    expect(userRepo.save).not.toHaveBeenCalled();
    expect(out).toEqual({
      id: 'u1',
      external_id: 'new-phone',
      name: 'Alice',
      role: 'admin',
    });
  });

  it('refuses role=dev on any target and any change to a dev target (403)', async () => {
    const student = { id: 'u1', external_id: 'x', name: 'S', role: 'student' };
    const dev = { id: 'd1', external_id: 'y', name: 'Dev', role: 'dev' };
    const findOneBy = jest
      .fn()
      .mockImplementation(({ id }: { id: string }) =>
        Promise.resolve(id === 'd1' ? dev : student),
      );
    const userRepo = makeRepo({ findOneBy });
    const update = updateMock(student);
    const ctrl = makeController({ userRepo, userSvc: { update } });

    await expect(
      ctrl.patchUser('u1', { role: 'dev' } as never),
    ).rejects.toThrow(ForbiddenException);
    for (const body of [
      { password: 'pw' },
      { phone: '919999990002' },
      { name: 'X' },
      { role: 'student' },
    ]) {
      await expect(ctrl.patchUser('d1', body as never)).rejects.toThrow(
        ForbiddenException,
      );
    }
    expect(update).not.toHaveBeenCalled();
  });

  it('refuses the staff fields on a dev/admin target (403) but still allows name/password/role there', async () => {
    const admin = { id: 'a1', external_id: 'x', name: 'Admin', role: 'admin' };
    const userRepo = makeRepo({
      findOneBy: jest.fn().mockResolvedValue(admin),
    });
    const update = updateMock(admin);
    const ctrl = makeController({ userRepo, userSvc: { update } });

    for (const body of [
      { new_role_title: 'BEO' },
      { new_staff_notes: 'x' },
      { new_geo_entity_id: '11111111-1111-4111-8111-111111111111' },
      { deactivate: true as const },
      { reactivate: true as const },
    ]) {
      await expect(ctrl.patchUser('a1', body as never)).rejects.toThrow(
        ForbiddenException,
      );
    }
    expect(update).not.toHaveBeenCalled();

    await ctrl.patchUser('a1', { name: 'Root' } as never);
    expect(update).toHaveBeenCalledWith({ id: 'a1', new_name: 'Root' });
  });

  it('applies staff fields on an education_official: validates the geo entity (422 otherwise) and maps deactivate/reactivate', async () => {
    const official = {
      id: 's1',
      external_id: '919999990001',
      name: 'Asha',
      role: 'education_official',
    };
    const userRepo = makeRepo({
      findOneBy: jest.fn().mockResolvedValue(official),
    });
    const update = updateMock(official);
    const geoId = '11111111-1111-4111-8111-111111111111';
    const getById = jest
      .fn()
      .mockResolvedValueOnce({ id: geoId, status: 'closed', deleted_at: null })
      .mockResolvedValue({
        id: geoId,
        status: 'operational',
        deleted_at: null,
      });
    const ctrl = makeController({
      userRepo,
      userSvc: { update },
      geoSvc: { getById },
    });

    await expect(
      ctrl.patchUser('s1', { new_geo_entity_id: geoId } as never),
    ).rejects.toThrow(UnprocessableEntityException);

    await ctrl.patchUser('s1', {
      new_geo_entity_id: geoId,
      new_role_title: '  BEO ',
      new_staff_notes: '',
      deactivate: true,
    } as never);
    expect(update).toHaveBeenLastCalledWith({
      id: 's1',
      new_geo_entity_id: geoId,
      new_role_title: 'BEO',
      new_staff_notes: null,
      deactivate: true,
    });

    await ctrl.patchUser('s1', { reactivate: true } as never);
    expect(update).toHaveBeenLastCalledWith({ id: 's1', reactivate: true });
  });
});

describe('UserController.staffCreate', () => {
  const geoId = '22222222-2222-4222-8222-222222222222';
  function setup(
    geo: unknown = {
      id: geoId,
      type: 'school',
      code: '01010100101',
      name: 'PS Kupwara',
      status: 'operational',
      deleted_at: null,
    },
  ) {
    const created = {
      id: 'u-new',
      external_id: '919876543210',
      name: 'Asha',
      role: 'education_official',
      role_title: 'Teacher',
      staff_notes: null,
      deleted_at: null,
    };
    const createStaff = jest.fn().mockResolvedValue(created);
    const getById = jest.fn().mockResolvedValue(geo);
    const ctrl = makeController({
      userSvc: { createStaff },
      geoSvc: { getById },
    });
    return { ctrl, createStaff, getById };
  }

  it('normalises a 10-digit number to 91…, defaults role_title by geo type, returns {user, link}', async () => {
    const { ctrl, createStaff } = setup();
    const out = await ctrl.staffCreate({
      name: ' Asha ',
      external_id: '98765-43210',
      geo_entity_id: geoId,
    });
    expect(createStaff).toHaveBeenCalledWith({
      name: 'Asha',
      external_id: '919876543210',
      geo_entity_id: geoId,
      role_title: 'Teacher',
      staff_notes: null,
    });
    expect(out.link).toBe('https://dashboard.lifteracy.ai/d/u-new');
    expect(out.user).toEqual(
      expect.objectContaining({
        id: 'u-new',
        geo_entity_name: 'PS Kupwara',
        geo_entity_type: 'school',
        link: 'https://dashboard.lifteracy.ai/d/u-new',
      }),
    );
  });

  it('keeps a full 12-digit number and an explicit role_title', async () => {
    const { ctrl, createStaff } = setup({
      id: geoId,
      type: 'block',
      code: '010101',
      name: 'Kupwara',
      status: 'operational',
      deleted_at: null,
    });
    await ctrl.staffCreate({
      name: 'Ravi',
      external_id: '+91 98765 43210',
      geo_entity_id: geoId,
      role_title: 'Block Officer',
      staff_notes: ' note ',
    });
    expect(createStaff).toHaveBeenCalledWith(
      expect.objectContaining({
        external_id: '919876543210',
        role_title: 'Block Officer',
        staff_notes: 'note',
      }),
    );
  });

  it('400s on a phone that is not a valid number', async () => {
    const { ctrl, createStaff } = setup();
    await expect(
      ctrl.staffCreate({
        name: 'x',
        external_id: '12345',
        geo_entity_id: geoId,
      }),
    ).rejects.toThrow(BadRequestException);
    expect(createStaff).not.toHaveBeenCalled();
  });

  it('409s when the phone already exists in any role (surfaced from UserService)', async () => {
    const { ctrl, createStaff } = setup();
    createStaff.mockRejectedValue(new ConflictException('exists'));
    await expect(
      ctrl.staffCreate({
        name: 'x',
        external_id: '9876543210',
        geo_entity_id: geoId,
      }),
    ).rejects.toThrow(ConflictException);
  });

  it.each([
    ['missing', null],
    [
      'closed',
      { id: geoId, type: 'school', status: 'closed', deleted_at: null },
    ],
    [
      'deleted',
      {
        id: geoId,
        type: 'school',
        status: 'operational',
        deleted_at: new Date(),
      },
    ],
  ])('422s when the geo entity is %s', async (_label, geo) => {
    const { ctrl, createStaff } = setup(geo);
    await expect(
      ctrl.staffCreate({
        name: 'x',
        external_id: '9876543210',
        geo_entity_id: geoId,
      }),
    ).rejects.toThrow(UnprocessableEntityException);
    expect(createStaff).not.toHaveBeenCalled();
  });

  it.each([
    ['name', { external_id: '9876543210', geo_entity_id: geoId }],
    [
      'a blank name',
      { name: '  ', external_id: '9876543210', geo_entity_id: geoId },
    ],
    ['geo_entity_id', { name: 'x', external_id: '9876543210' }],
  ])(
    '400s for staff without %s (optional in the DTO only for field devices)',
    async (_label, body) => {
      const { ctrl, createStaff, getById } = setup();
      await expect(ctrl.staffCreate(body)).rejects.toThrow(BadRequestException);
      expect(createStaff).not.toHaveBeenCalled();
      expect(getById).not.toHaveBeenCalled();
    },
  );

  describe('role field_device', () => {
    function setupDevice() {
      const createStaff = jest.fn().mockImplementation((o) =>
        Promise.resolve({
          id: 'u-dev',
          external_id: o.external_id,
          name: o.name,
          role: o.role,
          role_title: o.role_title,
          staff_notes: o.staff_notes,
          deleted_at: null,
        }),
      );
      const getById = jest.fn();
      const ctrl = makeController({
        userSvc: { createStaff },
        geoSvc: { getById },
      });
      return { ctrl, createStaff, getById };
    }

    it('needs only the number: no geo lookup, no role title, name defaults to "Field device <last 4>"', async () => {
      const { ctrl, createStaff, getById } = setupDevice();
      const out = await ctrl.staffCreate({
        role: 'field_device',
        external_id: '98765-43210',
      });
      expect(getById).not.toHaveBeenCalled();
      expect(createStaff).toHaveBeenCalledWith({
        role: 'field_device',
        name: 'Field device 3210',
        external_id: '919876543210',
        geo_entity_id: null,
        role_title: null,
        staff_notes: null,
      });
      expect(out.user).toEqual(
        expect.objectContaining({
          id: 'u-dev',
          role: 'field_device',
          name: 'Field device 3210',
          geo_entity_id: null,
          geo_entity_name: null,
          geo_entity_type: null,
          role_title: null,
        }),
      );
    });

    it('keeps an explicit name and trimmed notes', async () => {
      const { ctrl, createStaff } = setupDevice();
      await ctrl.staffCreate({
        role: 'field_device',
        name: ' Phone A ',
        external_id: '9876543210',
        staff_notes: ' blue case ',
      });
      expect(createStaff).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'Phone A', staff_notes: 'blue case' }),
      );
    });

    it.each([
      ['a geo entity', { geo_entity_id: geoId }],
      ['a role title', { role_title: 'Teacher' }],
    ])('400s when given %s', async (_label, extra) => {
      const { ctrl, createStaff } = setupDevice();
      await expect(
        ctrl.staffCreate({
          role: 'field_device',
          external_id: '9876543210',
          ...extra,
        }),
      ).rejects.toThrow(BadRequestException);
      expect(createStaff).not.toHaveBeenCalled();
    });

    it('409s when the number already exists in any role', async () => {
      const { ctrl, createStaff } = setupDevice();
      createStaff.mockRejectedValue(new ConflictException('exists'));
      await expect(
        ctrl.staffCreate({ role: 'field_device', external_id: '9876543210' }),
      ).rejects.toThrow(ConflictException);
    });
  });
});

describe('UserController.listStaff', () => {
  it('pages (default 100, max 500), attaches the dashboard link, and the share link for teachers only', async () => {
    const listStaff = jest.fn().mockResolvedValue({
      total: 2,
      rows: [
        {
          id: 't1',
          external_id: '919999990001',
          name: 'T',
          role: 'education_official',
          geo_entity_type: 'school',
          geo_code: '09270904601',
          students: 8,
          deleted_at: null,
        },
        {
          id: 'b1',
          external_id: '919999990002',
          name: 'B',
          role: 'education_official',
          geo_entity_type: 'block',
          geo_code: '092711',
          students: 87,
          deleted_at: null,
        },
      ],
    });
    const ctrl = makeController({ userSvc: { listStaff } });
    const out = await ctrl.listStaff('kak', '0', undefined);
    expect(listStaff).toHaveBeenCalledWith('kak', 0, 100);
    expect(out.total).toBe(2);
    expect(
      out.rows.map((r) => [r.link, r.share_link, r.students, r.geo_code]),
    ).toEqual([
      [
        'https://dashboard.lifteracy.ai/d/t1',
        'https://dashboard.lifteracy.ai/r/919999990001',
        8,
        '09270904601',
      ],
      ['https://dashboard.lifteracy.ai/d/b1', null, 87, '092711'],
    ]);
    await ctrl.listStaff(undefined, '-5', '9999');
    expect(listStaff).toHaveBeenLastCalledWith('', 0, 500);
  });
});

describe('UserController.lookup + getStaff', () => {
  it('lookup passes q through and attaches the dashboard link, soft-deleted rows included', async () => {
    const lookupStaff = jest.fn().mockResolvedValue([
      {
        id: 'u1',
        external_id: '919999990001',
        name: 'A',
        role: 'education_official',
        deleted_at: null,
      },
      {
        id: 'u2',
        external_id: '919999990002',
        name: 'B',
        role: 'staff',
        deleted_at: new Date('2026-09-01'),
      },
    ]);
    const ctrl = makeController({ userSvc: { lookupStaff } });
    const out = await ctrl.lookup('a');
    expect(lookupStaff).toHaveBeenCalledWith('a');
    expect(out.map((r) => r.link)).toEqual([
      'https://dashboard.lifteracy.ai/d/u1',
      'https://dashboard.lifteracy.ai/d/u2',
    ]);
    expect(out[1].deleted_at).toEqual(new Date('2026-09-01'));
    await ctrl.lookup(undefined);
    expect(lookupStaff).toHaveBeenLastCalledWith('');
    // any_role=1 → every role; anything else → default (staff only).
    await ctrl.lookup('9', '1');
    expect(lookupStaff).toHaveBeenLastCalledWith('9', 20, [
      'student',
      'education_official',
      'staff',
      'dev',
      'admin',
      'field_device',
    ]);
    await ctrl.lookup('9', '0');
    expect(lookupStaff).toHaveBeenLastCalledWith('9');
  });

  it('getStaff returns the record with geo_entity + ancestors; 404 for non-staff / unknown', async () => {
    const getStaff = jest
      .fn()
      .mockResolvedValueOnce({
        id: 'u1',
        external_id: 'x',
        role: 'education_official',
        geo_entity_id: 'g1',
        deleted_at: new Date('2026-09-01'),
      })
      .mockResolvedValueOnce(null);
    const getById = jest.fn().mockResolvedValue({ id: 'g1', type: 'school' });
    const ancestors = jest.fn().mockResolvedValue([{ id: 'in' }, { id: 'st' }]);
    const ctrl = makeController({
      userSvc: { getStaff },
      geoSvc: { getById, ancestors },
    });
    const out = await ctrl.getStaff('u1');
    expect(out.geo_entity).toEqual({ id: 'g1', type: 'school' });
    expect(out.ancestors).toHaveLength(2);
    expect(out.deleted_at).toEqual(new Date('2026-09-01'));
    expect(out.link).toBe('https://dashboard.lifteracy.ai/d/u1');
    await expect(ctrl.getStaff('admin-id')).rejects.toThrow(NotFoundException);
  });
});

describe('UserController.login — soft delete', () => {
  it('rejects a deactivated account even with a valid password', async () => {
    const userRepo = makeRepo({
      findOneBy: jest.fn().mockResolvedValue({
        id: 'u1',
        external_id: '919999990001',
        password_hash: 'hash',
        role: 'education_official',
        deleted_at: new Date(),
      }),
    });
    (bcrypt.compare as jest.Mock).mockClear();
    (bcrypt.compare as jest.Mock).mockResolvedValue(true);
    const ctrl = makeController({ userRepo });
    await expect(
      ctrl.login({ phone: '919999990001', password: 'pw' } as never),
    ).rejects.toThrow(UnauthorizedException);
    expect(bcrypt.compare).not.toHaveBeenCalled();
  });
});

describe('UserController.remove', () => {
  it('delegates the param straight to UserService.delete', async () => {
    const del = jest.fn().mockResolvedValue({ deleted: ['u1'], failed: [] });
    const ctrl = makeController({ userSvc: { delete: del } });

    await expect(ctrl.remove('u1')).resolves.toEqual({
      deleted: ['u1'],
      failed: [],
    });
    expect(del).toHaveBeenCalledWith('u1');
  });

  it('forwards an external_id input unchanged', async () => {
    const del = jest
      .fn()
      .mockResolvedValue({ deleted: ['919999990001'], failed: [] });
    const ctrl = makeController({ userSvc: { delete: del } });

    await ctrl.remove('919999990001');
    expect(del).toHaveBeenCalledWith('919999990001');
  });
});

describe('UserController.bulkRemove', () => {
  it('rejects a missing identifiers field', async () => {
    const ctrl = makeController({});
    await expect(ctrl.bulkRemove({} as never)).rejects.toThrow(
      BadRequestException,
    );
  });

  it('rejects a non-array identifiers field', async () => {
    const ctrl = makeController({});
    await expect(
      ctrl.bulkRemove({ identifiers: 'u1' } as never),
    ).rejects.toThrow(BadRequestException);
  });

  it('delegates the array straight to UserService.delete', async () => {
    const del = jest
      .fn()
      .mockResolvedValue({ deleted: ['u1', 'u2'], failed: [] });
    const ctrl = makeController({ userSvc: { delete: del } });

    const out = await ctrl.bulkRemove({ identifiers: ['u1', 'u2'] });
    expect(out).toEqual({ deleted: ['u1', 'u2'], failed: [] });
    expect(del).toHaveBeenCalledWith(['u1', 'u2']);
  });

  it('passes through the failed entries from UserService', async () => {
    const del = jest.fn().mockResolvedValue({
      deleted: ['u1'],
      failed: [{ input: 'nope', reason: 'user not found' }],
    });
    const ctrl = makeController({ userSvc: { delete: del } });

    const out = await ctrl.bulkRemove({ identifiers: ['u1', 'nope'] });
    expect(out.failed).toEqual([{ input: 'nope', reason: 'user not found' }]);
  });
});

// ─── mutation hardening ───────────────────────────────────────────────────

describe('UserController.dashboard — exact query shape + window construction', () => {
  it('issues the active-users, users, and referrers queries with the exact columns, filters and ordering', async () => {
    const activeUsers = [
      { user_id: 'u1', last_active: new Date('2026-04-27T10:00:00Z') },
    ];
    const users = [
      {
        id: 'u1',
        name: 'Alice',
        external_id: '919999990001',
        referrer_user_id: 'ref-1',
      },
    ];
    const referrers = [
      { id: 'ref-1', name: 'Ref', external_id: '917777770003' },
    ];
    const mediaQB = makeQB(activeUsers);
    const userQB1 = makeQB(users);
    const userQB2 = makeQB(referrers);
    const mediaRepo = makeRepo({
      createQueryBuilder: jest.fn().mockReturnValue(mediaQB),
    });
    const userRepo = makeRepo({
      createQueryBuilder: jest
        .fn()
        .mockReturnValueOnce(userQB1)
        .mockReturnValueOnce(userQB2),
    });
    const ctrl = makeController({
      userRepo,
      mediaRepo,
      activitySvc: {
        getActivityTime: jest.fn().mockResolvedValue({ results: [] }),
      },
    });

    await ctrl.dashboard('40');

    // Active-users query
    expect(mediaRepo.createQueryBuilder).toHaveBeenCalledWith('mm');
    expect(mediaQB.select).toHaveBeenCalledWith('mm.user_id', 'user_id');
    expect(mediaQB.addSelect).toHaveBeenCalledWith(
      'MAX(mm.created_at)',
      'last_active',
    );
    expect(mediaQB.where).toHaveBeenCalledWith('mm.user_id IS NOT NULL');
    expect(mediaQB.groupBy).toHaveBeenCalledWith('mm.user_id');
    expect(mediaQB.orderBy).toHaveBeenCalledWith('last_active', 'DESC');
    expect(mediaQB.offset).toHaveBeenCalledWith(40);
    expect(mediaQB.limit).toHaveBeenCalledWith(100);

    // Users query
    expect(userRepo.createQueryBuilder).toHaveBeenNthCalledWith(1, 'u');
    expect(userQB1.select).toHaveBeenCalledWith([
      'u.id',
      'u.name',
      'u.external_id',
      'u.referrer_user_id',
    ]);
    expect(userQB1.whereInIds).toHaveBeenCalledWith(['u1']);

    // Referrers query (referrer_user_id was set so it must fire)
    expect(userRepo.createQueryBuilder).toHaveBeenNthCalledWith(2, 'u');
    expect(userQB2.select).toHaveBeenCalledWith([
      'u.id',
      'u.name',
      'u.external_id',
    ]);
    expect(userQB2.whereInIds).toHaveBeenCalledWith(['ref-1']);
  });

  it('skips the referrers query entirely when no user has a referrer', async () => {
    const activeUsers = [{ user_id: 'u1', last_active: new Date() }];
    const users = [
      {
        id: 'u1',
        name: 'A',
        external_id: 'x',
        referrer_user_id: null,
      },
    ];
    const mediaQB = makeQB(activeUsers);
    const userQB = makeQB(users);
    const cqb = jest.fn().mockReturnValueOnce(userQB);
    const userRepo = makeRepo({ createQueryBuilder: cqb });
    const mediaRepo = makeRepo({
      createQueryBuilder: jest.fn().mockReturnValue(mediaQB),
    });
    const ctrl = makeController({
      userRepo,
      mediaRepo,
      activitySvc: {
        getActivityTime: jest.fn().mockResolvedValue({ results: [] }),
      },
    });
    await ctrl.dashboard();
    // Only the users query fires; the referrers query does not.
    expect(cqb).toHaveBeenCalledTimes(1);
  });

  it('builds exactly 7 contiguous 24h windows ending today (kills addDays(-6) sign + Array.from length)', async () => {
    const activeUsers = [{ user_id: 'u1', last_active: new Date() }];
    const mediaQB = makeQB(activeUsers);
    const userQB = makeQB([
      { id: 'u1', name: 'A', external_id: 'x', referrer_user_id: null },
    ]);
    const userRepo = makeRepo({
      createQueryBuilder: jest.fn().mockReturnValue(userQB),
    });
    const mediaRepo = makeRepo({
      createQueryBuilder: jest.fn().mockReturnValue(mediaQB),
    });
    const getActivityTime = jest.fn().mockResolvedValue({ results: [] });
    const ctrl = makeController({
      userRepo,
      mediaRepo,
      activitySvc: { getActivityTime },
    });

    await ctrl.dashboard();

    expect(getActivityTime).toHaveBeenCalledTimes(1);
    const [{ windows }] = getActivityTime.mock.calls[0];
    expect(windows).toHaveLength(7);
    // Each window is exactly 24h long (24 * 60 * 60 * 1000 ms).
    for (const w of windows) {
      const dur = new Date(w.end).getTime() - new Date(w.start).getTime();
      expect(dur).toBe(24 * 60 * 60 * 1000);
    }
    // Consecutive windows are 24h apart (no gaps, no overlap).
    for (let i = 1; i < windows.length; i++) {
      expect(new Date(windows[i].start).getTime()).toBe(
        new Date(windows[i - 1].end).getTime(),
      );
    }
    // First start is 6 days before the last end (7 days total).
    const span =
      new Date(windows[6].end).getTime() - new Date(windows[0].start).getTime();
    expect(span).toBe(7 * 24 * 60 * 60 * 1000);
  });

  it('defaults external_id to "" and name to null when the user row is missing the column', async () => {
    const activeUsers = [{ user_id: 'u-missing', last_active: new Date() }];
    const mediaQB = makeQB(activeUsers);
    const userQB = makeQB([]); // user row not returned
    const userRepo = makeRepo({
      createQueryBuilder: jest.fn().mockReturnValue(userQB),
    });
    const mediaRepo = makeRepo({
      createQueryBuilder: jest.fn().mockReturnValue(mediaQB),
    });
    const ctrl = makeController({
      userRepo,
      mediaRepo,
      activitySvc: {
        getActivityTime: jest.fn().mockResolvedValue({ results: [] }),
      },
    });
    const out = await ctrl.dashboard();
    expect(out[0].name).toBeNull();
    expect(out[0].external_id).toBe('');
    expect(out[0].referrer).toBeNull();
  });
});

describe('UserController.userMedia — exact query shape + branch handling', () => {
  const userRow = { id: 'u1', name: 'Alice', external_id: '919999990001' };

  it('queries media with the exact where/order/skip/take and assembles transcript + lesson + score sub-queries', async () => {
    const mediaRows = [
      { id: 'm1', s3_key: 'k', created_at: new Date('2026-04-27T10:00:00Z') },
      { id: 'm2', s3_key: null, created_at: new Date('2026-04-27T09:00:00Z') },
    ];
    const transcriptRows = [
      {
        id: 't1',
        input_media_id: 'm1',
        text: 'hi',
        source: 'sarvam',
        created_at: new Date(),
      },
      // Orphan transcript: no input_media_id → must be skipped (kills the
      // `if (!t.input_media_id) continue` block).
      {
        id: 't2',
        input_media_id: null,
        text: 'orphan',
        source: 'azure',
        created_at: new Date(),
      },
    ];
    const lessonStateRows = [
      {
        user_message_id: 'm1',
        word: 'कमल',
        answer: 'क',
        answer_correct: true,
        snapshot: {
          context: { stateTransitionId: 'word-routeWrongLetter-letter' },
        },
      },
    ];
    const transcriptQB = makeQB(transcriptRows);
    const lessonQB = makeQB(lessonStateRows);
    const manager = mediaManager(mediaRows);
    const mediaRepo = makeRepo({
      manager,
      createQueryBuilder: jest.fn().mockReturnValueOnce(transcriptQB),
    });
    const userRepo = makeRepo({
      findOneBy: jest.fn().mockResolvedValue(userRow),
    });
    const lessonStateRepo = makeRepo({
      createQueryBuilder: jest.fn().mockReturnValueOnce(lessonQB),
    });
    const scoreManagerQuery = jest.fn().mockResolvedValue([
      {
        user_message_id: 'm1',
        grapheme: 'क',
        score: '1.5',
        prev_score: '1.0',
      },
      {
        user_message_id: 'm2',
        grapheme: 'म',
        score: '2.0',
        prev_score: null, // kills the prev_score !== null conditional
      },
    ]);
    const scoreRepo = makeRepo({ manager: { query: scoreManagerQuery } });
    const ctrl = makeController({
      userRepo,
      mediaRepo,
      scoreRepo,
      lessonStateRepo,
    });

    // the staff /user/[id] page (the public would get no transcripts)
    const out = await ctrl.userMedia('u1', '20', undefined, { kind: 'staff' });

    // The interactions read: voice notes + flow taps, newest first, paged.
    // No onboarding flag → onboarding voice notes are excluded at the
    // source and nothing but this one read touches the media manager.
    expect(manager.query).toHaveBeenCalledTimes(1);
    const [rowsSql, rowsParams] = manager.query.mock.calls[0] as [
      string,
      unknown[],
    ];
    expect(rowsSql).toContain('/* user-media:rows */');
    expect(rowsSql).toContain('mm.user_id = $1');
    expect(rowsSql).toContain(
      "mm.source = 'whatsapp' AND (mm.media_type = 'audio' OR (mm.media_type = 'text' AND mm.media_details->>'nfm_reply' = 'true'))",
    );
    expect(rowsSql).toContain('NOT EXISTS (SELECT 1 FROM onboarding_states os');
    expect(rowsSql).toContain('os.user_message_id = mm.id');
    expect(rowsSql).toContain('$4::timestamptz IS NULL OR mm.created_at > $4');
    expect(rowsSql).toContain('ORDER BY mm.created_at DESC');
    expect(rowsSql).toContain('OFFSET $2 LIMIT $3');
    expect(rowsSql).not.toContain('rolled_back');
    expect(rowsParams).toEqual(['u1', 20, 100, null]);

    // transcripts QB
    expect(mediaRepo.createQueryBuilder).toHaveBeenCalledWith('mm');
    expect(transcriptQB.select).toHaveBeenCalledWith([
      'mm.id',
      'mm.input_media_id',
      'mm.text',
      'mm.source',
      'mm.created_at',
    ]);
    expect(transcriptQB.where).toHaveBeenCalledWith(
      'mm.input_media_id IN (:...mediaIds)',
      { mediaIds: ['m1', 'm2'] },
    );

    // lessonStates QB
    expect(lessonStateRepo.createQueryBuilder).toHaveBeenCalledWith('ls');
    expect(lessonQB.select).toHaveBeenCalledWith([
      'ls.user_message_id',
      'ls.word',
      'ls.answer',
      'ls.answer_correct',
      'ls.snapshot',
      'ls.level',
    ]);
    expect(lessonQB.where).toHaveBeenCalledWith(
      'ls.user_message_id IN (:...mediaIds)',
      { mediaIds: ['m1', 'm2'] },
    );
    expect(lessonQB.orderBy).toHaveBeenCalledWith('ls.created_at', 'ASC');

    // Score-change SQL + params
    expect(scoreManagerQuery).toHaveBeenCalledTimes(1);
    expect(scoreManagerQuery.mock.calls[0][0]).toContain('WITH windowed AS');
    expect(scoreManagerQuery.mock.calls[0][0]).toContain(
      'LAG(s.score) OVER (PARTITION BY s.letter_id ORDER BY s.created_at)',
    );
    expect(scoreManagerQuery.mock.calls[0][1]).toEqual(['u1', ['m1', 'm2']]);

    // Orphan transcript (no input_media_id) is dropped.
    expect(out.media.map((m) => m.transcripts)).toEqual([
      [
        {
          text: 'hi',
          redactions: 0,
          source: 'sarvam',
          created_at: expect.any(Date),
        },
      ],
      [], // m2 has no transcript
    ]);

    // transitionId parses → starting_state from parts[1], final_state from parts[2]
    expect(out.media[0].starting_state).toBe('routeWrongLetter');
    expect(out.media[0].final_state).toBe('letter');

    // prev_score null is preserved as null in the output; numeric strings coerced to number.
    const sc1 = out.media[0].score_changes[0];
    expect(sc1.score).toBe(1.5);
    expect(sc1.prev_score).toBe(1.0);
    const sc2 = out.media[1].score_changes[0];
    expect(sc2.score).toBe(2.0);
    expect(sc2.prev_score).toBeNull();

    // has_audio = !!m.s3_key
    expect(out.media[0].has_audio).toBe(true);
    expect(out.media[1].has_audio).toBe(false);
  });

  it('parses transitionIds with only 2 parts as no starting/final state (kills parts.length >= 3 → >)', async () => {
    const mediaRows = [{ id: 'm1', s3_key: null, created_at: new Date() }];
    const lessonStateRows = [
      {
        user_message_id: 'm1',
        word: 'क',
        answer: null,
        answer_correct: null,
        snapshot: { context: { stateTransitionId: 'foo-bar' } }, // 2 parts only
      },
    ];
    const mediaRepo = makeRepo({
      manager: mediaManager(mediaRows),
      createQueryBuilder: jest.fn().mockReturnValue(makeQB([])),
    });
    const lessonStateRepo = makeRepo({
      createQueryBuilder: jest.fn().mockReturnValue(makeQB(lessonStateRows)),
    });
    const scoreRepo = makeRepo({
      manager: { query: jest.fn().mockResolvedValue([]) },
    });
    const userRepo = makeRepo({
      findOneBy: jest.fn().mockResolvedValue(userRow),
    });
    const ctrl = makeController({
      userRepo,
      mediaRepo,
      scoreRepo,
      lessonStateRepo,
    });
    const out = await ctrl.userMedia('u1');
    expect(out.media[0].starting_state).toBeNull();
    expect(out.media[0].final_state).toBeNull();
  });

  it('rolls the displayed answer back by one within a word and resets on a word boundary', async () => {
    // Media is fetched in DESC order. Iteration goes oldest → newest. For
    // consecutive same-word answers we display the PREVIOUS row's `answer`;
    // when the word changes we display the new word as the displayed answer.
    const mediaRows = [
      { id: 'm3', s3_key: null, created_at: new Date('2026-04-27T12:00:00Z') }, // newest
      { id: 'm2', s3_key: null, created_at: new Date('2026-04-27T11:00:00Z') },
      { id: 'm1', s3_key: null, created_at: new Date('2026-04-27T10:00:00Z') }, // oldest
    ];
    const lessonStateRows = [
      // m1 (oldest): first row of a word → displayed = lesson.word
      {
        user_message_id: 'm1',
        word: 'कमल',
        answer: 'क',
        answer_correct: true,
        snapshot: { context: { stateTransitionId: 'a-b-c' } },
      },
      // m2 (mid): same word → displayed = prev row's lesson.answer ('क')
      {
        user_message_id: 'm2',
        word: 'कमल',
        answer: 'म',
        answer_correct: true,
        snapshot: { context: { stateTransitionId: 'a-b-c' } },
      },
      // m3 (newest): word CHANGED → displayed = lesson.word ('पानी')
      {
        user_message_id: 'm3',
        word: 'पानी',
        answer: 'प',
        answer_correct: true,
        snapshot: { context: { stateTransitionId: 'a-b-c' } },
      },
    ];
    const mediaRepo = makeRepo({
      manager: mediaManager(mediaRows),
      createQueryBuilder: jest.fn().mockReturnValue(makeQB([])),
    });
    const lessonStateRepo = makeRepo({
      createQueryBuilder: jest.fn().mockReturnValue(makeQB(lessonStateRows)),
    });
    const scoreRepo = makeRepo({
      manager: { query: jest.fn().mockResolvedValue([]) },
    });
    const userRepo = makeRepo({
      findOneBy: jest.fn().mockResolvedValue(userRow),
    });
    const ctrl = makeController({
      userRepo,
      mediaRepo,
      scoreRepo,
      lessonStateRepo,
    });
    const out = await ctrl.userMedia('u1');
    const byId = new Map(out.media.map((m) => [m.id, m]));
    expect(byId.get('m1')!.answer).toBe('कमल'); // first row of the word
    expect(byId.get('m2')!.answer).toBe('क'); // prev row's lesson.answer
    expect(byId.get('m3')!.answer).toBe('पानी'); // word changed
  });

  it('returns empty media + user info when the user has no whatsapp audio', async () => {
    const userRepo = makeRepo({
      findOneBy: jest.fn().mockResolvedValue(userRow),
    });
    const mediaRepo = makeRepo({ manager: mediaManager([]) });
    const ctrl = makeController({ userRepo, mediaRepo });
    const out = await ctrl.userMedia('u1');
    expect(out).toEqual({
      user: { name: 'Alice', phone: '919999990001', pii: 'full' },
      media: [],
    });
  });
});

describe('UserController.userMedia — flow taps, onboarding turns, public filters', () => {
  const OPT = '11111111-2222-4333-8444-555555555555';
  const PASSAGE = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const userRow = {
    id: 'u1',
    name: 'Alice',
    external_id: '919999990001',
    recording_permissions_obtained_at: null,
  };

  function setup(opts: {
    media: unknown[];
    lessons?: unknown[];
    taps?: unknown[];
    onboarding?: unknown[];
    user?: Record<string, unknown>;
    isOnboarded?: boolean;
  }) {
    const manager = mediaManager(opts.media, {
      taps: opts.taps,
      onboarding: opts.onboarding,
    });
    const ctrl = makeController({
      userRepo: makeRepo({
        findOneBy: jest.fn().mockResolvedValue(opts.user ?? userRow),
      }),
      mediaRepo: makeRepo({
        manager,
        createQueryBuilder: jest.fn().mockReturnValue(makeQB([])),
      }),
      lessonStateRepo: makeRepo({
        createQueryBuilder: jest
          .fn()
          .mockReturnValue(makeQB(opts.lessons ?? [])),
      }),
      scoreRepo: makeRepo({
        manager: { query: jest.fn().mockResolvedValue([]) },
      }),
      userSvc: {
        isOnboarded: jest.fn().mockReturnValue(opts.isOnboarded ?? true),
      },
    });
    return { ctrl, manager };
  }

  it('statesOfStid: dash-free prefix vs UUID-prefixed passage / answer stids', () => {
    expect(statesOfStid('कमल-word-letter-wrong')).toEqual(['word', 'letter']);
    expect(statesOfStid('sentence-start-sentence-initial')).toEqual([
      'start',
      'sentence',
    ]);
    expect(
      statesOfStid(`${PASSAGE}-sentence-comprehension-correct-first`),
    ).toEqual(['sentence', 'comprehension']);
    expect(statesOfStid(`${PASSAGE}-passage-comprehension-initial`)).toEqual([
      'passage',
      'comprehension',
    ]);
    expect(statesOfStid(`${OPT}-comprehension-complete`)).toEqual([
      'comprehension',
      'complete',
    ]);
    // A UUID prefix with a single segment after it has no state pair.
    expect(statesOfStid(`${OPT}-complete`)).toEqual([null, null]);
    expect(statesOfStid('foo-bar')).toEqual([null, null]);
    expect(statesOfStid(undefined)).toEqual([null, null]);
    expect(statesOfStid(null)).toEqual([null, null]);
  });

  it('tap rows: kind tap, question / chosen / correct text, no audio, states from the answer-id stid; voice rows unchanged', async () => {
    const media = [
      // newest: the tap (its text IS the tapped option id)
      {
        id: 'tap-1',
        created_at: new Date('2026-09-30T10:02:00Z'),
        s3_key: null,
        media_type: 'text',
        text: OPT,
        media_details: { nfm_reply: true },
      },
      // the passage read that led to the question
      {
        id: 'v-1',
        created_at: new Date('2026-09-30T10:00:00Z'),
        s3_key: 's3-1',
        media_type: 'audio',
        text: null,
        media_details: { duration_ms: 12_000 },
      },
    ];
    const lessons = [
      {
        user_message_id: 'v-1',
        word: 'अब कमल इधर आ',
        answer: 'अब कमल इधर आ',
        answer_correct: true,
        snapshot: {
          context: {
            stateTransitionId: `${PASSAGE}-sentence-comprehension-correct-first`,
          },
        },
        level: 9,
      },
      {
        user_message_id: 'tap-1',
        word: 'अब कमल इधर आ',
        answer: OPT,
        answer_correct: false,
        snapshot: {
          context: { stateTransitionId: `${OPT}-comprehension-complete` },
        },
        level: 9,
      },
      // the chained next lesson under the same message — ignored (first wins)
      {
        user_message_id: 'tap-1',
        word: 'नया पाठ यहाँ',
        answer: 'नया पाठ यहाँ',
        answer_correct: null,
        snapshot: {
          context: { stateTransitionId: 'sentence-start-sentence-initial' },
        },
        level: 9,
      },
    ];
    const { ctrl, manager } = setup({
      media,
      lessons,
      taps: [
        {
          id: OPT,
          chosen: 'बाज़ार',
          question: 'कमल कहाँ गया?',
          correct: 'घर',
        },
      ],
    });

    const out = await ctrl.userMedia('u1');

    const tapsCall = (manager.query.mock.calls as [string, unknown[]][]).find(
      ([sql]) => sql.includes('user-media:taps'),
    )!;
    expect(tapsCall[1]).toEqual([[OPT]]);
    expect(tapsCall[0]).toContain("o.media_details->>'role' = 'option'");
    expect(tapsCall[0]).toContain("c.media_details->>'correct' = 'true'");
    // Public call: the onboarding rows are never read.
    expect(
      (manager.query.mock.calls as [string][]).some(([sql]) =>
        sql.includes('user-media:onboarding'),
      ),
    ).toBe(false);

    const [tap, voice] = out.media;
    expect(tap).toEqual(
      expect.objectContaining({
        id: 'tap-1',
        kind: 'tap',
        has_audio: false,
        tap: { question: 'कमल कहाँ गया?', chosen: 'बाज़ार', correct: 'घर' },
        // the correct option's text, never the option id
        answer: 'घर',
        answer_correct: false,
        starting_state: 'comprehension',
        final_state: 'complete',
        level: 9,
        wpm: null,
        onboarding: null,
      }),
    );
    expect(voice).toEqual(
      expect.objectContaining({
        id: 'v-1',
        kind: 'voice',
        has_audio: true,
        tap: null,
        onboarding: null,
        starting_state: 'sentence',
        final_state: 'comprehension',
        answer: 'अब कमल इधर आ',
        wpm: 20,
      }),
    );
  });

  it('a tap ends its lesson: the next row of the SAME passage shows its own text, not the option id; malformed / unknown taps are shown without details', async () => {
    const media = [
      {
        id: 'v-2',
        created_at: new Date('2026-09-30T10:05:00Z'),
        s3_key: 's3',
        media_type: 'audio',
        text: null,
        media_details: null,
      },
      // device sent something that is not a uuid → never looked up
      {
        id: 'tap-bad',
        created_at: new Date('2026-09-30T10:04:00Z'),
        s3_key: null,
        media_type: 'text',
        text: 'not-a-uuid',
        media_details: { nfm_reply: true },
      },
      // a well-formed id that resolves to nothing (not awaited, no lesson row)
      {
        id: 'tap-1',
        created_at: new Date('2026-09-30T10:02:00Z'),
        s3_key: null,
        media_type: 'text',
        text: OPT,
        media_details: { nfm_reply: true },
      },
      {
        id: 'v-1',
        created_at: new Date('2026-09-30T10:00:00Z'),
        s3_key: 's3',
        media_type: 'audio',
        text: null,
        media_details: null,
      },
    ];
    const lessons = ['v-1', 'v-2'].map((id) => ({
      user_message_id: id,
      word: 'अब कमल',
      answer: 'अब कमल',
      answer_correct: true,
      snapshot: {},
      level: 9,
    }));
    const { ctrl, manager } = setup({ media, lessons, taps: [] });
    const out = await ctrl.userMedia('u1');
    const tapsCall = (manager.query.mock.calls as [string, unknown[]][]).find(
      ([sql]) => sql.includes('user-media:taps'),
    )!;
    expect(tapsCall[1]).toEqual([[OPT]]);
    const byId = new Map(out.media.map((m) => [m.id, m]));
    for (const id of ['tap-bad', 'tap-1']) {
      expect(byId.get(id)).toEqual(
        expect.objectContaining({
          kind: 'tap',
          tap: { question: null, chosen: null, correct: null },
          answer: null,
          answer_correct: null,
          level: null,
        }),
      );
    }
    // Without the reset v-2 (same word as v-1) would show v-1's answer walk.
    expect(byId.get('v-2')!.answer).toBe('अब कमल');
  });

  it('no taps on the page → the option lookup is skipped', async () => {
    const { ctrl, manager } = setup({
      media: [
        {
          id: 'v-1',
          created_at: new Date(),
          s3_key: 's3',
          media_type: 'audio',
          text: null,
          media_details: null,
        },
      ],
    });
    await ctrl.userMedia('u1');
    expect(manager.query).toHaveBeenCalledTimes(1);
  });

  it('public call: an un-onboarded user returns nothing and reads nothing', async () => {
    const { ctrl, manager } = setup({
      media: [{ id: 'v-1' }],
      isOnboarded: false,
    });
    await expect(ctrl.userMedia('u1')).resolves.toEqual({
      user: { name: 'Alice', phone: '919999990001', pii: 'full' },
      media: [],
    });
    expect(manager.query).not.toHaveBeenCalled();
  });

  it('public call: only media created AFTER recording permission was obtained', async () => {
    const consentAt = new Date('2026-09-20T08:00:00Z');
    const { ctrl, manager } = setup({
      media: [],
      user: { ...userRow, recording_permissions_obtained_at: consentAt },
    });
    await ctrl.userMedia('u1', '0');
    expect((manager.query.mock.calls[0] as [string, unknown[]])[1]).toEqual([
      'u1',
      0,
      100,
      consentAt,
    ]);
  });

  it('onboarding=1 (staff): onboarding voice notes are included and described; any other value stays public', async () => {
    const media = [
      {
        id: 'ob-2',
        created_at: new Date('2026-09-20T08:01:00Z'),
        s3_key: 's3',
        media_type: 'audio',
        text: null,
        media_details: null,
      },
      {
        id: 'ob-1',
        created_at: new Date('2026-09-20T08:00:00Z'),
        s3_key: 's3',
        media_type: 'audio',
        text: null,
        media_details: null,
      },
    ];
    const onboarding = [
      {
        user_message_id: 'ob-1',
        created_at: new Date('2026-09-20T08:00:00Z'),
        snapshot: {
          status: 'active',
          value: 'askGuardian',
          context: { stateTransitionIds: ['onboarding-ask-guardian'] },
        },
      },
      {
        user_message_id: 'ob-2',
        created_at: new Date('2026-09-20T08:01:00Z'),
        snapshot: {
          status: 'active',
          value: 'askConsent',
          context: { stateTransitionIds: ['onboarding-ask-consent'] },
        },
      },
    ];
    // Staff see an un-onboarded user's rows too.
    const { ctrl, manager } = setup({ media, onboarding, isOnboarded: false });
    const out = await ctrl.userMedia('u1', undefined, '1');

    const [rowsSql, rowsParams] = manager.query.mock.calls[0] as [
      string,
      unknown[],
    ];
    expect(rowsSql).not.toContain('onboarding_states');
    expect(rowsSql).not.toContain('$4');
    expect(rowsParams).toEqual(['u1', 0, 100]);
    const obCall = (manager.query.mock.calls as [string, unknown[]][]).find(
      ([sql]) => sql.includes('user-media:onboarding'),
    )!;
    expect(obCall[0]).toContain('WHERE user_id = $1');
    expect(obCall[0]).toContain('ORDER BY created_at');
    expect(obCall[1]).toEqual(['u1']);

    expect(out.media.map((m) => [m.id, m.kind])).toEqual([
      ['ob-2', 'onboarding'],
      ['ob-1', 'onboarding'],
    ]);
    expect(out.media[0].onboarding).toEqual({
      question: 'askGuardian',
      next: 'askConsent',
      understood: 'YES',
      saved: [],
      completed: false,
    });
    expect(out.media[1].onboarding).toEqual({
      question: null,
      next: 'askGuardian',
      understood: null,
      saved: [],
      completed: false,
    });

    // Only the exact flag opts in.
    const pub = setup({ media: [], onboarding });
    await pub.ctrl.userMedia('u1', undefined, 'true');
    expect((pub.manager.query.mock.calls[0] as [string])[0]).toContain(
      'onboarding_states',
    );
  });
});

describe('UserController.usageHistory', () => {
  const STUDENT = '11111111-2222-4333-8444-555555555555';

  function setup(opts: { user?: unknown; rows?: unknown[]; runs?: unknown[] }) {
    const query = jest.fn(async (sql: string) => {
      if (sql.includes('usage-history:rows')) return opts.rows ?? [];
      if (sql.includes('usage-history:last-run')) return opts.runs ?? [];
      throw new Error(`unexpected SQL ${sql.slice(0, 40)}`);
    });
    const findOneBy = jest
      .fn()
      .mockResolvedValue('user' in opts ? opts.user : { id: STUDENT });
    const ctrl = makeController({
      userRepo: makeRepo({ findOneBy }),
      scoreRepo: makeRepo({ manager: { query } }),
    });
    return { ctrl, query, findOneBy };
  }

  it('returns the daily minutes from the stored rows, extended with zeros to the newest nightly', async () => {
    const { ctrl, query } = setup({
      rows: [
        // pg hands DATE back as a Date or a string — both are accepted
        { computed_for: new Date('2026-09-10T00:00:00Z'), minutes: 12.34 },
        { computed_for: '2026-09-12', minutes: null },
      ],
      // the nightly that started 00:15 IST on 14 Sep (18:45 UTC on the 13th)
      runs: [{ started_at: new Date('2026-09-13T18:45:00Z') }],
    });
    const out = await ctrl.usageHistory(STUDENT, 'all');
    expect(out).toEqual({
      as_of: '2026-09-14',
      range: 'all',
      points: [
        { date: '2026-09-09', minutes: 12.3 },
        { date: '2026-09-10', minutes: 0 },
        { date: '2026-09-11', minutes: 0 },
        { date: '2026-09-12', minutes: 0 },
        { date: '2026-09-13', minutes: 0 },
      ],
    });
    const [rowsSql, rowsParams] = (
      query.mock.calls as unknown as [string, unknown[]][]
    ).find(([sql]) => sql.includes('usage-history:rows'))!;
    expect(rowsSql).toContain('usage_score::float8 AS minutes');
    expect(rowsSql).toContain('FROM test_results_student');
    expect(rowsSql).toContain('WHERE student_id = $1');
    expect(rowsSql).toContain('ORDER BY computed_for');
    expect(rowsParams).toEqual([STUDENT]);
    const [runSql] = (query.mock.calls as unknown as [string][]).find(([sql]) =>
      sql.includes('usage-history:last-run'),
    )!;
    expect(runSql).toContain("WHERE status = 'ok'");
    expect(runSql).toContain('ORDER BY started_at DESC');
    expect(runSql).toContain('LIMIT 1');
  });

  it('range defaults to 30 days; no finished nightly → ends at the newest row; no rows → no points', async () => {
    const withRows = setup({
      rows: [{ computed_for: '2026-09-13', minutes: 4 }],
      runs: [],
    });
    await expect(withRows.ctrl.usageHistory(STUDENT)).resolves.toEqual({
      as_of: '2026-09-13',
      range: 30,
      points: [{ date: '2026-09-12', minutes: 4 }],
    });
    const none = setup({ rows: [], runs: [] });
    await expect(none.ctrl.usageHistory(STUDENT, '30')).resolves.toEqual({
      as_of: null,
      range: 30,
      points: [],
    });
  });

  it('rejects a bad range, an unknown user and a malformed id (never reaching the database with it)', async () => {
    const { ctrl } = setup({});
    await expect(ctrl.usageHistory(STUDENT, '90')).rejects.toThrow(
      BadRequestException,
    );
    const missing = setup({ user: null });
    await expect(missing.ctrl.usageHistory(STUDENT)).rejects.toThrow(
      NotFoundException,
    );
    expect(missing.query).not.toHaveBeenCalled();
    const malformed = setup({});
    await expect(malformed.ctrl.usageHistory('not-a-uuid')).rejects.toThrow(
      NotFoundException,
    );
    expect(malformed.findOneBy).not.toHaveBeenCalled();
    expect(malformed.query).not.toHaveBeenCalled();
  });
});

describe('UserController.userScores — exact raw SQL', () => {
  it('joins scores with letters and orders ASC; reports is_seed when user_message_id is null', async () => {
    const query = jest.fn().mockResolvedValue([
      {
        score: '1.5',
        created_at: new Date('2026-04-27T10:00:00Z'),
        letter_id: 'L1',
        grapheme: 'क',
        user_message_id: null,
      },
      {
        score: '2.5',
        created_at: new Date('2026-04-27T11:00:00Z'),
        letter_id: 'L2',
        grapheme: 'म',
        user_message_id: 'mm-1',
      },
    ]);
    const scoreRepo = makeRepo({ manager: { query } });
    const ctrl = makeController({ scoreRepo });
    const out = await ctrl.userScores('u1');
    expect(query.mock.calls[0][0]).toContain('FROM scores s');
    expect(query.mock.calls[0][0]).toContain(
      'JOIN letters l ON l.id = s.letter_id',
    );
    expect(query.mock.calls[0][0]).toContain('WHERE s.user_id = $1');
    expect(query.mock.calls[0][0]).toContain('ORDER BY s.created_at ASC');
    expect(query.mock.calls[0][1]).toEqual(['u1']);
    expect(out).toEqual([
      {
        score: 1.5,
        created_at: expect.any(Date),
        letter_id: 'L1',
        grapheme: 'क',
        is_seed: true,
        user_message_id: null,
      },
      {
        score: 2.5,
        created_at: expect.any(Date),
        letter_id: 'L2',
        grapheme: 'म',
        is_seed: false,
        user_message_id: 'mm-1',
      },
    ]);
  });
});

describe('UserController.login + patchUser — bcrypt args', () => {
  beforeEach(() => {
    (bcrypt.compare as jest.Mock).mockReset();
    (bcrypt.hash as jest.Mock).mockReset();
  });

  it('login calls bcrypt.compare(password, password_hash)', async () => {
    const user = {
      id: 'u1',
      external_id: '919999990001',
      password_hash: 'hash',
      role: 'admin',
    };
    const userRepo = makeRepo({
      findOneBy: jest.fn().mockResolvedValue(user),
    });
    (bcrypt.compare as jest.Mock).mockResolvedValue(true);
    const ctrl = makeController({ userRepo });
    await ctrl.login({ phone: '919999990001', password: 'pw' } as never);
    expect(bcrypt.compare).toHaveBeenCalledWith('pw', 'hash');
  });

  it('patchUser bcrypts the new password with rounds=10 and hands the hash to UserService.update', async () => {
    const user = { id: 'u1', external_id: 'x', name: null, role: 'admin' };
    const userRepo = makeRepo({
      findOneBy: jest.fn().mockResolvedValue(user),
    });
    (bcrypt.hash as jest.Mock).mockResolvedValue('newhash');
    const update = updateMock(user);
    const ctrl = makeController({ userRepo, userSvc: { update } });
    await ctrl.patchUser('u1', { password: 'newpw' } as never);
    expect(bcrypt.hash).toHaveBeenCalledWith('newpw', 10);
    expect(update).toHaveBeenCalledWith({
      id: 'u1',
      new_password_hash: 'newhash',
    });
  });
});

describe('UserController.interactionsCsv', () => {
  function makeRes() {
    return {
      set: jest.fn(),
      write: jest.fn().mockReturnValue(true),
      end: jest.fn(),
    };
  }

  function written(res: { write: jest.Mock }): string {
    return res.write.mock.calls.map((c: unknown[]) => c[0] as string).join('');
  }

  const baseRow = {
    lesson_state_id: 'lls-1',
    created_at: new Date('2026-08-30T05:00:00Z'),
    timestamp_ist: '2026-08-30 10:30:00',
    student_id: 'u-student',
    referred_by_id: null,
    geo_entity_type: null,
    geo_entity_name: null,
    level: 8,
    lesson_type: 'word' as const,
    content: 'कमल',
    correct_answer: 'कमल',
    answer_correct: true,
    sarvam_transcript: null,
    azure_transcript: null,
    reverie_transcript: null,
    bodhan_transcript: null,
    audio_duration_ms: 4120,
    score_change: null,
    letters_touched: null,
    starting_state: null,
    final_state: 'complete',
    state_transition_id: 'कमल-word-complete-correct-first',
    passage_id: null,
    user_message_id: 'mm-1',
  };

  it('streams BOM header, rows across keyset pages, and the completion footer', async () => {
    const page1 = Array.from({ length: INTERACTIONS_BATCH_SIZE }, (_, i) => ({
      ...baseRow,
      lesson_state_id: `lls-${i}`,
    }));
    const page2 = [{ ...baseRow, lesson_state_id: 'lls-last' }];
    const findInteractionsPage = jest
      .fn()
      .mockResolvedValueOnce(page1)
      .mockResolvedValueOnce(page2);
    const ctrl = makeController({ userSvc: { findInteractionsPage } });
    const res = makeRes();

    await ctrl.interactionsCsv(res as never, undefined, undefined);

    expect(res.set).toHaveBeenCalledWith(
      'Content-Type',
      'text/csv; charset=utf-8',
    );
    expect(res.set).toHaveBeenCalledWith(
      'Content-Disposition',
      'attachment; filename="interactions.csv"',
    );
    const out = written(res);
    expect(out.startsWith('\uFEFFtimestamp_ist,')).toBe(true);
    expect(
      out
        .trimEnd()
        .endsWith(
          `# export complete, ${INTERACTIONS_BATCH_SIZE + 1} rows`.trimEnd(),
        ),
    ).toBe(true);
    expect(res.end).toHaveBeenCalled();

    // Second page resumes from the last row of the first.
    expect(findInteractionsPage).toHaveBeenCalledTimes(2);
    const secondArgs = findInteractionsPage.mock.calls[1][0] as {
      cursor: { id: string };
    };
    expect(secondArgs.cursor.id).toBe(`lls-${INTERACTIONS_BATCH_SIZE - 1}`);
  });

  it('clamps to = min(now, requested to) and forwards from', async () => {
    const findInteractionsPage = jest.fn().mockResolvedValue([]);
    const ctrl = makeController({ userSvc: { findInteractionsPage } });
    const res = makeRes();
    const before = Date.now();
    await ctrl.interactionsCsv(
      res as never,
      '2026-01-01T00:00:00Z',
      '2999-01-01T00:00:00Z',
    );
    const args = findInteractionsPage.mock.calls[0][0] as {
      from: Date;
      to: Date;
    };
    expect(args.from.toISOString()).toBe('2026-01-01T00:00:00.000Z');
    expect(args.to.getTime()).toBeGreaterThanOrEqual(before);
    expect(args.to.getTime()).toBeLessThanOrEqual(Date.now());
    // Empty result still yields header + zero-row footer.
    expect(written(res)).toContain('# export complete, 0 rows');
  });

  it('rejects malformed dates and from > to', async () => {
    const ctrl = makeController({
      userSvc: { findInteractionsPage: jest.fn() },
    });
    await expect(
      ctrl.interactionsCsv(makeRes() as never, 'not-a-date', undefined),
    ).rejects.toThrow(BadRequestException);
    await expect(
      ctrl.interactionsCsv(
        makeRes() as never,
        '2026-08-02T00:00:00Z',
        '2026-08-01T00:00:00Z',
      ),
    ).rejects.toThrow(BadRequestException);
  });
});

// ─── Public teacher dashboard (/d/:id) ───────────────────────────────────────

describe('UserController public profile + profile PATCH', () => {
  const ROW = {
    id: 'u1',
    name: 'Asha Kumari',
    role_title: 'Teacher',
    avatar_seed: 'u1',
    spotlight_message: 'Read daily!',
    external_id: '919876543210',
    geo_id: 'g1',
    geo_type: 'school',
    geo_code: '01010100101',
    geo_name: 'PS Kupwara',
    geo_has_boundary: false,
    geo_lat: 34.5,
    geo_lng: 74.4,
  };
  const EXPLAINER_URL = 'https://wa/explainer.mp4';
  function setup(
    row: unknown = ROW,
    explainerRows: unknown[] = [{ wa_media_url: EXPLAINER_URL }],
  ) {
    const getPublicProfileRow = jest.fn().mockResolvedValue(row);
    const update = jest.fn().mockResolvedValue({});
    const ancestors = jest.fn().mockResolvedValue([
      {
        id: 'in',
        type: 'country',
        code: 'IN',
        name: 'India',
        has_boundary: true,
      },
      { id: 'b1', type: 'block', code: '010101', name: 'Kupwara', lat: 1 },
    ]);
    const explainerQuery = jest.fn().mockResolvedValue(explainerRows);
    const ctrl = makeController({
      mediaRepo: makeRepo({ manager: { query: explainerQuery } }),
      userSvc: { getPublicProfileRow, update },
      geoSvc: { ancestors },
    });
    return { ctrl, getPublicProfileRow, update, ancestors, explainerQuery };
  }

  it('GET :id/public returns exactly the forwardable allow-list — never external_id, staff_notes or password_hash', async () => {
    const { ctrl } = setup({
      ...ROW,
      staff_notes: 'secret',
      password_hash: 'hash',
    });
    const out = await ctrl.publicProfile('u1');
    expect(Object.keys(out).sort()).toEqual(
      [
        'ancestors',
        'avatar_seed',
        'explainer_url',
        'geo_entity',
        'id',
        'name',
        'role_title',
        'share_link',
        'spotlight_message',
      ].sort(),
    );
    // The phone number appears ONLY inside share_link (/r/<external_id>),
    // by design — never as its own field.
    expect(JSON.stringify(out)).not.toMatch(
      /external_id|staff_notes|password_hash/,
    );
    expect(out).toMatchInlineSnapshot(`
     {
       "ancestors": [
         {
           "code": "IN",
           "id": "in",
           "name": "India",
           "type": "country",
         },
         {
           "code": "010101",
           "id": "b1",
           "name": "Kupwara",
           "type": "block",
         },
       ],
       "avatar_seed": "u1",
       "explainer_url": "https://wa/explainer.mp4",
       "geo_entity": {
         "code": "01010100101",
         "has_boundary": false,
         "id": "g1",
         "lat": 34.5,
         "lng": 74.4,
         "name": "PS Kupwara",
         "type": "school",
       },
       "id": "u1",
       "name": "Asha Kumari",
       "role_title": "Teacher",
       "share_link": "https://dashboard.lifteracy.ai/r/919876543210",
       "spotlight_message": "Read daily!",
     }
    `);
  });

  it('404s when the account is not an active staff account', async () => {
    const { ctrl, update } = setup(null);
    await expect(ctrl.publicProfile('u1')).rejects.toThrow(NotFoundException);
    await expect(ctrl.patchProfile('u1', { name: 'x' })).rejects.toThrow(
      NotFoundException,
    );
    expect(update).not.toHaveBeenCalled();
  });

  it('resolves explainer_url from the lifteracy-explainer stid (ready, not rolled back, video preferred) and memoises the hit', async () => {
    const { ctrl, explainerQuery } = setup();
    await expect(ctrl.publicProfile('u1')).resolves.toEqual(
      expect.objectContaining({ explainer_url: EXPLAINER_URL }),
    );
    const [sql, params] = explainerQuery.mock.calls[0];
    expect(params).toEqual(['lifteracy-explainer']);
    expect(sql).toMatch(/status = 'ready'/);
    expect(sql).toMatch(/rolled_back = false/);
    expect(sql).toMatch(/wa_media_url IS NOT NULL/);
    expect(sql).toMatch(/ORDER BY \(media_type = 'video'\) DESC/);
    // Memoised for the process lifetime: one query however many page loads.
    await ctrl.publicProfile('u1');
    expect(explainerQuery).toHaveBeenCalledTimes(1);
  });

  it('explainer_url is null (warn, never throws, not memoised) when the clip is unseeded or the lookup fails', async () => {
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    try {
      const unseeded = setup(ROW, []);
      await expect(unseeded.ctrl.publicProfile('u1')).resolves.toEqual(
        expect.objectContaining({ explainer_url: null }),
      );
      // A miss must keep re-querying: seeding the clip later must not need a
      // redeploy to take effect.
      await unseeded.ctrl.publicProfile('u1');
      expect(unseeded.explainerQuery).toHaveBeenCalledTimes(2);
      expect(warn.mock.calls.map((c) => String(c[0])).join('\n')).toMatch(
        /No ready media for lifteracy-explainer/,
      );

      const broken = setup();
      broken.explainerQuery.mockRejectedValue(new Error('db down'));
      await expect(broken.ctrl.publicProfile('u1')).resolves.toEqual(
        expect.objectContaining({ explainer_url: null }),
      );
      expect(warn.mock.calls.map((c) => String(c[0])).join('\n')).toMatch(
        /Explainer lookup failed .*db down/,
      );
    } finally {
      warn.mockRestore();
    }
  });

  it('PATCH :id/profile strips HTML, bounds every field, writes through UserService.update (cache eviction) and returns the public shape', async () => {
    const { ctrl, update } = setup();
    const out = await ctrl.patchProfile('u1', {
      name: '  <b>Asha</b> Devi ',
      spotlight_message:
        '<script>alert(1)</script>Keep <i>reading</i>&nbsp;every day  ',
      avatar_seed: 'seed-123',
    });
    expect(update).toHaveBeenCalledWith({
      id: 'u1',
      new_name: 'Asha Devi',
      new_spotlight_message: 'alert(1)Keep reading every day',
      new_avatar_seed: 'seed-123',
    });
    expect(Object.keys(out)).not.toContain('external_id');

    await ctrl.patchProfile('u1', { spotlight_message: '' });
    expect(update).toHaveBeenLastCalledWith({
      id: 'u1',
      new_spotlight_message: null,
    });

    // Nested-tag bypass and stray brackets can never leave markup behind.
    await ctrl.patchProfile('u1', {
      spotlight_message: '<scr<script>ipt>alert(1)</scr</script>ipt> a < b > c',
    });
    const saved = update.mock.calls.at(-1)![0].new_spotlight_message as string;
    expect(saved).not.toMatch(/[<>]/);
    expect(saved).not.toMatch(/script/i);

    for (const body of [
      { name: '' },
      { name: 'x'.repeat(81) },
      { spotlight_message: 'x'.repeat(301) },
      { avatar_seed: 'bad seed!' },
      { avatar_seed: 'x'.repeat(65) },
      {},
    ]) {
      await expect(ctrl.patchProfile('u1', body as never)).rejects.toThrow(
        BadRequestException,
      );
    }
  });

  it('PATCH :id/profile on a STUDENT (class-view rename): name only, uuid only, writes new_name, returns {id, name}', async () => {
    const studentId = '5c2a6f0e-1a2b-4c3d-9e8f-0a1b2c3d4e5f';
    const student = {
      id: studentId,
      role: 'student',
      deleted_at: null,
      name: null,
    };
    const findByIdOrExternalId = jest.fn().mockResolvedValue(student);
    const update = jest.fn().mockResolvedValue(student);
    const ctrl = makeController({
      userSvc: {
        getPublicProfileRow: jest.fn().mockResolvedValue(null),
        findByIdOrExternalId,
        update,
      },
    });
    await expect(
      ctrl.patchProfile(studentId, { name: ' <b>Rani</b> Devi ' }),
    ).resolves.toEqual({ id: studentId, name: 'Rani Devi' });
    expect(update).toHaveBeenCalledWith({
      id: studentId,
      new_name: 'Rani Devi',
    });
    // never spotlight / avatar for a student
    for (const body of [
      { spotlight_message: 'hi' },
      { avatar_seed: 'seed-1' },
      { name: 'Rani', avatar_seed: 'seed-1' },
    ]) {
      await expect(ctrl.patchProfile(studentId, body as never)).rejects.toThrow(
        BadRequestException,
      );
    }
    expect(update).toHaveBeenCalledTimes(1);
    // a phone-shaped id is never looked up; a non-student / deleted / unknown user is 404
    await expect(
      ctrl.patchProfile('919876543210', { name: 'Rani' }),
    ).rejects.toThrow(NotFoundException);
    expect(findByIdOrExternalId).not.toHaveBeenCalledWith('919876543210');
    findByIdOrExternalId.mockResolvedValueOnce({
      ...student,
      deleted_at: new Date(),
    });
    await expect(
      ctrl.patchProfile(studentId, { name: 'Rani' }),
    ).rejects.toThrow(NotFoundException);
    findByIdOrExternalId.mockResolvedValueOnce(null);
    await expect(
      ctrl.patchProfile(studentId, { name: 'Rani' }),
    ).rejects.toThrow(NotFoundException);
  });
});

// ─── Personal data follows the viewer ──────────────────────────────────────

describe('UserController — PII by viewer', () => {
  const STUDENT_ID = '5c2a6f0e-1a2b-4c3d-9e8f-0a1b2c3d4e5f';
  const TEACHER = {
    kind: 'user' as const,
    id: '7d1b2c3e-4f5a-4b6c-8d7e-9f0a1b2c3d4e',
  };
  const user = {
    id: STUDENT_ID,
    name: 'Rani Devi',
    external_id: '919999990001',
  };
  const media = [
    {
      id: 'm1',
      created_at: new Date('2026-04-27T10:00:00Z'),
      s3_key: 's3-1',
      media_details: { duration_ms: 12_000 },
    },
    { id: 'm2', created_at: new Date('2026-04-27T09:00:00Z'), s3_key: null },
  ];
  const transcripts = [
    {
      id: 't1',
      input_media_id: 'm1',
      text: 'mera naam Rani hai, 9876543210',
      source: 'sarvam',
      created_at: new Date(),
    },
  ];
  function make(canSee: boolean) {
    const piiAccess = {
      canSee: jest.fn().mockResolvedValue(canSee),
      visibleTo: jest.fn(),
    };
    const ctrl = makeController({
      userRepo: makeRepo({ findOneBy: jest.fn().mockResolvedValue(user) }),
      mediaRepo: makeRepo({
        manager: mediaManager(media),
        createQueryBuilder: jest.fn().mockReturnValue(makeQB(transcripts)),
      }),
      lessonStateRepo: makeRepo({
        createQueryBuilder: jest.fn().mockReturnValue(makeQB([])),
      }),
      scoreRepo: makeRepo({
        manager: { query: jest.fn().mockResolvedValue([]) },
      }),
      piiAccess,
    });
    return { ctrl, piiAccess };
  }

  it('media: the viewer directly above the student sees name + phone as stored, pii full', async () => {
    const { ctrl, piiAccess } = make(true);
    const out = await ctrl.userMedia(STUDENT_ID, undefined, undefined, TEACHER);
    expect(piiAccess.canSee).toHaveBeenCalledWith(TEACHER, STUDENT_ID);
    expect(out.user).toEqual({
      name: 'Rani Devi',
      phone: '919999990001',
      pii: 'full',
    });
  });

  it('media: anyone else gets name and phone masked and pii masked; the rows themselves are unchanged', async () => {
    const { ctrl } = make(false);
    const out = await ctrl.userMedia(STUDENT_ID, undefined, undefined, TEACHER);
    expect(out.user).toEqual({ name: 'R...i', phone: '9...1', pii: 'masked' });
    expect(out.media.map((m) => [m.id, m.has_audio])).toEqual([
      ['m1', true],
      ['m2', false],
    ]);
  });

  it('media: the general public (anonymous viewer) gets no name or phone at all', async () => {
    const { ctrl } = make(false);
    const out = await ctrl.userMedia(STUDENT_ID);
    expect(out.user).toEqual({ name: '', phone: '', pii: 'masked' });
  });

  it('media: transcripts are censored for EVERY viewer — spoken phone numbers, "mera naam …" and the student’s own name', async () => {
    for (const canSee of [true, false]) {
      const { ctrl } = make(canSee);
      const out = await ctrl.userMedia(
        STUDENT_ID,
        undefined,
        undefined,
        TEACHER,
      );
      expect(out.media[0].transcripts).toEqual([
        expect.objectContaining({
          text: 'mera naam [removed] hai, [removed]',
          redactions: 2,
          source: 'sarvam',
        }),
      ]);
    }
  });

  it('media: the general public (anonymous viewer) gets no transcripts at all; the rows themselves stay', async () => {
    const { ctrl } = make(false);
    const out = await ctrl.userMedia(STUDENT_ID, undefined, undefined, {
      kind: 'anonymous',
    });
    expect(out.media.map((m) => [m.id, m.transcripts])).toEqual([
      ['m1', []],
      ['m2', []],
    ]);
  });

  it('PATCH :id/profile on a student: 403 unless the viewer is directly above them; the rename itself unchanged', async () => {
    const student = {
      id: STUDENT_ID,
      role: 'student',
      deleted_at: null,
      name: null,
    };
    const update = jest.fn().mockResolvedValue(student);
    const canSee = jest.fn().mockResolvedValue(false);
    const ctrl = makeController({
      userSvc: {
        getPublicProfileRow: jest.fn().mockResolvedValue(null),
        findByIdOrExternalId: jest.fn().mockResolvedValue(student),
        update,
      },
      piiAccess: { canSee, visibleTo: jest.fn() },
    });
    await expect(
      ctrl.patchProfile(STUDENT_ID, { name: 'Rani' }),
    ).rejects.toThrow(ForbiddenException);
    await expect(
      ctrl.patchProfile(STUDENT_ID, { name: 'Rani' }, TEACHER),
    ).rejects.toThrow(ForbiddenException);
    expect(canSee).toHaveBeenLastCalledWith(TEACHER, STUDENT_ID);
    expect(update).not.toHaveBeenCalled();

    canSee.mockResolvedValue(true);
    await expect(
      ctrl.patchProfile(STUDENT_ID, { name: 'Rani' }, TEACHER),
    ).resolves.toEqual({
      id: STUDENT_ID,
      name: 'Rani',
    });
    expect(update).toHaveBeenCalledWith({ id: STUDENT_ID, new_name: 'Rani' });
  });

  it('GET :id/literacy-test-scores: staff may use a phone; a link holder or anonymous caller must use a uuid', async () => {
    const getLiteracyTestScores = jest.fn().mockResolvedValue({ ok: true });
    const ctrl = makeController({ userSvc: { getLiteracyTestScores } });
    await expect(
      ctrl.literacyTestScores('919999990001', STAFF),
    ).resolves.toEqual({ ok: true });
    await expect(ctrl.literacyTestScores(STUDENT_ID, TEACHER)).resolves.toEqual(
      { ok: true },
    );
    await expect(
      ctrl.literacyTestScores('919999990001', TEACHER),
    ).rejects.toThrow(BadRequestException);
    await expect(ctrl.literacyTestScores('919999990001')).rejects.toThrow(
      BadRequestException,
    );
    expect(getLiteracyTestScores).toHaveBeenCalledTimes(2);
  });
});
