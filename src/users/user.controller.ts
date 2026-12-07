import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Param,
  Query,
  Body,
  Res,
  UnauthorizedException,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
  UnprocessableEntityException,
  HttpCode,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { once } from 'events';
import * as bcrypt from 'bcrypt';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { UserEntity } from './user.entity';
import { MediaMetaDataEntity } from '../media-meta-data/media-meta-data.entity';
import { ScoreEntity } from '../literacy/score/score.entity';
import { LiteracyLessonStateEntity } from '../literacy/literacy-lesson/literacy-lesson-state.entity';
import { toLogId } from '../otel/pii';

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
import {
  LoginDto,
  PatchUserDto,
  DashboardSummaryResponse,
  DashboardUserRow,
  UserMediaResponse,
  TranscriptRow,
  ScoreRow,
  LoginResponse,
  UserResponse,
  ActivityTimeRequestDto,
  ActivityTimeResponse,
  UserMetrics,
  StaffCreateDto,
  StaffCreateResponse,
  StaffUserDetail,
  StaffUserRow,
  UpdateUserOptions,
  PROTECTED_ROLES,
  USER_ROLES,
  normaliseStaffPhone,
  ProfilePatchDto,
  PublicProfile,
  validateProfilePatch,
  StaffListResponse,
  STAFF_LIST_MAX_LIMIT,
} from './user.dto';
import { UserActivityService } from './user-activity.service';
import { UserService, StaffLookupRow } from './user.service';
import { GeoEntityService } from '../geo-entities/geo-entity.service';
import { PiiAccessService } from './pii-access.service';
import { maskPii, visibilityOf } from './pii-mask';
import { TractionService } from './traction.service';
import type { TractionResponse } from './traction';
import { InteractionStreamService } from './interaction-stream.service';
import type { InteractionStreamResponse } from './interaction-stream';
import { censorTranscript } from './transcript-censor';
import {
  ANONYMOUS,
  assertUuidUnlessStaff,
  Viewer,
  type ViewerContext,
} from '../auth/viewer';
import { DEFAULT_ROLE_TITLE_BY_TYPE } from '../geo-entities/geo-entity.dto';
import {
  referralUrl,
  staffDashboardLink,
} from '../interfaces/dashboard/dashboard-url';
import { EXPLAINER_VIDEO_STATE_TRANSITION_ID } from '../literacy/literacy-lesson/literacy-lesson.machine';
import {
  INTERACTIONS_BATCH_SIZE,
  interactionRowToCsvLine,
  interactionsCsvFooterLine,
  interactionsCsvHeaderLine,
} from './interactions-csv';
import {
  addDays,
  istDateIso,
  istMidnightUtc,
} from '../notifier/report-card/report-card.utils';
import { INTERACTION_MEDIA_SQL } from './active-time';
import {
  buildUsageHistory,
  validateRange,
  type UsageHistoryResponse,
} from '../literacy/score/dashboard-scores.dto';
import {
  describeOnboardingTurns,
  type OnboardingTurnRow,
} from '../onboarding/onboarding-turns';

// One media_metadata row of the interactions feed (users/:id/media).
interface UserMediaSourceRow {
  id: string;
  created_at: Date;
  s3_key: string | null;
  media_type: string;
  text: string | null;
  media_details: { duration_ms?: number } | null;
}

const LEADING_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-/i;

// [starting state, final state] of a lesson stid. Word/letter stids are
// `${prefix}-${from}-${to}-…` with a dash-free prefix; passage and
// comprehension stids carry a UUID prefix (passage or answer id, which
// itself contains dashes) followed by `${from}-${to}-…`.
export function statesOfStid(
  stid: string | null | undefined,
): [string | null, string | null] {
  if (!stid) return [null, null];
  if (LEADING_UUID_RE.test(stid)) {
    const parts = stid.replace(LEADING_UUID_RE, '').split('-');
    return parts.length >= 2 ? [parts[0], parts[1]] : [null, null];
  }
  const parts = stid.split('-');
  return parts.length >= 3 ? [parts[1], parts[2]] : [null, null];
}

function withLink(row: StaffLookupRow): StaffUserRow {
  return { ...row, link: staffDashboardLink(row.id) };
}

@ApiTags('users')
@Controller('users')
export class UserController {
  private readonly logger = new Logger(UserController.name);

  constructor(
    @InjectRepository(UserEntity)
    private readonly userRepo: Repository<UserEntity>,
    @InjectRepository(MediaMetaDataEntity)
    private readonly mediaRepo: Repository<MediaMetaDataEntity>,
    @InjectRepository(ScoreEntity)
    private readonly scoreRepo: Repository<ScoreEntity>,
    @InjectRepository(LiteracyLessonStateEntity)
    private readonly lessonStateRepo: Repository<LiteracyLessonStateEntity>,
    private readonly userActivityService: UserActivityService,
    private readonly userService: UserService,
    private readonly geoEntityService: GeoEntityService,
    private readonly piiAccess: PiiAccessService,
    private readonly tractionService: TractionService,
    private readonly interactionStreamService: InteractionStreamService,
  ) {}

  // ─── Staff accounts (education officials) ─────────────────────────────
  // Declared before the ':id/…' routes only for readability — Nest matches
  // by segment count, but 'lookup' and ':id' below MUST come after
  // 'dashboard', 'dashboard/summary', 'dashboard/traction',
  // 'dashboard/interactions' and
  // 'interactions.csv' (see their
  // placement) or a literal path is captured as an id.

  @Post('staff-create')
  @HttpCode(HttpStatus.CREATED)
  async staffCreate(
    @Body() body: StaffCreateDto,
  ): Promise<StaffCreateResponse> {
    const external_id = normaliseStaffPhone(body.external_id);
    if (body.role === 'field_device') {
      return this.fieldDeviceCreate(body, external_id);
    }
    if (!body.name?.trim()) {
      throw new BadRequestException('name is required');
    }
    if (!body.geo_entity_id) {
      throw new BadRequestException('geo_entity_id is required');
    }
    const geo = await this.geoEntityService.getById(body.geo_entity_id);
    if (!geo || geo.status !== 'operational' || geo.deleted_at !== null) {
      throw new UnprocessableEntityException(
        'geo_entity_id must reference an operational, non-deleted geo entity',
      );
    }
    const role_title =
      body.role_title?.trim() ||
      DEFAULT_ROLE_TITLE_BY_TYPE[geo.type] ||
      'Staff';
    const user = await this.userService.createStaff({
      name: body.name.trim(),
      external_id,
      geo_entity_id: geo.id,
      role_title,
      staff_notes: body.staff_notes?.trim() || null,
    });
    const row = withLink({
      id: user.id,
      external_id: user.external_id,
      name: user.name,
      role: user.role ?? 'education_official',
      role_title: user.role_title,
      staff_notes: user.staff_notes,
      geo_entity_id: geo.id,
      geo_entity_name: geo.name,
      geo_entity_type: geo.type,
      deleted_at: user.deleted_at,
    });
    this.logger.log(
      `staff-create: ${toLogId(external_id)} → ${user.id} (${geo.type} ${geo.code})`,
    );
    return { user: row, link: row.link };
  }

  // A field device (UserRole 'field_device'): only the number is needed. It
  // belongs to no school and carries no role title, so both are refused
  // rather than silently dropped.
  private async fieldDeviceCreate(
    body: StaffCreateDto,
    external_id: string,
  ): Promise<StaffCreateResponse> {
    if (body.geo_entity_id !== undefined || body.role_title?.trim()) {
      throw new BadRequestException(
        'A field device takes no geo_entity_id or role_title',
      );
    }
    const user = await this.userService.createStaff({
      role: 'field_device',
      name: body.name?.trim() || `Field device ${external_id.slice(-4)}`,
      external_id,
      geo_entity_id: null,
      role_title: null,
      staff_notes: body.staff_notes?.trim() || null,
    });
    const row = withLink({
      id: user.id,
      external_id: user.external_id,
      name: user.name,
      role: user.role ?? 'field_device',
      role_title: null,
      staff_notes: user.staff_notes,
      geo_entity_id: null,
      geo_entity_name: null,
      geo_entity_type: null,
      deleted_at: user.deleted_at,
    });
    this.logger.log(
      `staff-create: ${toLogId(external_id)} → ${user.id} (field_device)`,
    );
    return { user: row, link: row.link };
  }

  @Post('activity-time')
  async activityTime(
    @Body() body: ActivityTimeRequestDto,
  ): Promise<ActivityTimeResponse> {
    return this.userActivityService.getActivityTime(body);
  }

  // Declared before the ':id/*' routes so 'dashboard' is never captured as an
  // id. Cached inside the service — see getDashboardSummary.
  // Full student-interaction export, streamed as CSV (dev-role only — the
  // dashboard proxy's admin allowlist does not include this path). Keyset
  // batches keep memory constant; rows are oldest-first so a cut-off
  // download is still a valid file, and the trailing "# export complete"
  // marker distinguishes complete from truncated (resume = re-run with
  // from = the last row's timestamp).
  @Get('interactions.csv')
  async interactionsCsv(
    @Res() res: Response,
    @Query('from') fromRaw?: string,
    @Query('to') toRaw?: string,
  ): Promise<void> {
    const parse = (label: string, v?: string): Date | null => {
      if (v === undefined || v === '') return null;
      const d = new Date(v);
      if (isNaN(d.getTime())) {
        throw new BadRequestException(`${label} must be an ISO date`);
      }
      return d;
    };
    const from = parse('from', fromRaw);
    const requestedTo = parse('to', toRaw);
    // Pin the upper bound at request start so rows written mid-stream can
    // never shift the keyset ordering under us.
    const now = new Date();
    const to = requestedTo === null || requestedTo > now ? now : requestedTo;
    if (from !== null && from > to) {
      throw new BadRequestException('from must not be after to');
    }

    res.set('Content-Type', 'text/csv; charset=utf-8');
    res.set('Content-Disposition', 'attachment; filename="interactions.csv"');

    const write = async (chunk: string): Promise<void> => {
      if (!res.write(chunk)) await once(res, 'drain');
    };

    await write(interactionsCsvHeaderLine());
    let cursor: { created_at: Date; id: string } | null = null;
    let total = 0;
    for (;;) {
      const rows = await this.userService.findInteractionsPage({
        from,
        to,
        cursor,
        limit: INTERACTIONS_BATCH_SIZE,
      });
      for (const row of rows) {
        await write(interactionRowToCsvLine(row));
      }
      total += rows.length;
      if (rows.length < INTERACTIONS_BATCH_SIZE) break;
      const last = rows[rows.length - 1];
      cursor = { created_at: last.created_at, id: last.lesson_state_id };
    }
    await write(interactionsCsvFooterLine(total));
    res.end();
    this.logger.log(
      `interactions.csv: streamed ${total} rows (from=${fromRaw ?? 'all'}, to=${to.toISOString()})`,
    );
  }

  @Get('dashboard/summary')
  async dashboardSummary(): Promise<DashboardSummaryResponse> {
    return this.userActivityService.getDashboardSummary();
  }

  // The donor page's traction chart: daily aggregates from 2026-09-01, no
  // personal data (traction.ts). Public through the pp-dashboard proxy;
  // cached per IST day and warmed nightly (traction.service.ts).
  @Get('dashboard/traction')
  async dashboardTraction(): Promise<TractionResponse> {
    return this.tractionService.get();
  }

  // The donor page's live stream: the latest student turns, at least two
  // minutes old, transcripts masked to first and last character, no student
  // name or phone, no audio and no ids (interaction-stream.ts). Public through the
  // pp-dashboard proxy; one shared computation per ~minute.
  @Get('dashboard/interactions')
  async dashboardInteractions(): Promise<InteractionStreamResponse> {
    return this.interactionStreamService.get();
  }

  @Get('dashboard')
  async dashboard(
    @Query('offset') offsetStr?: string,
    @Query('referrer') referrer?: string,
  ): Promise<DashboardUserRow[]> {
    const offset = Math.max(0, parseInt(offsetStr || '0', 10) || 0);
    const limit = 100;

    // Find 100 most recently active user IDs. When `referrer` is given, the
    // filter is applied HERE — before offset/limit — so pagination walks the
    // filtered set. Matches referrer name or phone as a case-insensitive
    // substring (mirrors what the Referred-by column displays); the inner
    // joins implicitly drop users with no referrer.
    const activeQb = this.mediaRepo
      .createQueryBuilder('mm')
      .select('mm.user_id', 'user_id')
      .addSelect('MAX(mm.created_at)', 'last_active')
      .where('mm.user_id IS NOT NULL');

    const referrerTerm = referrer?.trim();
    if (referrerTerm) {
      activeQb
        .innerJoin('users', 'u', 'u.id = mm.user_id')
        .innerJoin('users', 'ref', 'ref.id = u.referrer_user_id')
        .andWhere('(ref.name ILIKE :q OR ref.external_id ILIKE :q)', {
          q: `%${referrerTerm}%`,
        });
    }

    const activeUsers = await activeQb
      .groupBy('mm.user_id')
      .orderBy('last_active', 'DESC')
      .offset(offset)
      .limit(limit)
      .getRawMany<{ user_id: string; last_active: Date }>();

    if (activeUsers.length === 0) return [];

    const userIds = activeUsers.map((r) => r.user_id);

    // Fetch user details
    const users = await this.userRepo
      .createQueryBuilder('u')
      .select(['u.id', 'u.name', 'u.external_id', 'u.referrer_user_id'])
      .whereInIds(userIds)
      .getMany();

    const userMap = new Map(users.map((u) => [u.id, u]));

    // Fetch referrer details for users that have a referrer
    const referrerIds = Array.from(
      new Set(
        users.map((u) => u.referrer_user_id).filter((id): id is string => !!id),
      ),
    );
    const referrers =
      referrerIds.length > 0
        ? await this.userRepo
            .createQueryBuilder('u')
            .select(['u.id', 'u.name', 'u.external_id'])
            .whereInIds(referrerIds)
            .getMany()
        : [];
    const referrerMap = new Map(referrers.map((r) => [r.id, r]));

    // 7 IST-day windows ending today (inclusive). Day i covers
    // [todayMid - (6-i)*24h, todayMid - (6-i)*24h + 24h). Today's window
    // extends past "now" — getActivityTime only counts events that have
    // happened, so today reads as partial.
    const todayMidIst = istMidnightUtc(new Date());
    const startMidIst = addDays(todayMidIst, -6);
    const windows = Array.from({ length: 7 }, (_, i) => {
      const start = addDays(startMidIst, i);
      const end = addDays(start, 1);
      return { start: start.toISOString(), end: end.toISOString() };
    });

    const activity = await this.userActivityService.getActivityTime({
      users: userIds,
      windows,
    });

    const activityByUser = new Map<string, number[]>(
      activity.results.map((r) => [
        r.user_id,
        r.windows.map((w) => w.active_ms),
      ]),
    );

    const dates = windows.map((_, i) => istDateIso(addDays(startMidIst, i)));

    return activeUsers.map((r) => {
      const user = userMap.get(r.user_id);
      const userActivity = activityByUser.get(r.user_id);
      const refId = user?.referrer_user_id ?? null;
      const refUser = refId ? referrerMap.get(refId) : undefined;
      return {
        id: r.user_id,
        name: user?.name ?? null,
        external_id: user?.external_id ?? '',
        referrer: refUser
          ? { name: refUser.name, external_id: refUser.external_id }
          : null,
        activity: dates.map((date, i) => ({
          date,
          active_ms: userActivity?.[i] ?? 0,
        })),
      };
    });
  }

  // Digital-proxy literacy test scores (NIPUN grades 2-3 + MPL-B): latest
  // snapshot score + score-over-time history per test, or
  // 'insufficient_data' while there is not enough answer history yet.
  @Get(':id/literacy-test-scores')
  async literacyTestScores(
    @Param('id') id: string,
    @Viewer() viewer: ViewerContext = ANONYMOUS,
  ) {
    // Staff may look a student up by phone; a /d link holder may not learn
    // whether a number belongs to a student.
    assertUuidUnlessStaff(viewer, id);
    const scores = await this.userService.getLiteracyTestScores(id);
    if (!scores) throw new NotFoundException('User not found');
    return scores;
  }

  // The student's active minutes per day for the teacher dashboard's student
  // pop-up ("Time" chart). Public like literacy-test-scores (pp-dashboard
  // proxy allowlist). Read from the stored nightly usage rows — the same
  // numbers the class view totals — never recomputed from voice notes, so
  // the chart starts where the stored history starts.
  @Get(':id/usage-history')
  async usageHistory(
    @Param('id') id: string,
    @Query('range') rangeRaw?: string,
  ): Promise<UsageHistoryResponse> {
    const range = validateRange(rangeRaw);
    const user = UUID_RE.test(id)
      ? await this.userRepo.findOneBy({ id })
      : null;
    if (!user) throw new NotFoundException('User not found');
    const iso = (v: string | Date) =>
      v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10);
    const rowsQuery: Promise<
      { computed_for: string | Date; minutes: number | null }[]
    > = this.scoreRepo.manager.query(
      `/* usage-history:rows */
       SELECT computed_for, usage_score::float8 AS minutes
       FROM test_results_student
       WHERE student_id = $1
       ORDER BY computed_for`,
      [id],
    );
    // The newest finished nightly: its rows are dated the IST day it
    // started on, so a student quiet since still gets zeros up to it.
    const runsQuery: Promise<{ started_at: string | Date }[]> =
      this.scoreRepo.manager.query(
        `/* usage-history:last-run */
         SELECT started_at FROM test_runs
         WHERE status = 'ok'
         ORDER BY started_at DESC
         LIMIT 1`,
      );
    const [rows, runs] = await Promise.all([rowsQuery, runsQuery]);
    return buildUsageHistory(
      rows.map((r) => ({
        computed_for: iso(r.computed_for),
        minutes: r.minutes,
      })),
      runs[0] ? istDateIso(new Date(runs[0].started_at)) : null,
      range,
    );
  }

  @Get(':id/metrics')
  async userMetrics(@Param('id') id: string): Promise<UserMetrics> {
    const FIVE_MIN_MS = 5 * 60 * 1000;
    const DAY_MS = 24 * 60 * 60 * 1000;

    const user = await this.userRepo.findOneBy({ id });
    if (!user) throw new NotFoundException('User not found');

    // One IST-day window per day from the signup day through today, inclusive.
    // Today's window extends past "now" — getActivityTime only counts events
    // that have happened, so today reads as partial. getActivityTime fetches
    // the underlying audio once over the whole span, so window count is cheap.
    const signupMidIst = istMidnightUtc(user.created_at);
    const todayMidIst = istMidnightUtc(new Date());
    const daysSinceSignup = Math.round(
      (todayMidIst.getTime() - signupMidIst.getTime()) / DAY_MS,
    );
    const windows = Array.from({ length: daysSinceSignup + 1 }, (_, i) => {
      const start = addDays(signupMidIst, i);
      const end = addDays(start, 1);
      return { start: start.toISOString(), end: end.toISOString() };
    });

    const activity = await this.userActivityService.getActivityTime({
      users: [id],
      windows,
    });

    const dayMs = activity.results[0]?.windows.map((w) => w.active_ms) ?? [];

    return {
      days_since_signup: daysSinceSignup,
      total_active_ms: dayMs.reduce((sum, ms) => sum + ms, 0),
      days_over_five_min: dayMs.filter((ms) => ms > FIVE_MIN_MS).length,
    };
  }

  // The student's interactions, newest first: WhatsApp voice notes AND
  // comprehension flow taps (`kind`), 100 per page.
  //
  // `onboarding=1` (staff only — the pp-dashboard proxy drops the param for
  // sessionless callers) also returns the parent-onboarding voice notes,
  // each with what the turn was taken to mean and what it saved
  // (onboarding-turns.ts). Without it they are excluded at the source: this
  // feed backs the PUBLIC teacher dashboard, and a parent stating the
  // child's name and age — recorded before recording permission exists —
  // must never be reachable from a shared link. Three filters, because an
  // onboarding row can be missing (a rolled-back turn deletes it): an
  // un-onboarded user returns nothing, nothing at or before the moment
  // permission was recorded, and nothing that still has an onboarding row.
  //
  // Personal data follows the viewer (auth/viewer.ts, PiiAccessService):
  // the student's own teacher sees name and phone as stored; everyone else
  // gets them masked and `pii: 'masked'`. Whether a recording may be played
  // is decided per request by GET media-meta-data/:id/audio (canHear).
  // Transcripts are censored for every viewer (transcript-censor.ts), and
  // withheld entirely from the general public (an anonymous viewer — the
  // donor page): what a child said is never sent there.
  @Get(':id/media')
  async userMedia(
    @Param('id') id: string,
    @Query('offset') offsetStr?: string,
    @Query('onboarding') onboardingStr?: string,
    @Viewer() viewer: ViewerContext = ANONYMOUS,
  ): Promise<UserMediaResponse> {
    const offset = Math.max(0, parseInt(offsetStr || '0', 10) || 0);
    const limit = 100;
    const includeOnboarding = onboardingStr === '1';

    // Fetch user details
    const user = await this.userRepo.findOneBy({ id });
    if (!user) throw new NotFoundException('User not found');
    const canSeePii = await this.piiAccess.canSee(viewer, user.id);
    const publicView = viewer.kind === 'anonymous';
    // The general public (donor page) gets no name or phone at all.
    const userInfo = {
      name: canSeePii ? user.name : publicView ? '' : maskPii(user.name),
      phone: canSeePii
        ? user.external_id
        : publicView
          ? ''
          : maskPii(user.external_id),
      pii: visibilityOf(canSeePii),
    };
    const censor = (text: string | null) =>
      text === null
        ? { text, redactions: 0 }
        : censorTranscript(text, [user.name]);

    if (!includeOnboarding && !this.userService.isOnboarded(user)) {
      return { user: userInfo, media: [] };
    }

    // History view: no rolled_back filter (as before — a rolled-back turn is
    // still something the student sent).
    const consentAt = includeOnboarding
      ? null
      : (user.recording_permissions_obtained_at ?? null);
    const media: UserMediaSourceRow[] = await this.mediaRepo.manager.query(
      `/* user-media:rows */
       SELECT mm.id, mm.created_at, mm.s3_key, mm.media_type, mm.text,
              mm.media_details
       FROM media_metadata mm
       WHERE mm.user_id = $1
         AND ${INTERACTION_MEDIA_SQL('mm')}
         ${
           includeOnboarding
             ? ''
             : `AND NOT EXISTS (SELECT 1 FROM onboarding_states os
                                WHERE os.user_message_id = mm.id)
                AND ($4::timestamptz IS NULL OR mm.created_at > $4)`
         }
       ORDER BY mm.created_at DESC
       OFFSET $2 LIMIT $3`,
      includeOnboarding ? [id, offset, limit] : [id, offset, limit, consentAt],
    );

    if (media.length === 0) {
      return { user: userInfo, media: [] };
    }

    const mediaIds = media.map((m) => m.id);

    // Find all transcripts where input_media_id is one of these media IDs
    const transcripts = await this.mediaRepo
      .createQueryBuilder('mm')
      .select([
        'mm.id',
        'mm.input_media_id',
        'mm.text',
        'mm.source',
        'mm.created_at',
      ])
      .where('mm.input_media_id IN (:...mediaIds)', { mediaIds })
      .getMany();

    // Group transcripts by input_media_id
    const transcriptMap = new Map<string, TranscriptRow[]>();
    for (const t of transcripts) {
      if (!t.input_media_id) continue;
      if (!transcriptMap.has(t.input_media_id))
        transcriptMap.set(t.input_media_id, []);
      transcriptMap.get(t.input_media_id)!.push({
        ...censor(t.text),
        source: t.source,
        created_at: t.created_at,
      });
    }

    // Find lesson states where user_message_id matches any of these media IDs.
    // Order by created_at ASC so the evaluation row (first insert) comes before
    // the "start fresh" row when a word is completed and a new lesson begins in
    // the same processAnswer cycle (both share the same user_message_id).
    const lessonStates = await this.lessonStateRepo
      .createQueryBuilder('ls')
      .select([
        'ls.user_message_id',
        'ls.word',
        'ls.answer',
        'ls.answer_correct',
        'ls.snapshot',
        'ls.level',
      ])
      .where('ls.user_message_id IN (:...mediaIds)', { mediaIds })
      .orderBy('ls.created_at', 'ASC')
      .getMany();

    // Keep the first (evaluation) row per user_message_id; skip the "start fresh" duplicate.
    const lessonMap = new Map<
      string,
      {
        word: string;
        answer: string | null;
        answer_correct: boolean | null;
        starting_state: string | null;
        final_state: string | null;
        level: number | null;
      }
    >();
    for (const ls of lessonStates) {
      if (lessonMap.has(ls.user_message_id)) continue;
      const snapshotContext = (
        ls.snapshot as { context?: { stateTransitionId?: string } }
      ).context;
      const [startingState, finalState] = statesOfStid(
        snapshotContext?.stateTransitionId,
      );
      lessonMap.set(ls.user_message_id, {
        // Passage lessons may have a null word column; the map renders text.
        word: ls.word ?? '',
        answer: ls.answer,
        answer_correct: ls.answer_correct,
        starting_state: startingState,
        final_state: finalState,
        level: ls.level,
      });
    }

    // Fetch score changes with previous values via window function
    const scoreChangeRows: {
      user_message_id: string;
      grapheme: string;
      score: number;
      prev_score: number | null;
    }[] = await this.scoreRepo.manager.query(
      `WITH windowed AS (
          SELECT s.user_message_id, s.score, l.grapheme,
                 LAG(s.score) OVER (PARTITION BY s.letter_id ORDER BY s.created_at) AS prev_score
          FROM scores s
          JOIN letters l ON l.id = s.letter_id
          WHERE s.user_id = $1
        )
        SELECT user_message_id, grapheme, score, prev_score
        FROM windowed
        WHERE user_message_id = ANY($2)
        ORDER BY user_message_id, grapheme`,
      [id, mediaIds],
    );

    const scoreChangeMap = new Map<
      string,
      { grapheme: string; score: number; prev_score: number | null }[]
    >();
    for (const row of scoreChangeRows) {
      if (!scoreChangeMap.has(row.user_message_id))
        scoreChangeMap.set(row.user_message_id, []);
      scoreChangeMap.get(row.user_message_id)!.push({
        grapheme: row.grapheme,
        score: Number(row.score),
        prev_score: row.prev_score !== null ? Number(row.prev_score) : null,
      });
    }

    // Flow taps: the tap's text IS the tapped option's id (device input —
    // only well-formed uuids are looked up). Question, chosen option and the
    // correct option, for display. No rolled_back filter: this is what the
    // student was actually asked, even if the passage was culled since.
    const isTap = (m: UserMediaSourceRow) => m.media_type === 'text';
    const tapOptionIds = [
      ...new Set(
        media
          .filter(isTap)
          .map((m) => m.text ?? '')
          .filter((t) => UUID_RE.test(t)),
      ),
    ];
    const tapRows: {
      id: string;
      chosen: string | null;
      question: string | null;
      correct: string | null;
    }[] =
      tapOptionIds.length === 0
        ? []
        : await this.mediaRepo.manager.query(
            `/* user-media:taps */
             SELECT o.id, o.text AS chosen, q.text AS question,
                    (SELECT c.text FROM media_metadata c
                     WHERE c.input_media_id = q.id
                       AND c.media_details->>'role' = 'option'
                       AND c.media_details->>'correct' = 'true'
                     ORDER BY c.created_at
                     LIMIT 1) AS correct
             FROM media_metadata o
             LEFT JOIN media_metadata q ON q.id = o.input_media_id
             WHERE o.id = ANY($1::uuid[])
               AND o.media_details->>'role' = 'option'`,
            [tapOptionIds],
          );
    const tapMap = new Map(tapRows.map((r) => [r.id, r]));

    // Onboarding turns (staff view only): every onboarding row of the user,
    // oldest first — each turn is described against the one before it.
    const onboardingRows: OnboardingTurnRow[] = includeOnboarding
      ? await this.mediaRepo.manager.query(
          `/* user-media:onboarding */
           SELECT user_message_id, snapshot, created_at
           FROM onboarding_states
           WHERE user_id = $1
           ORDER BY created_at`,
          [id],
        )
      : [];
    const onboardingTurns = describeOnboardingTurns(onboardingRows);

    // The DB answer column holds the correct answer for the NEXT state (after
    // entry actions run), not for the state the user just answered in. To display
    // the correct answer the user was asked, we offset by one: each row's
    // displayed answer is the chronologically previous lesson state's answer.
    // When a new word starts (or for the first row), use lesson.word instead.
    // Media is ordered created_at DESC, so iterate in reverse for chronological order.
    // A tap ends its lesson and its row's answer column is an option id, so
    // it displays the correct option's text and resets the walk.
    const displayedAnswerMap = new Map<string, string | null>();
    let prevAnswer: string | null = null;
    let prevWord: string | null = null;
    for (let i = media.length - 1; i >= 0; i--) {
      if (isTap(media[i])) {
        displayedAnswerMap.set(
          media[i].id,
          tapMap.get(media[i].text ?? '')?.correct ?? null,
        );
        prevAnswer = null;
        prevWord = null;
        continue;
      }
      const lesson = lessonMap.get(media[i].id);
      if (!lesson) {
        displayedAnswerMap.set(media[i].id, null);
        continue;
      }
      if (prevWord === null || lesson.word !== prevWord) {
        displayedAnswerMap.set(media[i].id, lesson.word);
      } else {
        displayedAnswerMap.set(media[i].id, prevAnswer);
      }
      prevAnswer = lesson.answer;
      prevWord = lesson.word;
    }

    return {
      user: userInfo,
      media: media.map((m) => {
        const lesson = lessonMap.get(m.id);
        const tap = isTap(m);
        const tapDetail = tap ? tapMap.get(m.text ?? '') : undefined;
        const onboarding = onboardingTurns.get(m.id) ?? null;
        // Reading speed for passage-read turns only: the lesson row's word
        // column stores the joined sentence there (>= 2 tokens; drill turns
        // store a single word), and duration_ms is the container-parsed
        // voice-note length captured at ingest (audio-duration.utils.ts).
        const words = (lesson?.word ?? '').split(/\s+/).filter(Boolean).length;
        const durationMs =
          typeof m.media_details?.duration_ms === 'number'
            ? m.media_details.duration_ms
            : null;
        const wpm =
          words >= 2 && durationMs !== null && durationMs > 0
            ? Math.round(words / (durationMs / 60_000))
            : null;
        return {
          id: m.id,
          kind: tap ? 'tap' : onboarding ? 'onboarding' : 'voice',
          created_at: m.created_at,
          has_audio: !!m.s3_key,
          transcripts: publicView ? [] : (transcriptMap.get(m.id) ?? []),
          word: lesson?.word ?? null,
          starting_state: lesson?.starting_state ?? null,
          answer: displayedAnswerMap.get(m.id) ?? null,
          answer_correct: lesson?.answer_correct ?? null,
          score_changes: scoreChangeMap.get(m.id) ?? [],
          final_state: lesson?.final_state ?? null,
          level: lesson?.level ?? null,
          wpm,
          tap: tap
            ? {
                question: tapDetail?.question ?? null,
                chosen: tapDetail?.chosen ?? null,
                correct: tapDetail?.correct ?? null,
              }
            : null,
          onboarding,
        };
      }),
    };
  }

  @Get(':id/scores')
  async userScores(@Param('id') id: string): Promise<ScoreRow[]> {
    const rows: {
      score: number;
      created_at: Date;
      letter_id: string;
      grapheme: string;
      user_message_id: string | null;
    }[] = await this.scoreRepo.manager.query(
      `SELECT s.score, s.created_at, s.letter_id, s.user_message_id, l.grapheme
       FROM scores s
       JOIN letters l ON l.id = s.letter_id
       WHERE s.user_id = $1
       ORDER BY s.created_at ASC`,
      [id],
    );

    return rows.map((r) => ({
      score: Number(r.score),
      created_at: r.created_at,
      letter_id: r.letter_id,
      grapheme: r.grapheme,
      is_seed: r.user_message_id === null,
      user_message_id: r.user_message_id,
    }));
  }

  // After 'dashboard' / 'dashboard/summary' / 'interactions.csv' (literal
  // single-segment routes) and before ':id' — Nest matches in declaration
  // order, so the other way round 'lookup' would be captured as an id.
  // ─── Public teacher dashboard (/d/:id) — no auth, forwardable ─────────
  // Only these two are on the dashboard proxy's PUBLIC_ALLOWED list. The
  // response is the allow-list in PublicProfile: never external_id,
  // staff_notes or password_hash.

  @Get(':id/public')
  async publicProfile(@Param('id') id: string): Promise<PublicProfile> {
    return this.loadPublicProfile(id);
  }

  @Patch(':id/profile')
  async patchProfile(
    @Param('id') id: string,
    @Body() body: ProfilePatchDto,
    @Viewer() viewer: ViewerContext = ANONYMOUS,
  ): Promise<PublicProfile | { id: string; name: string }> {
    const staff = await this.userService.getPublicProfileRow(id);
    if (!staff) {
      // Not staff → a STUDENT renamed from the class view (/d): `name` only,
      // never spotlight/avatar, and only by the viewer directly above the
      // student (their own teacher, or staff — PiiAccessService). 404 for
      // anything else, so the write never touches a deleted or unknown
      // account; the id must be a uuid (no phone-number lookups here).
      const student = UUID_RE.test(id)
        ? await this.userService.findByIdOrExternalId(id)
        : null;
      if (!student || student.role !== 'student' || student.deleted_at) {
        throw new NotFoundException('This link is not active');
      }
      if (!(await this.piiAccess.canSee(viewer, student.id))) {
        throw new ForbiddenException(
          'Only the referring teacher can rename a student',
        );
      }
      const fields = validateProfilePatch(body);
      if (
        fields.new_name === undefined ||
        fields.new_spotlight_message !== undefined ||
        fields.new_avatar_seed !== undefined
      ) {
        throw new BadRequestException('Only name can be set for a student');
      }
      // UserService.update evicts the user cache.
      await this.userService.update({ id, new_name: fields.new_name });
      return { id, name: fields.new_name };
    }
    const fields = validateProfilePatch(body);
    // UserService.update evicts the user cache.
    await this.userService.update({ id, ...fields });
    return this.loadPublicProfile(id);
  }

  // One media row that changes almost never, on an unauthenticated endpoint:
  // memoise it for the process lifetime. Only a HIT is memoised — caching a
  // miss would mean seeding the clip after boot needed a redeploy to show up.
  private explainerUrl: string | null = null;

  // Inline read rather than MediaMetaDataService.findMediaByStateTransitionId:
  // MediaMetaDataModule imports UserModule, so injecting that service here
  // would open the UserService <-> MediaMetaDataService module cycle the
  // delete path deliberately avoids. Same visibility filters as that lookup
  // (ready, not rolled back, actually sendable), video preferred over audio.
  // Never throws: the explainer is a nice-to-have on this page.
  private async resolveExplainerUrl(): Promise<string | null> {
    if (this.explainerUrl) return this.explainerUrl;
    let rows: { wa_media_url: string }[] = [];
    try {
      rows = await this.mediaRepo.manager.query(
        `SELECT wa_media_url FROM media_metadata
         WHERE state_transition_id = $1
           AND status = 'ready'
           AND rolled_back = false
           AND wa_media_url IS NOT NULL
           AND media_type IN ('video', 'audio')
         ORDER BY (media_type = 'video') DESC
         LIMIT 1`,
        [EXPLAINER_VIDEO_STATE_TRANSITION_ID],
      );
    } catch (err) {
      this.logger.warn(
        `Explainer lookup failed for ${EXPLAINER_VIDEO_STATE_TRANSITION_ID}: ${(err as Error).message}`,
      );
      return null;
    }
    const url = rows[0]?.wa_media_url ?? null;
    if (!url) {
      this.logger.warn(
        `No ready media for ${EXPLAINER_VIDEO_STATE_TRANSITION_ID} — the dashboard will omit the explainer link`,
      );
      return null;
    }
    this.explainerUrl = url;
    return url;
  }

  private async loadPublicProfile(id: string): Promise<PublicProfile> {
    const row = await this.userService.getPublicProfileRow(id);
    if (!row) throw new NotFoundException('This link is not active');
    const ancestors = row.geo_id
      ? (await this.geoEntityService.ancestors(row.geo_id)).map((a) => ({
          id: a.id,
          type: a.type,
          code: a.code,
          name: a.name,
        }))
      : [];
    return {
      id: row.id,
      name: row.name,
      role_title: row.role_title,
      avatar_seed: row.avatar_seed,
      spotlight_message: row.spotlight_message,
      geo_entity: row.geo_id
        ? {
            id: row.geo_id,
            type: row.geo_type!,
            code: row.geo_code!,
            name: row.geo_name!,
            has_boundary: row.geo_has_boundary === true,
            lat: row.geo_lat,
            lng: row.geo_lng,
          }
        : null,
      ancestors,
      share_link: referralUrl(row.external_id),
      explainer_url: await this.resolveExplainerUrl(),
    };
  }

  // The onboarding console's staff table (admin/dev-gated by the proxy).
  // Declared before ':id' so 'staff' is not taken for an id.
  @Get('staff')
  async listStaff(
    @Query('q') q?: string,
    @Query('offset') offsetRaw?: string,
    @Query('limit') limitRaw?: string,
  ): Promise<StaffListResponse> {
    const offset = Math.max(0, parseInt(offsetRaw ?? '0', 10) || 0);
    const limit = Math.min(
      STAFF_LIST_MAX_LIMIT,
      Math.max(1, parseInt(limitRaw ?? '100', 10) || 100),
    );
    const { total, rows } = await this.userService.listStaff(
      q ?? '',
      offset,
      limit,
    );
    return {
      total,
      offset,
      limit,
      rows: rows.map((r) => ({
        ...withLink(r),
        geo_code: r.geo_code,
        students: r.students,
        share_link:
          r.geo_entity_type === 'school' ? referralUrl(r.external_id) : null,
      })),
    };
  }

  // any_role=1 widens the search to every role so the onboarding console
  // can tell "existing student → promote" and "dev/admin → hands off" apart
  // from "new". Callers are admin/dev-gated by the dashboard proxy.
  @Get('lookup')
  async lookup(
    @Query('q') q?: string,
    @Query('any_role') anyRole?: string,
  ): Promise<StaffUserRow[]> {
    const rows =
      anyRole === '1'
        ? await this.userService.lookupStaff(q ?? '', 20, USER_ROLES)
        : await this.userService.lookupStaff(q ?? '');
    return rows.map(withLink);
  }

  @Get(':id')
  async getStaff(@Param('id') id: string): Promise<StaffUserDetail> {
    const row = await this.userService.getStaff(id);
    // Roles the console does not manage (dev/admin/student) and unknown ids
    // are the same 404:
    // this endpoint exists for the /onboarding page only.
    if (!row) throw new NotFoundException('User not found');
    const geo_entity = row.geo_entity_id
      ? await this.geoEntityService.getById(row.geo_entity_id)
      : null;
    const ancestors = geo_entity
      ? await this.geoEntityService.ancestors(geo_entity.id)
      : [];
    return { ...withLink(row), geo_entity, ancestors };
  }

  @Post('login')
  async login(@Body() body: LoginDto): Promise<LoginResponse> {
    const { phone, password } = body;

    if (!phone || !password) {
      this.logger.warn(
        `Login missing fields phone=${!!phone} password=${!!password}`,
      );
      throw new BadRequestException('phone and password required');
    }

    const user = await this.userRepo.findOneBy({ external_id: phone });
    if (!user || !user.password_hash || !user.role) {
      this.logger.warn(
        `Login failed: user not found or missing hash/role phone=${toLogId(phone)}`,
      );
      throw new UnauthorizedException('Invalid credentials');
    }
    // Soft-deleted (deactivated) accounts keep their hash but must not log in.
    if (user.deleted_at) {
      this.logger.warn(
        `Login failed: account deactivated phone=${toLogId(phone)}`,
      );
      throw new UnauthorizedException('Invalid credentials');
    }

    const valid = await bcrypt.compare(password, user.password_hash);
    if (!valid) {
      this.logger.warn(
        `Login failed: password mismatch phone=${toLogId(phone)}`,
      );
      throw new UnauthorizedException('Invalid credentials');
    }

    this.logger.log(`Login success phone=${toLogId(phone)} id=${user.id}`);
    return { id: user.id, external_id: user.external_id, role: user.role };
  }

  // Goes through UserService.update so the user cache is evicted (the
  // previous userRepo.save path left a renamed student stale for
  // CACHE_TTL.USER). The staff fields are refused on dev/admin targets; name,
  // phone, password and role still work on admins — that is how admin
  // accounts are managed. Dev targets and role=dev are refused outright.
  @Patch(':id')
  async patchUser(
    @Param('id') id: string,
    @Body() body: PatchUserDto,
  ): Promise<UserResponse> {
    const staffFieldsPresent =
      body.new_geo_entity_id !== undefined ||
      body.new_role_title !== undefined ||
      body.new_staff_notes !== undefined ||
      body.deactivate === true ||
      body.reactivate === true;
    if (
      !body.phone &&
      !body.name &&
      !body.password &&
      !body.role &&
      !staffFieldsPresent
    ) {
      throw new BadRequestException(
        'At least one of phone, name, password, role, new_geo_entity_id, new_role_title, new_staff_notes, deactivate or reactivate required',
      );
    }

    const user = await this.userRepo.findOneBy({ id });
    if (!user) {
      throw new NotFoundException('User not found');
    }
    // pp-sketch can't tell an admin caller from a dev one, so no API caller
    // may mint or edit a dev; dev accounts are managed via seed.ts / SQL.
    if (body.role === 'dev' || user.role === 'dev') {
      throw new ForbiddenException(
        'Dev accounts cannot be created or changed via the API',
      );
    }
    if (
      staffFieldsPresent &&
      user.role !== null &&
      (PROTECTED_ROLES as readonly string[]).includes(user.role)
    ) {
      throw new ForbiddenException(
        'Staff fields cannot be set on dev/admin accounts',
      );
    }
    if (body.new_geo_entity_id !== undefined) {
      const geo = await this.geoEntityService.getById(body.new_geo_entity_id);
      if (!geo || geo.status !== 'operational' || geo.deleted_at !== null) {
        throw new UnprocessableEntityException(
          'new_geo_entity_id must reference an operational, non-deleted geo entity',
        );
      }
    }

    const options: UpdateUserOptions = { id };
    if (body.phone) options.new_external_id = body.phone;
    if (body.name) options.new_name = body.name;
    if (body.password)
      options.new_password_hash = await bcrypt.hash(body.password, 10);
    if (body.role) options.new_role = body.role;
    if (body.new_geo_entity_id !== undefined)
      options.new_geo_entity_id = body.new_geo_entity_id;
    if (body.new_role_title !== undefined)
      options.new_role_title = body.new_role_title.trim() || null;
    if (body.new_staff_notes !== undefined)
      options.new_staff_notes = body.new_staff_notes.trim() || null;
    if (body.deactivate === true) options.deactivate = true;
    if (body.reactivate === true) options.reactivate = true;

    const updated = await this.userService.update(options);
    if (!updated) {
      throw new NotFoundException('User not found');
    }

    return {
      id: updated.id,
      external_id: updated.external_id,
      name: updated.name,
      role: updated.role,
    };
  }

  @Delete(':idOrExternalId')
  async remove(@Param('idOrExternalId') idOrExternalId: string): Promise<{
    deleted: string[];
    failed: { input: string; reason: string }[];
  }> {
    return this.userService.delete(idOrExternalId);
  }

  @Post('bulk-delete')
  async bulkRemove(@Body() body: { identifiers: string[] }): Promise<{
    deleted: string[];
    failed: { input: string; reason: string }[];
  }> {
    if (!Array.isArray(body?.identifiers)) {
      throw new BadRequestException('identifiers must be an array');
    }
    return this.userService.delete(body.identifiers);
  }
}
