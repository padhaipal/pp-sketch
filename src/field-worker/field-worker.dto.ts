// TEMPORARY(field-worker): part of the temporary worker dashboard.
// Remove when that feature is removed (pp-dashboard /field-worker).
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsIn,
  IsISO8601,
  IsNotEmpty,
  IsObject,
  IsString,
  IsUUID,
  MaxLength,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';

// ─── Records (field_worker_records) ──────────────────────────────────────────

export const FIELD_WORKER_RECORD_KINDS = [
  'block', // the worker picked or changed their block
  'click', // "Open WhatsApp" was tapped (NOT proof that a call happened)
  'clock_in', // arrived somewhere, or ended the day
  'location', // 15-minute position while the page is open
  'plan', // a confirmed day plan
  'expense',
  'claim', // a week's travel + expenses, sent for approval
  'leave',
  'leave_cancel',
  'decision', // a manager's (dev) answer to a claim or a leave request
] as const;
export type FieldWorkerRecordKind = (typeof FIELD_WORKER_RECORD_KINDS)[number];

// Kinds a resend may overwrite. Everything else keeps its first version, so
// a claim or leave request cannot change after a manager has answered it.
export const MUTABLE_RECORD_KINDS: readonly FieldWorkerRecordKind[] = [
  'plan',
  'decision',
];

export const MAX_RECORDS_PER_POST = 50;
export const MAX_PAYLOAD_CHARS = 10_000;
export const RECORDS_LIMIT = 2000;
export const RECORDS_DEFAULT_DAYS = 7;
export const RECORDS_MAX_DAYS = 62;

export class FieldWorkerRecordDto {
  // Made in the browser, so a resend after a lost reply is harmless.
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  record_id: string;

  @IsIn(FIELD_WORKER_RECORD_KINDS)
  kind: FieldWorkerRecordKind;

  // People are referred to by users.id only: no names, no phone numbers.
  @IsObject()
  payload: Record<string, unknown>;

  @IsISO8601({ strict: true })
  occurred_at: string;
}

export class SaveFieldWorkerRecordsDto {
  // Set by the dashboard from the login session, never by the browser.
  @IsUUID()
  worker_user_id: string;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_RECORDS_PER_POST)
  @ValidateNested({ each: true })
  @Type(() => FieldWorkerRecordDto)
  records: FieldWorkerRecordDto[];
}

export interface FieldWorkerRecordRow {
  record_id: string;
  kind: FieldWorkerRecordKind;
  payload: Record<string, unknown>;
  occurred_at: string | Date;
}

export interface FieldWorkerSummary {
  id: string;
  name: string | null;
  external_id: string;
  block_name: string | null;
  last_active_at: string | Date | null;
  last_clock_in_at: string | Date | null;
  last_clock_in_place: string | null;
  clicks_today: number;
  clicks_7d: number;
  // Claims and leave requests still waiting for an answer.
  pending: number;
}

export interface FieldWorkerRecordsResponse {
  workers: FieldWorkerSummary[];
  // Only when one worker is asked for; newest first.
  records: FieldWorkerRecordRow[];
  // users.id → name, for the people the records mention.
  people: Record<string, string | null>;
}

// ─── Contacts (the call lists of one block) ──────────────────────────────────

export const CONTACT_LISTS = [
  'top-teachers',
  'struggling-teachers',
  'top-students',
  'struggling-students',
] as const;
export type ContactList = (typeof CONTACT_LISTS)[number];

// Minutes of active time. A teacher's figures are their students' added up.
export const TOP_TEACHER_TOTAL_MIN = 20 * 60;
export const TOP_TEACHER_WEEK_MIN = 5 * 60;
export const STRUGGLING_TEACHER_TOTAL_MIN = 60;
export const STRUGGLING_TEACHER_WEEK_MAX = 60;
export const TOP_STUDENT_TOTAL_MIN = 5 * 60;
export const TOP_STUDENT_WEEK_MIN = 3 * 60;
export const STRUGGLING_STUDENT_TOTAL_MIN = 15;
export const STRUGGLING_STUDENT_IDLE_DAYS = 3;

export interface FieldWorkerContact {
  id: string;
  list: ContactList;
  role: 'teacher' | 'student';
  name: string | null;
  phone: string;
  school_id: string;
  school_name: string;
  minutes_total: number;
  minutes_7d: number;
  // The last day with any use; null when there was none.
  last_active: string | null;
  joined_at: string | Date;
  // Students only.
  days_active?: number;
  teacher_name?: string | null;
  // Teachers only.
  students?: number;
  students_used?: number;
}

export interface FieldWorkerSchool {
  id: string;
  code: string;
  name: string;
  lat: number | null;
  lng: number | null;
  students: number;
  minutes_total: number;
  minutes_7d: number;
  minutes_prev_7d: number;
}

export interface FieldWorkerContactsResponse {
  // The nightly run the minutes come from; null before the first one.
  as_of: string | null;
  block: { id: string; name: string; district: string | null };
  schools: FieldWorkerSchool[];
  contacts: FieldWorkerContact[];
}
