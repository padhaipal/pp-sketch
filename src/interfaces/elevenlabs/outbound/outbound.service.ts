import { Logger } from '@nestjs/common';
import { Job } from 'bullmq';
import { Readable } from 'stream';
import { Repository } from 'typeorm';
import { MediaMetaDataEntity } from '../../../media-meta-data/media-meta-data.entity';
import { MediaBucketService } from '../../media-bucket/outbound/outbound.service';
import { createQueue, QUEUE_NAMES } from '../../redis/queues';
import { TtsRequest, TtsVoiceSettings } from './outbound.dto';
import { WhatsappPreloadJobDto } from '../../../media-meta-data/media-meta-data.dto';
import type { OtelCarrier } from '../../../otel/otel.dto';
import { startChildSpan, injectCarrier } from '../../../otel/otel';
import { isLoadTestCarrier } from '../../../otel/load-test-context';

const logger = new Logger('ElevenlabsOutboundService');
const whatsappPreloadQueue = createQueue(QUEUE_NAMES.WHATSAPP_PRELOAD);

const ELEVENLABS_API_KEY = process.env.ELEVENLABS_API_KEY!;
const ELEVENLABS_VOICE_ID = process.env.ELEVENLABS_VOICE_ID!;

// Merge into existing media_details rather than replace: the row may carry
// keys set at creation (e.g. sendable=false on muted explanation audio).
async function mergedDetails(
  mediaRepo: Repository<MediaMetaDataEntity>,
  id: string,
  patch: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const row = await mediaRepo.findOne({
    select: { id: true, media_details: true },
    where: { id },
  });
  return { ...(row?.media_details ?? {}), ...patch };
}

export interface ElevenlabsGenerateJobData {
  media_metadata_id: string;
  otel_carrier: OtelCarrier;
  elevenlabs_params: {
    script_text: string;
    voice_id?: string;
    model_id?: string;
    language_code?: string;
    voice_settings?: TtsVoiceSettings;
  };
}

export async function processElevenlabsGenerateJob(
  job: Job<ElevenlabsGenerateJobData>,
  mediaBucket: MediaBucketService,
  mediaRepo: Repository<MediaMetaDataEntity>,
): Promise<void> {
  const span = startChildSpan(
    'elevenlabs-generate-processor',
    job.data.otel_carrier,
  );

  try {
    const { media_metadata_id, elevenlabs_params } = job.data;

    // Load-test stub: skip the ElevenLabs API call when the propagated
    // OtelCarrier carries `padhaipal.load_test=true`. Marks the entity
    // as failed with a stub flag so downstream consumers don't wait
    // for audio that will never exist. No throw — BullMQ does not retry
    // a load-test stub.
    if (isLoadTestCarrier(job.data.otel_carrier)) {
      // `as any` matches the existing update() shape in this file:
      // media_details accepts arbitrary JSON keys, but TypeORM's deep
      // partial type rejects them without the cast.
      await mediaRepo.update(media_metadata_id, {
        status: 'failed',
        media_details: await mergedDetails(mediaRepo, media_metadata_id, {
          load_test_stub: true,
        }),
      } as any);
      span.end();
      return;
    }

    const voiceId = elevenlabs_params.voice_id ?? ELEVENLABS_VOICE_ID;

    const requestBody: TtsRequest = {
      text: elevenlabs_params.script_text,
    };
    if (elevenlabs_params.model_id) {
      requestBody.model_id = elevenlabs_params.model_id;
    }
    if (elevenlabs_params.language_code) {
      requestBody.language_code = elevenlabs_params.language_code;
    }
    if (elevenlabs_params.voice_settings) {
      requestBody.voice_settings = elevenlabs_params.voice_settings;
    }

    const response = await fetch(
      `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}?output_format=mp3_44100_128`,
      {
        method: 'POST',
        headers: {
          'xi-api-key': ELEVENLABS_API_KEY,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(requestBody),
      },
    );

    if (response.ok) {
      // Response body is raw audio binary
      const stream = Readable.fromWeb(response.body! as any);
      const s3Key = await mediaBucket.stream(stream, 'audio/mpeg');

      const byteSize = response.headers.get('content-length');

      await mediaRepo.update(media_metadata_id, {
        s3_key: s3Key,
        media_details: await mergedDetails(mediaRepo, media_metadata_id, {
          mime_type: 'audio/mpeg',
          byte_size: byteSize ? parseInt(byteSize) : null,
        }),
        status: 'queued',
      } as any);

      await whatsappPreloadQueue.add(`preload-${media_metadata_id}`, {
        media_metadata_id,
        s3_key: s3Key,
        otel_carrier: injectCarrier(span),
      } as WhatsappPreloadJobDto);

      span.end();
    } else if (response.status >= 400 && response.status < 500) {
      const errorBody = (await response.json()) as Record<string, unknown>;
      logger.error(
        `ElevenLabs TTS ${response.status}: ${JSON.stringify(errorBody)}`,
      );
      await mediaRepo.update(media_metadata_id, {
        status: 'failed',
        media_details: await mergedDetails(mediaRepo, media_metadata_id, {
          error: errorBody,
        }),
      } as any);
      span.end();
      throw new Error(`ElevenLabs TTS ${response.status}`);
    } else {
      const errorBody = await response.text();
      const isLastAttempt = job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
      if (isLastAttempt) {
        logger.error(`ElevenLabs TTS 5XX (final attempt): ${errorBody}`);
        await mediaRepo.update(media_metadata_id, {
          status: 'failed',
          media_details: await mergedDetails(mediaRepo, media_metadata_id, {
            error: errorBody,
          }),
        } as any);
      } else {
        logger.warn(
          `ElevenLabs TTS 5XX (attempt ${job.attemptsMade + 1}): ${errorBody}`,
        );
      }
      span.end();
      throw new Error(`ElevenLabs TTS 5XX: ${response.status}`);
    }
  } catch (err) {
    span.end();
    throw err;
  }
}
