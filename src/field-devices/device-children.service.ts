import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { UserService } from '../users/user.service';
import type { User } from '../users/user.dto';
import { isPhoneless } from '../users/phoneless';
import { aserTestLevel, computeAserTestScores } from '../literacy/aser/aser';
import { canUseTriggers } from '../interfaces/wabot/inbound/trigger-phrases';
import { istYear } from '../onboarding/onboarding.service';
import {
  type HomeNumberOutcome,
  isValidChildAge,
  isValidChildName,
  MAX_CHILD_AGE,
  MIN_CHILD_AGE,
  normaliseHomePhone,
  type PickerChild,
} from './device-commands';
import type {
  DeviceChildRow,
  DeviceChildrenResponse,
  ImportChildrenDto,
  ImportChildrenResponse,
  ImportRowResult,
} from './device-children.dto';

// A named child's turn ends after this much silence: the next voice note may
// be somebody else's, so the bot asks who is reading before it marks it.
export const SESSION_IDLE_MS = 10 * 60_000;

export interface DeviceSession {
  // null = a guest
  child: User | null;
  name: string | null;
  idle: boolean;
}

export type AddChildResult =
  | {
      kind: 'ok';
      childId: string;
      name: string;
      created: boolean;
      home: HomeNumberOutcome | null;
      // The name on the home account just linked, when it has one.
      homeName: string | null;
    }
  // New to this phone, but no age was given.
  | { kind: 'needs-age' }
  // Two listed children share the name and the age does not tell them apart.
  | { kind: 'ambiguous' };

interface ListedChild extends PickerChild {
  external_id: string;
  birth_year: number | null;
  home_phone: string | null;
}

const nameKey = (name: string): string =>
  name.normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase();

@Injectable()
export class DeviceChildrenService {
  private readonly logger = new Logger(DeviceChildrenService.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly userService: UserService,
  ) {}

  // ─── Who is using the phone ───────────────────────────────────────────────

  async session(deviceId: string): Promise<DeviceSession | null> {
    const rows: {
      child_user_id: string | null;
      display_name: string | null;
      idle_ms: number;
    }[] = await this.dataSource.query(
      `SELECT s.child_user_id, c.display_name,
              (EXTRACT(EPOCH FROM now() - s.last_message_at) * 1000)::float8 AS idle_ms
       FROM device_sessions s
       LEFT JOIN device_children c
         ON c.device_user_id = s.device_user_id
        AND c.child_user_id = s.child_user_id
       WHERE s.device_user_id = $1`,
      [deviceId],
    );
    const row = rows[0];
    if (!row) return null;
    const child = row.child_user_id
      ? await this.userService.find({ id: row.child_user_id })
      : null;
    return {
      child,
      name: child ? (row.display_name ?? child.name) : null,
      idle: child !== null && Number(row.idle_ms) > SESSION_IDLE_MS,
    };
  }

  // Hands the phone to a child on its list, or to a guest (null).
  async startSession(deviceId: string, childId: string | null): Promise<void> {
    await this.dataSource.query(
      `INSERT INTO device_sessions (device_user_id, child_user_id, last_message_at)
       VALUES ($1, $2, now())
       ON CONFLICT (device_user_id)
       DO UPDATE SET child_user_id = $2, last_message_at = now()`,
      [deviceId, childId],
    );
    if (childId) {
      await this.dataSource.query(
        `UPDATE device_children SET last_used_at = now()
         WHERE device_user_id = $1 AND child_user_id = $2`,
        [deviceId, childId],
      );
    }
  }

  async touch(deviceId: string): Promise<void> {
    await this.dataSource.query(
      `UPDATE device_sessions SET last_message_at = now() WHERE device_user_id = $1`,
      [deviceId],
    );
  }

  // ─── The phone's list ─────────────────────────────────────────────────────

  // Most recently used first, then by name.
  async list(deviceId: string, now: Date = new Date()): Promise<ListedChild[]> {
    const rows: Omit<ListedChild, 'age'>[] = await this.dataSource.query(
      `SELECT u.id, c.display_name AS name, u.birth_year, u.external_id,
              c.home_phone
       FROM device_children c JOIN users u ON u.id = c.child_user_id
       WHERE c.device_user_id = $1 AND u.deleted_at IS NULL
       ORDER BY c.last_used_at DESC NULLS LAST, c.display_name, u.id`,
      [deviceId],
    );
    return rows.map((r) => ({
      ...r,
      age: r.birth_year === null ? null : istYear(now) - r.birth_year,
    }));
  }

  async findListed(
    deviceId: string,
    childId: string,
  ): Promise<ListedChild | null> {
    return (await this.list(deviceId)).find((c) => c.id === childId) ?? null;
  }

  // Finds the child on the phone's list, or adds them. Never joins two
  // existing records: a mistyped digit must not mix two children's results
  // (that takes a person on the dashboard, linkHome).
  async addChild(
    device: User,
    input: { name: string; age: number | null; homePhone: string | null },
  ): Promise<AddChildResult> {
    const { age, homePhone } = input;
    const name = input.name.replace(/\s+/g, ' ').trim();
    const listed = await this.list(device.id);

    // Ages are kept as a birth year, so "6" may read back as 7 after New Year.
    const sameName = listed.filter((c) => nameKey(c.name) === nameKey(name));
    const near = sameName.filter(
      (c) => age === null || c.age === null || Math.abs(c.age - age) <= 1,
    );
    const exact = near.filter((c) => c.age === age);
    const match =
      near.length === 1 ? near[0] : exact.length === 1 ? exact[0] : null;
    if (!match && near.length > 1) return { kind: 'ambiguous' };

    if (match) {
      let home: HomeNumberOutcome | null = null;
      if (homePhone && match.external_id === homePhone) home = 'linked';
      else if (homePhone) {
        const outcome = await this.homeAccount(homePhone, listed);
        home = !isPhoneless(match.external_id) ? 'refused' : outcome.kind;
        if (home !== 'refused') {
          await this.saveHomePhone(device.id, match.id, homePhone);
        }
      }
      return {
        kind: 'ok',
        childId: match.id,
        name: match.name,
        created: false,
        home,
        homeName: null,
      };
    }

    const account = homePhone
      ? await this.homeAccount(homePhone, listed)
      : null;
    if (account?.kind === 'confirm') {
      // Already reads at home: use that record, so level and letters carry on.
      await this.putOnList(device.id, account.user.id, name, homePhone);
      return {
        kind: 'ok',
        childId: account.user.id,
        name,
        created: true,
        home: 'linked',
        homeName: account.user.name,
      };
    }
    if (age === null) return { kind: 'needs-age' };

    const child = await this.userService.createPhoneless({
      name,
      birthYear: istYear() - age,
      referrer_user_id:
        device.role === 'education_official'
          ? device.id
          : device.referrer_user_id,
    });
    await this.putOnList(
      device.id,
      child.id,
      name,
      account?.kind === 'waiting' ? homePhone : null,
    );
    return {
      kind: 'ok',
      childId: child.id,
      name,
      created: true,
      home: account?.kind ?? null,
      homeName: null,
    };
  }

  // What stands at a home number: nobody yet ('waiting'), a student who can
  // be linked ('confirm'), or an account that cannot be ('refused': staff, or
  // a child already on this phone — siblings sharing one home number).
  private async homeAccount(
    homePhone: string,
    listed: readonly ListedChild[],
  ): Promise<
    { kind: 'waiting' } | { kind: 'refused' } | { kind: 'confirm'; user: User }
  > {
    const user = await this.userService.find({ external_id: homePhone });
    if (!user) return { kind: 'waiting' };
    const student = user.role === null || user.role === 'student';
    if (!student || user.deleted_at || listed.some((c) => c.id === user.id)) {
      return { kind: 'refused' };
    }
    return { kind: 'confirm', user };
  }

  private async putOnList(
    deviceId: string,
    childId: string,
    name: string,
    homePhone: string | null,
  ): Promise<void> {
    await this.dataSource.query(
      `INSERT INTO device_children (device_user_id, child_user_id, display_name, home_phone)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (device_user_id, child_user_id) DO NOTHING`,
      [deviceId, childId, name, homePhone],
    );
  }

  private async saveHomePhone(
    deviceId: string,
    childId: string,
    homePhone: string,
  ): Promise<void> {
    await this.dataSource.query(
      `UPDATE device_children SET home_phone = $3
       WHERE device_user_id = $1 AND child_user_id = $2`,
      [deviceId, childId, homePhone],
    );
  }

  // ─── Home phones ──────────────────────────────────────────────────────────

  // A number the bot has never seen has just written in. If staff gave it as
  // exactly one child's home number, that child's record becomes this
  // number's account and carries on there. The parent still goes through the
  // full onboarding (consent, name, age). Null = nobody is waiting for it.
  async adoptForHomePhone(
    phone: string,
    referrerExternalId: string | undefined,
  ): Promise<User | null> {
    const rows: { id: string }[] = await this.dataSource.query(
      `SELECT DISTINCT u.id
       FROM device_children c JOIN users u ON u.id = c.child_user_id
       WHERE c.home_phone = $1 AND u.external_id = 'child:' || u.id::text
         AND u.deleted_at IS NULL`,
      [phone],
    );
    if (rows.length !== 1) return null;
    const adopted = await this.userService.update({
      id: rows[0].id,
      new_external_id: phone,
      ...(referrerExternalId && {
        new_referrer_external_id: referrerExternalId,
      }),
    });
    if (adopted) this.logger.log(`adopt: child ${adopted.id} got a home phone`);
    return adopted;
  }

  // Dashboard: set a child's home number and, only when told to `join`, merge
  // the two records if that number has an account. That cannot be undone.
  async linkHome(
    deviceId: string,
    childId: string,
    rawPhone: string,
    join: boolean,
  ): Promise<{ child_id: string; home: HomeNumberOutcome }> {
    await this.device(deviceId);
    const homePhone = normaliseHomePhone(rawPhone);
    if (!homePhone) {
      throw new BadRequestException('Not a valid Indian mobile number');
    }
    const listed = await this.list(deviceId);
    const child = listed.find((c) => c.id === childId);
    if (!child) throw new NotFoundException('Child is not on this phone');
    if (child.external_id === homePhone) {
      return { child_id: child.id, home: 'linked' };
    }
    if (!isPhoneless(child.external_id)) {
      throw new BadRequestException(
        'This child is already linked to another home number',
      );
    }
    const account = await this.homeAccount(homePhone, listed);
    if (account.kind === 'refused') {
      throw new BadRequestException(
        'That number belongs to a staff account or to another child on this phone',
      );
    }
    await this.saveHomePhone(deviceId, childId, homePhone);
    if (account.kind === 'waiting') {
      return { child_id: child.id, home: 'waiting' };
    }
    if (!join) return { child_id: child.id, home: 'confirm' };
    await this.merge(child.id, account.user);
    return { child_id: account.user.id, home: 'linked' };
  }

  // Moves everything the phoneless child has done onto the home account and
  // deletes the empty record. Level, letter scores and ASER state are read as
  // "the latest row", so moving the rows is the whole sync.
  private async merge(childId: string, home: User): Promise<void> {
    await this.dataSource.transaction(async (m: EntityManager) => {
      const [child]: {
        external_id: string;
        referrer_user_id: string | null;
      }[] = await m.query(
        `SELECT external_id, referrer_user_id FROM users WHERE id = $1 FOR UPDATE`,
        [childId],
      );
      if (!child || !isPhoneless(child.external_id)) {
        throw new BadRequestException('This child cannot be linked');
      }
      // ASER runs are numbered per child from 1: renumber both children's in
      // the order they happened, or run 1 of one would replace run 1 of the
      // other.
      await m.query(
        `WITH runs AS (
           SELECT user_id, snapshot->'context'->'aser'->>'run' AS run,
                  ROW_NUMBER() OVER (ORDER BY MIN(created_at)) AS new_run
           FROM literacy_lesson_states
           WHERE user_id IN ($1, $2)
             AND snapshot->'context'->'aser'->>'run' IS NOT NULL
           GROUP BY user_id, snapshot->'context'->'aser'->>'run'
         )
         UPDATE literacy_lesson_states l
         SET snapshot = jsonb_set(l.snapshot, '{context,aser,run}', to_jsonb(r.new_run::int))
         FROM runs r
         WHERE l.user_id = r.user_id
           AND l.snapshot->'context'->'aser'->>'run' = r.run`,
        [childId, home.id],
      );
      // Starting scores carry no message. A second set would be newer than
      // the home account's real scores and so reset them.
      await m.query(
        `DELETE FROM scores WHERE user_id = $1 AND user_message_id IS NULL`,
        [childId],
      );
      for (const table of [
        'scores',
        'literacy_lesson_states',
        'media_metadata',
        'outbound_messages',
      ]) {
        await m.query(`UPDATE ${table} SET user_id = $2 WHERE user_id = $1`, [
          childId,
          home.id,
        ]);
      }
      // Nightly rows, one per day: add the school minutes to a day both have.
      await m.query(
        `UPDATE test_results_student h
         SET usage_score = COALESCE(h.usage_score, 0) + c.usage_score,
             usage_passed = COALESCE(h.usage_passed, false) OR COALESCE(c.usage_passed, false),
             usage_attempts = h.usage_attempts + c.usage_attempts
         FROM test_results_student c
         WHERE h.student_id = $2 AND c.student_id = $1
           AND h.computed_for = c.computed_for AND c.usage_score IS NOT NULL`,
        [childId, home.id],
      );
      await m.query(
        `UPDATE test_results_student c SET student_id = $2
         WHERE c.student_id = $1 AND NOT EXISTS (
           SELECT 1 FROM test_results_student h
           WHERE h.student_id = $2 AND h.computed_for = c.computed_for)`,
        [childId, home.id],
      );
      await m.query(
        `UPDATE device_children c SET child_user_id = $2
         WHERE c.child_user_id = $1 AND NOT EXISTS (
           SELECT 1 FROM device_children h
           WHERE h.child_user_id = $2 AND h.device_user_id = c.device_user_id)`,
        [childId, home.id],
      );
      await m.query(
        `UPDATE device_sessions SET child_user_id = $2 WHERE child_user_id = $1`,
        [childId, home.id],
      );
      await m.query(
        `UPDATE users SET referrer_user_id = $2
         WHERE id = $1 AND referrer_user_id IS NULL AND $2::uuid IS NOT NULL`,
        [home.id, child.referrer_user_id],
      );
      await m.query(`DELETE FROM users WHERE id = $1`, [childId]);
    });
    await this.userService.invalidateCache(home);
    await this.userService.invalidateCache({
      id: childId,
      external_id: `child:${childId}`,
    });
    this.logger.log(`merge: child ${childId} → home account ${home.id}`);
  }

  // ─── Dashboard ────────────────────────────────────────────────────────────

  // The account must be a phone the child commands work on.
  private async device(deviceId: string): Promise<User> {
    const device = await this.userService.find({ id: deviceId });
    if (!device || !canUseTriggers(device.role)) {
      throw new NotFoundException('Not a field device or teacher phone');
    }
    return device;
  }

  async overview(deviceId: string): Promise<DeviceChildrenResponse> {
    const device = await this.device(deviceId);
    const teacher =
      device.role === 'education_official'
        ? device
        : device.referrer_user_id
          ? await this.userService.find({ id: device.referrer_user_id })
          : null;
    const listed = await this.list(deviceId);
    const ids = listed.map((c) => c.id);
    const stats: {
      child_user_id: string;
      last_used_at: Date | null;
      reading_now: boolean;
      level: number | null;
      school_messages: number;
      home_messages: number;
      account_id: string | null;
      account_name: string | null;
    }[] = await this.dataSource.query(
      `SELECT c.child_user_id, c.last_used_at,
              COALESCE(s.child_user_id = c.child_user_id, false) AS reading_now,
              l.level, m.school_messages, m.home_messages,
              a.id AS account_id, a.name AS account_name
       FROM device_children c
       LEFT JOIN device_sessions s ON s.device_user_id = c.device_user_id
       LEFT JOIN users a ON a.external_id = c.home_phone
         AND COALESCE(a.role, 'student') = 'student' AND a.deleted_at IS NULL
       LEFT JOIN LATERAL (
         SELECT level FROM literacy_lesson_states
         WHERE user_id = c.child_user_id AND level IS NOT NULL
         ORDER BY created_at DESC LIMIT 1
       ) l ON true
       LEFT JOIN LATERAL (
         SELECT COUNT(*) FILTER (WHERE via_device_user_id IS NOT NULL)::int AS school_messages,
                COUNT(*) FILTER (WHERE via_device_user_id IS NULL)::int AS home_messages
         FROM media_metadata
         WHERE user_id = c.child_user_id AND source = 'whatsapp'
           AND media_type = 'audio' AND rolled_back = false
       ) m ON true
       WHERE c.device_user_id = $1`,
      [deviceId],
    );
    const statsOf = new Map(stats.map((s) => [s.child_user_id, s]));
    const aser =
      ids.length === 0
        ? new Map()
        : await computeAserTestScores(
            (sql, params) => this.dataSource.query(sql, params),
            ids,
          );
    const children = listed.map((c): DeviceChildRow => {
      const s = statsOf.get(c.id)!;
      const linked = !isPhoneless(c.external_id);
      return {
        id: c.id,
        name: c.name,
        age: c.age,
        home_phone: linked ? c.external_id : c.home_phone,
        home_status: linked
          ? 'linked'
          : !c.home_phone
            ? 'none'
            : s.account_id
              ? 'confirm'
              : 'waiting',
        home_account_name: linked ? null : s.account_name,
        level: s.level,
        aser_level: aserTestLevel(aser.get(c.id)),
        school_messages: s.school_messages,
        home_messages: s.home_messages,
        last_used_at: s.last_used_at,
        reading_now: s.reading_now,
      };
    });
    return {
      teacher: teacher ? { id: teacher.id, name: teacher.name } : null,
      children,
    };
  }

  // The uploaded sheet. Each row stands alone: one bad row never stops the
  // rest, and uploading the same file twice adds nobody twice.
  async importChildren(
    deviceId: string,
    body: ImportChildrenDto,
  ): Promise<ImportChildrenResponse> {
    let device = await this.device(deviceId);
    if (body.teacher_phone?.trim()) {
      device = await this.setTeacher(device, body.teacher_phone);
    }
    const before = await this.list(deviceId);
    const kept = new Set<string>();
    const results: ImportRowResult[] = [];
    for (const row of body.children) {
      const name = row.name.replace(/\s+/g, ' ').trim();
      const fail = (error: string) =>
        results.push({ name, status: 'error', home: null, error });
      const homePhone = row.home_phone?.trim()
        ? normaliseHomePhone(row.home_phone)
        : null;
      if (!name || !isValidChildName(name)) {
        fail('Check the name: letters only, up to 40 characters');
        continue;
      }
      if (row.age !== undefined && !isValidChildAge(row.age)) {
        fail(
          `Age must be ${String(MIN_CHILD_AGE)} to ${String(MAX_CHILD_AGE)}`,
        );
        continue;
      }
      if (row.home_phone?.trim() && !homePhone) {
        fail('Home number is not a valid Indian mobile number');
        continue;
      }
      const added = await this.addChild(device, {
        name,
        age: row.age ?? null,
        homePhone,
      });
      if (added.kind === 'needs-age') {
        fail('Age is missing');
      } else if (added.kind === 'ambiguous') {
        fail('Two children on this phone have this name: add a surname');
      } else {
        kept.add(added.childId);
        results.push({
          name,
          status: added.created ? 'added' : 'already_listed',
          home: added.home,
        });
      }
    }
    // Only a clean file may shorten the list: a child with a typo in their
    // row would otherwise vanish from the phone.
    let removed = 0;
    if (body.replace && results.every((r) => r.status !== 'error')) {
      for (const child of before) {
        if (kept.has(child.id)) continue;
        await this.remove(deviceId, child.id);
        removed++;
      }
    }
    return { results, removed };
  }

  private async setTeacher(device: User, rawPhone: string): Promise<User> {
    if (device.role === 'education_official') {
      throw new BadRequestException(
        "This is a teacher's own phone: its children already join that teacher's class",
      );
    }
    const phone = normaliseHomePhone(rawPhone);
    const teacher = phone
      ? await this.userService.find({ external_id: phone })
      : null;
    if (
      !teacher ||
      teacher.role !== 'education_official' ||
      teacher.deleted_at
    ) {
      throw new BadRequestException(
        'teacher_phone is not the number of an active teacher account',
      );
    }
    const updated = await this.userService.update({
      id: device.id,
      new_referrer_user_id: teacher.id,
    });
    return updated!;
  }

  // Off this phone's list; the child's record and results stay.
  async remove(deviceId: string, childId: string): Promise<void> {
    await this.device(deviceId);
    await this.dataSource.transaction(async (m) => {
      await m.query(
        `DELETE FROM device_sessions WHERE device_user_id = $1 AND child_user_id = $2`,
        [deviceId, childId],
      );
      await m.query(
        `DELETE FROM device_children WHERE device_user_id = $1 AND child_user_id = $2`,
        [deviceId, childId],
      );
    });
  }
}
