import { Logger } from '@nestjs/common';
import type { DataSource } from 'typeorm';
import type { MediaBucketService } from '../interfaces/media-bucket/outbound/outbound.service';
import { deviceAudioPurge } from '../otel/metrics';

const logger = new Logger('DeviceAudioPurgeProcessor');

export const DEVICE_AUDIO_PURGE_CRON = '20 * * * *';
export const DEVICE_AUDIO_MAX_AGE_HOURS = 24;
const BATCH = 500;
const DELETE_CONCURRENCY = 20;

// Deletes voice recordings made on shared phones once they are 24 hours old,
// unless a parent has given recording permission through onboarding at home.
// Only the audio file goes: the row stays (with s3_key NULL) and with it the
// transcripts, letter scores, lesson level, ASER results and usage time.
//
// A guest (`New child` / `levelN`: rows on the phone's own account) keeps
// nothing: once the audio is gone the rows go too, and the cascade takes the
// transcripts, lessons and graded scores with them.
//
// The row is changed only after its file is gone, so a failed delete is
// simply found again next hour. Throws when any delete failed, so the job
// shows as failed.
export async function processDeviceAudioPurgeJob(
  dataSource: DataSource,
  mediaBucket: Pick<MediaBucketService, 'delete'>,
): Promise<{ deleted: number }> {
  let deleted = 0;
  let failed = 0;
  // Rows that failed in this run, so that a batch of them cannot loop.
  const skip: string[] = [];
  for (;;) {
    const rows: { id: string; s3_key: string }[] = await dataSource.query(
      `/* device-audio-purge */
       SELECT m.id, m.s3_key
       FROM media_metadata m JOIN users u ON u.id = m.user_id
       WHERE m.via_device_user_id IS NOT NULL
         AND m.s3_key IS NOT NULL
         AND m.source = 'whatsapp' AND m.media_type = 'audio'
         AND m.created_at < now() - make_interval(hours => $1)
         AND (u.recording_permissions_obtained_at IS NULL
              OR m.user_id = m.via_device_user_id)
         AND NOT (m.id = ANY($2::uuid[]))
       ORDER BY m.created_at
       LIMIT ${String(BATCH)}`,
      [DEVICE_AUDIO_MAX_AGE_HOURS, skip],
    );
    if (rows.length === 0) break;
    for (let i = 0; i < rows.length; i += DELETE_CONCURRENCY) {
      const chunk = rows.slice(i, i + DELETE_CONCURRENCY);
      const outcomes = await Promise.allSettled(
        chunk.map((r) => mediaBucket.delete(r.s3_key)),
      );
      const gone = chunk
        .filter((_, n) => outcomes[n].status === 'fulfilled')
        .map((r) => r.id);
      const kept = chunk
        .filter((_, n) => outcomes[n].status === 'rejected')
        .map((r) => r.id);
      skip.push(...kept);
      failed += kept.length;
      if (gone.length > 0) {
        await dataSource.query(
          `UPDATE media_metadata
           SET s3_key = NULL,
               media_details = COALESCE(media_details, '{}'::jsonb)
                 || jsonb_build_object('audio_deleted_at', now())
           WHERE id = ANY($1::uuid[])`,
          [gone],
        );
        deleted += gone.length;
      }
    }
  }
  await dataSource.query(
    `/* device-guest-purge */
     DELETE FROM media_metadata
     WHERE user_id = via_device_user_id
       AND source = 'whatsapp' AND s3_key IS NULL
       AND created_at < now() - make_interval(hours => $1)`,
    [DEVICE_AUDIO_MAX_AGE_HOURS],
  );
  if (deleted > 0) deviceAudioPurge.add(deleted, { outcome: 'deleted' });
  if (failed > 0) {
    deviceAudioPurge.add(failed, { outcome: 'failed' });
    throw new Error(
      `device-audio-purge: ${String(failed)} recordings could not be deleted (${String(deleted)} deleted) — retried next hour`,
    );
  }
  logger.log(`device-audio-purge: ${String(deleted)} recordings deleted`);
  return { deleted };
}
