import {
  MAX_TRIGGER_LEVEL,
  MIN_TRIGGER_LEVEL,
  MUTE_DURATION_MINUTES,
  TIMER_MINUTES,
  TIMER_SET_FALLBACK_TEXT,
  parseTriggerPhrase,
  canUseTriggers,
} from './trigger-phrases';

describe('parseTriggerPhrase', () => {
  it.each([5, 10, 15, 20, 30])('timer%i is a timer trigger', (minutes) => {
    expect(parseTriggerPhrase(`timer${String(minutes)}`)).toEqual({
      kind: 'timer',
      minutes,
    });
  });

  it('accepts exactly the five timers', () => {
    expect([...TIMER_MINUTES]).toEqual([5, 10, 15, 20, 30]);
    for (let n = 0; n <= 99; n++) {
      const parsed = parseTriggerPhrase(`timer${String(n)}`);
      if ((TIMER_MINUTES as readonly number[]).includes(n)) {
        expect(parsed).toEqual({ kind: 'timer', minutes: n });
      } else {
        expect(parsed).toBeNull();
      }
    }
  });

  it('accepts exactly level2 … level12', () => {
    expect([MIN_TRIGGER_LEVEL, MAX_TRIGGER_LEVEL]).toEqual([2, 12]);
    for (let n = 0; n <= 99; n++) {
      const parsed = parseTriggerPhrase(`level${String(n)}`);
      if (n >= 2 && n <= 12) {
        expect(parsed).toEqual({ kind: 'level', level: n });
      } else {
        expect(parsed).toBeNull();
      }
    }
  });

  // Exact match only: lowercase, no spaces, nothing else in the body.
  it.each([
    'Level5',
    'LEVEL5',
    'level 5',
    ' level5',
    'level5 ',
    'level5\n',
    'level05',
    'level5.',
    'level',
    'level5 please',
    'set level5',
    'level-5',
    'level5level6',
    'Timer5',
    'timer 5',
    'timer05',
    'timer5 ',
    'timer',
    'timer5min',
    'timer100',
    'level100',
    '',
    'haan',
    '5',
  ])('%j is not a trigger', (body) => {
    expect(parseTriggerPhrase(body)).toBeNull();
  });
});

describe('fallback copy', () => {
  it('names the delay and the fixed 30-minute mute', () => {
    expect(MUTE_DURATION_MINUTES).toBe(30);
    expect(TIMER_SET_FALLBACK_TEXT(10)).toBe(
      'Timer set: the bot goes quiet in 10 min, for 30 min.',
    );
  });
});

describe('canUseTriggers', () => {
  it.each(['field_device', 'education_official'])('%s → true', (role) => {
    expect(canUseTriggers(role)).toBe(true);
  });
  it.each(['student', 'admin', 'dev', '', null, undefined])(
    '%p → false',
    (role) => {
      expect(canUseTriggers(role)).toBe(false);
    },
  );
});
