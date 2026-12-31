// The child commands a shared phone understands (docs/field-devices.md):
//   Child Insha 6              add Insha (or switch to her if she is listed)
//   Child Insha 6 9876543210   the same, with her home WhatsApp number
//   Swap                       pick who is reading from a list
//   New child                  a guest: everything is deleted within a day
// Unlike levelN / timerN these ignore case and extra spaces — phones
// capitalise the first word by themselves.
import type { OutboundListData } from '../interfaces/wabot/outbound/outbound.dto';

export const MIN_CHILD_AGE = 3;
export const MAX_CHILD_AGE = 18;
export const MAX_CHILD_NAME_LENGTH = 40;

// WhatsApp allows 10 rows in a list and 24 characters in a row title.
export const LIST_MAX_ROWS = 10;
const LIST_TITLE_MAX = 24;

const PICK_PREFIX = 'device-child:pick:';
const PAGE_PREFIX = 'device-child:page:';
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type DeviceCommand =
  | { kind: 'swap'; page: number }
  | { kind: 'guest' }
  | { kind: 'pick'; childId: string }
  | {
      kind: 'child';
      name: string;
      age: number | null;
      homePhone: string | null;
    }
  // Starts like a `child` command but cannot be read as one.
  | { kind: 'child-help' };

// Letters and marks of any script, plus the punctuation names carry.
const NAME_RE = /^[\p{L}\p{M}][\p{L}\p{M}\s.'’-]*$/u;

export function isValidChildName(name: string): boolean {
  return name.length <= MAX_CHILD_NAME_LENGTH && NAME_RE.test(name);
}

export function isValidChildAge(age: number): boolean {
  return Number.isInteger(age) && age >= MIN_CHILD_AGE && age <= MAX_CHILD_AGE;
}

// An Indian mobile number in any usual spelling → "91…", else null.
export function normaliseHomePhone(raw: string): string | null {
  const digits = raw.replace(/\D/g, '').replace(/^0(?=\d{10}$)/, '');
  const full = digits.length === 10 ? `91${digits}` : digits;
  return /^91[6-9]\d{9}$/.test(full) ? full : null;
}

const devanagariToLatinDigits = (text: string): string =>
  text.replace(/[०-९]/g, (d) => String(d.charCodeAt(0) - 0x0966));

export function parseDeviceText(body: string): DeviceCommand | null {
  const text = devanagariToLatinDigits(body.normalize('NFC'))
    .replace(/\s+/g, ' ')
    .trim();
  if (/^swap$/i.test(text)) return { kind: 'swap', page: 0 };
  if (/^new child$/i.test(text)) return { kind: 'guest' };
  if (/^child$/i.test(text)) return { kind: 'child-help' };
  const child = /^child (.+)$/i.exec(text);
  if (!child) return null;

  const parts = /^(\D+?)(?: (\d{1,2}))?(?: (\+?\d[\d -]{8,}\d))?$/.exec(
    child[1],
  );
  if (!parts) return { kind: 'child-help' };
  const name = parts[1].trim();
  const age = parts[2] === undefined ? null : Number(parts[2]);
  const homePhone =
    parts[3] === undefined ? null : normaliseHomePhone(parts[3]);
  if (
    !isValidChildName(name) ||
    (age !== null && !isValidChildAge(age)) ||
    (parts[3] !== undefined && homePhone === null)
  ) {
    return { kind: 'child-help' };
  }
  return { kind: 'child', name, age, homePhone };
}

// A tapped list row. The id comes back from the phone, so it is only shaped
// here; whether the child is on this phone's list is checked by the service.
export function parseDeviceListReply(id: string): DeviceCommand | null {
  if (id.startsWith(PICK_PREFIX)) {
    const childId = id.slice(PICK_PREFIX.length);
    return UUID_RE.test(childId) ? { kind: 'pick', childId } : null;
  }
  if (id.startsWith(PAGE_PREFIX)) {
    const page = id.slice(PAGE_PREFIX.length);
    return /^\d{1,3}$/.test(page) ? { kind: 'swap', page: Number(page) } : null;
  }
  return null;
}

export function parseDeviceCommand(message: {
  type: string;
  text?: { body: string };
  interactive?: { list_reply?: { id: string } };
}): DeviceCommand | null {
  if (message.type === 'text') return parseDeviceText(message.text?.body ?? '');
  if (message.type === 'interactive' && message.interactive?.list_reply) {
    return parseDeviceListReply(message.interactive.list_reply.id);
  }
  return null;
}

export interface PickerChild {
  id: string;
  name: string;
  age: number | null;
}

const truncate = (text: string, max: number): string => {
  const chars = Array.from(text);
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join('')}…`;
};

// The "who is reading?" list. Up to 10 children fit; with more, each page
// holds 9 and a "More names" row that leads on (and round to the start).
export function childPicker(
  children: readonly PickerChild[],
  page = 0,
): OutboundListData {
  const paged = children.length > LIST_MAX_ROWS;
  const size = paged ? LIST_MAX_ROWS - 1 : LIST_MAX_ROWS;
  const pages = Math.max(1, Math.ceil(children.length / size));
  const current = page % pages;
  const rows = children
    .slice(current * size, (current + 1) * size)
    .map((child) => ({
      id: `${PICK_PREFIX}${child.id}`,
      title: truncate(child.name, LIST_TITLE_MAX),
      ...(child.age !== null && { description: `${String(child.age)} साल` }),
    }));
  if (paged) {
    rows.push({
      id: `${PAGE_PREFIX}${String((current + 1) % pages)}`,
      title: 'और नाम / More names',
    });
  }
  return { body: 'कौन पढ़ रहा है?\nWho is reading?', button: 'नाम चुनो', rows };
}

export const NOW_READING_TEXT = (name: string): string =>
  `अब पढ़ रहे हैं: ${name}\nNow reading: ${name}`;
export const GUEST_TEXT =
  'नया बच्चा — एक दिन में सब मिट जाएगा।\nNew child: everything is deleted within a day.';
export const NO_CHILDREN_TEXT =
  'No children on this phone yet. To add one, type the name and age, like this:\nChild Insha 6';
export const CHILD_HELP_TEXT = `Type the name and age (${String(MIN_CHILD_AGE)}–${String(MAX_CHILD_AGE)}), like this:\nChild Insha 6\n\nYou can add the home WhatsApp number:\nChild Insha 6 9876543210`;
export const NOT_LISTED_TEXT =
  'That child is no longer on this phone. Type Swap to see the list.';
// What became of the home number typed with a child.
export type HomeNumberOutcome = 'linked' | 'waiting' | 'confirm' | 'refused';
export const HOME_NUMBER_NOTE: Record<HomeNumberOutcome, string> = {
  linked: 'Linked to the account on the home number.',
  confirm:
    'Home number saved. It already has an account: confirm the link on the dashboard.',
  waiting:
    'Home number saved. It will be linked when that phone first messages PadhaiPal.',
  refused:
    'The home number was not linked: it belongs to another child on this phone, or to a staff account.',
};
