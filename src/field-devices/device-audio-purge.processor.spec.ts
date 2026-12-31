import { Logger } from '@nestjs/common';
import { processDeviceAudioPurgeJob } from './device-audio-purge.processor';

describe('processDeviceAudioPurgeJob', () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it('marks only the rows whose file is gone, skips failures and reports them', async () => {
    const query = jest
      .fn()
      .mockResolvedValueOnce([
        { id: 'a', s3_key: 'ka' },
        { id: 'b', s3_key: 'kb' },
      ])
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce([])
      .mockResolvedValue(undefined);
    const bucket = {
      delete: jest.fn((key: string) =>
        key === 'kb' ? Promise.reject(new Error('s3')) : Promise.resolve(),
      ),
    };
    await expect(
      processDeviceAudioPurgeJob({ query } as any, bucket),
    ).rejects.toThrow('1 recordings could not be deleted (1 deleted)');
    expect(query.mock.calls[1][1]).toEqual([['a']]);
    // The next page leaves the failed row out, so the run ends.
    expect(query.mock.calls[2][1]).toEqual([24, ['b']]);
  });

  it('does nothing when nothing is due', async () => {
    const bucket = { delete: jest.fn() };
    await expect(
      processDeviceAudioPurgeJob(
        { query: jest.fn().mockResolvedValue([]) } as any,
        bucket,
      ),
    ).resolves.toEqual({ deleted: 0 });
    expect(bucket.delete).not.toHaveBeenCalled();
  });
});
