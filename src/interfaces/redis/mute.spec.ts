const mockSet = jest.fn();
const mockGet = jest.fn();
const mockDel = jest.fn();
jest.mock('./queues', () => ({
  queueRedisConnection: {
    set: (...a: unknown[]) => mockSet(...a),
    get: (...a: unknown[]) => mockGet(...a),
    del: (...a: unknown[]) => mockDel(...a),
  },
}));

const mockReadFailure = jest.fn();
jest.mock('../../otel/metrics', () => ({
  fieldDeviceMuteReadFailure: {
    add: (...a: unknown[]) => mockReadFailure(...a),
  },
}));

import { Logger } from '@nestjs/common';
import {
  MUTE_READ_TIMEOUT_MS,
  clearMute,
  getMuteState,
  muteKey,
  setMute,
} from './mute';

const NOW = 1_800_000_000_000;
const MIN = 60_000;

describe('field-device mute', () => {
  let warnSpy: jest.SpyInstance;
  beforeEach(() => {
    warnSpy = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
  });
  afterEach(() => {
    jest.clearAllMocks();
    jest.useRealTimers();
    warnSpy.mockRestore();
  });

  it('keys by user id', () => {
    expect(muteKey('u-1')).toBe('pp:mute:u-1');
  });

  describe('setMute', () => {
    it('writes [now + delay, now + delay + duration) and expires the key at the end of the window', async () => {
      mockSet.mockResolvedValue('OK');
      const window = await setMute({
        userId: 'u-1',
        delayMinutes: 5,
        durationMinutes: 30,
        now: NOW,
      });
      expect(window).toEqual({ from: NOW + 5 * MIN, until: NOW + 35 * MIN });
      expect(mockSet).toHaveBeenCalledWith(
        'pp:mute:u-1',
        JSON.stringify({ from: NOW + 5 * MIN, until: NOW + 35 * MIN }),
        'PX',
        35 * MIN,
      );
    });

    it('throws when Redis rejects — the timer must not be reported as set', async () => {
      mockSet.mockRejectedValue(new Error('redis down'));
      await expect(
        setMute({ userId: 'u-1', delayMinutes: 5, durationMinutes: 30 }),
      ).rejects.toThrow('redis down');
    });
  });

  describe('getMuteState', () => {
    const stored = JSON.stringify({
      from: NOW + 5 * MIN,
      until: NOW + 35 * MIN,
    });

    it.each([
      ['before the window', NOW, 'pending'],
      ['1 ms before it starts', NOW + 5 * MIN - 1, 'pending'],
      ['exactly at the start', NOW + 5 * MIN, 'muted'],
      ['inside it', NOW + 20 * MIN, 'muted'],
      ['1 ms before it ends', NOW + 35 * MIN - 1, 'muted'],
      ['exactly at the end', NOW + 35 * MIN, 'none'],
      ['after it', NOW + 60 * MIN, 'none'],
    ])('%s → %s', async (_label, now, expected) => {
      mockGet.mockResolvedValue(stored);
      expect(await getMuteState('u-1', now)).toBe(expected);
      expect(mockGet).toHaveBeenCalledWith('pp:mute:u-1');
      expect(mockReadFailure).not.toHaveBeenCalled();
    });

    it('no key → none, and that is not a failure', async () => {
      mockGet.mockResolvedValue(null);
      expect(await getMuteState('u-1', NOW)).toBe('none');
      expect(mockReadFailure).not.toHaveBeenCalled();
    });

    // Fail open: nothing below may ever mute a user.
    it.each([
      ['not JSON', 'nope'],
      ['JSON null', 'null'],
      ['missing until', JSON.stringify({ from: NOW - MIN })],
      ['non-numeric bounds', JSON.stringify({ from: 'a', until: 'b' })],
    ])('a malformed key (%s) → none, counted and warned', async (_l, raw) => {
      mockGet.mockResolvedValue(raw);
      expect(await getMuteState('u-1', NOW)).toBe('none');
      expect(mockReadFailure).toHaveBeenCalledWith(1);
      expect(warnSpy).toHaveBeenCalled();
    });

    it('a Redis error → none, counted and warned', async () => {
      mockGet.mockRejectedValue(new Error('redis down'));
      expect(await getMuteState('u-1', NOW)).toBe('none');
      expect(mockReadFailure).toHaveBeenCalledWith(1);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('treating as not muted'),
      );
    });

    it(`a read slower than ${String(MUTE_READ_TIMEOUT_MS)} ms → none (a stalled BullMQ connection never blocks the turn)`, async () => {
      jest.useFakeTimers();
      mockGet.mockReturnValue(new Promise(() => undefined));
      const pending = getMuteState('u-1', NOW);
      await jest.advanceTimersByTimeAsync(MUTE_READ_TIMEOUT_MS);
      expect(await pending).toBe('none');
      expect(mockReadFailure).toHaveBeenCalledWith(1);
    });
  });

  describe('clearMute', () => {
    it('reports whether a key was removed', async () => {
      mockDel.mockResolvedValueOnce(1).mockResolvedValueOnce(0);
      expect(await clearMute('u-1')).toBe(true);
      expect(await clearMute('u-1')).toBe(false);
      expect(mockDel).toHaveBeenCalledWith('pp:mute:u-1');
    });

    it('never throws: a Redis error is logged and reads as not removed', async () => {
      mockDel.mockRejectedValue(new Error('redis down'));
      expect(await clearMute('u-1')).toBe(false);
      expect(warnSpy).toHaveBeenCalled();
    });
  });
});
