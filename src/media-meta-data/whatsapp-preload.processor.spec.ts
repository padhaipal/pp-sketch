process.env.LOG_PII_HMAC_KEY =
  '0000000000000000000000000000000000000000000000000000000000000000';

const mockSpanEnd = jest.fn();
const mockStartChildSpan = jest.fn(() => ({
  end: mockSpanEnd,
  setAttribute: jest.fn(),
}));
const mockInjectCarrier = jest.fn(() => ({ traceparent: 'tp' }));
jest.mock('../otel/otel', () => ({
  startChildSpan: (...args: unknown[]) => mockStartChildSpan(...args),
  injectCarrier: (...args: unknown[]) => mockInjectCarrier(...args),
}));

import type { Job } from 'bullmq';
import type { Repository } from 'typeorm';
import type { MediaMetaDataEntity } from './media-meta-data.entity';
import type { CacheService } from '../interfaces/redis/cache';
import type { MediaBucketService } from '../interfaces/media-bucket/outbound/outbound.service';
import type { WabotOutboundService } from '../interfaces/wabot/outbound/outbound.service';
import type { MediaMetaDataService } from './media-meta-data.service';
import type { WhatsappPreloadJobDto } from './media-meta-data.dto';
import sharp from 'sharp';
import { processWhatsappPreloadJob } from './whatsapp-preload.processor';

// Real 16×16 sRGB PNG: the media-format gate decodes images.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAGUlEQVR4nGM4UWNDEmIY1VAzGkonhmvSAACxhIAQywj2cAAAAABJRU5ErkJggg==',
  'base64',
);

// Smallest buffer the media-format gate accepts as MP3 (ID3 tag header).
const MP3 = Buffer.concat([
  Buffer.from('ID3\x04\x00', 'latin1'),
  Buffer.alloc(32),
]);

function makeJob(
  data: Partial<WhatsappPreloadJobDto> & {
    media_metadata_id: string;
    s3_key: string;
  },
  opts: { attemptsMade?: number; attempts?: number } = {},
): Job<WhatsappPreloadJobDto> {
  return {
    id: 'job-1',
    data: {
      otel_carrier: { traceparent: 'parent' },
      ...data,
    } as WhatsappPreloadJobDto,
    attemptsMade: opts.attemptsMade ?? 0,
    opts: { attempts: opts.attempts ?? 3 },
  } as unknown as Job<WhatsappPreloadJobDto>;
}

function makeBucket(getBuffer: jest.Mock): MediaBucketService {
  return { getBuffer } as unknown as MediaBucketService;
}
function makeWabot(uploadMedia: jest.Mock): WabotOutboundService {
  return { uploadMedia } as unknown as WabotOutboundService;
}
function makeCache(del: jest.Mock): CacheService {
  return { del } as unknown as CacheService;
}
function makeRepo(opts: {
  findOneBy?: jest.Mock;
}): Repository<MediaMetaDataEntity> {
  return {
    findOneBy: opts.findOneBy ?? jest.fn(),
  } as unknown as Repository<MediaMetaDataEntity>;
}
function makeMediaService(): MediaMetaDataService & {
  recordWhatsappUpload: jest.Mock;
  markMediaFailed: jest.Mock;
} {
  return {
    recordWhatsappUpload: jest.fn().mockResolvedValue(undefined),
    markMediaFailed: jest.fn().mockResolvedValue(undefined),
  } as unknown as MediaMetaDataService & {
    recordWhatsappUpload: jest.Mock;
    markMediaFailed: jest.Mock;
  };
}

beforeEach(() => {
  mockSpanEnd.mockReset();
  mockStartChildSpan.mockClear();
  mockInjectCarrier.mockClear();
});

describe('processWhatsappPreloadJob — early skips', () => {
  it('skips when the entity row is missing', async () => {
    const repo = makeRepo({ findOneBy: jest.fn().mockResolvedValue(null) });
    const bucket = makeBucket(jest.fn());

    await processWhatsappPreloadJob(
      makeJob({ media_metadata_id: 'mm-1', s3_key: 's3-1' }),
      bucket,
      makeWabot(jest.fn()),
      makeCache(jest.fn()),
      repo,
      makeMediaService(),
    );

    expect(bucket.getBuffer).not.toHaveBeenCalled();
    expect(mockSpanEnd).toHaveBeenCalledTimes(1);
  });

  it('skips when the entity is rolled back', async () => {
    const repo = makeRepo({
      findOneBy: jest.fn().mockResolvedValue({
        id: 'mm-1',
        rolled_back: true,
        media_type: 'audio',
        status: 'ready',
      }),
    });
    const bucket = makeBucket(jest.fn());

    await processWhatsappPreloadJob(
      makeJob({ media_metadata_id: 'mm-1', s3_key: 's3-1' }),
      bucket,
      makeWabot(jest.fn()),
      makeCache(jest.fn()),
      repo,
      makeMediaService(),
    );

    expect(bucket.getBuffer).not.toHaveBeenCalled();
  });

  it('skips when the entity status is failed', async () => {
    const repo = makeRepo({
      findOneBy: jest.fn().mockResolvedValue({
        id: 'mm-1',
        rolled_back: false,
        status: 'failed',
        media_type: 'audio',
      }),
    });
    const bucket = makeBucket(jest.fn());

    await processWhatsappPreloadJob(
      makeJob({ media_metadata_id: 'mm-1', s3_key: 's3-1' }),
      bucket,
      makeWabot(jest.fn()),
      makeCache(jest.fn()),
      repo,
      makeMediaService(),
    );

    expect(bucket.getBuffer).not.toHaveBeenCalled();
  });
});

describe('processWhatsappPreloadJob — S3 failure', () => {
  it('rethrows on getBuffer failure (non-final attempt logs warn)', async () => {
    const repo = makeRepo({
      findOneBy: jest.fn().mockResolvedValue({
        id: 'mm-1',
        rolled_back: false,
        status: 'queued',
        media_type: 'audio',
      }),
    });
    const bucket = makeBucket(
      jest.fn().mockRejectedValue(new Error('s3 down')),
    );

    await expect(
      processWhatsappPreloadJob(
        makeJob(
          { media_metadata_id: 'mm-1', s3_key: 's3-1' },
          { attemptsMade: 0, attempts: 3 },
        ),
        bucket,
        makeWabot(jest.fn()),
        makeCache(jest.fn()),
        repo,
        makeMediaService(),
      ),
    ).rejects.toThrow('s3 down');
  });

  it('rethrows on getBuffer failure (final attempt logs error)', async () => {
    const repo = makeRepo({
      findOneBy: jest.fn().mockResolvedValue({
        id: 'mm-1',
        rolled_back: false,
        status: 'queued',
        media_type: 'audio',
      }),
    });
    const bucket = makeBucket(
      jest.fn().mockRejectedValue(new Error('s3 down')),
    );

    await expect(
      processWhatsappPreloadJob(
        makeJob(
          { media_metadata_id: 'mm-1', s3_key: 's3-1' },
          { attemptsMade: 2, attempts: 3 },
        ),
        bucket,
        makeWabot(jest.fn()),
        makeCache(jest.fn()),
        repo,
        makeMediaService(),
      ),
    ).rejects.toThrow('s3 down');
  });
});

describe('processWhatsappPreloadJob — uploadMedia failure', () => {
  function setup(uploadError: Error) {
    const entity = {
      id: 'mm-1',
      rolled_back: false,
      status: 'queued',
      media_type: 'audio',
      state_transition_id: null,
    };
    const repo = makeRepo({
      findOneBy: jest.fn().mockResolvedValue(entity),
    });
    const bucket = makeBucket(
      jest.fn().mockResolvedValue({
        buffer: MP3,
        content_type: 'audio/mpeg',
      }),
    );
    const wabot = makeWabot(jest.fn().mockRejectedValue(uploadError));
    const svc = makeMediaService();
    return { repo, bucket, wabot, svc };
  }

  it('on 4XX error: marks entity failed (via service) then rethrows', async () => {
    const { repo, bucket, wabot, svc } = setup(
      new Error('uploadMedia failed with 422'),
    );

    await expect(
      processWhatsappPreloadJob(
        makeJob({ media_metadata_id: 'mm-1', s3_key: 's3-1' }),
        bucket,
        wabot,
        makeCache(jest.fn()),
        repo,
        svc,
      ),
    ).rejects.toThrow('422');

    expect(svc.markMediaFailed).toHaveBeenCalledWith('mm-1');
    expect(svc.recordWhatsappUpload).not.toHaveBeenCalled();
  });

  it('on 5XX error: does NOT mark failed (transient — let BullMQ retry)', async () => {
    const { repo, bucket, wabot, svc } = setup(
      new Error('uploadMedia failed with 503'),
    );

    await expect(
      processWhatsappPreloadJob(
        makeJob({ media_metadata_id: 'mm-1', s3_key: 's3-1' }),
        bucket,
        wabot,
        makeCache(jest.fn()),
        repo,
        svc,
      ),
    ).rejects.toThrow('503');

    expect(svc.markMediaFailed).not.toHaveBeenCalled();
    expect(svc.recordWhatsappUpload).not.toHaveBeenCalled();
  });

  it('on error with no parseable status: treats as 5XX (no failed write)', async () => {
    const { repo, bucket, wabot, svc } = setup(
      new Error('network timeout no status code'),
    );

    await expect(
      processWhatsappPreloadJob(
        makeJob({ media_metadata_id: 'mm-1', s3_key: 's3-1' }),
        bucket,
        wabot,
        makeCache(jest.fn()),
        repo,
        svc,
      ),
    ).rejects.toThrow('network timeout');
    expect(svc.markMediaFailed).not.toHaveBeenCalled();
  });
});

describe('processWhatsappPreloadJob — happy path', () => {
  function setupHappy(
    opts: {
      state_transition_id?: string | null;
    } = {},
  ) {
    const entity = {
      id: 'mm-1',
      rolled_back: false,
      status: 'queued',
      media_type: 'audio',
      state_transition_id: opts.state_transition_id ?? null,
    };
    const repo = makeRepo({
      findOneBy: jest.fn().mockResolvedValue(entity),
    });
    const bucket = makeBucket(
      jest.fn().mockResolvedValue({
        buffer: MP3,
        content_type: 'audio/mpeg',
      }),
    );
    const wabot = makeWabot(
      jest.fn().mockResolvedValue({ wa_media_url: 'https://wabot/m/1' }),
    );
    const cache = makeCache(jest.fn().mockResolvedValue(undefined));
    const svc = makeMediaService();
    return { repo, bucket, wabot, cache, svc };
  }

  it('first preload (reload=false): records upload with markReady=true', async () => {
    const { repo, bucket, wabot, cache, svc } = setupHappy({
      state_transition_id: 'क-letter-word-correct-last',
    });

    await processWhatsappPreloadJob(
      makeJob({ media_metadata_id: 'mm-1', s3_key: 's3-1', reload: false }),
      bucket,
      wabot,
      cache,
      repo,
      svc,
    );

    expect(svc.recordWhatsappUpload).toHaveBeenCalledWith(
      'mm-1',
      'https://wabot/m/1',
      true,
    );
    // Cache invalidated for the stid.
    expect(cache.del).toHaveBeenCalledWith(
      'media:stid:क-letter-word-correct-last',
    );
  });

  it('reload=true: records upload with markReady=false (url refresh only)', async () => {
    const { repo, bucket, wabot, cache, svc } = setupHappy();

    await processWhatsappPreloadJob(
      makeJob({ media_metadata_id: 'mm-1', s3_key: 's3-1', reload: true }),
      bucket,
      wabot,
      cache,
      repo,
      svc,
    );

    expect(svc.recordWhatsappUpload).toHaveBeenCalledWith(
      'mm-1',
      'https://wabot/m/1',
      false,
    );
  });

  it('skips cache invalidation when entity has no state_transition_id', async () => {
    const { repo, bucket, wabot, cache, svc } = setupHappy({
      state_transition_id: null,
    });

    await processWhatsappPreloadJob(
      makeJob({ media_metadata_id: 'mm-1', s3_key: 's3-1' }),
      bucket,
      wabot,
      cache,
      repo,
      svc,
    );

    expect(cache.del).not.toHaveBeenCalled();
    // Upload is still recorded even for stid-less media (the sweep owns
    // scheduling; the processor records unconditionally).
    expect(svc.recordWhatsappUpload).toHaveBeenCalledWith(
      'mm-1',
      'https://wabot/m/1',
      true,
    );
  });

  it('propagates recordWhatsappUpload failure (BullMQ retries the job)', async () => {
    const { repo, bucket, wabot, cache, svc } = setupHappy();
    svc.recordWhatsappUpload.mockRejectedValue(new Error('pg down'));

    await expect(
      processWhatsappPreloadJob(
        makeJob({ media_metadata_id: 'mm-1', s3_key: 's3-1', reload: false }),
        bucket,
        wabot,
        cache,
        repo,
        svc,
      ),
    ).rejects.toThrow('pg down');
    expect(mockSpanEnd).toHaveBeenCalledTimes(1);
  });
});

// ─── mutation hardening ────────────────────────────────────────────────────

import { Logger as NestLogger } from '@nestjs/common';

function spyWarnError() {
  return {
    warn: jest
      .spyOn(NestLogger.prototype, 'warn')
      .mockImplementation(() => undefined),
    error: jest
      .spyOn(NestLogger.prototype, 'error')
      .mockImplementation(() => undefined),
  };
}

describe('processWhatsappPreloadJob — span name + log messages', () => {
  it('starts a child span named "whatsapp-preload-processor" with the job otel_carrier', async () => {
    const repo = makeRepo({ findOneBy: jest.fn().mockResolvedValue(null) });
    const job = makeJob({ media_metadata_id: 'mm-1', s3_key: 's3-1' });
    await processWhatsappPreloadJob(
      job,
      makeBucket(jest.fn()),
      makeWabot(jest.fn()),
      makeCache(jest.fn()),
      repo,
      makeMediaService(),
    );
    expect(mockStartChildSpan).toHaveBeenCalledWith(
      'whatsapp-preload-processor',
      job.data.otel_carrier,
    );
  });

  it('warns "Entity <id> not found — skipping" when the row is missing', async () => {
    const { warn } = spyWarnError();
    const repo = makeRepo({ findOneBy: jest.fn().mockResolvedValue(null) });
    await processWhatsappPreloadJob(
      makeJob({ media_metadata_id: 'mm-1', s3_key: 's3-1' }),
      makeBucket(jest.fn()),
      makeWabot(jest.fn()),
      makeCache(jest.fn()),
      repo,
      makeMediaService(),
    );
    expect(warn).toHaveBeenCalledWith('Entity mm-1 not found — skipping');
    warn.mockRestore();
  });

  it('warns "Entity <id> rolled back — skipping" when entity.rolled_back is true', async () => {
    const { warn } = spyWarnError();
    const repo = makeRepo({
      findOneBy: jest.fn().mockResolvedValue({
        id: 'mm-1',
        rolled_back: true,
        media_type: 'audio',
        status: 'ready',
      }),
    });
    await processWhatsappPreloadJob(
      makeJob({ media_metadata_id: 'mm-1', s3_key: 's3-1' }),
      makeBucket(jest.fn()),
      makeWabot(jest.fn()),
      makeCache(jest.fn()),
      repo,
      makeMediaService(),
    );
    expect(warn).toHaveBeenCalledWith('Entity mm-1 rolled back — skipping');
    warn.mockRestore();
  });

  it('warns "Entity <id> has failed status — skipping" when entity.status is "failed"', async () => {
    const { warn } = spyWarnError();
    const repo = makeRepo({
      findOneBy: jest.fn().mockResolvedValue({
        id: 'mm-1',
        rolled_back: false,
        media_type: 'audio',
        status: 'failed',
      }),
    });
    await processWhatsappPreloadJob(
      makeJob({ media_metadata_id: 'mm-1', s3_key: 's3-1' }),
      makeBucket(jest.fn()),
      makeWabot(jest.fn()),
      makeCache(jest.fn()),
      repo,
      makeMediaService(),
    );
    expect(warn).toHaveBeenCalledWith(
      'Entity mm-1 has failed status — skipping',
    );
    warn.mockRestore();
  });
});

describe('processWhatsappPreloadJob — boundaries', () => {
  const baseEntity = {
    id: 'mm-1',
    rolled_back: false,
    media_type: 'audio' as const,
    status: 'created' as const,
    state_transition_id: 'stid-1',
  };

  it('S3 getBuffer final-attempt boundary: attemptsMade + 1 === attempts logs ERROR (not warn)', async () => {
    const { warn, error } = spyWarnError();
    const repo = makeRepo({
      findOneBy: jest.fn().mockResolvedValue({ ...baseEntity }),
    });
    const bucket = makeBucket(
      jest.fn().mockRejectedValue(new Error('s3 boom')),
    );
    // attemptsMade=2, attempts=3 → 2+1 === 3 is the FINAL attempt.
    const job = makeJob(
      { media_metadata_id: 'mm-1', s3_key: 's3-key' },
      { attemptsMade: 2, attempts: 3 },
    );
    await expect(
      processWhatsappPreloadJob(
        job,
        bucket,
        makeWabot(jest.fn()),
        makeCache(jest.fn()),
        repo,
        makeMediaService(),
      ),
    ).rejects.toThrow('s3 boom');
    expect(error).toHaveBeenCalledWith(
      'S3 getBuffer failed for s3-key (final attempt): s3 boom',
    );
    // Must NOT also warn the non-final message
    expect(warn).not.toHaveBeenCalledWith(
      expect.stringMatching(/\(attempt \d+\)/),
    );
    warn.mockRestore();
    error.mockRestore();
  });

  it('S3 getBuffer non-final attempt logs WARN with the 1-based attempt number', async () => {
    const { warn } = spyWarnError();
    const repo = makeRepo({
      findOneBy: jest.fn().mockResolvedValue({ ...baseEntity }),
    });
    const bucket = makeBucket(
      jest.fn().mockRejectedValue(new Error('s3 boom')),
    );
    // attemptsMade=0, attempts=3 → 1-based attempt 1, NOT final.
    const job = makeJob(
      { media_metadata_id: 'mm-1', s3_key: 's3-key' },
      { attemptsMade: 0, attempts: 3 },
    );
    await expect(
      processWhatsappPreloadJob(
        job,
        bucket,
        makeWabot(jest.fn()),
        makeCache(jest.fn()),
        repo,
        makeMediaService(),
      ),
    ).rejects.toThrow('s3 boom');
    expect(warn).toHaveBeenCalledWith(
      'S3 getBuffer failed for s3-key (attempt 1): s3 boom',
    );
    warn.mockRestore();
  });

  it.each<[string, number]>([
    ['400 Bad Request', 400],
    ['404 Not Found', 404],
    ['499 unusual', 499],
  ])(
    'uploadMedia error containing "%s" is treated as 4XX (marks failed)',
    async (msg, _status) => {
      const { error } = spyWarnError();
      const repo = makeRepo({
        findOneBy: jest.fn().mockResolvedValue({ ...baseEntity }),
      });
      const bucket = makeBucket(
        jest.fn().mockResolvedValue({
          buffer: MP3,
          content_type: 'audio/mpeg',
        }),
      );
      const wabot = makeWabot(jest.fn().mockRejectedValue(new Error(msg)));
      const svc = makeMediaService();
      await expect(
        processWhatsappPreloadJob(
          makeJob({ media_metadata_id: 'mm-1', s3_key: 's3-key' }),
          bucket,
          wabot,
          makeCache(jest.fn()),
          repo,
          svc,
        ),
      ).rejects.toThrow();
      expect(error).toHaveBeenCalledWith('uploadMedia 4XX for mm-1');
      expect(svc.markMediaFailed).toHaveBeenCalledWith('mm-1');
      error.mockRestore();
    },
  );

  it('uploadMedia 429 (rate limit) is transient: retries like 5XX, does NOT mark failed', async () => {
    const { warn, error } = spyWarnError();
    const repo = makeRepo({
      findOneBy: jest.fn().mockResolvedValue({ ...baseEntity }),
    });
    const bucket = makeBucket(
      jest.fn().mockResolvedValue({
        buffer: MP3,
        content_type: 'audio/mpeg',
      }),
    );
    const wabot = makeWabot(
      jest.fn().mockRejectedValue(new Error('uploadMedia failed with 429')),
    );
    const svc = makeMediaService();
    await expect(
      processWhatsappPreloadJob(
        makeJob({ media_metadata_id: 'mm-1', s3_key: 's3-key' }),
        bucket,
        wabot,
        makeCache(jest.fn()),
        repo,
        svc,
      ),
    ).rejects.toThrow('429');
    expect(warn).toHaveBeenCalledWith('uploadMedia 5XX/429 for mm-1');
    expect(svc.markMediaFailed).not.toHaveBeenCalled();
    warn.mockRestore();
    error.mockRestore();
  });

  it('uploadMedia 5XX error (status === 500): does NOT mark failed (kills <500 → <=)', async () => {
    const { warn, error } = spyWarnError();
    const repo = makeRepo({
      findOneBy: jest.fn().mockResolvedValue({ ...baseEntity }),
    });
    const bucket = makeBucket(
      jest.fn().mockResolvedValue({
        buffer: MP3,
        content_type: 'audio/mpeg',
      }),
    );
    const wabot = makeWabot(jest.fn().mockRejectedValue(new Error('500 boom')));
    const svc = makeMediaService();
    await expect(
      processWhatsappPreloadJob(
        makeJob({ media_metadata_id: 'mm-1', s3_key: 's3-key' }),
        bucket,
        wabot,
        makeCache(jest.fn()),
        repo,
        svc,
      ),
    ).rejects.toThrow('500 boom');
    expect(warn).toHaveBeenCalledWith('uploadMedia 5XX/429 for mm-1');
    // status 500 is NOT 4XX → no failed update
    expect(svc.markMediaFailed).not.toHaveBeenCalled();
    warn.mockRestore();
    error.mockRestore();
  });

  it('uploadMedia 399 (just below 400) is NOT treated as 4XX (kills >=400 → > 400 boundary)', async () => {
    const { warn } = spyWarnError();
    const repo = makeRepo({
      findOneBy: jest.fn().mockResolvedValue({ ...baseEntity }),
    });
    const bucket = makeBucket(
      jest.fn().mockResolvedValue({
        buffer: MP3,
        content_type: 'audio/mpeg',
      }),
    );
    const wabot = makeWabot(
      jest.fn().mockRejectedValue(new Error('399 weird')),
    );
    const svc = makeMediaService();
    await expect(
      processWhatsappPreloadJob(
        makeJob({ media_metadata_id: 'mm-1', s3_key: 's3-key' }),
        bucket,
        wabot,
        makeCache(jest.fn()),
        repo,
        svc,
      ),
    ).rejects.toThrow('399 weird');
    expect(warn).toHaveBeenCalledWith('uploadMedia 5XX/429 for mm-1');
    expect(svc.markMediaFailed).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe('processWhatsappPreloadJob — cache invalidation key', () => {
  it('invalidates the media:stid:<stid> cache key on success', async () => {
    const repo = makeRepo({
      findOneBy: jest.fn().mockResolvedValue({
        id: 'mm-1',
        rolled_back: false,
        media_type: 'audio',
        status: 'created',
        state_transition_id: 'कमल-start-word-initial',
      }),
    });
    const bucket = makeBucket(
      jest.fn().mockResolvedValue({
        buffer: MP3,
        content_type: 'audio/mpeg',
      }),
    );
    const wabot = makeWabot(
      jest.fn().mockResolvedValue({ wa_media_url: 'https://wa/m1' }),
    );
    const cacheDel = jest.fn().mockResolvedValue(undefined);
    await processWhatsappPreloadJob(
      makeJob({ media_metadata_id: 'mm-1', s3_key: 's3-key', reload: false }),
      bucket,
      wabot,
      makeCache(cacheDel),
      repo,
      makeMediaService(),
    );
    expect(cacheDel).toHaveBeenCalledWith('media:stid:कमल-start-word-initial');
  });
});

describe('processWhatsappPreloadJob — owner external_id pass-through', () => {
  function setup(opts: { user_id?: string | null; managerQuery?: jest.Mock }) {
    const entity = {
      id: 'mm-1',
      rolled_back: false,
      status: 'queued',
      media_type: 'image',
      state_transition_id: null,
      user_id: opts.user_id ?? null,
    };
    const managerQuery =
      opts.managerQuery ??
      jest.fn().mockResolvedValue([{ external_id: '911000123456' }]);
    const repo = {
      findOneBy: jest.fn().mockResolvedValue(entity),
      manager: { query: managerQuery },
    } as unknown as Repository<MediaMetaDataEntity>;
    const bucket = makeBucket(
      jest.fn().mockResolvedValue({
        buffer: PNG,
        content_type: 'image/png',
      }),
    );
    const upload = jest
      .fn()
      .mockResolvedValue({ wa_media_url: 'https://wabot/m/1' });
    return { repo, bucket, upload, managerQuery };
  }

  it('user-scoped media: resolves the owner and passes external_id to uploadMedia', async () => {
    const { repo, bucket, upload, managerQuery } = setup({ user_id: 'u-1' });

    await processWhatsappPreloadJob(
      makeJob({ media_metadata_id: 'mm-1', s3_key: 's3-1', reload: false }),
      bucket,
      makeWabot(upload),
      makeCache(jest.fn()),
      repo,
      makeMediaService(),
    );

    expect(managerQuery).toHaveBeenCalledWith(expect.any(String), ['u-1']);
    expect(upload).toHaveBeenCalledWith(
      PNG,
      'image/png',
      'image',
      { traceparent: 'tp' },
      '911000123456',
    );
  });

  it('library media (user_id null): skips the lookup and passes undefined', async () => {
    const { repo, bucket, upload, managerQuery } = setup({ user_id: null });

    await processWhatsappPreloadJob(
      makeJob({ media_metadata_id: 'mm-1', s3_key: 's3-1', reload: false }),
      bucket,
      makeWabot(upload),
      makeCache(jest.fn()),
      repo,
      makeMediaService(),
    );

    expect(managerQuery).not.toHaveBeenCalled();
    expect(upload).toHaveBeenCalledWith(
      PNG,
      'image/png',
      'image',
      { traceparent: 'tp' },
      undefined,
    );
  });

  it('owner lookup failure: degrades to undefined (real upload) instead of throwing', async () => {
    const { repo, bucket, upload } = setup({
      user_id: 'u-1',
      managerQuery: jest.fn().mockRejectedValue(new Error('pg down')),
    });

    await processWhatsappPreloadJob(
      makeJob({ media_metadata_id: 'mm-1', s3_key: 's3-1', reload: false }),
      bucket,
      makeWabot(upload),
      makeCache(jest.fn()),
      repo,
      makeMediaService(),
    );

    expect(upload).toHaveBeenCalledWith(
      PNG,
      'image/png',
      'image',
      { traceparent: 'tp' },
      undefined,
    );
  });
});

// ─── media-format gate ───────────────────────────────────────────────────────

describe('processWhatsappPreloadJob — media-format gate', () => {
  function setup(opts: {
    buffer: Buffer;
    content_type: string;
    media_type: string;
  }) {
    const entity = {
      id: 'mm-1',
      rolled_back: false,
      status: 'queued',
      media_type: opts.media_type,
      state_transition_id: 'ा-image-letterImage-correct',
    };
    const repo = makeRepo({ findOneBy: jest.fn().mockResolvedValue(entity) });
    const bucket = makeBucket(
      jest.fn().mockResolvedValue({
        buffer: opts.buffer,
        content_type: opts.content_type,
      }),
    );
    const upload = jest.fn().mockResolvedValue({ wa_media_url: 'wa-1' });
    const wabot = makeWabot(upload);
    const svc = makeMediaService();
    return { repo, bucket, wabot, svc, upload };
  }

  async function cmykJpeg(): Promise<Buffer> {
    return sharp({
      create: { width: 64, height: 64, channels: 3, background: '#a0522d' },
    })
      .toColourspace('cmyk')
      .jpeg()
      .toBuffer();
  }

  it('first upload of a CMYK JPEG: marks failed with reasons, never uploads', async () => {
    const { repo, bucket, wabot, svc, upload } = setup({
      buffer: await cmykJpeg(),
      content_type: 'image/jpeg',
      media_type: 'image',
    });

    await processWhatsappPreloadJob(
      makeJob({ media_metadata_id: 'mm-1', s3_key: 's3-1' }),
      bucket,
      wabot,
      makeCache(jest.fn()),
      repo,
      svc,
    );

    expect(upload).not.toHaveBeenCalled();
    expect(svc.recordWhatsappUpload).not.toHaveBeenCalled();
    expect(svc.markMediaFailed).toHaveBeenCalledWith(
      'mm-1',
      expect.objectContaining({
        source: 'format-check',
        reasons: [expect.stringMatching(/CMYK/)],
      }),
    );
  });

  it('reload of live media that fails checks: logs, still reloads, does not fail the row', async () => {
    const { repo, bucket, wabot, svc, upload } = setup({
      buffer: await cmykJpeg(),
      content_type: 'image/jpeg',
      media_type: 'image',
    });

    await processWhatsappPreloadJob(
      makeJob({ media_metadata_id: 'mm-1', s3_key: 's3-1', reload: true }),
      bucket,
      wabot,
      makeCache(jest.fn()),
      repo,
      svc,
    );

    expect(upload).toHaveBeenCalled();
    expect(svc.markMediaFailed).not.toHaveBeenCalled();
    expect(svc.recordWhatsappUpload).toHaveBeenCalledWith(
      'mm-1',
      'wa-1',
      false,
    );
  });

  it('valid media passes the gate and uploads', async () => {
    const { repo, bucket, wabot, svc, upload } = setup({
      buffer: MP3,
      content_type: 'audio/mpeg',
      media_type: 'audio',
    });

    await processWhatsappPreloadJob(
      makeJob({ media_metadata_id: 'mm-1', s3_key: 's3-1' }),
      bucket,
      wabot,
      makeCache(jest.fn()),
      repo,
      svc,
    );

    expect(upload).toHaveBeenCalled();
    expect(svc.markMediaFailed).not.toHaveBeenCalled();
  });
});
