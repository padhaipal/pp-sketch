```typescript
import { BadRequestException } from '@nestjs/common';
import { parsePhoneNumberFromString } from 'libphonenumber-js';

// Matches the pg users table. TypeORM entity: src/users/user.entity.ts
export interface User {
  id: string; // UUID PK
  external_id: string; // unique, the user's WhatsApp phone number
  referrer_user_id: string | null; // FK -> users.id
  name: string | null; // optional display name, nullable
  password_hash: string | null; // bcrypt hash, nullable
  role: string | null; // 'admin' | 'dev', nullable
  created_at: Date; // TIMESTAMPTZ, default now()
}

export type UserRole = 'admin' | 'dev';

// --- HTTP DTOs (class-validator decorated) ---

// POST /users/login — authenticate by phone + password
export class LoginDto {
  @IsString() @IsNotEmpty() phone: string;
  @IsString() @IsNotEmpty() password: string;
}

// PATCH /users/:id — update any combination of phone, name, password, role
export class PatchUserDto {
  @IsString() @IsNotEmpty() @IsOptional() phone?: string;
  @IsString() @IsNotEmpty() @IsOptional() name?: string;
  @IsString() @IsNotEmpty() @IsOptional() password?: string;
  @IsIn(['admin', 'dev']) @IsOptional() role?: UserRole;
}

// POST /users/activity-time — for each user × window pair, returns
// the milliseconds the user was "active": the sum of all gaps between
// consecutive whatsapp voice messages the user sent inside that window
// where the gap is < 60 s. Windows may overlap; each is computed
// independently. `users` accepts UUIDs and E.164 phone numbers (sans +).
export class TimeWindowDto {
  @IsISO8601() @IsNotEmpty() start: string;
  @IsISO8601() @IsNotEmpty() end: string;
}
export class ActivityTimeRequestDto {
  @IsArray() @ArrayMinSize(1) @IsString({ each: true }) users: string[];
  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => TimeWindowDto)
  windows: TimeWindowDto[];
}
export interface ActivityTimeWindowResult {
  start: string;
  end: string;
  active_ms: number;
}
export interface ActivityTimeUserResult {
  user_id: string;
  external_id: string;
  windows: ActivityTimeWindowResult[];
}
export interface ActivityTimeResponse {
  results: ActivityTimeUserResult[];
}

// --- Options types ---

export interface FindUserOptions {
  id?: string;
  external_id?: string;
}

export interface UpdateUserOptions {
  id?: string;
  external_id?: string;
  new_external_id?: string;
  new_name?: string;
  new_referrer_user_id?: string | null;
  new_referrer_external_id?: string;
  // null clears the column (OnboardingService.rollback of a done turn).
  new_birth_year?: number | null;
  new_birth_month?: number | null;
  new_recording_permissions_obtained_at?: Date | null;
}

export interface CreateUserOptions {
  external_id: string;
  name?: string;
  referrer_external_id?: string;
  referrer_user_id?: string;
}

// --- E.164 phone validation (WhatsApp convention) ---

function validateE164PhoneNumber(value: string, fieldName: string): string {
  const parsed = parsePhoneNumberFromString(value);
  if (!parsed || !parsed.isValid()) {
    throw new BadRequestException(
      `${fieldName} must be a valid E.164 phone number (e.g. +923001234567)`,
    );
  }
  return parsed.format('E.164');
}

// --- Runtime validation ---

export function validateFindUserOptions(options: unknown): FindUserOptions {
  if (!options || typeof options !== 'object') {
    throw new BadRequestException('find() options must be an object');
  }
  const { id, external_id } = options as Record<string, unknown>;
  if (id !== undefined && typeof id !== 'string') {
    throw new BadRequestException('find() options.id must be a string');
  }
  let validatedExternalId: string | undefined;
  if (external_id !== undefined) {
    if (typeof external_id !== 'string') {
      throw new BadRequestException(
        'find() options.external_id must be a string',
      );
    }
    validatedExternalId = validateE164PhoneNumber(
      external_id,
      'find() options.external_id',
    );
  }
  if (id !== undefined && external_id !== undefined) {
    throw new BadRequestException(
      'find() requires exactly one of id or external_id, not both',
    );
  }
  if (id === undefined && external_id === undefined) {
    throw new BadRequestException(
      'find() requires exactly one of id or external_id',
    );
  }
  return { id, external_id: validatedExternalId } as FindUserOptions;
}

export function validateUpdateUserOptions(options: unknown): UpdateUserOptions {
  if (!options || typeof options !== 'object') {
    throw new BadRequestException('update() options must be an object');
  }
  const {
    id,
    external_id,
    new_external_id,
    new_referrer_user_id,
    new_referrer_external_id,
  } = options as Record<string, unknown>;
  if (id !== undefined && typeof id !== 'string') {
    throw new BadRequestException('update() options.id must be a string');
  }
  let validatedExternalId: string | undefined;
  if (external_id !== undefined) {
    if (typeof external_id !== 'string') {
      throw new BadRequestException(
        'update() options.external_id must be a string',
      );
    }
    validatedExternalId = validateE164PhoneNumber(
      external_id,
      'update() options.external_id',
    );
  }
  if (id !== undefined && external_id !== undefined) {
    throw new BadRequestException(
      'update() requires exactly one of id or external_id to identify the user, not both',
    );
  }
  if (id === undefined && external_id === undefined) {
    throw new BadRequestException(
      'update() requires exactly one of id or external_id to identify the user',
    );
  }
  let validatedNewExternalId: string | undefined;
  if (new_external_id !== undefined) {
    if (typeof new_external_id !== 'string') {
      throw new BadRequestException(
        'update() options.new_external_id must be a string',
      );
    }
    validatedNewExternalId = validateE164PhoneNumber(
      new_external_id,
      'update() options.new_external_id',
    );
  }
  if (
    new_referrer_user_id !== undefined &&
    new_referrer_user_id !== null &&
    typeof new_referrer_user_id !== 'string'
  ) {
    throw new BadRequestException(
      'update() options.new_referrer_user_id must be a string or null',
    );
  }
  let validatedNewReferrerExternalId: string | undefined;
  if (new_referrer_external_id !== undefined) {
    if (typeof new_referrer_external_id !== 'string') {
      throw new BadRequestException(
        'update() options.new_referrer_external_id must be a string',
      );
    }
    validatedNewReferrerExternalId = validateE164PhoneNumber(
      new_referrer_external_id,
      'update() options.new_referrer_external_id',
    );
  }
  if (
    new_referrer_user_id !== undefined &&
    new_referrer_external_id !== undefined
  ) {
    throw new BadRequestException(
      'update() requires at most one of new_referrer_user_id or new_referrer_external_id, not both',
    );
  }
  if (
    new_external_id === undefined &&
    new_name === undefined &&
    new_referrer_user_id === undefined &&
    new_referrer_external_id === undefined
  ) {
    throw new BadRequestException(
      'update() requires at least one field to update (new_external_id, new_name, new_referrer_user_id, new_referrer_external_id, new_birth_year, new_birth_month, new_recording_permissions_obtained_at)',
    );
  }
  return {
    id,
    external_id: validatedExternalId,
    new_external_id: validatedNewExternalId,
    new_referrer_user_id,
    new_referrer_external_id: validatedNewReferrerExternalId,
  } as UpdateUserOptions;
}

export function validateCreateUserOptions(options: unknown): CreateUserOptions {
  if (!options || typeof options !== 'object') {
    throw new BadRequestException('create() options must be an object');
  }
  const { external_id, referrer_external_id, referrer_user_id } =
    options as Record<string, unknown>;
  if (typeof external_id !== 'string') {
    throw new BadRequestException(
      'create() options.external_id is required and must be a string',
    );
  }
  const validatedExternalId = validateE164PhoneNumber(
    external_id,
    'create() options.external_id',
  );
  let validatedReferrerExternalId: string | undefined;
  if (referrer_external_id !== undefined) {
    if (typeof referrer_external_id !== 'string') {
      throw new BadRequestException(
        'create() options.referrer_external_id must be a string',
      );
    }
    validatedReferrerExternalId = validateE164PhoneNumber(
      referrer_external_id,
      'create() options.referrer_external_id',
    );
  }
  if (referrer_user_id !== undefined && typeof referrer_user_id !== 'string') {
    throw new BadRequestException(
      'create() options.referrer_user_id must be a string',
    );
  }
  if (referrer_external_id !== undefined && referrer_user_id !== undefined) {
    throw new BadRequestException(
      'create() requires at most one of referrer_external_id or referrer_user_id, not both',
    );
  }
  return {
    external_id: validatedExternalId,
    referrer_external_id: validatedReferrerExternalId,
    referrer_user_id,
  } as CreateUserOptions;
}
```

## Staff accounts (2026-09)

- `USER_ROLES = ['student','education_official','staff','dev','admin']` — users.role is plain text (the two-value CHECK was dropped in AddStaffFieldsToUsers); this list is the enforcement on every write (`validateUpdateUserOptions.new_role`, `PatchUserDto.role`). `STAFF_ROLES` = education_official, staff; `PROTECTED_ROLES` = dev, admin.
- `User` gains `geo_entity_id`, `role_title`, `avatar_seed`, `spotlight_message`, `staff_notes`, `deleted_at`.
- `UpdateUserOptions` gains `new_role`, `new_password_hash`, `new_geo_entity_id`, `new_role_title`, `new_staff_notes` (null clears), `deactivate`, `reactivate`; `PatchUserDto` mirrors the last five plus the widened `role`.
- `StaffCreateDto` (POST /users/staff-create body), `StaffUserRow` / `StaffUserDetail` / `StaffCreateResponse` (responses; `link` = dashboard-url.ts `staffDashboardLink`).
- `normaliseStaffPhone(raw)`: strip non-digits; 10 digits → `91` prefix; then the existing `validateE164PhoneNumber` (no second normaliser) — BadRequestException on failure; returns the stored form (no `+`).

## Public teacher dashboard (2026-09)

- `ProfilePatchDto` (PATCH /users/:id/profile): `name?`, `spotlight_message?`, `avatar_seed?`. `validateProfilePatch` strips HTML (`stripHtml`: tags removed, `&nbsp;` → space, whitespace collapsed), bounds name to 1–80, spotlight_message to ≤ 300 (empty → null), avatar_seed to `[A-Za-z0-9-]{1,64}`, and requires at least one field.
- Students: `PATCH /users/:id/profile` on a STUDENT id (not staff) accepts `name` only (class-view rename from /d; the teacher's link is the credential) — uuid ids only, 404 for unknown/deleted/non-student, 400 if spotlight_message or avatar_seed is sent; returns `{ id, name }`.
- `PublicProfile` — the forwardable GET /users/:id/public shape: `{id, name, role_title, avatar_seed, spotlight_message, geo_entity, ancestors, share_link, explainer_url}`. NEVER external_id, staff_notes or password_hash (user.controller.spec pins the allow-list with an inline snapshot).
- `explainer_url` is the "What is Lifteracy?" clip's `wa_media_url`, resolved by the controller from `EXPLAINER_VIDEO_STATE_TRANSITION_ID` (`lifteracy-explainer`, literacy-lesson.machine.ts) — ready, not rolled back, video preferred over audio. Null when the clip is unseeded in this environment (warn logged, never throws; the dashboard then omits the link). A hit is memoised for the process lifetime, a miss is not, so seeding the clip later needs no redeploy. Swapping the clip is an upload under that stid, not a deploy.
- `UpdateUserOptions` gains `new_spotlight_message` (string | null) and `new_avatar_seed`.

## 2026-09: `GET users/:id/media` — interactions feed (taps, onboarding turns)

`MediaRow` gained `kind: 'voice' | 'tap' | 'onboarding'`, `level`, `tap`
(`TapDetail | null`) and `onboarding` (`OnboardingTurn | null`,
src/onboarding/onboarding-turns.ts).

- Rows = the user's interactions, newest first, 100 per page (`offset`):
  WhatsApp voice notes and comprehension flow taps (`INTERACTION_MEDIA_SQL`,
  users/active-time.ts). History view — no `rolled_back` filter, as before.
- **tap** rows: `has_audio` false, `tap = { question, chosen, correct }`
  (option → question text; no `rolled_back` filter — it is what the student
  was asked), `answer` = the correct option's text, `answer_correct` from the
  tap's lesson row (null = the tap was not awaited), states
  `comprehension → complete`. The tap's `text` is a device-supplied option
  id: only well-formed uuids are looked up. A tap resets the
  displayed-answer walk (its lesson is over).
- Starting/final state come from `statesOfStid` (user.controller.ts): word
  and letter stids split as before; passage and comprehension stids carry a
  UUID prefix (passage or answer id), which is stripped first — previously
  those two columns showed UUID fragments.
- **onboarding** rows — only with `?onboarding=1`. The pp-dashboard proxy
  forwards that param for staff sessions only. Each carries the turn's
  question (state before), next state, what the reply was taken to mean and
  what it saved (derived from consecutive `onboarding_states` rows — the
  classifier's reading is never stored). The completing turn is also
  lesson one's start, so its lesson columns are filled too.
- Without the flag (the PUBLIC teacher dashboard's student pop-up reads this
  feed) onboarding voice notes are excluded at the source, three ways,
  because an onboarding row can be missing (a rolled-back turn deletes it):
  an un-onboarded user (`UserService.isOnboarded`) returns nothing; nothing
  created at or before `recording_permissions_obtained_at`; nothing that has
  an `onboarding_states` row. A parent stating the child's name and age —
  recorded before recording permission exists — must never be reachable
  from a shared link.

## 2026-09: `GET users/:id/usage-history?range=30|all`

Public (pp-dashboard proxy allowlist), for the teacher dashboard's student
pop-up "Time" chart. `{ as_of, range, points: [{ date, minutes }] }`
(`buildUsageHistory`, literacy/score/dashboard-scores.dto): the student's
active minutes per day from the STORED nightly rows
(`test_results_student.usage_score` — `usage-history:rows`), the same numbers
the class view totals; never recomputed from voice notes, so it starts where
the stored history starts. Days without activity are 0 up to the newest
finished nightly (`usage-history:last-run`: latest `test_runs` row with
status `ok`; its rows are dated the IST day it started). 404 for an unknown
or malformed id, 400 for a bad range.


## 2026-12: role `field_device`

Added to `USER_ROLES` (see `src/docs/field-devices.md`). `CONSOLE_ROLES` =
`STAFF_ROLES` + `field_device` (what the onboarding console lists and
opens). `StaffCreateDto` gains optional `role` (`education_official` |
`field_device`); `name` and `geo_entity_id` become optional in the DTO and
are enforced by the controller for staff. `CreateStaffOptions.geo_entity_id`
/ `role_title` are nullable and it takes an optional `role`.
