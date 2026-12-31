import { BadRequestException } from '@nestjs/common';
import { SnapshotFrom } from 'xstate';
import { User } from '../../users/user.dto';
import { MediaMetaData } from '../../media-meta-data/media-meta-data.dto';
import { machine } from './literacy-lesson.machine';

export type LessonSnapshot = SnapshotFrom<typeof machine>;

export interface LiteracyLessonState {
  id: string;
  user_id: string;
  user_message_id: string;
  word: string | null;
  answer: string | null;
  answer_correct: boolean | null;
  snapshot: LessonSnapshot;
  level: number | null;
  passage_id: string | null;
  created_at: Date;
}

export interface ProcessAnswerOptions {
  user: User;
  transcripts?: MediaMetaData[];
  user_message_id: string;
  // media_metadata id of the answer option the child tapped in the
  // comprehension WhatsApp Flow (from the nfm_reply). Mutually exclusive with
  // transcripts; only valid while the current lesson is awaiting a
  // comprehension answer. Staleness rules are bypassed for it — a flow tap
  // may legitimately arrive minutes after the flow was sent.
  comprehension_answer_id?: string;
  // Length of the voice note in ms (media_details.duration_ms, parsed at
  // ingest) — the reading-speed gate on passage reads (sentence-assessment
  // MIN_READ_WPM). Omit / null when unknown: no gate.
  audio_duration_ms?: number | null;
  // Field-device `levelN` trigger (wabot/inbound/trigger-phrases.ts): start
  // a FRESH lesson at exactly this level, whatever lesson is in flight and
  // with no ASER test planned for this start. The selector's own clamps
  // (floor, MAX_LESSON_LEVEL, MAX_LESSON_LEVEL_CAP) still apply. Mutually
  // exclusive with transcripts and comprehension_answer_id.
  forced_level?: number;
  // Shared phone handed to this child: start a fresh lesson whatever is in
  // flight, at the level the normal rules give (an unfinished ASER run
  // resumes). Mutually exclusive with everything but `user` and the message.
  start_fresh?: boolean;
}

export interface ProcessAnswerResult {
  stateTransitionIds: string[];
  isComplete: boolean;
  // Set when the next prompt for the student is a sentence (fresh sentence
  // lesson or a retry after a word drill). Sentences are generated at
  // runtime, so unlike words their text cannot come from pre-generated
  // media_metadata rows — the caller must render this as a text message.
  sentenceText?: string;
  // True when a comprehension answer arrived but the lesson was not awaiting
  // one (already answered, or no sentence lesson in flight). Nothing was
  // persisted; the caller should send nothing.
  ignored?: boolean;
  // Set when THIS turn was a correct sentence-band passage read (stid is one
  // of the four `…-sentence-{complete|comprehension}-correct-{first|retry}`,
  // answerCorrect true, selected level > threshold) — regardless of whether
  // the lesson is complete (level 8) or now awaits comprehension (9+): the
  // token count of what was read, for the caller's reading-speed stid.
  // Never set on a failed read, the comprehension nudge, or the
  // comprehension-answer path.
  completedReading?: { wordCount: number; level: number };
  // Level 11+ flow-mode lesson awaiting its tap (initial send or voice-note
  // nudge): the passage's raw text, to be sent INSIDE the comprehension
  // flow (flow_action_payload.data.passage_text). Mutually exclusive with
  // sentenceText.
  flowPassageText?: string;
}

export function validateProcessAnswerOptions(
  options: unknown,
): ProcessAnswerOptions {
  if (!options || typeof options !== 'object') {
    throw new BadRequestException('processAnswer() options must be an object');
  }
  const o = options as Record<string, unknown>;

  if (
    !o.user ||
    typeof o.user !== 'object' ||
    typeof (o.user as User).id !== 'string'
  ) {
    throw new BadRequestException(
      'processAnswer() options.user must be a User object with a valid id',
    );
  }

  if (o.transcripts !== undefined) {
    if (!Array.isArray(o.transcripts)) {
      throw new BadRequestException(
        'processAnswer() options.transcripts must be an array of MediaMetaData entities',
      );
    }
    for (const t of o.transcripts) {
      if (
        !t ||
        typeof t !== 'object' ||
        typeof (t as MediaMetaData).id !== 'string'
      ) {
        throw new BadRequestException(
          'processAnswer() options.transcripts must contain MediaMetaData objects with a valid id',
        );
      }
    }
  }

  if (typeof o.user_message_id !== 'string' || o.user_message_id.length === 0) {
    throw new BadRequestException(
      'processAnswer() options.user_message_id is required and must be a non-empty string',
    );
  }

  if (o.comprehension_answer_id !== undefined) {
    if (
      typeof o.comprehension_answer_id !== 'string' ||
      o.comprehension_answer_id.length === 0
    ) {
      throw new BadRequestException(
        'processAnswer() options.comprehension_answer_id must be a non-empty string',
      );
    }
    if (o.transcripts !== undefined) {
      throw new BadRequestException(
        'processAnswer() options.comprehension_answer_id and options.transcripts are mutually exclusive',
      );
    }
  }

  if (o.audio_duration_ms !== undefined && o.audio_duration_ms !== null) {
    if (
      typeof o.audio_duration_ms !== 'number' ||
      !Number.isFinite(o.audio_duration_ms) ||
      o.audio_duration_ms < 0
    ) {
      throw new BadRequestException(
        'processAnswer() options.audio_duration_ms must be a non-negative number',
      );
    }
  }

  if (o.forced_level !== undefined) {
    if (
      typeof o.forced_level !== 'number' ||
      !Number.isInteger(o.forced_level) ||
      o.forced_level < 1
    ) {
      throw new BadRequestException(
        'processAnswer() options.forced_level must be a positive integer',
      );
    }
    if (
      o.transcripts !== undefined ||
      o.comprehension_answer_id !== undefined
    ) {
      throw new BadRequestException(
        'processAnswer() options.forced_level cannot be combined with transcripts or comprehension_answer_id',
      );
    }
  }

  if (o.start_fresh !== undefined) {
    if (typeof o.start_fresh !== 'boolean') {
      throw new BadRequestException(
        'processAnswer() options.start_fresh must be a boolean',
      );
    }
    if (
      o.start_fresh &&
      (o.transcripts !== undefined ||
        o.comprehension_answer_id !== undefined ||
        o.forced_level !== undefined)
    ) {
      throw new BadRequestException(
        'processAnswer() options.start_fresh cannot be combined with transcripts, comprehension_answer_id or forced_level',
      );
    }
  }

  return {
    user: o.user as User,
    transcripts: o.transcripts as MediaMetaData[] | undefined,
    user_message_id: o.user_message_id,
    comprehension_answer_id: o.comprehension_answer_id,
    audio_duration_ms: o.audio_duration_ms,
    forced_level: o.forced_level,
    start_fresh: o.start_fresh,
  };
}
