// End-to-end over a real, migrated Postgres: the inbound processor, lesson,
// ASER, score, user and media services are the real ones; only WhatsApp, the
// bucket and speech-to-text are stand-ins. Skipped unless TEST_DATABASE_URL
// is set (CI has no database):
//
//   createdb pp_test
//   DATABASE_URL=postgres://localhost/pp_test npm run build && npm run migration:run:prod
//   TEST_DATABASE_URL=postgres://localhost/pp_test \
//     BULLMQ_REDIS_URL=redis://localhost:6379 npx jest --forceExit device-children.db
//
// It writes rows, so never point it at a shared database.
process.env.DASHBOARD_PUBLIC_URL = 'https://dashboard.example';
process.env.ONBOARDING_CUTOFF = '2020-01-01T00:00:00Z';
process.env.LOG_PII_HMAC_KEY ??= 'a'.repeat(64);
process.env.BULLMQ_REDIS_URL ??= 'redis://localhost:6379';

jest.mock('uuid', () => ({
  v4: () => jest.requireActual<typeof import('crypto')>('crypto').randomUUID(),
  validate: (v: string) => /^[0-9a-f-]{36}$/i.test(v),
}));

// No tracer is registered here, and some services refuse an empty carrier.
jest.mock('../otel/otel', () => ({
  ...jest.requireActual<typeof import('../otel/otel')>('../otel/otel'),
  injectCarrier: () => ({ traceparent: 't' }),
  injectCarrierFromContext: () => ({ traceparent: 't' }),
}));

import { Readable } from 'stream';
import { DataSource } from 'typeorm';
import { AppDataSource } from '../interfaces/database/data-source';
import { processWabotInboundJob } from '../interfaces/wabot/inbound/inbound.processor';
import { UserEntity } from '../users/user.entity';
import { UserService } from '../users/user.service';
import { UserActivityService } from '../users/user-activity.service';
import { ScoreService } from '../literacy/score/score.service';
import { AserService } from '../literacy/aser/aser.service';
import { LiteracyLessonService } from '../literacy/literacy-lesson/literacy-lesson.service';
import { LiteracyLessonStateEntity } from '../literacy/literacy-lesson/literacy-lesson-state.entity';
import { MediaMetaDataService } from '../media-meta-data/media-meta-data.service';
import { MediaMetaDataEntity } from '../media-meta-data/media-meta-data.entity';
import { getActiveUsers } from '../notifier/notifier.utils';
import { DeviceChildrenService } from './device-children.service';
import { processDeviceAudioPurgeJob } from './device-audio-purge.processor';

const url = process.env.TEST_DATABASE_URL;
const withDb = url ? describe : describe.skip;

withDb('shared phones, over a real database', () => {
  let db: DataSource;
  let users: UserService;
  let devices: DeviceChildrenService;
  let media: MediaMetaDataService;
  let lessons: LiteracyLessonService;
  let activity: UserActivityService;
  const bucket = new Map<string, Buffer>();
  const sent: { to: string; consecutive?: boolean; media: any[] }[] = [];
  let transcript = 'x';
  let n = 0;
  const cache = {
    get: jest.fn().mockResolvedValue(null),
    set: jest.fn().mockResolvedValue(undefined),
    del: jest.fn().mockResolvedValue(undefined),
  } as any;
  const mediaBucket = {
    stream: jest.fn(async (s: AsyncIterable<Buffer>) => {
      const key = `k${String(++n)}`;
      for await (const chunk of s) bucket.set(key, chunk);
      return key;
    }),
    delete: jest.fn(async (key: string) => void bucket.delete(key)),
  } as any;
  const wabot = {
    sendMessage: jest.fn(async (o: any) => {
      sent.push({
        to: o.user_external_id,
        consecutive: o.consecutive,
        media: o.media,
      });
      return { status: 200, body: { delivered: true } };
    }),
    downloadMedia: jest.fn(async () => ({
      stream: Readable.from([Buffer.from('voice')]),
      content_type: 'audio/aac',
    })),
  } as any;
  const stt = {
    run: jest.fn(async (_b: Buffer, parent: any) =>
      db.getRepository(MediaMetaDataEntity).save({
        media_type: 'text',
        source: 'sarvam',
        status: 'ready',
        text: transcript,
        input_media_id: parent.id,
        user_id: parent.user_id,
      } as any),
    ),
  } as any;

  const phone = () =>
    `9198${String(10_000_000 + Math.floor(Math.random() * 8e7))}`;

  async function send(
    from: string,
    message: Record<string, unknown>,
    consecutive = false,
  ) {
    sent.length = 0;
    await processWabotInboundJob(
      {
        data: {
          otel: { carrier: {} },
          consecutive,
          message: {
            from,
            id: `w${String(++n)}`,
            timestamp: String(Math.floor(Date.now() / 1000)),
            ...message,
          },
        },
        attemptsMade: 0,
        opts: { attempts: 1 },
      } as any,
      users,
      media,
      lessons,
      wabot,
      activity,
      { recordSent: jest.fn() } as any,
      {
        handleTurn: jest.fn().mockResolvedValue({
          stateTransitionIds: [],
          texts: ['onboarding question'],
        }),
      } as any,
      devices,
    );
    return sent[0];
  }
  const text = (from: string, body: string, consecutive = false) =>
    send(from, { type: 'text', text: { body } }, consecutive);
  const voice = (from: string, said: string) => {
    transcript = said;
    return send(from, {
      type: 'audio',
      audio: { url: `u-${phone()}-${String(++n)}` },
    });
  };
  const tap = (from: string, id: string, consecutive = false) =>
    send(
      from,
      {
        type: 'interactive',
        interactive: { type: 'list_reply', list_reply: { id } },
      },
      consecutive,
    );
  const one = async (sql: string, params: unknown[]) =>
    (await db.query(sql, params))[0];
  const newDevice = (role: 'field_device' | 'education_official') =>
    users.createStaff({
      role,
      name: role,
      external_id: phone(),
      geo_entity_id: null,
      role_title: null,
    } as any);
  const lastLesson = (userId: string) =>
    one(
      `SELECT word, level, snapshot->'context'->'aser' AS aser FROM literacy_lesson_states
       WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [userId],
    );
  const idOf = async (device: string, name: string) =>
    (await devices.list(device)).find((c) => c.name === name)!.id;

  beforeAll(async () => {
    db = new DataSource({
      ...AppDataSource.options,
      url,
      migrations: [],
    } as any);
    await db.initialize();
    await db.query(
      `INSERT INTO letters (grapheme)
       SELECT g FROM unnest($1::text[]) g
       WHERE NOT EXISTS (SELECT 1 FROM letters WHERE grapheme = g)`,
      [['क', 'ब', 'र', 'स', 'न', 'म', 'ल', 'ज', 'घ', 'ा', 'ी', 'ु', 'े', 'ो']],
    );
    const scores = new ScoreService(db);
    users = new UserService(
      db.getRepository(UserEntity),
      db,
      cache,
      scores,
      mediaBucket,
    );
    media = new MediaMetaDataService(
      db.getRepository(MediaMetaDataEntity),
      db,
      cache,
      users,
      wabot,
      mediaBucket,
      stt,
      stt,
      stt,
      stt,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );
    jest.spyOn(media, 'findMediaByStateTransitionId').mockResolvedValue({
      video: { id: 'v', wa_media_url: 'v', media_details: null },
    } as any);
    lessons = new LiteracyLessonService(
      db.getRepository(LiteracyLessonStateEntity),
      db,
      scores,
      new AserService(db),
    );
    activity = { getTodayActiveTime: async () => ({}) } as any;
    devices = new DeviceChildrenService(db, users);
  });
  afterAll(async () => {
    await db?.destroy();
  });

  it('adds a child with starting scores and the ASER test, on her own record', async () => {
    const teacher = await newDevice('education_official');
    const reply = await text(teacher.external_id, 'Child Insha 6');
    expect(reply.to).toBe(teacher.external_id);
    expect(reply.media[0].body).toContain('Now reading: Insha');
    expect(reply.media.length).toBeGreaterThan(1);

    const id = await idOf(teacher.id, 'Insha');
    const child = await one(`SELECT * FROM users WHERE id = $1`, [id]);
    expect(child).toMatchObject({
      role: 'student',
      external_id: `child:${id}`,
      referrer_user_id: teacher.id,
      recording_permissions_obtained_at: null,
    });
    const seeds = await one(
      `SELECT COUNT(*)::int AS c FROM scores WHERE user_id = $1`,
      [id],
    );
    expect(seeds.c).toBeGreaterThan(0);
    expect((await lastLesson(id)).aser).toMatchObject({
      run: 1,
      status: 'in_progress',
    });
  });

  it('typing the same child again does not add her twice', async () => {
    const d = await newDevice('field_device');
    await text(d.external_id, 'Child Insha 6');
    await text(d.external_id, 'child  INSHA');
    await text(d.external_id, 'Child Insha 7');
    expect(await devices.list(d.id)).toHaveLength(1);
    await text(d.external_id, 'Child Insha 11');
    expect(await devices.list(d.id)).toHaveLength(2);
    // Two Inshas and no age: ask, do not guess.
    expect((await text(d.external_id, 'Child Insha')).media[0].type).toBe(
      'list',
    );
    // Unknown and no age: explain.
    expect((await text(d.external_id, 'Child Ravi')).media[0].body).toContain(
      'Child Insha 6',
    );
  });

  it('Swap lists the children; a tap hands over, and each keeps their own level, letters and test', async () => {
    const d = await newDevice('field_device');
    await text(d.external_id, 'Child Insha 6');
    await text(d.external_id, 'Child Ravi 7');
    const insha = await idOf(d.id, 'Insha');
    const ravi = await idOf(d.id, 'Ravi');
    await db.query(
      `INSERT INTO media_metadata (id, media_type, source, status, user_id) VALUES (gen_random_uuid(), 'text', 'whatsapp', 'ready', $1)`,
      [insha],
    );
    // Insha is an established level-5 reader, long past her first test.
    await db.query(
      `INSERT INTO literacy_lesson_states (user_id, user_message_id, word, level, snapshot)
       SELECT $1, id, 'नमक', 5, '{"status":"done","context":{}}' FROM media_metadata WHERE user_id = $1 LIMIT 1`,
      [insha],
    );

    const list = (await text(d.external_id, 'Swap')).media[0].list;
    expect(list.rows.map((r: any) => r.title)).toEqual(['Ravi', 'Insha']);

    await voice(d.external_id, 'गलत');
    const raviAnswers = await one(
      `SELECT COUNT(*)::int AS c FROM media_metadata WHERE user_id = $1 AND media_type = 'audio'`,
      [ravi],
    );
    expect(raviAnswers.c).toBe(1);

    const inshaRow = list.rows.find((r: any) => r.title === 'Insha');
    const reply = await tap(d.external_id, inshaRow.id);
    expect(reply.media[0].body).toContain('Now reading: Insha');
    const lesson = await lastLesson(insha);
    expect(Math.abs(lesson.level - 5)).toBeLessThanOrEqual(1);

    await voice(d.external_id, 'गलत');
    const counts = await db.query(
      `SELECT user_id, COUNT(*)::int AS c FROM media_metadata
       WHERE user_id = ANY($1) AND media_type = 'audio' GROUP BY 1`,
      [[insha, ravi]],
    );
    expect(counts.map((r: any) => r.c)).toEqual([1, 1]);
    const all = await db.query(
      `SELECT DISTINCT via_device_user_id AS v FROM media_metadata WHERE user_id = $1 AND media_type = 'audio'`,
      [insha],
    );
    expect(all).toEqual([{ v: d.id }]);
    // The phone's own account gathered nothing.
    const own = await one(
      `SELECT COUNT(*)::int AS c FROM media_metadata WHERE user_id = $1`,
      [d.id],
    );
    expect(own.c).toBe(0);
  });

  it('a swap in the middle of the letter picture restarts the test, it does not fail the child', async () => {
    const d = await newDevice('field_device');
    await text(d.external_id, 'Child Insha 6');
    const insha = await idOf(d.id, 'Insha');
    await voice(d.external_id, 'गलत');
    expect((await lastLesson(insha)).aser.letterImage).toBe('pending');
    await text(d.external_id, 'Child Ravi 7');
    await text(d.external_id, 'Child Insha');
    const aser = (await lastLesson(insha)).aser;
    expect(aser).toMatchObject({
      run: 1,
      status: 'in_progress',
      stage: 'word',
    });
    expect(aser.outcomes).toEqual({});
  });

  it('asks who is reading after 10 quiet minutes, and marks nothing', async () => {
    const d = await newDevice('field_device');
    await text(d.external_id, 'Child Insha 6');
    const insha = await idOf(d.id, 'Insha');
    await db.query(
      `UPDATE device_sessions SET last_message_at = now() - interval '11 minutes' WHERE device_user_id = $1`,
      [d.id],
    );
    expect((await voice(d.external_id, 'क')).media[0].type).toBe('list');
    const c = await one(
      `SELECT COUNT(*)::int AS c FROM media_metadata WHERE user_id = $1 AND media_type = 'audio'`,
      [insha],
    );
    expect(c.c).toBe(0);
  });

  it('new child: the guest leaves nothing behind, listed children are untouched', async () => {
    const d = await newDevice('field_device');
    await text(d.external_id, 'Child Insha 6');
    await voice(d.external_id, 'गलत');
    const insha = await idOf(d.id, 'Insha');
    expect((await text(d.external_id, 'New child')).media[0].body).toContain(
      'deleted within a day',
    );
    await voice(d.external_id, 'गलत');
    const rowsOf = async (id: string) =>
      (
        await one(
          `SELECT (SELECT COUNT(*) FROM media_metadata WHERE user_id = $1)::int
                + (SELECT COUNT(*) FROM literacy_lesson_states WHERE user_id = $1)::int AS c`,
          [id],
        )
      ).c;
    expect(await rowsOf(d.id)).toBeGreaterThan(0);
    const before = await rowsOf(insha);
    const files = bucket.size;
    await text(d.external_id, 'Child Insha');
    expect(await rowsOf(d.id)).toBe(0);
    expect(bucket.size).toBe(files - 1);
    expect(await rowsOf(insha)).toBeGreaterThanOrEqual(before);
  });

  it('a command sent while the last answer is being marked still works; a student’s does not', async () => {
    const d = await newDevice('field_device');
    await text(d.external_id, 'Child Insha 6');
    expect((await text(d.external_id, 'Swap', true)).consecutive).toBe(true);
    const student = await users.create({ external_id: phone() });
    expect(await text(student.external_id, 'Swap', true)).toBeUndefined();
  });

  it('refuses a tapped id that is not on this phone', async () => {
    const d1 = await newDevice('field_device');
    const d2 = await newDevice('field_device');
    await text(d1.external_id, 'Child Insha 6');
    const insha = await idOf(d1.id, 'Insha');
    const reply = await tap(d2.external_id, `device-child:pick:${insha}`);
    expect(reply.media).toHaveLength(1);
    expect(reply.media[0].body).toContain('no longer on this phone');
  });

  it('deletes day-old voice files only, keeps the rest, and spares consented home accounts', async () => {
    const d = await newDevice('field_device');
    await text(d.external_id, 'Child Insha 6');
    await voice(d.external_id, 'गलत');
    const insha = await idOf(d.id, 'Insha');
    const home = await users.create({ external_id: phone() });
    await users.update({
      id: home.id,
      new_birth_year: 2019,
      new_birth_month: 1,
      new_recording_permissions_obtained_at: new Date(),
    });
    await text(d.external_id, `Child Meena 7 ${home.external_id.slice(2)}`);
    await voice(d.external_id, 'गलत');
    const key = (id: string) =>
      one(
        `SELECT s3_key, media_details, id FROM media_metadata WHERE user_id = $1 AND media_type = 'audio'`,
        [id],
      );

    await processDeviceAudioPurgeJob(db, mediaBucket);
    const fresh = await key(insha);
    expect(bucket.has(fresh.s3_key)).toBe(true);

    await db.query(
      `UPDATE media_metadata SET created_at = now() - interval '25 hours' WHERE user_id = ANY($1)`,
      [[insha, home.id]],
    );
    await processDeviceAudioPurgeJob(db, mediaBucket);
    expect(bucket.has(fresh.s3_key)).toBe(false);
    const after = await key(insha);
    expect(after.s3_key).toBeNull();
    expect(after.media_details.audio_deleted_at).toBeTruthy();
    const kept = await one(
      `SELECT (SELECT COUNT(*) FROM media_metadata WHERE input_media_id = $1)::int AS transcripts,
              (SELECT COUNT(*) FROM literacy_lesson_states WHERE user_message_id = $1)::int AS lessons`,
      [fresh.id],
    );
    expect(kept.transcripts).toBeGreaterThan(0);
    expect(kept.lessons).toBe(1);
    expect(bucket.has((await key(home.id)).s3_key)).toBe(true);
  });

  it('a guest nobody follows is gone after a day, transcripts and all', async () => {
    const d = await newDevice('field_device');
    await text(d.external_id, 'New child');
    await voice(d.external_id, 'गलत');
    await db.query(
      `UPDATE media_metadata SET created_at = now() - interval '25 hours' WHERE user_id = $1`,
      [d.id],
    );
    await processDeviceAudioPurgeJob(db, mediaBucket);
    const left = await one(
      `SELECT (SELECT COUNT(*) FROM media_metadata WHERE user_id = $1)::int
            + (SELECT COUNT(*) FROM literacy_lesson_states WHERE user_id = $1)::int AS c`,
      [d.id],
    );
    expect(left.c).toBe(0);
  });

  it('a home number with an account is linked: one record, no second test', async () => {
    const d = await newDevice('field_device');
    const home = await users.create({ external_id: phone(), name: 'इंशा' });
    const reply = await text(
      d.external_id,
      `Child Insha 6 ${home.external_id.slice(2)}`,
    );
    expect(reply.media[0].body).toContain('(इंशा)');
    expect(await idOf(d.id, 'Insha')).toBe(home.id);
    // A sibling on the same number must not share the record.
    const second = await text(
      d.external_id,
      `Child Ravi 8 ${home.external_id.slice(2)}`,
    );
    expect(second.media[0].body).toContain('not linked');
    expect(await idOf(d.id, 'Ravi')).not.toBe(home.id);
  });

  it('a home number that writes in later takes the child’s record over', async () => {
    const teacher = await newDevice('education_official');
    const number = phone();
    await text(teacher.external_id, `Child Insha 6 ${number.slice(2)}`);
    const insha = await idOf(teacher.id, 'Insha');
    await text(number, 'hello');
    const user = await users.find({ external_id: number });
    expect(user!.id).toBe(insha);
    expect(user!.referrer_user_id).toBe(teacher.id);
    // The parent is still asked for permission before anything else.
    expect(users.isOnboarded(user!)).toBe(false);
  });

  it('school use never triggers a nudge to the home phone', async () => {
    const d = await newDevice('field_device');
    await text(d.external_id, 'Child Insha 6');
    await voice(d.external_id, 'गलत');
    const insha = await idOf(d.id, 'Insha');
    const active = await getActiveUsers(db, {
      windowStart: new Date(Date.now() - 86_400_000),
      idleSince: new Date(Date.now() + 60_000),
    });
    expect(active.map((a) => a.user_id)).not.toContain(insha);
  });

  it('joining two existing records keeps every score, orders the tests and leaves one child', async () => {
    const d = await newDevice('field_device');
    const home = await users.create({ external_id: phone(), name: 'Insha' });
    await voiceAsHome(home.id, 'क', -5, 2);
    await text(d.external_id, 'Child Insha 6');
    await voice(d.external_id, 'गलत');
    const child = await idOf(d.id, 'Insha');
    await db.query(
      `INSERT INTO test_results_student (student_id, computed_for, usage_score, usage_attempts) VALUES
       ($1, '2026-12-30', 5, 1), ($1, '2026-12-31', 7, 1), ($2, '2026-12-31', 4, 1)`,
      [child, home.id],
    );
    expect((await devices.overview(d.id)).children[0].home_status).toBe('none');
    // From WhatsApp the number is only noted: joining needs a person.
    const noted = await text(
      d.external_id,
      `Child Insha 6 ${home.external_id.slice(2)}`,
    );
    expect(noted.media[0].body).toContain('confirm the link on the dashboard');
    expect((await devices.overview(d.id)).children[0]).toMatchObject({
      home_status: 'confirm',
      home_account_name: 'Insha',
    });

    // Nor does typing the number on the dashboard join them by itself.
    expect(
      await devices.linkHome(d.id, child, home.external_id, false),
    ).toEqual({ child_id: child, home: 'confirm' });
    expect(await users.find({ id: child })).not.toBeNull();

    const joined = await devices.linkHome(d.id, child, home.external_id, true);
    expect(joined).toEqual({ child_id: home.id, home: 'linked' });
    expect(await users.find({ id: child })).toBeNull();
    // The home score for क survives the school record's newer starting set.
    const ka = await one(
      `SELECT s.score FROM scores s JOIN letters l ON l.id = s.letter_id
       WHERE s.user_id = $1 AND l.grapheme = 'क' ORDER BY s.created_at DESC LIMIT 1`,
      [home.id],
    );
    expect(ka.score).toBe(-5);
    const runs = await db.query(
      `SELECT DISTINCT (snapshot->'context'->'aser'->>'run')::int AS run
       FROM literacy_lesson_states WHERE user_id = $1 ORDER BY 1`,
      [home.id],
    );
    expect(runs.map((r: any) => r.run)).toEqual([1, 2]);
    const usage = await db.query(
      `SELECT usage_score::float AS u FROM test_results_student WHERE student_id = $1 ORDER BY computed_for`,
      [home.id],
    );
    expect(usage.map((r: any) => r.u)).toEqual([5, 11]);
    const view = await devices.overview(d.id);
    expect(view.children).toHaveLength(1);
    expect(view.children[0]).toMatchObject({
      id: home.id,
      home_status: 'linked',
      reading_now: true,
      school_messages: 1,
    });
    // The phone carries straight on.
    await voice(d.external_id, 'गलत');
  });

  // A finished run 1 and one graded letter on the home account, days ago.
  async function voiceAsHome(
    id: string,
    grapheme: string,
    score: number,
    daysAgo: number,
  ) {
    const m = await one(
      `INSERT INTO media_metadata (id, media_type, source, status, user_id, created_at)
       VALUES (gen_random_uuid(), 'audio', 'whatsapp', 'ready', $1, now() - make_interval(days => $2)) RETURNING id`,
      [id, daysAgo],
    );
    await db.query(
      `UPDATE scores SET created_at = now() - interval '10 days' WHERE user_id = $1`,
      [id],
    );
    await db.query(
      `INSERT INTO scores (user_id, letter_id, user_message_id, score, created_at)
       SELECT $1, l.id, $2, $3, now() - make_interval(days => $4) FROM letters l WHERE grapheme = $5`,
      [id, m.id, score, daysAgo, grapheme],
    );
    await db.query(
      `INSERT INTO literacy_lesson_states (user_id, user_message_id, word, snapshot, created_at)
       VALUES ($1, $2, 'घर', '{"status":"done","context":{"aser":{"run":1,"milestone":0,"bank":"A","status":"done","result":"word","used":{"letter":[],"word":[]},"counts":{"letter":{"correct":0,"incorrect":0},"word":{"correct":4,"incorrect":0},"paragraph":{"correct":0,"incorrect":0},"story":{"correct":0,"incorrect":0}},"outcomes":{"word":"passed"}}}}', now() - make_interval(days => $3))`,
      [id, m.id, daysAgo],
    );
  }

  it('imports a sheet: reports each row, adds nobody twice, and can replace the list', async () => {
    const d = await newDevice('field_device');
    const teacher = await newDevice('education_official');
    await text(d.external_id, 'Child Old 9');
    const first = await devices.importChildren(d.id, {
      teacher_phone: teacher.external_id,
      children: [
        { name: 'Insha', age: 6 },
        { name: 'रवि कुमार', age: 7, home_phone: '98765 43210' },
        { name: 'No Age' },
        { name: 'Bad Phone', age: 6, home_phone: '123' },
      ],
      replace: true,
    });
    expect(first.results.map((r) => r.status)).toEqual([
      'added',
      'added',
      'error',
      'error',
    ]);
    expect(first.removed).toBe(0); // a file with errors never shortens the list
    const again = await devices.importChildren(d.id, {
      children: [
        { name: 'Insha', age: 6 },
        { name: 'रवि कुमार', age: 7 },
      ],
      replace: true,
    });
    expect(again.results.every((r) => r.status === 'already_listed')).toBe(
      true,
    );
    expect(again.removed).toBe(1);
    const view = await devices.overview(d.id);
    expect(view.teacher?.id).toBe(teacher.id);
    expect(view.children.map((c) => c.name).sort()).toEqual([
      'Insha',
      'रवि कुमार',
    ]);
    const insha = await users.find({ id: await idOf(d.id, 'Insha') });
    expect(insha!.referrer_user_id).toBe(teacher.id);
  });

  it('a teacher phone that never used the commands works as before', async () => {
    const t = await newDevice('education_official');
    await voice(t.external_id, 'गलत');
    const row = await one(
      `SELECT via_device_user_id AS v FROM media_metadata WHERE user_id = $1 AND media_type = 'audio'`,
      [t.id],
    );
    expect(row.v).toBeNull();
  });
});
