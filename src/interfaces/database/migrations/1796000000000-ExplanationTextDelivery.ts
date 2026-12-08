import { MigrationInterface, QueryRunner } from 'typeorm';

// Comprehension explanations: deliver TEXT, mute the TTS audio (2026-12).
// Since #112 (2026-09) the explanation text row was sendable=false and the
// ElevenLabs audio was the only delivery; with credits exhausted the audio
// rows are 'failed', so students got no explanation at all. Data-only,
// reversible flag flip (SENDABLE_SQL); audio rows are kept for optionality.
// Also mutes audio on pre-#112 passages, which sent text AND audio.
// media:stid cache (24h TTL) holds only non-empty results: missing
// explanations fix at once; cached audio-only picks age out within 24h.
export class ExplanationTextDelivery1796000000000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `UPDATE media_metadata
       SET media_details = COALESCE(media_details, '{}'::jsonb)
         || '{"sendable": false}'::jsonb
       WHERE media_type = 'audio'
         AND state_transition_id LIKE '%-comprehension-complete'`,
    );
    await queryRunner.query(
      `UPDATE media_metadata
       SET media_details = media_details - 'sendable'
       WHERE media_type = 'text'
         AND state_transition_id LIKE '%-comprehension-complete'
         AND media_details->>'role' = 'explanation'
         AND media_details ? 'sendable'`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `UPDATE media_metadata
       SET media_details = media_details || '{"sendable": false}'::jsonb
       WHERE media_type = 'text'
         AND state_transition_id LIKE '%-comprehension-complete'
         AND media_details->>'role' = 'explanation'`,
    );
    await queryRunner.query(
      `UPDATE media_metadata
       SET media_details = media_details - 'sendable'
       WHERE media_type = 'audio'
         AND state_transition_id LIKE '%-comprehension-complete'`,
    );
  }
}
