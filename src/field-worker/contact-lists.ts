// TEMPORARY(field-worker): part of the temporary worker dashboard.
// Remove when that feature is removed (pp-dashboard /field-worker).
import { isPhoneless } from '../users/phoneless';
import {
  FieldWorkerContact,
  STRUGGLING_STUDENT_TOTAL_MIN,
  STRUGGLING_TEACHER_TOTAL_MIN,
  STRUGGLING_TEACHER_WEEK_MAX,
  TOP_STUDENT_TOTAL_MIN,
  TOP_STUDENT_WEEK_MIN,
  TOP_TEACHER_TOTAL_MIN,
  TOP_TEACHER_WEEK_MIN,
} from './field-worker.dto';

export interface TeacherRow {
  id: string;
  name: string | null;
  external_id: string;
  created_at: string | Date;
  school_id: string;
  school_name: string;
}

export interface StudentUsageRow {
  id: string;
  name: string | null;
  external_id: string;
  created_at: string | Date;
  teacher_id: string;
  school_id: string;
  school_name: string;
  minutes_total: number;
  minutes_7d: number;
  minutes_prev_7d: number;
  days_active: number;
  last_active: string | null;
  // Any use in the last STRUGGLING_STUDENT_IDLE_DAYS stored days.
  recently_active: boolean;
}

const round1 = (v: number) => Math.round(v * 10) / 10;

// Who goes on which call list. A person is on one list at most; "top" wins.
// Anyone who fits none (e.g. a teacher whose students never started) is left
// out, so no more personal data leaves pp-sketch than the lists need.
export function buildContacts(
  teachers: readonly TeacherRow[],
  students: readonly StudentUsageRow[],
): FieldWorkerContact[] {
  const byTeacher = new Map<string, StudentUsageRow[]>();
  for (const s of students) {
    const group = byTeacher.get(s.teacher_id);
    if (group) group.push(s);
    else byTeacher.set(s.teacher_id, [s]);
  }

  const contacts: FieldWorkerContact[] = [];
  const teacherNames = new Map(teachers.map((t) => [t.id, t.name]));

  for (const t of teachers) {
    const mine = byTeacher.get(t.id) ?? [];
    const total = mine.reduce((sum, s) => sum + s.minutes_total, 0);
    const week = mine.reduce((sum, s) => sum + s.minutes_7d, 0);
    const list =
      total >= TOP_TEACHER_TOTAL_MIN || week >= TOP_TEACHER_WEEK_MIN
        ? 'top-teachers'
        : total >= STRUGGLING_TEACHER_TOTAL_MIN &&
            week < STRUGGLING_TEACHER_WEEK_MAX
          ? 'struggling-teachers'
          : null;
    if (!list) continue;
    const lastDays = mine
      .map((s) => s.last_active)
      .filter((d): d is string => d !== null)
      .sort();
    contacts.push({
      id: t.id,
      list,
      role: 'teacher',
      name: t.name,
      phone: t.external_id,
      school_id: t.school_id,
      school_name: t.school_name,
      minutes_total: round1(total),
      minutes_7d: round1(week),
      last_active: lastDays.at(-1) ?? null,
      joined_at: t.created_at,
      students: mine.length,
      students_used: mine.filter((s) => s.minutes_total > 0).length,
    });
  }

  for (const s of students) {
    const list =
      s.minutes_total >= TOP_STUDENT_TOTAL_MIN ||
      s.minutes_7d >= TOP_STUDENT_WEEK_MIN
        ? 'top-students'
        : s.minutes_total >= STRUGGLING_STUDENT_TOTAL_MIN && !s.recently_active
          ? 'struggling-students'
          : null;
    // A child who only reads on a shared phone has no number to call.
    if (!list || isPhoneless(s.external_id)) continue;
    contacts.push({
      id: s.id,
      list,
      role: 'student',
      name: s.name,
      phone: s.external_id,
      school_id: s.school_id,
      school_name: s.school_name,
      minutes_total: round1(s.minutes_total),
      minutes_7d: round1(s.minutes_7d),
      last_active: s.last_active,
      joined_at: s.created_at,
      days_active: s.days_active,
      teacher_name: teacherNames.get(s.teacher_id) ?? null,
    });
  }
  return contacts;
}

export interface SchoolUsage {
  students: number;
  minutes_total: number;
  minutes_7d: number;
  minutes_prev_7d: number;
}

export function usageBySchool(
  students: readonly StudentUsageRow[],
): Map<string, SchoolUsage> {
  const out = new Map<string, SchoolUsage>();
  for (const s of students) {
    const u = out.get(s.school_id) ?? {
      students: 0,
      minutes_total: 0,
      minutes_7d: 0,
      minutes_prev_7d: 0,
    };
    out.set(s.school_id, {
      students: u.students + 1,
      minutes_total: round1(u.minutes_total + s.minutes_total),
      minutes_7d: round1(u.minutes_7d + s.minutes_7d),
      minutes_prev_7d: round1(u.minutes_prev_7d + s.minutes_prev_7d),
    });
  }
  return out;
}
