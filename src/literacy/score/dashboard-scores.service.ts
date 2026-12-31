import { Injectable, NotFoundException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { GeoEntityService } from '../../geo-entities/geo-entity.service';
import type {
  GeoEntity,
  GeoEntityType,
} from '../../geo-entities/geo-entity.dto';
import { DESCENDANTS_MAX_LIMIT } from '../../geo-entities/geo-entity.dto';
import { ageOn, inBand, LiteracyMetric } from './age-bands';
import {
  bandVerdict,
  NIPUN_SCHOOL_MIN_PASSERS,
  NIPUN_SCHOOL_PASS_SHARE,
  USAGE_PASS_MINUTES,
} from './test-results.service';
import { PiiAccessService } from '../../users/pii-access.service';
import { isPhoneless } from '../../users/phoneless';
import { ANONYMOUS, type ViewerContext } from '../../auth/viewer';
import {
  piiSubjects,
  rankingSubjects,
  redactRankings,
  redactScores,
} from './dashboard-scores.pii';
import {
  ACTIVE_WINDOW_DAYS,
  BandVerdict,
  binOf,
  CHILD_TYPE_OF,
  ChildRow,
  ChildSeries,
  compareStudents,
  DashboardMetric,
  DashboardRange,
  delta,
  GeoRef,
  NIPUN_BANDS,
  NipunBand,
  VERDICT_METRIC,
  VerdictStats,
  meanOf,
  MOST_IMPROVED_LIMIT,
  MOST_IMPROVED_MIN_N,
  Official,
  passRate,
  populationSd,
  RootStats,
  ScoresResponse,
  SeriesPoint,
  StudentSeries,
  SpotlightResponse,
  StudentRow,
  studentLabel,
  testMeta,
  TIME_PASS_MINUTES_PER_DAY,
  TIME_WINDOW_DAYS,
  timeBin,
  timeFields,
  TimeFields,
  TimeWindow,
  usingLifteracy,
  RankLevel,
  RankRow,
  RankingsResponse,
} from './dashboard-scores.dto';

// Reads for the public teacher dashboard. Only test_results_geo_entity /
// test_results_student — never recomputes a score. The one deliberate
// exception is at school level (see students()): per-student `active` /
// `last_active_at` from literacy_lesson_states and `in_band` from
// users.birth_year/birth_month through age-bands.ts. Do not "optimise"
// those two joins away; they are not stored anywhere else.

interface GeoRowMetric {
  geo_entity_id: string;
  computed_for: string;
  n: number;
  pass: number;
  sum: number;
  sumsq: number;
  students_active: number;
  students_scored: number;
  students_unbanded: number;
}

// A test_results_geo_entity row under the verdict metric (migrations 1792
// AddNipunSchoolVerdict + 1793 AddNipunG1).
interface GeoRowVerdict {
  geo_entity_id: string;
  computed_for: string;
  nipun_school_passed: boolean | null;
  nipun_schools_pass: number;
  nipun_schools_fail: number;
  nipun_schools_insufficient: number;
  nipun_g1_cohort: number;
  nipun_g2_cohort: number;
  nipun_g3_cohort: number;
  nipun_g1_pass: number;
  nipun_g2_pass: number;
  nipun_g3_pass: number;
  students_active: number;
  students_scored: number;
  students_unbanded: number;
}

const VERDICT_COLUMNS_SQL = `geo_entity_id, computed_for, nipun_school_passed,
  nipun_schools_pass::int AS nipun_schools_pass, nipun_schools_fail::int AS nipun_schools_fail,
  nipun_schools_insufficient::int AS nipun_schools_insufficient,
  nipun_g1_cohort::int AS nipun_g1_cohort, nipun_g2_cohort::int AS nipun_g2_cohort, nipun_g3_cohort::int AS nipun_g3_cohort,
  nipun_g1_pass::int AS nipun_g1_pass, nipun_g2_pass::int AS nipun_g2_pass, nipun_g3_pass::int AS nipun_g3_pass,
  students_active, students_scored, students_unbanded`;

// Share of DECIDED schools (pass + fail) that pass, in %; null when none is
// decided — schools without enough data are neither (2026-10 decision).
function verdictShare(row: GeoRowVerdict): number | null {
  return passRate(
    row.nipun_schools_pass,
    row.nipun_schools_pass + row.nipun_schools_fail,
  );
}
const decidedSchools = (row: GeoRowVerdict): number =>
  row.nipun_schools_pass + row.nipun_schools_fail;

function bandStats(row: GeoRowVerdict, band: NipunBand): BandVerdict {
  const cohort = row[`${band}_cohort`];
  const passers = row[`${band}_pass`];
  return {
    cohort,
    passers,
    needed: Math.max(
      NIPUN_SCHOOL_MIN_PASSERS,
      Math.ceil(NIPUN_SCHOOL_PASS_SHARE * cohort),
    ),
    verdict: bandVerdict(cohort, passers),
  };
}

function verdictStats(row: GeoRowVerdict, school: boolean): VerdictStats {
  return {
    school_passed: school ? row.nipun_school_passed : null,
    schools_pass: row.nipun_schools_pass,
    schools_fail: row.nipun_schools_fail,
    schools_insufficient: row.nipun_schools_insufficient,
    ...(school
      ? {
          bands: Object.fromEntries(
            NIPUN_BANDS.map((b) => [b, bandStats(row, b)]),
          ) as Record<NipunBand, BandVerdict>,
        }
      : {}),
  };
}

// A school's colour is its verdict; an area's its share of passing schools
// (the usual 80 / 50 marks). Undecided schools are grey like unused ones.
function verdictBin(row: GeoRowVerdict | undefined, school: boolean) {
  if (!row) return 'none' as const;
  if (school) {
    if (row.nipun_school_passed === true) return 'high' as const;
    if (row.nipun_school_passed === false) return 'low' as const;
    return 'none' as const;
  }
  return binOf(verdictShare(row), decidedSchools(row) > 0);
}

function toRef(e: GeoEntity): GeoRef {
  return {
    id: e.id,
    type: e.type,
    code: e.code,
    name: e.name,
    has_boundary: e.has_boundary,
    lat: e.lat === null ? null : Number(e.lat),
    lng: e.lng === null ? null : Number(e.lng),
  };
}

// A users row as the officials / teachers queries select it.
interface OfficialRow {
  id: string;
  name: string | null;
  role_title: string | null;
  avatar_seed: string | null;
  spotlight_message: string | null;
  external_id: string | null;
}

// As stored; scores() masks the phone per viewer before responding.
function toOfficial(row: OfficialRow): Official {
  return {
    id: row.id,
    name: row.name,
    role_title: row.role_title,
    avatar_seed: row.avatar_seed,
    spotlight_message: row.spotlight_message,
    phone: row.external_id,
    pii: 'full',
  };
}

function isoDate(value: string | Date): string {
  return value instanceof Date
    ? value.toISOString().slice(0, 10)
    : String(value).slice(0, 10);
}

// SeriesPoint.mean: usage = minutes per student (sum of minutes over every
// student, absent = 0); tests = mean score × 100 over the scored students.
function seriesMean(
  metric: LiteracyMetric,
  sum: number | null | undefined,
  n: number,
): number | null {
  if (!n || typeof sum !== 'number') return null;
  const mean = sum / n;
  return Math.round((metric === 'usage' ? mean : mean * 100) * 10) / 10;
}

// SeriesPoint.total / a usage child line: the day's minutes over every
// student; undefined for the tests (their lines stay means).
function seriesTotal(
  metric: LiteracyMetric,
  sum: number | null | undefined,
): number | null | undefined {
  if (metric !== 'usage') return undefined;
  return typeof sum === 'number' ? Math.round(sum * 10) / 10 : null;
}
const withTotal = (
  metric: LiteracyMetric,
  sum: number | null | undefined,
): { total?: number | null } => {
  const total = seriesTotal(metric, sum);
  return total === undefined ? {} : { total };
};

function metricColumns(metric: LiteracyMetric): string {
  return `${metric}_n::int AS n, ${metric}_pass::int AS pass, ${metric}_sum::float8 AS sum, ${metric}_sumsq::float8 AS sumsq, students_active, students_scored, students_unbanded`;
}

// A student row plus the internals the school/class levels aggregate over
// (never sent to the client — see toStudentRow).
interface MemberRow extends StudentRow {
  // Time mode: minutes in the comparison window / the window before.
  time_cur?: number;
  time_prev?: number;
  referrer_user_id: string | null;
  prior_score: number | null;
  prior_passed: boolean | null;
  unbanded: boolean;
}

function toStudentRow(m: MemberRow): StudentRow {
  return {
    student_id: m.student_id,
    label: m.label,
    phone: m.phone,
    name: m.name,
    pii: m.pii,
    score: m.score,
    passed: m.passed,
    attempts: m.attempts,
    in_band: m.in_band,
    active: m.active,
    last_active_at: m.last_active_at,
    delta: m.delta,
    ...(m.time_days === undefined
      ? {}
      : {
          time_total: m.time_total,
          time_per_day: m.time_per_day,
          time_days: m.time_days,
        }),
  };
}

// Per-student time figures of a group (a teacher's students, a class): the
// students' minutes over their student-days, scaled to the longest span.
function groupTime(members: MemberRow[]): Required<TimeFields> {
  const total = members.reduce((a, m) => a + (m.time_total ?? 0), 0);
  const studentDays = members.reduce((a, m) => a + (m.time_days ?? 0), 0);
  const days = members.reduce((a, m) => Math.max(a, m.time_days ?? 0), 0);
  return timeFields(total, studentDays, days);
}

// Which rows a time window covers. $2 is always as_of.
function windowSql(window: TimeWindow, col: string): string {
  switch (window) {
    case 'yesterday':
      return `${col} = $2::date`;
    case '7d':
      return `${col} <= $2::date AND ${col} > ($2::date - interval '7 days')`;
    case '30d':
      return `${col} <= $2::date AND ${col} > ($2::date - interval '30 days')`;
    case 'all':
      return `${col} <= $2::date`;
  }
}

// Time-mode change ("most improved"): minutes in a comparison window DIVIDED
// by the minutes of the window before it (2026-10). Yesterday → the day
// before; the last seven days → the seven before; the last 30 days → the 30
// before; all time has no "before", so it compares the last 30 days.
// $2 is always as_of.
function deltaWindows(window: TimeWindow): {
  days: 1 | 7 | 30;
  cur: (col: string) => string;
  prev: (col: string) => string;
} {
  if (window === 'yesterday') {
    return {
      days: 1,
      cur: (col) => `${col} = $2::date`,
      prev: (col) => `${col} = ($2::date - interval '1 day')`,
    };
  }
  if (window === '30d' || window === 'all') {
    return {
      days: 30,
      cur: (col) =>
        `${col} <= $2::date AND ${col} > ($2::date - interval '30 days')`,
      prev: (col) =>
        `${col} <= ($2::date - interval '30 days') AND ${col} > ($2::date - interval '60 days')`,
    };
  }
  return {
    days: 7,
    cur: (col) =>
      `${col} <= $2::date AND ${col} > ($2::date - interval '7 days')`,
    prev: (col) =>
      `${col} <= ($2::date - interval '7 days') AND ${col} > ($2::date - interval '14 days')`,
  };
}

// cur ÷ prev (2 dp); null when the window before had no usage — someone
// with no "before" can't be most improved.
function timeRatio(
  cur: number | null | undefined,
  prev: number | null | undefined,
): number | null {
  if (prev == null || prev <= 0) return null;
  return Math.round(((cur ?? 0) / prev) * 100) / 100;
}

// A group's ratio: the members' minutes summed in each window.
function groupRatio(
  members: { time_cur?: number; time_prev?: number }[],
): number | null {
  return timeRatio(
    members.reduce((a, m) => a + (m.time_cur ?? 0), 0),
    members.reduce((a, m) => a + (m.time_prev ?? 0), 0),
  );
}

// NIPUN / MPL-B "most improved" and change arrows: the latest snapshot
// against the one seven days before (2026-10), whatever the trend's range.
const TEST_DELTA_DAYS = 7;

function daysBetween(fromIso: string, toIso: string): number {
  return Math.round(
    (new Date(`${toIso}T00:00:00Z`).getTime() -
      new Date(`${fromIso}T00:00:00Z`).getTime()) /
      86_400_000,
  );
}

// Pass rate of the group's prior rows (≤ as_of − range), for a delta.
function priorPassRate(members: MemberRow[]): number | null {
  const prior = members.filter((m) => m.prior_score !== null);
  return passRate(
    prior.filter((m) => m.prior_passed === true).length,
    prior.length,
  );
}

// Time mode: `delta` is a ratio (this window ÷ the one before); only a rise
// (> 1) counts as an improvement.
function rankImproved(children: ChildRow[], time = false): ChildRow[] {
  return children
    .filter((c) => c.n >= MOST_IMPROVED_MIN_N && c.delta !== null)
    .filter((c) => !time || (c.delta ?? 0) > 1)
    .sort((a, b) => (b.delta ?? 0) - (a.delta ?? 0))
    .slice(0, MOST_IMPROVED_LIMIT);
}

// Top five by value and most improved five by delta (tests: n ≥ 5 like the
// children lists; Time: ratio > 1).
function rankRows(
  rows: Array<{ row: RankRow; n: number }>,
  time: boolean,
): { top: RankRow[]; most_improved: RankRow[] } {
  const top = rows
    .filter((r) => r.row.value !== null)
    .sort((a, b) => (b.row.value ?? 0) - (a.row.value ?? 0))
    .slice(0, MOST_IMPROVED_LIMIT)
    .map((r) => r.row);
  const most_improved = rows
    .filter((r) => r.n >= MOST_IMPROVED_MIN_N && r.row.delta !== null)
    .filter((r) => !time || (r.row.delta ?? 0) > 1)
    .sort((a, b) => (b.row.delta ?? 0) - (a.row.delta ?? 0))
    .slice(0, MOST_IMPROVED_LIMIT)
    .map((r) => r.row);
  return { top, most_improved };
}

// Students: their own figures; the name as stored (rankings() masks it per
// viewer on the way out), no number.
function rankStudents(
  members: MemberRow[],
  metric: LiteracyMetric,
  win?: TimeWindow,
): { top: RankRow[]; most_improved: RankRow[] } {
  const rows = members.map((m) => ({
    row: {
      id: m.student_id,
      name: m.name ?? m.label,
      sub: null,
      value: win
        ? (m.time_sum ?? null)
        : m.score === null
          ? null
          : metric === 'usage'
            ? m.score
            : Math.round(m.score * 1000) / 10,
      delta: m.delta,
      path: [] as GeoRef[],
    },
    // a student is one person: no minimum group size
    n: MOST_IMPROVED_MIN_N,
  }));
  return rankRows(rows, !!win);
}

function groupSeries(
  rows: Array<{ id: string; date: string; value: number | null }>,
): ChildSeries[] {
  const by = new Map<string, ChildSeries>();
  for (const r of rows) {
    const s = by.get(r.id) ?? { id: r.id, points: [] };
    s.points.push({ date: r.date, value: r.value });
    by.set(r.id, s);
  }
  return [...by.values()];
}

function emptyResponse(
  entity: GeoRef,
  childType: ScoresResponse['child_type'],
  metric: DashboardMetric,
  range: DashboardRange,
  window?: TimeWindow,
): ScoresResponse {
  return {
    as_of: null,
    metric,
    range,
    ...(window ? { window } : {}),
    ...testMeta(metric),
    entity,
    root: {
      pass_rate: null,
      mean: null,
      sd: null,
      n: null,
      students_active: null,
      students_unbanded: null,
      delta: null,
    },
    series: [],
    child_type: childType,
    children: [],
    most_improved: [],
  };
}

// Window SQL. $2 is always as_of and $3 the day count, which is bound only
// for a numeric range. All time ('all'): the series has no lower bound and
// the delta's comparison row is the OLDEST row before as_of (change since
// the first record) instead of the newest row ≤ as_of − range days. A lone
// row is never its own prior (strict <), so a single-day entity keeps a null
// delta as it did before.
function sinceSql(range: number | 'all', col: string): string {
  return range === 'all'
    ? ''
    : `AND ${col} > ($2::date - ($3 || ' days')::interval)`;
}
function priorSql(
  range: number | 'all',
  col: string,
  exactDay = false,
): string {
  if (range === 'all') return `${col} < $2::date`;
  return `${col} ${exactDay ? '=' : '<='} ($2::date - ($3 || ' days')::interval)`;
}
function priorOrder(range: number | 'all'): 'ASC' | 'DESC' {
  return range === 'all' ? 'ASC' : 'DESC';
}
function rangeParams(range: number | 'all'): string[] {
  return range === 'all' ? [] : [String(range)];
}

@Injectable()
export class DashboardScoresService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly geoEntityService: GeoEntityService,
    private readonly piiAccess: PiiAccessService,
  ) {}

  // `window` (usage only — ignored for the test metrics) switches the
  // response to "Time" mode: time_* fields on the root, the children and the
  // students over that window, bins from the minutes-per-day average, and no
  // deltas / most improved. Without it the usage response is unchanged.
  //
  // `viewer` decides whose names / phones come back in full
  // (PiiAccessService); every response leaves through redactScores, so a
  // caller that forgets the viewer gets the fully-masked (anonymous) view.
  async scores(
    id: string,
    metric: DashboardMetric,
    range: DashboardRange,
    window?: TimeWindow,
    viewer: ViewerContext = ANONYMOUS,
  ): Promise<ScoresResponse> {
    const unredacted = await this.buildScoresShared(id, metric, range, window);
    const visible = await this.piiAccess.visibleTo(
      viewer,
      piiSubjects(unredacted),
    );
    return redactScores(unredacted, visible, viewer.kind === 'anonymous');
  }

  // The dashboard fetches /scores and /spotlight for the same selection at
  // the same moment; both need the same (unredacted) build, so an in-flight
  // build is shared rather than run twice. Nothing is kept once it settles.
  private readonly inflight = new Map<string, Promise<ScoresResponse>>();

  private buildScoresShared(
    id: string,
    metric: DashboardMetric,
    range: DashboardRange,
    window?: TimeWindow,
  ): Promise<ScoresResponse> {
    const key = `${id}|${metric}|${range}|${metric === 'usage' ? (window ?? '') : ''}`;
    let pending = this.inflight.get(key);
    if (!pending) {
      pending = (
        metric === VERDICT_METRIC
          ? this.verdictScores(id, range)
          : this.buildScores(id, metric, range, window)
      ).finally(() => this.inflight.delete(key));
      this.inflight.set(key, pending);
    }
    return pending;
  }

  // The response as stored: names and phones in full. Internal — see scores().
  private async buildScores(
    id: string,
    metric: LiteracyMetric,
    range: DashboardRange,
    window?: TimeWindow,
  ): Promise<ScoresResponse> {
    const win = metric === 'usage' ? window : undefined;
    const entity = await this.geoEntityService.getById(id);
    // Not a geo entity → a teacher's user id (the class level under a school).
    if (!entity) return this.classScores(id, metric, range, win);
    const childType = CHILD_TYPE_OF[entity.type];

    const latest = await this.latestRow(id, metric);
    if (!latest) {
      // A new school, or any entity before its first nightly run: 200 with
      // nulls — a brand-new teacher's first visit is when the share link
      // matters most. Above school level the children are still listed,
      // unscored: the map draws its districts / block labels / school dots
      // from them, so a state nobody uses yet must not drill into a bare
      // outline.
      const empty = emptyResponse(toRef(entity), childType, metric, range, win);
      if (childType && childType !== 'teacher' && childType !== 'student') {
        empty.children = await this.geoChildren(
          entity,
          childType,
          metric,
          null,
          range,
          win,
        );
      }
      return empty;
    }
    const asOf = isoDate(latest.computed_for);
    // Time mode: the delta is the change against the window before (no
    // prior row is read); otherwise the prior row's pass rate.
    const [prior, rootTime, rootTimeDelta] = await Promise.all([
      win
        ? new Map<string, number | null>()
        : this.priorRows([id], metric, asOf, TEST_DELTA_DAYS),
      win ? this.geoTime([id], asOf, win) : null,
      win ? this.geoTimeDelta([id], asOf, win) : null,
    ]);
    const rootPass = passRate(latest.pass, latest.n);
    const root: RootStats = {
      pass_rate: rootPass,
      mean: meanOf(latest.sum, latest.n),
      sd: populationSd(latest.sum, latest.sumsq, latest.n),
      n: latest.n,
      students_active: latest.students_active,
      students_unbanded: latest.students_unbanded,
      delta: win
        ? (rootTimeDelta?.get(id) ?? null)
        : delta(rootPass, prior.get(id)),
      ...(rootTime ? (rootTime.get(id) ?? timeFields(0, 0, 0)) : {}),
    };
    const series = await this.series(id, metric, asOf, range);

    let children: ChildRow[] | StudentRow[];
    let mostImproved: ChildRow[] = [];
    // One faint line per child on the trend chart (the school's teachers,
    // or the area's children).
    let childrenSeries: ChildSeries[] | undefined;
    if (childType === 'teacher') {
      const members = await this.students(
        { school: id },
        metric,
        asOf,
        range,
        win,
      );
      children = await this.teachers(members, win);
      mostImproved = rankImproved(children, !!win);
      childrenSeries = await this.teacherSeries(
        children.map((c) => c.id),
        metric,
        asOf,
        range,
      );
    } else if (childType && childType !== 'student') {
      children = await this.geoChildren(
        entity,
        childType,
        metric,
        asOf,
        range,
        win,
      );
      mostImproved = rankImproved(children, !!win);
      childrenSeries = await this.childSeries(
        children.map((c) => c.id),
        metric,
        asOf,
        range,
      );
    } else {
      children = [];
    }

    return {
      as_of: asOf,
      metric,
      range,
      ...(win ? { window: win, time_delta_days: deltaWindows(win).days } : {}),
      ...testMeta(metric),
      entity: toRef(entity),
      root,
      series,
      child_type: childType,
      children,
      most_improved: mostImproved,
      ...(childrenSeries ? { children_series: childrenSeries } : {}),
    };
  }

  // ─── Rankings at a deeper level ───────────────────────────────────────

  // Most improved / top performing among `level` entities under `id` (a geo
  // entity, or a teacher's user id for their students). Same rules as the
  // children lists: tests by pass rate / score with a 7-day delta, Time by
  // total minutes with the window ratio (most improved: ratio > 1). Five
  // each. Teachers carry their name and number; students their name, no
  // number — masked per viewer exactly like the scores response
  // (dashboard-scores.pii.ts): the leak fixed 2026-10 was this endpoint
  // answering everyone, the general public included, in full.
  async rankings(
    id: string,
    level: RankLevel,
    metric: DashboardMetric,
    window?: TimeWindow,
    viewer: ViewerContext = ANONYMOUS,
  ): Promise<RankingsResponse> {
    const named = new Set<string>();
    const unredacted = await this.buildRankings(
      id,
      level,
      metric,
      window,
      named,
    );
    const visible = await this.piiAccess.visibleTo(
      viewer,
      rankingSubjects(unredacted),
    );
    return redactRankings(
      unredacted,
      visible,
      viewer.kind === 'anonymous',
      named,
    );
  }

  // The rankings as stored: names and numbers in full. Internal — see
  // rankings(). Adds to `named` every student that has a stored name.
  private async buildRankings(
    id: string,
    level: RankLevel,
    metric: DashboardMetric,
    window: TimeWindow | undefined,
    named: Set<string>,
  ): Promise<RankingsResponse> {
    const empty = (asOf: string | null): RankingsResponse => ({
      level,
      as_of: asOf,
      top: [],
      most_improved: [],
    });
    // The verdict has no ranking (the dashboard hides the section).
    if (metric === VERDICT_METRIC) return empty(null);
    const win = metric === 'usage' ? window : undefined;
    const entity = await this.geoEntityService.getById(id);
    // A teacher's class: students only.
    if (!entity) {
      if (level !== 'student') return empty(null);
      const asOfRows: Array<{ computed_for: string | Date | null }> =
        await this.dataSource.query(
          `/* dashboard-scores:class-as-of */
           SELECT MAX(t.computed_for) AS computed_for
           FROM test_results_student t
           JOIN users u ON u.id = t.student_id
           WHERE u.referrer_user_id = $1 AND u.role = 'student' AND u.deleted_at IS NULL`,
          [id],
        );
      const cf = asOfRows[0]?.computed_for ?? null;
      if (!cf) return empty(null);
      const asOf = isoDate(cf);
      const members = await this.students(
        { teacher: id },
        metric,
        asOf,
        30,
        win,
      );
      for (const m of members) if (m.name) named.add(m.student_id);
      return { level, as_of: asOf, ...rankStudents(members, metric, win) };
    }
    const latest = await this.latestRow(id, metric);
    if (!latest) return empty(null);
    const asOf = isoDate(latest.computed_for);
    const geoLevel: GeoEntityType =
      level === 'teacher' || level === 'student' ? 'school' : level;
    const anc = await this.rankCandidates(id, geoLevel, asOf);
    const ids = [...anc.keys()];
    const geoRows: GeoEntity[] = ids.length
      ? await this.dataSource.query(
          `/* dashboard-scores:rank-geo */
           SELECT * FROM geo_entity WHERE id = ANY($1::uuid[])`,
          [ids],
        )
      : [];
    const geoById = new Map(geoRows.map((g) => [g.id, g]));
    // refs from just below `id` down to the geo entity `gid` itself
    const geoPath = (gid: string): GeoRef[] => {
      const chain = anc.get(gid) ?? [];
      const at = chain.findIndex((a) => a.id === id);
      const self = geoById.get(gid);
      return [...chain.slice(at + 1), ...(self ? [self] : [])].map(toRef);
    };
    if (level === 'teacher' || level === 'student') {
      if (ids.length === 0)
        return { level, as_of: asOf, top: [], most_improved: [] };
      const members = await this.students(
        { schools: ids },
        metric,
        asOf,
        30,
        win,
      );
      for (const m of members) if (m.name) named.add(m.student_id);
      let ranked: { top: RankRow[]; most_improved: RankRow[] };
      if (level === 'student') {
        ranked = rankStudents(members, metric, win);
      } else {
        const teachers = await this.teachers(members, win);
        ranked = rankRows(
          teachers.map((c) => ({
            row: {
              id: c.id,
              name: c.name,
              sub: c.official?.phone ?? null,
              value: win ? (c.time_sum ?? null) : c.pass_rate,
              delta: c.delta,
              path: [],
            },
            n: c.n,
          })),
          !!win,
        );
      }
      // a double-click opens the teacher's class (a student's: their teacher's)
      const teacherOf = new Map(
        members.map((m) => [m.student_id, m.referrer_user_id]),
      );
      const teacherIdOf = (r: RankRow) =>
        level === 'teacher' ? r.id : (teacherOf.get(r.id) ?? null);
      const tIds = [
        ...new Set(
          [...ranked.top, ...ranked.most_improved]
            .map(teacherIdOf)
            .filter((x): x is string => !!x),
        ),
      ];
      const tRows: Array<{
        id: string;
        name: string | null;
        geo_entity_id: string | null;
      }> = tIds.length
        ? await this.dataSource.query(
            `/* dashboard-scores:rank-teachers */
             SELECT id, name, geo_entity_id FROM users WHERE id = ANY($1::uuid[])`,
            [tIds],
          )
        : [];
      const tById = new Map(tRows.map((r) => [r.id, r]));
      const withPath = (r: RankRow): RankRow => {
        const tid = teacherIdOf(r);
        const tu = tid ? tById.get(tid) : undefined;
        if (!tu || !tu.geo_entity_id) return r;
        const teacherRef: GeoRef = {
          id: tu.id,
          type: 'teacher',
          code: '',
          name: tu.name ?? 'Teacher',
          has_boundary: false,
          lat: null,
          lng: null,
        };
        return { ...r, path: [...geoPath(tu.geo_entity_id), teacherRef] };
      };
      return {
        level,
        as_of: asOf,
        top: ranked.top.map(withPath),
        most_improved: ranked.most_improved.map(withPath),
      };
    }
    if (ids.length === 0)
      return { level, as_of: asOf, top: [], most_improved: [] };
    const [rows, prior, time, timeDelta] = await Promise.all([
      this.childRows(ids, metric, asOf),
      win
        ? new Map<string, number | null>()
        : this.priorRows(ids, metric, asOf, TEST_DELTA_DAYS),
      win
        ? this.geoTime(ids, asOf, win)
        : new Map<string, Required<TimeFields>>(),
      win
        ? this.geoTimeDelta(ids, asOf, win)
        : new Map<string, number | null>(),
    ]);
    const nameOf = new Map(geoRows.map((r) => [r.id, r.name]));
    const out = rows
      .filter((r) => usingLifteracy(r, metric))
      .map((r) => {
        const pr = passRate(r.pass, r.n);
        return {
          row: {
            id: r.geo_entity_id,
            name: nameOf.get(r.geo_entity_id) ?? '',
            sub: null,
            value: win ? (time.get(r.geo_entity_id)?.time_sum ?? null) : pr,
            delta: win
              ? (timeDelta.get(r.geo_entity_id) ?? null)
              : delta(pr, prior.get(r.geo_entity_id)),
            path: geoPath(r.geo_entity_id),
          },
          n: r.n,
        };
      });
    return { level, as_of: asOf, ...rankRows(out, !!win) };
  }

  // `type` entities under `rootId` that have a nightly vector on as_of (only
  // those can rank), found by walking each candidate's ancestors — a few
  // index lookups, never a scan of the 1.7 M-row geo_entity table.
  private async rankCandidates(
    rootId: string,
    type: GeoEntityType,
    asOf: string,
  ): Promise<Map<string, GeoEntity[]>> {
    const cands: Array<{ id: string }> = await this.dataSource.query(
      `/* dashboard-scores:rank-candidates */
       SELECT g.id
       FROM test_results_geo_entity t
       JOIN geo_entity g ON g.id = t.geo_entity_id
       WHERE t.computed_for = $1::date AND g.type = $2
         AND g.status = 'operational' AND g.deleted_at IS NULL`,
      [asOf, type],
    );
    // candidate → its ancestors (root first), for those under rootId
    const out = new Map<string, GeoEntity[]>();
    for (const c of cands) {
      const ancestors = await this.geoEntityService.ancestors(c.id);
      if (ancestors.some((a) => a.id === rootId)) out.set(c.id, ancestors);
    }
    return out;
  }

  // ─── Class level (`:id` = a teacher's user id) ────────────────────────

  // The teacher's class = the students they referred. Everything is derived
  // from those students' test_results_student rows: no geo vector exists
  // for a teacher, so root/series are aggregated here (one small GROUP BY
  // for the series). 404 when the id is neither a geo entity nor a user.
  private async classScores(
    teacherId: string,
    metric: LiteracyMetric,
    range: DashboardRange,
    win?: TimeWindow,
  ): Promise<ScoresResponse> {
    const teacher: Array<{ id: string; name: string | null }> =
      await this.dataSource.query(
        `/* dashboard-scores:teacher */
         SELECT id, name FROM users WHERE id = $1 AND deleted_at IS NULL`,
        [teacherId],
      );
    if (!teacher[0]) throw new NotFoundException('Geo entity not found');
    const entity: GeoRef = {
      id: teacherId,
      type: 'teacher',
      code: '',
      name: teacher[0].name ?? 'Teacher',
      has_boundary: false,
      lat: null,
      lng: null,
    };
    const asOfRows: Array<{ computed_for: string | Date | null }> =
      await this.dataSource.query(
        `/* dashboard-scores:class-as-of */
         SELECT MAX(t.computed_for) AS computed_for
         FROM test_results_student t
         JOIN users u ON u.id = t.student_id
         WHERE u.referrer_user_id = $1 AND u.role = 'student' AND u.deleted_at IS NULL`,
        [teacherId],
      );
    const computedFor = asOfRows[0]?.computed_for ?? null;
    if (!computedFor) {
      return emptyResponse(entity, 'student', metric, range, win);
    }
    const asOf = isoDate(computedFor);

    const members = await this.students(
      { teacher: teacherId },
      metric,
      asOf,
      range,
      win,
    );
    const scored = members.filter((m) => m.score !== null);
    const n = scored.length;
    const sum = scored.reduce((a, m) => a + (m.score ?? 0), 0);
    const sumsq = scored.reduce((a, m) => a + (m.score ?? 0) ** 2, 0);
    const rootPass = passRate(
      scored.filter((m) => m.passed === true).length,
      n,
    );
    const root: RootStats = {
      pass_rate: rootPass,
      mean: meanOf(sum, n),
      sd: populationSd(sum, sumsq, n),
      n,
      students_active: members.filter((m) => m.active).length,
      students_unbanded: members.filter((m) => m.unbanded).length,
      delta: win
        ? groupRatio(members)
        : delta(rootPass, priorPassRate(members)),
      ...(win ? groupTime(members) : {}),
    };

    interface SeriesRow {
      computed_for: string | Date;
      n: number;
      pass: number;
      sum: number;
    }
    const seriesRows: SeriesRow[] = await this.dataSource.query(
      `/* dashboard-scores:class-series */
       SELECT t.computed_for,
              ${
                metric === 'usage'
                  ? `(SELECT COUNT(*) FROM users c WHERE c.referrer_user_id = $1 AND c.role = 'student' AND c.deleted_at IS NULL)::int AS n`
                  : `COUNT(*) FILTER (WHERE t.${metric}_score IS NOT NULL)::int AS n`
              },
              COUNT(*) FILTER (WHERE t.${metric}_passed)::int AS pass,
              COALESCE(SUM(t.${metric}_score), 0)::float8 AS sum
       FROM test_results_student t
       JOIN users u ON u.id = t.student_id
       WHERE u.referrer_user_id = $1 AND u.role = 'student' AND u.deleted_at IS NULL
         ${sinceSql(range, 't.computed_for')}
         AND t.computed_for <= $2::date
       GROUP BY t.computed_for
       ORDER BY t.computed_for`,
      [teacherId, asOf, ...rangeParams(range)],
    );

    // One line per student for the trend chart: minutes for usage (a day
    // without a row is 0 minutes), score × 100 for the tests (no row → gap).
    interface StudentPointRow {
      student_id: string;
      computed_for: string | Date;
      value: number | null;
    }
    const pointRows: StudentPointRow[] = await this.dataSource.query(
      `/* dashboard-scores:class-student-series */
       SELECT t.student_id, t.computed_for,
              ${metric === 'usage' ? `COALESCE(t.usage_score, 0)::float8` : `(t.${metric}_score * 100)::float8`} AS value
       FROM test_results_student t
       JOIN users u ON u.id = t.student_id
       WHERE u.referrer_user_id = $1 AND u.role = 'student' AND u.deleted_at IS NULL
         ${sinceSql(range, 't.computed_for')}
         AND t.computed_for <= $2::date
       ORDER BY t.student_id, t.computed_for`,
      [teacherId, asOf, ...rangeParams(range)],
    );
    const byStudent = new Map<string, StudentSeries>();
    for (const r of pointRows) {
      const s = byStudent.get(r.student_id) ?? {
        student_id: r.student_id,
        points: [],
      };
      s.points.push({ date: isoDate(r.computed_for), value: r.value });
      byStudent.set(r.student_id, s);
    }

    return {
      as_of: asOf,
      metric,
      range,
      ...(win ? { window: win, time_delta_days: deltaWindows(win).days } : {}),
      ...testMeta(metric),
      entity,
      root,
      series: seriesRows.map((r) => ({
        date: isoDate(r.computed_for),
        pass_rate: passRate(r.pass, r.n),
        n: r.n,
        mean: seriesMean(metric, r.sum, r.n),
        ...withTotal(metric, r.sum),
      })),
      child_type: 'student',
      children: members.map(toStudentRow),
      most_improved: [],
      students_series: members
        .map((m) => byStudent.get(m.student_id))
        .filter((s): s is StudentSeries => s !== undefined),
    };
  }

  async spotlight(
    id: string,
    metric: DashboardMetric,
    range: DashboardRange,
    window?: TimeWindow,
    viewer: ViewerContext = ANONYMOUS,
  ): Promise<SpotlightResponse> {
    // No spotlight under the verdict (the dashboard hides the section).
    if (metric === VERDICT_METRIC) return { top: null, most_improved: null };
    const result = await this.scores(id, metric, range, window, viewer);
    if (result.child_type === 'student' || result.child_type === null) {
      return { top: null, most_improved: null };
    }
    const children = (result.children as ChildRow[]).filter(
      (c) => c.n >= MOST_IMPROVED_MIN_N,
    );
    // Time mode: the top child is the one with the most minutes per day (an
    // area nobody practised in is never "top"); there is no most improved.
    const top = result.window
      ? [...children]
          .filter((c) => (c.time_per_day ?? 0) > 0)
          .sort((a, b) => (b.time_per_day ?? 0) - (a.time_per_day ?? 0))[0]
      : [...children]
          .filter((c) => c.pass_rate !== null)
          .sort((a, b) => (b.pass_rate ?? 0) - (a.pass_rate ?? 0))[0];
    const improved = result.most_improved[0];
    return {
      top: top ? { child: top, official: top.official } : null,
      most_improved: improved
        ? { child: improved, official: improved.official }
        : null,
    };
  }

  // ─── NIPUN verdict metric (school level and above) ────────────────────

  // `metric=nipun`: the school verdict of #141 as the dashboard sees it.
  // Root: the entity's verdict figures (a school: its own verdict + the
  // three bands; an area: how many schools pass / fail / can't be decided,
  // pass_rate = share of DECIDED schools passing). Children: one row per
  // child area or school with the same figures (a school's pass_rate is
  // 100 / 0 / null, its n 1 when decided). Series: the share over time. No
  // teachers / students under a school (the verdict is school level), no
  // child series, no window. A teacher's class id is not a geo entity →
  // 404.
  private async verdictScores(
    id: string,
    range: DashboardRange,
  ): Promise<ScoresResponse> {
    const entity = await this.geoEntityService.getById(id);
    if (!entity) throw new NotFoundException('Geo entity not found');
    const childType = CHILD_TYPE_OF[entity.type];
    const areaChildren =
      childType && childType !== 'teacher' && childType !== 'student'
        ? childType
        : null;
    const latest = await this.verdictLatestRow(id);
    if (!latest) {
      const empty = emptyResponse(
        toRef(entity),
        childType,
        VERDICT_METRIC,
        range,
      );
      if (areaChildren) {
        empty.children = await this.verdictChildren(entity, areaChildren, null);
      }
      return empty;
    }
    const asOf = isoDate(latest.computed_for);
    const school = entity.type === 'school';
    const prior = await this.verdictPriorRows([id], asOf, TEST_DELTA_DAYS);
    const share = verdictShare(latest);
    const root: RootStats = {
      pass_rate: share,
      mean: null,
      sd: null,
      n: decidedSchools(latest),
      students_active: latest.students_active,
      students_unbanded: latest.students_unbanded,
      delta: delta(share, prior.get(id)),
      verdict: verdictStats(latest, school),
    };
    const series = await this.verdictSeries(id, asOf, range);
    const children = areaChildren
      ? await this.verdictChildren(entity, areaChildren, asOf)
      : [];
    return {
      as_of: asOf,
      metric: VERDICT_METRIC,
      range,
      entity: toRef(entity),
      root,
      series,
      child_type: childType,
      children,
      most_improved: rankImproved(children),
    };
  }

  private async verdictLatestRow(id: string): Promise<GeoRowVerdict | null> {
    const rows: GeoRowVerdict[] = await this.dataSource.query(
      `/* dashboard-scores:verdict-latest */
       SELECT ${VERDICT_COLUMNS_SQL}
       FROM test_results_geo_entity
       WHERE geo_entity_id = $1
       ORDER BY computed_for DESC
       LIMIT 1`,
      [id],
    );
    return rows[0] ?? null;
  }

  // Newest row dated ≤ as_of − range days per entity → its share.
  private async verdictPriorRows(
    ids: string[],
    asOf: string,
    range: number | 'all',
  ): Promise<Map<string, number | null>> {
    if (ids.length === 0) return new Map();
    const rows: GeoRowVerdict[] = await this.dataSource.query(
      `/* dashboard-scores:verdict-prior */
       SELECT DISTINCT ON (geo_entity_id) ${VERDICT_COLUMNS_SQL}
       FROM test_results_geo_entity
       WHERE geo_entity_id = ANY($1::uuid[])
         AND ${priorSql(range, 'computed_for')}
       ORDER BY geo_entity_id, computed_for ${priorOrder(range)}`,
      [ids, asOf, ...rangeParams(range)],
    );
    return new Map(rows.map((r) => [r.geo_entity_id, verdictShare(r)]));
  }

  private async verdictSeries(
    id: string,
    asOf: string,
    range: DashboardRange,
  ): Promise<SeriesPoint[]> {
    const rows: GeoRowVerdict[] = await this.dataSource.query(
      `/* dashboard-scores:verdict-series */
       SELECT ${VERDICT_COLUMNS_SQL}
       FROM test_results_geo_entity
       WHERE geo_entity_id = $1
         ${sinceSql(range, 'computed_for')}
         AND computed_for <= $2::date
       ORDER BY computed_for`,
      [id, asOf, ...rangeParams(range)],
    );
    return rows.map((r) => ({
      date: isoDate(r.computed_for),
      pass_rate: verdictShare(r),
      n: decidedSchools(r),
      mean: null,
    }));
  }

  private async verdictChildRows(
    ids: string[],
    asOf: string,
  ): Promise<GeoRowVerdict[]> {
    const rows: GeoRowVerdict[] = await this.dataSource.query(
      `/* dashboard-scores:verdict-children */
       SELECT ${VERDICT_COLUMNS_SQL}
       FROM test_results_geo_entity
       WHERE geo_entity_id = ANY($1::uuid[]) AND computed_for = $2::date`,
      [ids, asOf],
    );
    return rows;
  }

  private async verdictChildren(
    entity: GeoEntity,
    childType: Exclude<GeoEntityType, 'cluster' | 'country'>,
    asOf: string | null,
  ): Promise<ChildRow[]> {
    const refs = await this.allDescendants(entity.id, childType);
    if (refs.length === 0) return [];
    const ids = refs.map((r) => r.id);
    const school = childType === 'school';
    const noRows: GeoRowVerdict[] = [];
    const [rows, prior, officials] = await Promise.all([
      asOf ? this.verdictChildRows(ids, asOf) : noRows,
      asOf
        ? this.verdictPriorRows(ids, asOf, TEST_DELTA_DAYS)
        : new Map<string, number | null>(),
      this.officials(ids),
    ]);
    const byId = new Map(rows.map((r) => [r.geo_entity_id, r]));
    return refs.map((ref) => {
      const row = byId.get(ref.id);
      const pr = row ? verdictShare(row) : null;
      return {
        ...ref,
        pass_rate: pr,
        n: row ? decidedSchools(row) : 0,
        students_active: row?.students_active ?? 0,
        using_lifteracy: usingLifteracy(row),
        delta: delta(pr, prior.get(ref.id)),
        bin: verdictBin(row, school),
        official: officials.get(ref.id) ?? null,
        ...(row ? { verdict: verdictStats(row, school) } : {}),
      };
    });
  }

  // ─── Roots ────────────────────────────────────────────────────────────

  private async latestRow(
    id: string,
    metric: LiteracyMetric,
  ): Promise<GeoRowMetric | null> {
    const rows: GeoRowMetric[] = await this.dataSource.query(
      `/* dashboard-scores:latest */
       SELECT geo_entity_id, computed_for, ${metricColumns(metric)}
       FROM test_results_geo_entity
       WHERE geo_entity_id = $1
       ORDER BY computed_for DESC
       LIMIT 1`,
      [id],
    );
    return rows[0] ?? null;
  }

  // Newest row dated ≤ as_of − range days (all time: the oldest row before
  // as_of), per entity → its pass rate.
  private async priorRows(
    ids: string[],
    metric: LiteracyMetric,
    asOf: string,
    range: number | 'all',
  ): Promise<Map<string, number | null>> {
    if (ids.length === 0) return new Map();
    const rows: GeoRowMetric[] = await this.dataSource.query(
      `/* dashboard-scores:prior */
       SELECT DISTINCT ON (geo_entity_id) geo_entity_id, computed_for, ${metricColumns(metric)}
       FROM test_results_geo_entity
       WHERE geo_entity_id = ANY($1::uuid[])
         AND ${priorSql(range, 'computed_for')}
       ORDER BY geo_entity_id, computed_for ${priorOrder(range)}`,
      [ids, asOf, ...rangeParams(range)],
    );
    return new Map(rows.map((r) => [r.geo_entity_id, passRate(r.pass, r.n)]));
  }

  private async series(
    id: string,
    metric: LiteracyMetric,
    asOf: string,
    range: DashboardRange,
  ): Promise<SeriesPoint[]> {
    const rows: GeoRowMetric[] = await this.dataSource.query(
      `/* dashboard-scores:series */
       SELECT geo_entity_id, computed_for, ${metricColumns(metric)}
       FROM test_results_geo_entity
       WHERE geo_entity_id = $1
         ${sinceSql(range, 'computed_for')}
         AND computed_for <= $2::date
       ORDER BY computed_for`,
      [id, asOf, ...rangeParams(range)],
    );
    return rows.map((r) => ({
      date: isoDate(r.computed_for),
      pass_rate: passRate(r.pass, r.n),
      n: r.n,
      mean: seriesMean(metric, r.sum, r.n),
      ...withTotal(metric, r.sum),
    }));
  }

  // ─── Time windows (usage) ─────────────────────────────────────────────

  // Per-student time figures of geo entities over the window, from the
  // nightly vectors: usage_sum is the area's minutes that day and usage_n its
  // students, so Σsum / Σn is minutes per student per day (a student-day
  // average — it stays right as an area gains students) and × the days that
  // have a vector gives minutes per student over the window. No student
  // rows are read.
  private async geoTime(
    ids: string[],
    asOf: string,
    window: TimeWindow,
  ): Promise<Map<string, Required<TimeFields>>> {
    if (ids.length === 0) return new Map();
    const rows: Array<{
      geo_entity_id: string;
      sum: number;
      student_days: number;
      days: number;
    }> = await this.dataSource.query(
      `/* dashboard-scores:time-geo */
       SELECT geo_entity_id,
              COALESCE(SUM(usage_sum), 0)::float8 AS sum,
              COALESCE(SUM(usage_n), 0)::float8 AS student_days,
              COUNT(*) FILTER (WHERE usage_n > 0)::int AS days
       FROM test_results_geo_entity
       WHERE geo_entity_id = ANY($1::uuid[])
         AND ${windowSql(window, 'computed_for')}
       GROUP BY geo_entity_id`,
      [ids, asOf],
    );
    return new Map(
      rows.map((r) => [
        r.geo_entity_id,
        timeFields(r.sum, r.student_days, r.days),
      ]),
    );
  }

  // A student's minutes in the window and the days it covers FOR THEM: the
  // window's length, capped at the days since their first stored row, so a
  // student who joined three days ago is averaged over three days, not seven.
  private async studentTime(
    ids: string[],
    asOf: string,
    window: TimeWindow,
  ): Promise<Map<string, Required<TimeFields>>> {
    if (ids.length === 0) return new Map();
    const rows: Array<{
      student_id: string;
      total: number;
      first_row: string | Date;
    }> = await this.dataSource.query(
      `/* dashboard-scores:time-students */
       SELECT student_id,
              COALESCE(SUM(usage_score) FILTER (
                WHERE ${windowSql(window, 'computed_for')}
              ), 0)::float8 AS total,
              MIN(computed_for) AS first_row
       FROM test_results_student
       WHERE student_id = ANY($1::uuid[]) AND computed_for <= $2::date
       GROUP BY student_id`,
      [ids, asOf],
    );
    const cap = TIME_WINDOW_DAYS[window];
    return new Map(
      rows.map((r) => {
        const span = Math.max(1, daysBetween(isoDate(r.first_row), asOf) + 1);
        const days = cap === null ? span : Math.min(cap, span);
        return [r.student_id, timeFields(r.total, days, days)];
      }),
    );
  }

  // Time-mode change per geo entity: minutes per student in the comparison
  // window minus the window before (deltaWindows), from the nightly vectors.
  private async geoTimeDelta(
    ids: string[],
    asOf: string,
    window: TimeWindow,
  ): Promise<Map<string, number | null>> {
    if (ids.length === 0) return new Map();
    const w = deltaWindows(window);
    const agg = (cond: string, p: string) =>
      `COALESCE(SUM(usage_sum) FILTER (WHERE ${cond}), 0)::float8 AS ${p}_sum,
       COALESCE(SUM(usage_n) FILTER (WHERE ${cond}), 0)::float8 AS ${p}_student_days,
       COUNT(*) FILTER (WHERE ${cond} AND usage_n > 0)::int AS ${p}_days`;
    const rows: Array<{
      geo_entity_id: string;
      cur_sum: number;
      cur_student_days: number;
      cur_days: number;
      prev_sum: number;
      prev_student_days: number;
      prev_days: number;
    }> = await this.dataSource.query(
      `/* dashboard-scores:time-geo-delta */
       SELECT geo_entity_id,
              ${agg(w.cur('computed_for'), 'cur')},
              ${agg(w.prev('computed_for'), 'prev')}
       FROM test_results_geo_entity
       WHERE geo_entity_id = ANY($1::uuid[]) AND computed_for <= $2::date
       GROUP BY geo_entity_id`,
      [ids, asOf],
    );
    // Total minutes this window ÷ the window before.
    return new Map(
      rows.map((r) => [r.geo_entity_id, timeRatio(r.cur_sum, r.prev_sum)]),
    );
  }

  // Time-mode change per student: their minutes in the comparison window
  // and in the window before (the ratio is taken by the caller).
  private async studentTimeDelta(
    ids: string[],
    asOf: string,
    window: TimeWindow,
  ): Promise<Map<string, { cur: number; prev: number }>> {
    if (ids.length === 0) return new Map();
    const w = deltaWindows(window);
    const rows: Array<{ student_id: string; cur: number; prev: number }> =
      await this.dataSource.query(
        `/* dashboard-scores:time-students-delta */
         SELECT student_id,
                COALESCE(SUM(usage_score) FILTER (WHERE ${w.cur('computed_for')}), 0)::float8 AS cur,
                COALESCE(SUM(usage_score) FILTER (WHERE ${w.prev('computed_for')}), 0)::float8 AS prev
         FROM test_results_student
         WHERE student_id = ANY($1::uuid[]) AND computed_for <= $2::date
         GROUP BY student_id`,
        [ids, asOf],
      );
    return new Map(
      rows.map((r) => [r.student_id, { cur: r.cur, prev: r.prev }]),
    );
  }

  // ─── Child series (one line per child on the trend chart) ────────────

  // Geo children: each child's own nightly vector over the range.
  private async childSeries(
    ids: string[],
    metric: LiteracyMetric,
    asOf: string,
    range: DashboardRange,
  ): Promise<ChildSeries[]> {
    if (ids.length === 0) return [];
    const rows: Array<{
      geo_entity_id: string;
      computed_for: string | Date;
      n: number;
      sum: number;
    }> = await this.dataSource.query(
      `/* dashboard-scores:child-series */
       SELECT geo_entity_id, computed_for, ${metric}_n::int AS n, ${metric}_sum::float8 AS sum
       FROM test_results_geo_entity
       WHERE geo_entity_id = ANY($1::uuid[])
         ${sinceSql(range, 'computed_for')}
         AND computed_for <= $2::date
       ORDER BY geo_entity_id, computed_for`,
      [ids, asOf, ...rangeParams(range)],
    );
    return groupSeries(
      rows.map((r) => ({
        id: r.geo_entity_id,
        date: isoDate(r.computed_for),
        value:
          metric === 'usage'
            ? (seriesTotal(metric, r.sum) ?? null)
            : seriesMean(metric, r.sum, r.n),
      })),
    );
  }

  // School level: each teacher's class, aggregated from their students'
  // rows per date (as the class level's own series is).
  private async teacherSeries(
    teacherIds: string[],
    metric: LiteracyMetric,
    asOf: string,
    range: DashboardRange,
  ): Promise<ChildSeries[]> {
    if (teacherIds.length === 0) return [];
    const usage = metric === 'usage';
    const rows: Array<{
      id: string;
      computed_for: string | Date;
      n: number;
      sum: number;
    }> = await this.dataSource.query(
      `/* dashboard-scores:teacher-series */
       SELECT u.referrer_user_id AS id, t.computed_for,
              ${usage ? `COUNT(*)::int` : `COUNT(*) FILTER (WHERE t.${metric}_score IS NOT NULL)::int`} AS n,
              ${usage ? `COALESCE(SUM(t.usage_score), 0)::float8` : `COALESCE(SUM(t.${metric}_score), 0)::float8`} AS sum
       FROM test_results_student t
       JOIN users u ON u.id = t.student_id
       WHERE u.referrer_user_id = ANY($1::uuid[]) AND u.role = 'student' AND u.deleted_at IS NULL
         ${sinceSql(range, 't.computed_for')}
         AND t.computed_for <= $2::date
       GROUP BY u.referrer_user_id, t.computed_for
       ORDER BY u.referrer_user_id, t.computed_for`,
      [teacherIds, asOf, ...rangeParams(range)],
    );
    return groupSeries(
      rows.map((r) => ({
        id: r.id,
        date: isoDate(r.computed_for),
        value:
          metric === 'usage'
            ? (seriesTotal(metric, r.sum) ?? null)
            : seriesMean(metric, r.sum, r.n),
      })),
    );
  }

  // ─── Geo children (one hop via descendants) ───────────────────────────

  private async allDescendants(
    id: string,
    type: GeoEntityType,
  ): Promise<GeoRef[]> {
    const out: GeoRef[] = [];
    let cursor: string | null = null;
    do {
      // One level down, always (CHILD_TYPE_OF) — the direct-children query.
      const page = await this.geoEntityService.children(id, type, {
        cursor,
        limit: DESCENDANTS_MAX_LIMIT,
      });
      for (const item of page.items) {
        out.push({
          id: item.id,
          type,
          code: item.code,
          name: item.name,
          has_boundary: item.has_boundary,
          lat: item.lat === null ? null : Number(item.lat),
          lng: item.lng === null ? null : Number(item.lng),
          management_group: item.management_group ?? null,
        });
      }
      cursor = page.next_cursor;
    } while (cursor);
    return out;
  }

  private async geoChildren(
    entity: GeoEntity,
    childType: Exclude<GeoEntityType, 'cluster' | 'country'>,
    metric: LiteracyMetric,
    // null = the root has no row yet, so no child can have one either (a
    // child's vector is rolled up into every ancestor): refs + officials only.
    asOf: string | null,
    _range: DashboardRange,
    win?: TimeWindow,
  ): Promise<ChildRow[]> {
    const refs = await this.allDescendants(entity.id, childType);
    if (refs.length === 0) return [];
    const ids = refs.map((r) => r.id);
    const noRows: GeoRowMetric[] = [];
    const noTime = new Map<string, Required<TimeFields>>();
    const [rows, prior, officials, time, timeDelta] = await Promise.all([
      asOf ? this.childRows(ids, metric, asOf) : noRows,
      asOf && !win
        ? this.priorRows(ids, metric, asOf, TEST_DELTA_DAYS)
        : new Map<string, number | null>(),
      this.officials(ids),
      asOf && win ? this.geoTime(ids, asOf, win) : noTime,
      asOf && win
        ? this.geoTimeDelta(ids, asOf, win)
        : new Map<string, number | null>(),
    ]);
    const byId = new Map(rows.map((r) => [r.geo_entity_id, r]));
    return refs.map((ref) => {
      const row = byId.get(ref.id);
      const using = usingLifteracy(row, metric);
      const pr = row ? passRate(row.pass, row.n) : null;
      const tf = win ? (time.get(ref.id) ?? timeFields(0, 0, 0)) : null;
      return {
        ...ref,
        pass_rate: pr,
        n: row?.n ?? 0,
        students_active: row?.students_active ?? 0,
        using_lifteracy: using,
        delta: tf
          ? (timeDelta.get(ref.id) ?? null)
          : delta(pr, prior.get(ref.id)),
        bin: tf ? timeBin(tf.time_per_day, using) : binOf(pr, using),
        official: officials.get(ref.id) ?? null,
        ...(tf ?? {}),
      };
    });
  }

  private async childRows(
    ids: string[],
    metric: LiteracyMetric,
    asOf: string,
  ): Promise<GeoRowMetric[]> {
    const rows: GeoRowMetric[] = await this.dataSource.query(
      `/* dashboard-scores:children */
       SELECT geo_entity_id, computed_for, ${metricColumns(metric)}
       FROM test_results_geo_entity
       WHERE geo_entity_id = ANY($1::uuid[]) AND computed_for = $2::date`,
      [ids, asOf],
    );
    return rows;
  }

  // The newest non-deleted education_official per child — on EVERY child,
  // because the teacher modal opens from any row.
  private async officials(ids: string[]): Promise<Map<string, Official>> {
    const rows: Array<OfficialRow & { geo_entity_id: string }> =
      await this.dataSource.query(
        `/* dashboard-scores:officials */
         SELECT DISTINCT ON (geo_entity_id) geo_entity_id, id, name, role_title,
                avatar_seed, spotlight_message, external_id
         FROM users
         WHERE geo_entity_id = ANY($1::uuid[])
           AND role = 'education_official' AND deleted_at IS NULL
         ORDER BY geo_entity_id, created_at DESC`,
        [ids],
      );
    return new Map(
      rows.map(({ geo_entity_id, ...row }) => [geo_entity_id, toOfficial(row)]),
    );
  }

  // ─── Students (school level → grouped into teachers; class level) ─────

  // School scope: membership is the referrer's CURRENT geo entity
  // (`users.referrer_user_id` → `users.geo_entity_id`), exactly what the
  // nightly geo roll-up joins (test-results:latest-students), so the
  // school's n and its teacher cards agree. NOT the latest row's own
  // geo_entity_id: that is stamped when a student is (re)scored, and a
  // student quiet since their teacher joined the school keeps a stale one
  // and vanished from the teacher's card (2026-10: "1 students" for a
  // teacher with eight).
  // Class scope: membership is `users.referrer_user_id = teacher` —
  // wherever the student's latest row sits.
  // Each row also carries the student's newest row dated ≤ as_of − range
  // (all time: the oldest row before as_of) as prior_score / prior_passed
  // for deltas.
  private async students(
    scope: { school: string } | { schools: string[] } | { teacher: string },
    metric: LiteracyMetric,
    asOf: string,
    _range: DashboardRange,
    // Time mode (usage): `score` becomes the student's minutes over the
    // window (so the ordering follows it), `passed` the 5-minute mark on
    // their minutes per day, and there is no delta.
    win?: TimeWindow,
  ): Promise<MemberRow[]> {
    interface Row {
      student_id: string;
      name: string | null;
      external_id: string;
      created_at: Date;
      birth_year: number | null;
      birth_month: number | null;
      referrer_user_id: string | null;
      score: number | null;
      passed: boolean | null;
      attempts: number;
      last_active_at: Date | null;
      prior_score: number | null;
      prior_passed: boolean | null;
    }
    const bySchool = 'school' in scope || 'schools' in scope;
    const schoolIds =
      'schools' in scope
        ? scope.schools
        : 'school' in scope
          ? [scope.school]
          : [];
    // Usage is a per-day number: only a row dated as_of (or exactly the prior
    // date) carries minutes for that day; anything else is zero.
    const usage = metric === 'usage';
    const scoreSql = usage
      ? `CASE WHEN l.computed_for = $2::date THEN l.usage_score::float8 END`
      : `l.${metric}_score::float8`;
    const rows: Row[] = await this.dataSource.query(
      `/* dashboard-scores:${bySchool ? 'students' : 'class'} */
       WITH members AS (
         ${
           bySchool
             ? `SELECT u.id AS student_id FROM users u
                JOIN users r ON r.id = u.referrer_user_id
                WHERE r.geo_entity_id = ANY($1::uuid[]) AND u.role = 'student' AND u.deleted_at IS NULL`
             : `SELECT u.id AS student_id FROM users u
                WHERE u.referrer_user_id = $1 AND u.role = 'student' AND u.deleted_at IS NULL`
         }
       ),
       latest AS (
         SELECT DISTINCT ON (t.student_id) t.*
         FROM test_results_student t
         JOIN members m ON m.student_id = t.student_id
         ORDER BY t.student_id, t.created_at DESC
       ),
       prior AS (
         SELECT DISTINCT ON (t.student_id) t.student_id,
                t.${metric}_score::float8 AS prior_score, t.${metric}_passed AS prior_passed
         FROM test_results_student t
         JOIN members m ON m.student_id = t.student_id
         WHERE ${priorSql(TEST_DELTA_DAYS, 't.computed_for', usage)}
         ORDER BY t.student_id, t.computed_for ${priorOrder(TEST_DELTA_DAYS)}
       ),
       -- Deliberate read outside the results tables: active/last_active_at
       -- are not stored per student. One grouped MAX, not an EXISTS + MAX.
       activity AS (
         SELECT l.user_id, MAX(l.created_at) AS last_active_at
         FROM literacy_lesson_states l
         JOIN members m ON m.student_id = l.user_id
         GROUP BY l.user_id
       )
       SELECT l.student_id, u.name, u.external_id, u.created_at, u.birth_year, u.birth_month,
              u.referrer_user_id,
              ${scoreSql} AS score, l.${metric}_passed AS passed,
              l.${metric}_attempts::int AS attempts, a.last_active_at,
              p.prior_score, p.prior_passed
       FROM latest l
       JOIN users u ON u.id = l.student_id
       LEFT JOIN activity a ON a.user_id = l.student_id
       LEFT JOIN prior p ON p.student_id = l.student_id
       WHERE u.role = 'student' AND u.deleted_at IS NULL`,
      [
        bySchool ? schoolIds : (scope as { teacher: string }).teacher,
        asOf,
        ...rangeParams(TEST_DELTA_DAYS),
      ],
    );
    const asOfDate = new Date(`${asOf}T00:00:00Z`);
    const activeSince = asOfDate.getTime() - ACTIVE_WINDOW_DAYS * 86_400_000;
    // Stable ordinal: by created_at among the current members.
    const ordinal = new Map(
      [...rows]
        .sort(
          (a, b) =>
            new Date(a.created_at).getTime() -
              new Date(b.created_at).getTime() ||
            (a.student_id < b.student_id ? -1 : 1),
        )
        .map((r, i) => [r.student_id, i + 1]),
    );
    const out: MemberRow[] = rows.map((r) => {
      // Deliberate read of users.birth_year/birth_month: in_band is not
      // stored per student either.
      const age = ageOn(asOfDate, r.birth_year, r.birth_month, r.created_at);
      const lastActive = r.last_active_at ? new Date(r.last_active_at) : null;
      // Usage: absence is zero minutes; deltas are in minutes, not points.
      const score = usage ? (r.score ?? 0) : r.score;
      const priorScore = usage ? (r.prior_score ?? 0) : (r.prior_score ?? null);
      const scale = usage ? 1 : 100;
      return {
        student_id: r.student_id,
        label: studentLabel(r.name, ordinal.get(r.student_id) ?? 0),
        phone: isPhoneless(r.external_id) ? '' : r.external_id,
        name: r.name,
        // As stored; scores() masks per viewer before responding.
        pii: 'full',
        score,
        passed: usage ? score! > USAGE_PASS_MINUTES : r.passed,
        attempts: r.attempts,
        in_band: inBand(metric, age),
        active: lastActive !== null && lastActive.getTime() >= activeSince,
        last_active_at: lastActive ? lastActive.toISOString() : null,
        delta: delta(
          score === null ? null : score * scale,
          priorScore === null ? null : priorScore * scale,
        ),
        referrer_user_id: r.referrer_user_id ?? null,
        prior_score: priorScore,
        prior_passed: usage
          ? priorScore! > USAGE_PASS_MINUTES
          : (r.prior_passed ?? null),
        unbanded: age === null,
      };
    });
    if (win) {
      const ids = out.map((m) => m.student_id);
      const [time, timeDelta] = await Promise.all([
        this.studentTime(ids, asOf, win),
        this.studentTimeDelta(ids, asOf, win),
      ]);
      const days = TIME_WINDOW_DAYS[win] ?? 1;
      for (const m of out) {
        const tf = time.get(m.student_id) ?? timeFields(0, days, days);
        Object.assign(m, tf);
        m.score = tf.time_total;
        m.passed = (tf.time_per_day ?? 0) > TIME_PASS_MINUTES_PER_DAY;
        // minutes this window ÷ the window before (deltaWindows)
        const d = timeDelta.get(m.student_id);
        m.time_cur = d?.cur ?? 0;
        m.time_prev = d?.prev ?? 0;
        m.delta = timeRatio(m.time_cur, m.time_prev);
      }
    }
    return out.sort(compareStudents);
  }

  // School level: one ChildRow per referrer (teacher) of the school's
  // members, aggregated from their students' rows — pass rate over scored
  // students, delta against the students' prior rows, the teacher's own
  // profile as `official`. Ordered pass_rate desc, then name.
  private async teachers(
    members: MemberRow[],
    win?: TimeWindow,
  ): Promise<ChildRow[]> {
    const groups = new Map<string, MemberRow[]>();
    for (const m of members) {
      if (!m.referrer_user_id) continue;
      const g = groups.get(m.referrer_user_id);
      if (g) g.push(m);
      else groups.set(m.referrer_user_id, [m]);
    }
    if (groups.size === 0) return [];
    const users: OfficialRow[] = await this.dataSource.query(
      `/* dashboard-scores:teachers */
       SELECT id, name, role_title, avatar_seed, spotlight_message, external_id
       FROM users
       WHERE id = ANY($1::uuid[]) AND deleted_at IS NULL`,
      [[...groups.keys()]],
    );
    const byId = new Map(users.map((u) => [u.id, u]));
    const rows: ChildRow[] = [...groups].map(([id, studs]) => {
      const scored = studs.filter((s) => s.score !== null);
      const pr = passRate(
        scored.filter((s) => s.passed === true).length,
        scored.length,
      );
      const u = byId.get(id);
      const tf = win ? groupTime(studs) : null;
      return {
        id,
        type: 'teacher',
        code: '',
        name: u?.name ?? 'Teacher',
        has_boundary: false,
        lat: null,
        lng: null,
        pass_rate: pr,
        n: scored.length,
        students: studs.length,
        students_active: studs.filter((s) => s.active).length,
        using_lifteracy: true,
        delta: tf ? groupRatio(studs) : delta(pr, priorPassRate(studs)),
        bin: tf ? timeBin(tf.time_per_day, true) : binOf(pr, true),
        ...(tf ?? {}),
        official: u
          ? toOfficial({ ...u, role_title: u.role_title ?? 'Teacher' })
          : null,
      };
    });
    // Time mode orders by total minutes; otherwise by pass rate.
    const rank = (c: ChildRow) => (win ? c.time_total : c.pass_rate) ?? -1;
    return rows.sort(
      (a, b) => rank(b) - rank(a) || a.name.localeCompare(b.name),
    );
  }
}
