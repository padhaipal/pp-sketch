import { Logger } from '@nestjs/common';
import { queueRedisConnection } from './queues';
import { fieldDeviceMuteReadFailure } from '../../otel/metrics';

// Field-device mute window (trigger-phrases.ts `timerN`). One key per user
// on the BullMQ Redis (pp-redis-cache is flushed routinely; this one is
// not). The window is evaluated lazily at read time — no worker starts or
// ends a mute.
//
// FAIL OPEN: a missing / expired / unparseable key, a Redis error or a slow
// read all mean "not muted". Every failure ends a mute early; none can
// extend one. The key's own TTL is the backstop for the window's end.

const logger = new Logger('FieldDeviceMute');

// BullMQ connections queue commands forever while Redis is unreachable
// (maxRetriesPerRequest: null), so the read is raced against this.
export const MUTE_READ_TIMEOUT_MS = 200;

async function withTimeout<T>(work: Promise<T>, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${label} timed out`)),
          MUTE_READ_TIMEOUT_MS,
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export interface MuteWindow {
  // epoch ms, half-open: muted while from <= now < until
  from: number;
  until: number;
}

export type MuteState = 'none' | 'pending' | 'muted';

export function muteKey(userId: string): string {
  return `pp:mute:${userId}`;
}

// Writes the window [now + delay, now + delay + duration) and lets the key
// expire at its end. Overwrites any earlier window. Throws on Redis failure —
// the caller (the timer trigger) must not tell the worker a timer is set
// when it is not.
export async function setMute(options: {
  userId: string;
  delayMinutes: number;
  durationMinutes: number;
  now?: number;
}): Promise<MuteWindow> {
  const now = options.now ?? Date.now();
  const from = now + options.delayMinutes * 60_000;
  const until = from + options.durationMinutes * 60_000;
  await queueRedisConnection.set(
    muteKey(options.userId),
    JSON.stringify({ from, until }),
    'PX',
    until - now,
  );
  return { from, until };
}

// 'pending' = a timer is set but the mute has not started yet.
export async function getMuteState(
  userId: string,
  now: number = Date.now(),
): Promise<MuteState> {
  try {
    const raw = await withTimeout(
      queueRedisConnection.get(muteKey(userId)),
      'mute read',
    );
    if (raw === null) return 'none';
    const parsed = JSON.parse(raw) as Partial<MuteWindow> | null;
    if (
      !parsed ||
      typeof parsed.from !== 'number' ||
      typeof parsed.until !== 'number'
    ) {
      throw new Error('mute key is malformed');
    }
    if (now >= parsed.until) return 'none';
    return now >= parsed.from ? 'muted' : 'pending';
  } catch (err) {
    fieldDeviceMuteReadFailure.add(1);
    logger.warn(
      `mute read failed for user ${userId} — treating as not muted: ${(err as Error).message}`,
    );
    return 'none';
  }
}

// Best effort: a failed or slow delete leaves a window that still expires by itself.
// Returns whether a key was removed.
export async function clearMute(userId: string): Promise<boolean> {
  try {
    const removed = await withTimeout(
      queueRedisConnection.del(muteKey(userId)),
      'mute clear',
    );
    return removed > 0;
  } catch (err) {
    logger.warn(
      `mute clear failed for user ${userId}: ${(err as Error).message}`,
    );
    return false;
  }
}
