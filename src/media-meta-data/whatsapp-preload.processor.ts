import { Logger } from '@nestjs/common';
import { Job } from 'bullmq';
import { Repository } from 'typeorm';
import { MediaMetaDataEntity } from './media-meta-data.entity';
import { CacheService } from '../interfaces/redis/cache';
import { CACHE_KEYS } from '../interfaces/redis/cache.dto';
import { MediaBucketService } from '../interfaces/media-bucket/outbound/outbound.service';
import { WabotOutboundService } from '../interfaces/wabot/outbound/outbound.service';
import type { MediaMetaDataService } from './media-meta-data.service';
import { WhatsappPreloadJobDto } from './media-meta-data.dto';
import { startChildSpan, injectCarrier } from '../otel/otel';
import {
  inspectMediaFormat,
  isCheckedMediaType,
  summariseFormatResult,
} from './media-format.validator';

const logger = new Logger('WhatsappPreloadProcessor');

export async function processWhatsappPreloadJob(
  job: Job<WhatsappPreloadJobDto>,
  mediaBucket: MediaBucketService,
  wabotOutbound: WabotOutboundService,
  cacheService: CacheService,
  mediaRepo: Repository<MediaMetaDataEntity>,
  mediaMetaDataService: MediaMetaDataService,
): Promise<void> {
  const span = startChildSpan(
    'whatsapp-preload-processor',
    job.data.otel_carrier,
  );

  try {
    const { media_metadata_id, s3_key, reload } = job.data;

    // 2. Look up entity
    const entity = await mediaRepo.findOneBy({ id: media_metadata_id });

    if (!entity) {
      logger.warn(`Entity ${media_metadata_id} not found — skipping`);
      span.end();
      return;
    }

    if (entity.rolled_back) {
      logger.warn(`Entity ${media_metadata_id} rolled back — skipping`);
      span.end();
      return;
    }
    if (entity.status === 'failed') {
      logger.warn(`Entity ${media_metadata_id} has failed status — skipping`);
      span.end();
      return;
    }

    // 3. Fetch from S3
    let buffer: Buffer;
    let content_type: string;
    try {
      const result = await mediaBucket.getBuffer(s3_key);
      buffer = result.buffer;
      content_type = result.content_type;
    } catch (err) {
      const isLastAttempt = job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
      if (isLastAttempt) {
        logger.error(
          `S3 getBuffer failed for ${s3_key} (final attempt): ${(err as Error).message}`,
        );
      } else {
        logger.warn(
          `S3 getBuffer failed for ${s3_key} (attempt ${job.attemptsMade + 1}): ${(err as Error).message}`,
        );
      }
      span.end();
      throw err;
    }

    // 4. Determine WhatsApp media type
    const media_type = entity.media_type;

    // 4a. Last gate before WhatsApp: every pipeline (dashboard uploads,
    // HeyGen, ElevenLabs, rendered images) funnels through here. WhatsApp's
    // /media hands back an id even for bytes it cannot deliver, so a bad file
    // would otherwise go live and fail every send with 131053.
    //   - first upload: take the row out of service with the reasons.
    //   - reload of a row already in service: only log. Existing media is
    //     reviewed by the one-off media-format-sweep, not silently disabled
    //     by a background job.
    if (isCheckedMediaType(media_type)) {
      const format = await inspectMediaFormat(buffer, content_type, media_type);
      span.setAttribute('media.format_ok', format.ok);
      if (!format.ok) {
        const summary = summariseFormatResult(format);
        if (!reload) {
          logger.error(
            `media-format rejected ${media_metadata_id} (${media_type}, stid=${entity.state_transition_id ?? 'null'}): ${summary}`,
          );
          await mediaMetaDataService.markMediaFailed(media_metadata_id, {
            source: 'format-check',
            reasons: format.reasons,
            details: { ...format.details },
          });
          span.end();
          return;
        }
        logger.warn(
          `media-format: live media ${media_metadata_id} (${media_type}, stid=${entity.state_transition_id ?? 'null'}) fails checks, reloading anyway: ${summary}`,
        );
      }
    }

    // 4b. Resolve the owner's external id for user-scoped media so wabot can
    // prefix-gate its load-test stub (library media has no user → real
    // upload). Lookup failure degrades to a real upload, never a crash.
    let user_external_id: string | undefined;
    if (entity.user_id) {
      try {
        const rows: { external_id: string }[] = await mediaRepo.manager.query(
          `SELECT external_id FROM users WHERE id = $1`,
          [entity.user_id],
        );
        user_external_id = rows[0]?.external_id;
      } catch (err) {
        logger.warn(
          `owner lookup failed for ${media_metadata_id}: ${(err as Error).message}`,
        );
      }
    }

    // 5. Upload to WhatsApp
    let wa_media_url: string;
    try {
      const result = await wabotOutbound.uploadMedia(
        buffer,
        content_type,
        media_type,
        injectCarrier(span),
        user_external_id,
      );
      wa_media_url = result.wa_media_url;
    } catch (err) {
      const msg = (err as Error).message;
      logger.error(`uploadMedia threw for ${media_metadata_id}: ${msg}`);
      const statusMatch = msg.match(/(\d{3})/);
      const status = statusMatch ? parseInt(statusMatch[1]) : 0;
      // 429 (rate limit) is transient, not a defect in the media — retry
      // like a 5XX. Marking it failed would permanently kill the media the
      // moment Meta throttles a burst at the worker's limiter rate.
      if (status >= 400 && status < 500 && status !== 429) {
        logger.error(`uploadMedia 4XX for ${media_metadata_id}`);
        await mediaMetaDataService.markMediaFailed(media_metadata_id);
      } else {
        logger.warn(`uploadMedia 5XX/429 for ${media_metadata_id}`);
      }
      span.end();
      throw err;
    }

    // 6. Update entity. Stamps wa_uploaded_at with the url in one write;
    // reloads only refresh the url. Re-upload scheduling is owned by the
    // media-reload-sweep cron (DB-scan), not chained jobs — a lost job can
    // no longer strand media forever.
    await mediaMetaDataService.recordWhatsappUpload(
      media_metadata_id,
      wa_media_url,
      !reload,
    );

    // 7. Invalidate cache
    if (entity.state_transition_id) {
      await cacheService.del(
        CACHE_KEYS.mediaByStateTransitionId(entity.state_transition_id),
      );
    }

    span.end();
  } catch (err) {
    span.end();
    throw err;
  }
}
