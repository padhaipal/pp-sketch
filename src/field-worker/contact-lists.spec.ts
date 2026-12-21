// TEMPORARY(field-worker): part of the temporary worker dashboard.
// Remove when that feature is removed (pp-dashboard /field-worker).
import 'reflect-metadata';
import { buildContacts, usageBySchool } from './contact-lists';
import type { StudentUsageRow, TeacherRow } from './contact-lists';

const teacher = (id: string): TeacherRow => ({
  id,
  name: `T ${id}`,
  external_id: `91${id}`,
  created_at: '2026-10-01T00:00:00Z',
  school_id: 'sc1',
  school_name: 'PS ONE',
});
const student = (
  id: string,
  teacher_id: string,
  over: Partial<StudentUsageRow> = {},
): StudentUsageRow => ({
  id,
  name: `S ${id}`,
  external_id: `92${id}`,
  created_at: '2026-11-01T00:00:00Z',
  teacher_id,
  school_id: 'sc1',
  school_name: 'PS ONE',
  minutes_total: 0,
  minutes_7d: 0,
  minutes_prev_7d: 0,
  days_active: 0,
  last_active: null,
  recently_active: false,
  ...over,
});
const listOf = (contacts: ReturnType<typeof buildContacts>, id: string) =>
  contacts.find((c) => c.id === id)?.list;

describe('buildContacts', () => {
  it('sorts teachers by what their students did', () => {
    const contacts = buildContacts(
      ['total', 'week', 'slow', 'fine', 'idle'].map(teacher),
      [
        student('a', 'total', {
          minutes_total: 700,
          last_active: '2026-12-01',
        }),
        student('b', 'total', {
          minutes_total: 500,
          last_active: '2026-12-09',
        }),
        student('c', 'week', { minutes_total: 300, minutes_7d: 300 }),
        student('d', 'slow', { minutes_total: 60, minutes_7d: 59.9 }),
        student('e', 'fine', { minutes_total: 200, minutes_7d: 60 }),
        student('f', 'idle'),
      ],
    );
    expect(listOf(contacts, 'total')).toBe('top-teachers');
    expect(listOf(contacts, 'week')).toBe('top-teachers');
    expect(listOf(contacts, 'slow')).toBe('struggling-teachers');
    expect(listOf(contacts, 'fine')).toBeUndefined();
    expect(listOf(contacts, 'idle')).toBeUndefined();
    expect(contacts.find((c) => c.id === 'total')).toMatchObject({
      phone: '91total',
      minutes_total: 1200,
      last_active: '2026-12-09',
      students: 2,
      students_used: 2,
    });
  });

  it('sorts students; top wins over struggling', () => {
    const contacts = buildContacts(
      [teacher('t')],
      [
        student('top', 't', { minutes_total: 300 }),
        student('topweek', 't', { minutes_total: 180, minutes_7d: 180 }),
        student('stopped', 't', { minutes_total: 15 }),
        student('active', 't', { minutes_total: 20, recently_active: true }),
        student('barely', 't', { minutes_total: 14 }),
      ],
    );
    expect(listOf(contacts, 'top')).toBe('top-students');
    expect(listOf(contacts, 'topweek')).toBe('top-students');
    expect(listOf(contacts, 'stopped')).toBe('struggling-students');
    expect(listOf(contacts, 'active')).toBeUndefined();
    expect(listOf(contacts, 'barely')).toBeUndefined();
    expect(contacts.find((c) => c.id === 'top')?.teacher_name).toBe('T t');
  });
});

describe('usageBySchool', () => {
  it('adds up students per school', () => {
    const usage = usageBySchool([
      student('a', 't', { minutes_total: 10, minutes_7d: 4 }),
      student('b', 't', { minutes_total: 5.5, minutes_prev_7d: 3 }),
      student('c', 'u', { school_id: 'sc2', minutes_total: 1 }),
    ]);
    expect(usage.get('sc1')).toEqual({
      students: 2,
      minutes_total: 15.5,
      minutes_7d: 4,
      minutes_prev_7d: 3,
    });
    expect(usage.get('sc2')?.students).toBe(1);
  });
});
