// Field-device trigger phrases (2026-12). A field device (users.role
// 'field_device') is a phone a field worker rotates among children in a
// classroom. The worker steers it by TEXTING one of these hardcoded phrases;
// every other account's text still gets the audio-only redirect.
//
// Matching is EXACT: lowercase, no spaces, nothing else in the body.
// "Level5", "level 5" and "level5 " are not triggers.

export const FIELD_DEVICE_ROLE = 'field_device';

// `timerN`: the bot goes quiet N minutes from now, for MUTE_DURATION_MINUTES.
export const TIMER_MINUTES = [5, 10, 15, 20, 30] as const;
export const MUTE_DURATION_MINUTES = 30;

// `levelN`: wipe the previous child's data and start a lesson at level N.
// The bounds are the lesson selector's own (literacy-lesson.service
// MIN_WORD_LENGTH_FLOOR / MAX_LESSON_LEVEL).
export const MIN_TRIGGER_LEVEL = 2;
export const MAX_TRIGGER_LEVEL = 12;

// Media Tom attaches (dashboard media-metadata page) for the two replies.
// Until a row is seeded the FALLBACK_TEXT below is sent instead — sending
// nothing would let wabot's 20 s timeout fallback reach the child.
export const TIMER_SET_STATE_TRANSITION_ID = 'timer-set';
export const MUTE_ACTIVE_STATE_TRANSITION_ID = 'mute-active';

export const TIMER_SET_FALLBACK_TEXT = (minutes: number): string =>
  `Timer set: the bot goes quiet in ${String(minutes)} min, for ${String(MUTE_DURATION_MINUTES)} min.`;
export const MUTE_ACTIVE_FALLBACK_TEXT = 'समय पूरा हुआ। Time is up.';

export type TriggerPhrase =
  | { kind: 'timer'; minutes: number }
  | { kind: 'level'; level: number };

const TIMER_RE = /^timer(\d{1,2})$/;
const LEVEL_RE = /^level(\d{1,2})$/;

// The trigger a text body IS, or null. No trimming, no case folding.
export function parseTriggerPhrase(body: string): TriggerPhrase | null {
  const timer = TIMER_RE.exec(body);
  if (timer) {
    const minutes = Number(timer[1]);
    // String round-trip rejects zero-padded forms ("timer05").
    if (
      String(minutes) === timer[1] &&
      (TIMER_MINUTES as readonly number[]).includes(minutes)
    ) {
      return { kind: 'timer', minutes };
    }
    return null;
  }
  const level = LEVEL_RE.exec(body);
  if (level) {
    const n = Number(level[1]);
    if (
      String(n) === level[1] &&
      n >= MIN_TRIGGER_LEVEL &&
      n <= MAX_TRIGGER_LEVEL
    ) {
      return { kind: 'level', level: n };
    }
  }
  return null;
}
