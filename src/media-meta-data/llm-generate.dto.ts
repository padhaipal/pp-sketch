/**
 * Request validation + LLM-output parsing for the /media-meta-data/llm-generate
 * seeding pipeline.
 *
 * SECURITY: everything in `parseGeneratedContent` treats the LLM completion as
 * untrusted input. The rules:
 *  - never merge/spread parsed JSON into other objects — every accepted field
 *    is copied one-by-one into a fresh object (prototype-pollution-proof);
 *  - the LLM never supplies identifiers — passage/question/option/explanation
 *    ids and state_transition_ids are minted server-side (uuid);
 *  - the LLM never supplies the passage level — it is computed from word count
 *    (see passageLevelFromWordCount);
 *  - hard caps on size, counts and string lengths; control characters
 *    rejected (this text is sent to children over WhatsApp and into TTS).
 */
import { BadRequestException } from '@nestjs/common';
import {
  LlmMessage,
  LlmProvider,
  VALID_LLM_PROVIDERS,
} from '../interfaces/llm/llm.dto';
import type { GateObservability } from './gate-shared';

// ─── Comprehension state-transition-id helpers ───────────────────────────────
// Flow rows are stored under `${passageId}-sentence-comprehension`; the lesson
// machine emits `${passageId}-sentence-comprehension-correct-first|retry`, and
// findMediaByStateTransitionId maps the runtime stid back to the stored one
// (one flow per question, same flow regardless of first/retry). Explanation
// rows are stored under `${answerId}-comprehension-complete`, which is also
// the runtime stid. Note the prefixes are UUIDs (contain dashes), so the
// legacy `_`-generic-key derivation (split at first dash) does not apply to
// these ids — the regexes below are the source of truth.
export const SENTENCE_COMPREHENSION_STID_SUFFIX = 'sentence-comprehension';
// Level 11+ (2026-09): the lesson opens on the flow itself — passage text
// inside the flow, no read-aloud — via `${passageId}-passage-comprehension-
// initial`, which resolves to the same stored flow row.
export const PASSAGE_COMPREHENSION_INITIAL_SUFFIX =
  'passage-comprehension-initial';
export const COMPREHENSION_RUNTIME_STID_RE =
  /^(.+)-(?:sentence-comprehension-correct-(?:first|retry)|passage-comprehension-initial)$/;
export const COMPREHENSION_COMPLETE_STID_SUFFIX = 'comprehension-complete';

// Level-8 passages (<10 words) skip the comprehension state: a correct read
// emits `${passageId}-sentence-complete-correct-first|retry` and the lesson
// ends. Media for those runtime stids is NOT passage-specific — it lives
// under the fixed-prefix `sentence-sentence-complete-correct-first|retry`
// rows (plus the `_-sentence-complete-correct-*` generic fallback), which
// findMediaByStateTransitionId resolves via this regex.
export const SENTENCE_COMPLETE_RUNTIME_STID_RE =
  /^(.+)-sentence-complete-correct-(first|retry)$/;

export function sentenceCompleteMediaStid(attempt: 'first' | 'retry'): string {
  return `sentence-sentence-complete-correct-${attempt}`;
}

export function comprehensionFlowStid(passageId: string): string {
  return `${passageId}-${SENTENCE_COMPREHENSION_STID_SUFFIX}`;
}

export function passageComprehensionInitialStid(passageId: string): string {
  return `${passageId}-${PASSAGE_COMPREHENSION_INITIAL_SUFFIX}`;
}

export function comprehensionCompleteStid(answerId: string): string {
  return `${answerId}-${COMPREHENSION_COMPLETE_STID_SUFFIX}`;
}

// ─── Limits ──────────────────────────────────────────────────────────────────

// WhatsApp Flow component caps (developers.facebook.com/docs/whatsapp/flows/
// reference/components): RadioButtonsGroup option description ≤ 300 chars
// (option titles are the fixed letters A–D), TextBody ≤ 4096. Enforced here
// at creation time and again at send time in wabot-sketch.
export const FLOW_OPTION_DESCRIPTION_MAX_CHARS = 300;
export const FLOW_QUESTION_MAX_CHARS = 1000;

const RAW_COMPLETION_MAX_CHARS = 100_000;
const PASSAGE_MAX_CHARS = 4096;
const EXPLANATION_MAX_CHARS = 4096;
const MIN_OPTIONS = 2;
const MAX_OPTIONS = 4;
const REQUEST_MESSAGE_MAX_CHARS = 50_000;
const REQUEST_MAX_MESSAGES = 50;

// C0/C1 control chars except \n (allowed in passages). This content reaches
// children over WhatsApp and the ElevenLabs TTS pathway.
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\u0000-\u0009\u000B-\u001F\u007F-\u009F]/;
// Digits are ambiguous to read aloud (1984 = "nineteen eighty-four" =
// "one nine eight four" = …), so passages must spell numbers as words.
// Covers ASCII 0-9 and Devanagari ०-९. Passage text only — questions,
// options and explanations ride the tap-to-answer flow, never a read.
export const PASSAGE_DIGITS_RE = /[0-9\u0966-\u096F]/;

// Reading subconstructs from "SDG 4.1.1 Minimum Proficiency Levels:
// Definition and blueprint for assessment" (ACER GEM / UNESCO UIS),
// https://research.acer.edu.au/cgi/viewcontent.cgi?article=1025&context=gem
// R1.x = retrieve, R2.x = interpret, R3.x = reflect. Human-readable
// descriptions live beside the dashboard's template selector
// (pp-dashboard/src/app/llm/seed.ts).
export const VALID_QUESTION_TYPES = [
  'R1.1',
  'R1.2',
  'R1.3',
  'R2.1',
  'R2.2',
  'R2.3',
  'R3.1',
  'R3.2',
] as const;
export type QuestionType = (typeof VALID_QUESTION_TYPES)[number];

export const VALID_PASSAGE_TYPES = ['narrative', 'expository'] as const;
export type PassageType = (typeof VALID_PASSAGE_TYPES)[number];

// ─── Types ───────────────────────────────────────────────────────────────────

export interface LlmGenerateRequest {
  provider: LlmProvider;
  model: string;
  messages: LlmMessage[];
}

// All text media is always converted to audio (passage, question, options,
// explanations) — there is no per-entity tts flag.
export interface GeneratedExplanation {
  text: string;
}

export interface GeneratedOption {
  text: string;
  correct: boolean;
  explanation: GeneratedExplanation;
}

export interface GeneratedQuestion {
  text: string;
  question_type: QuestionType;
  send_as_flow: boolean;
  options: GeneratedOption[];
}

export interface GeneratedPassage {
  text: string;
  passage_type: PassageType;
}

export interface GeneratedContent {
  passage: GeneratedPassage;
  question: GeneratedQuestion;
}

export interface LlmGenerateQuestionResult {
  /**
   * 'created'    — passed every gate, family inserted live.
   * 'discarded'  — failed the judge or solvability gate; the whole family is
   *                persisted with rolled_back = true and a
   *                media_details.gate_failure record on the question row for
   *                troubleshooting (see GET /media-meta-data/
   *                generation-failures). No audio is generated for it.
   * 'unverified' — too few parseable gate runs for a verdict; nothing is
   *                written, retrying the same request may succeed.
   */
  status: 'created' | 'discarded' | 'unverified';
  reason?: string;
  question_id?: string;
  /**
   * Per-gate observability counters ({ valid_runs, correct?, total_calls,
   * call_failures, unparseable } — see gate-shared.ts), present for every
   * gate that ran, whatever its verdict (absent when the solvability gate
   * was skipped — non-narrative or non-R1.x questions). The dashboard
   * status line renders these, e.g. "unverified — 20/24 valid after 50
   * calls (26 call failures, 4 unparseable)".
   */
  judge?: GateObservability;
  solvability?: GateObservability;
  /**
   * Passage-quality gate counters + true-vote tally (absent = never ran).
   * `runs` (every raw gate reply, issue order) is attached only on an
   * 'unverified' rejection, where no DB row archives them.
   */
  quality?: GateObservability & { true_votes?: number; runs?: string[] };
  /**
   * Plain-language account of why a 'discarded' question failed its gate
   * (explainGateFailure) — what the check tests, the tally, and for the
   * judge the wrong option it kept picking. For a human author fixing the
   * content (manual uploads); `reason` stays the terse machine summary.
   */
  explanation?: string;
}

export interface LlmGenerateResponse {
  status: 'created' | 'rejected' | 'failed';
  /** Present when status !== 'created'. */
  reason?: string;
  /** Whether retrying the same request may help (LLM/network flakiness). */
  retriable?: boolean;
  passage_id?: string;
  level?: number;
  question?: LlmGenerateQuestionResult;
  /** Set when text entities were created but TTS enqueue failed. */
  tts_error?: string;
}

/**
 * Thrown when the completion came back but its content failed validation —
 * distinguishes "the LLM produced bad JSON" (status 'rejected', retriable:
 * a fresh sample may pass) from transport failures (status 'failed').
 */
export class LlmOutputInvalidError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LlmOutputInvalidError';
  }
}

// ─── Request validation ──────────────────────────────────────────────────────

// Providers batch generation may use. Google is reserved for the realtime
// onboarding classifier (src/onboarding) — the one LLM call a human waits
// on — so it keeps its own key, quota and failure domain: an OpenAI
// incident mid-generation-run cannot stall a parent mid-consent, and a
// generation run cannot exhaust the classifier's quota. VALID_LLM_PROVIDERS
// is unchanged (onboarding.config.ts validates against the full list) and
// GoogleLlmService stays registered; only this request validation narrows.
export const GENERATION_LLM_PROVIDERS = VALID_LLM_PROVIDERS.filter(
  (p) => p !== 'google',
);

export function validateLlmGenerateRequest(body: unknown): LlmGenerateRequest {
  if (!body || typeof body !== 'object') {
    throw new BadRequestException('llm-generate body must be an object');
  }
  const raw = body as Record<string, unknown>;

  const provider = raw.provider;
  if (
    typeof provider !== 'string' ||
    !(GENERATION_LLM_PROVIDERS as readonly string[]).includes(provider)
  ) {
    throw new BadRequestException(
      `provider must be one of: ${GENERATION_LLM_PROVIDERS.join(', ')} ('google' is reserved for the realtime onboarding classifier)`,
    );
  }

  const model = raw.model;
  if (typeof model !== 'string' || model.length === 0 || model.length > 200) {
    throw new BadRequestException('model must be a 1-200 char string');
  }

  const messages = raw.messages;
  if (
    !Array.isArray(messages) ||
    messages.length === 0 ||
    messages.length > REQUEST_MAX_MESSAGES
  ) {
    throw new BadRequestException(
      `messages must be an array of 1-${REQUEST_MAX_MESSAGES} items`,
    );
  }
  const validated: LlmMessage[] = messages.map((m, i) => {
    if (!m || typeof m !== 'object') {
      throw new BadRequestException(`messages[${i}] must be an object`);
    }
    const { role, content } = m as Record<string, unknown>;
    if (role !== 'system' && role !== 'user' && role !== 'assistant') {
      throw new BadRequestException(
        `messages[${i}].role must be system|user|assistant`,
      );
    }
    if (
      typeof content !== 'string' ||
      content.length === 0 ||
      content.length > REQUEST_MESSAGE_MAX_CHARS
    ) {
      throw new BadRequestException(
        `messages[${i}].content must be a 1-${REQUEST_MESSAGE_MAX_CHARS} char string`,
      );
    }
    return { role, content };
  });

  return { provider: provider as LlmProvider, model, messages: validated };
}

// ─── Manual passage upload ───────────────────────────────────────────────────

/**
 * media_details.model for passage families an author wrote by hand and
 * uploaded from the dashboard (POST /media-meta-data/manual-passage). Same
 * gates as LLM content; source = 'dashboard'.
 */
export const MANUAL_PASSAGE_MODEL = 'manual';

const MANUAL_FILENAME_MAX_CHARS = 255;
const MANUAL_ROW_MAX = 100_000;

export interface ManualPassageRequest {
  /** Uploaded CSV's name, for provenance only. */
  filename?: string;
  /** 1-based CSV data row, for provenance only. */
  row?: number;
}

/**
 * Validates the provenance fields of a manual-passage body. The content
 * itself (`passage`, `question` — the GeneratedContent shape) is validated
 * by validateGeneratedContent so a bad row comes back as a structured
 * per-row rejection rather than a 400.
 */
export function validateManualPassageRequest(
  body: unknown,
): ManualPassageRequest {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new BadRequestException('manual-passage body must be an object');
  }
  const raw = body as Record<string, unknown>;
  const out: ManualPassageRequest = {};
  if (raw.filename !== undefined) {
    if (
      typeof raw.filename !== 'string' ||
      raw.filename.length > MANUAL_FILENAME_MAX_CHARS ||
      CONTROL_CHARS_RE.test(raw.filename)
    ) {
      throw new BadRequestException(
        `filename must be a string of at most ${MANUAL_FILENAME_MAX_CHARS} chars`,
      );
    }
    out.filename = raw.filename;
  }
  if (raw.row !== undefined) {
    if (
      typeof raw.row !== 'number' ||
      !Number.isInteger(raw.row) ||
      raw.row < 1 ||
      raw.row > MANUAL_ROW_MAX
    ) {
      throw new BadRequestException(
        `row must be an integer 1-${MANUAL_ROW_MAX}`,
      );
    }
    out.row = raw.row;
  }
  return out;
}

const OPTION_LETTERS = ['A', 'B', 'C', 'D'];

/**
 * Human-readable "why did this fail" for a gate_failure record. The gates
 * only return votes/picks (no model rationale), so this explains what the
 * check tests and what the tally means. Option letters follow the content's
 * own option order (= option_a…d in an uploaded CSV).
 */
export function explainGateFailure(
  gateFailure: {
    gate: 'quality' | 'judge' | 'solvability';
    [k: string]: unknown;
  },
  question: GeneratedQuestion,
  thresholds: {
    qualityRequiredValid: number;
    qualityPassMinTrue: number;
    judgeRequiredValid: number;
    solvabilityRejectMinCorrect: number;
  },
): string {
  const letter = (i: number) => OPTION_LETTERS[i] ?? String(i + 1);
  switch (gateFailure.gate) {
    case 'quality': {
      const trueVotes = (gateFailure.true_votes as number | undefined) ?? 0;
      return (
        `Passage quality check failed: the reviewer model judged the passage acceptable in ${trueVotes} of ${thresholds.qualityRequiredValid} runs (needs at least ${thresholds.qualityPassMinTrue}). ` +
        'Passages of 50 words or fewer are checked for spelling and grammar only; longer passages are also scored on naturalness, readability for 8–10 year olds, and narrative quality (clear problem and resolution) or educational value. ' +
        'The question was not checked.'
      );
    }
    case 'judge': {
      const picks = (gateFailure.judge_picks as number[] | undefined) ?? [];
      const counts = new Map<number, number>();
      for (const p of picks) counts.set(p, (counts.get(p) ?? 0) + 1);
      const tally = [...counts.entries()]
        .sort((a, b) => b[1] - a[1])
        .map(
          ([i, n]) =>
            `${letter(i)} ("${question.options[i]?.text ?? '?'}") ×${n}`,
        )
        .join(', ');
      const correctIndex = question.options.findIndex((o) => o.correct);
      return (
        `Answer check failed: reading the passage, the model chose a wrong option in ${picks.length} of ${thresholds.judgeRequiredValid} runs (every run must pick the marked answer, ${letter(correctIndex)}). ` +
        `Wrong picks: ${tally || 'none recorded'}. ` +
        'Usually the marked answer is wrong, the question is ambiguous, or a distractor is also defensible from the passage.'
      );
    }
    case 'solvability': {
      const correct = (gateFailure.correct as number | undefined) ?? 0;
      const valid = (gateFailure.valid_runs as number | undefined) ?? 0;
      return (
        `Guessability check failed: WITHOUT the passage, the model still picked the correct answer ${correct} of ${valid} times (rejected at ${thresholds.solvabilityRejectMinCorrect} or more for ${question.options.length} options). ` +
        'The question can be answered from general knowledge or the options give the answer away — make it depend on the passage.'
      );
    }
  }
}

// ─── LLM output parsing ──────────────────────────────────────────────────────

function requireCleanString(
  value: unknown,
  field: string,
  maxChars: number,
): string {
  if (typeof value !== 'string') {
    throw new LlmOutputInvalidError(`${field} must be a string`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new LlmOutputInvalidError(`${field} must not be empty`);
  }
  if (trimmed.length > maxChars) {
    throw new LlmOutputInvalidError(
      `${field} exceeds ${maxChars} chars (got ${trimmed.length})`,
    );
  }
  if (CONTROL_CHARS_RE.test(trimmed)) {
    throw new LlmOutputInvalidError(`${field} contains control characters`);
  }
  return trimmed;
}

function optionalBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

/**
 * Parses a raw chat completion into validated GeneratedContent — exactly one
 * question per passage. Tolerates a ```json fenced block around the object
 * (common LLM habit), nothing else.
 */
export function parseGeneratedContent(raw: string): GeneratedContent {
  if (raw.length > RAW_COMPLETION_MAX_CHARS) {
    throw new LlmOutputInvalidError(
      `completion exceeds ${RAW_COMPLETION_MAX_CHARS} chars`,
    );
  }
  const fenced = /^\s*```(?:json)?\s*([\s\S]*?)\s*```\s*$/.exec(raw);
  const jsonText = fenced ? fenced[1] : raw;

  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch (err) {
    throw new LlmOutputInvalidError(
      `completion is not valid JSON: ${(err as Error).message}`,
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new LlmOutputInvalidError('completion must be a JSON object');
  }
  return validateGeneratedContent(parsed);
}

/**
 * Validates an already-parsed passage family — the shared content gate for
 * both the LLM completion (parseGeneratedContent) and manual uploads
 * (POST /media-meta-data/manual-passage). Same untrusted-input rules: fields
 * are copied one-by-one, never spread.
 */
export function validateGeneratedContent(value: unknown): GeneratedContent {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new LlmOutputInvalidError('content must be a JSON object');
  }
  const root = value as Record<string, unknown>;

  const rawPassage = root.passage;
  if (!rawPassage || typeof rawPassage !== 'object') {
    throw new LlmOutputInvalidError('passage must be an object');
  }
  const passageRecord = rawPassage as Record<string, unknown>;
  const passageType = passageRecord.passage_type;
  if (
    typeof passageType !== 'string' ||
    !(VALID_PASSAGE_TYPES as readonly string[]).includes(passageType)
  ) {
    throw new LlmOutputInvalidError(
      `passage.passage_type must be one of: ${VALID_PASSAGE_TYPES.join(', ')}`,
    );
  }
  const passage: GeneratedPassage = {
    text: requireCleanString(
      passageRecord.text,
      'passage.text',
      PASSAGE_MAX_CHARS,
    ),
    passage_type: passageType as PassageType,
  };
  if (PASSAGE_DIGITS_RE.test(passage.text)) {
    throw new LlmOutputInvalidError(
      'passage.text must not contain digits (0-9 / ०-९) — write numbers as words',
    );
  }

  const rawQuestion = root.question;
  if (!rawQuestion || typeof rawQuestion !== 'object') {
    throw new LlmOutputInvalidError('question must be an object');
  }
  const questionRecord = rawQuestion as Record<string, unknown>;
  const questionType = questionRecord.question_type;
  if (
    typeof questionType !== 'string' ||
    !(VALID_QUESTION_TYPES as readonly string[]).includes(questionType)
  ) {
    throw new LlmOutputInvalidError(
      `question.question_type must be one of: ${VALID_QUESTION_TYPES.join(', ')}`,
    );
  }

  const rawOptions = questionRecord.options;
  if (
    !Array.isArray(rawOptions) ||
    rawOptions.length < MIN_OPTIONS ||
    rawOptions.length > MAX_OPTIONS
  ) {
    throw new LlmOutputInvalidError(
      `question.options must have ${MIN_OPTIONS}-${MAX_OPTIONS} items`,
    );
  }

  const options: GeneratedOption[] = rawOptions.map((o, oi) => {
    if (!o || typeof o !== 'object') {
      throw new LlmOutputInvalidError(
        `question.options[${oi}] must be an object`,
      );
    }
    const optionRecord = o as Record<string, unknown>;
    const rawExplanation = optionRecord.explanation;
    if (!rawExplanation || typeof rawExplanation !== 'object') {
      throw new LlmOutputInvalidError(
        `question.options[${oi}].explanation must be an object`,
      );
    }
    const explanationRecord = rawExplanation as Record<string, unknown>;
    return {
      text: requireCleanString(
        optionRecord.text,
        `question.options[${oi}].text`,
        FLOW_OPTION_DESCRIPTION_MAX_CHARS,
      ),
      correct: optionalBoolean(optionRecord.correct, false),
      explanation: {
        text: requireCleanString(
          explanationRecord.text,
          `question.options[${oi}].explanation.text`,
          EXPLANATION_MAX_CHARS,
        ),
      },
    };
  });

  const correctCount = options.filter((o) => o.correct).length;
  if (correctCount !== 1) {
    throw new LlmOutputInvalidError(
      `question must have exactly one correct option (got ${correctCount})`,
    );
  }

  const question: GeneratedQuestion = {
    text: requireCleanString(
      questionRecord.text,
      'question.text',
      FLOW_QUESTION_MAX_CHARS,
    ),
    question_type: questionType as QuestionType,
    send_as_flow: optionalBoolean(questionRecord.send_as_flow, true),
    options,
  };

  return { passage, question };
}

// ─── Passage level ───────────────────────────────────────────────────────────

// Same separator class the lesson uses (splitLessonWords in
// literacy-lesson.service.ts).
const WORD_SEPARATORS_RE = /[\s।॥,.!?;:'"“”‘’()[\]{}\-–—~]+/u;

/**
 * Level is computed from word count, never trusted from the LLM:
 * <10 words → 8, <40 → 9, <70 → 10, <110 → 11, <250 → 12, else 13.
 *
 * Level-13 passages are storage-only: they are never served to students
 * (lesson selection caps at MAX_LESSON_LEVEL = 12) and are excluded from the
 * NIPUN and MPL-B test calculations (which filter on levels 10-12).
 */
export function passageLevelFromWordCount(text: string): number {
  const wordCount = text
    .split(WORD_SEPARATORS_RE)
    .filter((w) => w.length > 0).length;
  if (wordCount < 10) return 8;
  if (wordCount < 40) return 9;
  if (wordCount < 70) return 10;
  if (wordCount < 110) return 11;
  if (wordCount < 250) return 12;
  return 13;
}

// ─── Flow payload (media_metadata.text of media_type='flow' rows) ────────────

/**
 * Stored at creation, consumed at send time by the inbound processor, which
 * shuffles the options and assigns the A–D titles per send. Option ids are
 * the option entities' media_metadata ids, so the nfm_reply hands back the
 * selected answer id directly.
 */
export interface FlowMediaPayload {
  question_text: string;
  options: Array<{ id: string; text: string; correct: boolean }>;
}
