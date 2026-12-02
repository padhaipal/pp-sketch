/**
 * Passage-quality gate for LLM-generated reading passages.
 *
 * Runs BEFORE the passage-judge gate (cheapest first: judges the passage
 * TEXT alone — no question, options, or explanations). The gate model reads
 * the passage above a fixed scoring rubric and answers with a JSON object
 * (QUALITY_SCHEMA, requested through structured output so the decoder
 * cannot emit anything else): the rubric's scores first, then `verdict`.
 * A run is VALID only when the reply parses as a JSON object carrying a
 * `verdict`; the verdict VALUE is read leniently (boolean, or the word
 * true/false in any case or quoting) but the JSON structure is not.
 *
 * History: v1–v3 (2026-08) asked for the bare word true/false under a
 * 10-token cap with an exact-match parser; sarvam-105b's 2026-11-22 weight
 * swap made the model prefix its answer with scoring, so 7 of 8 calls came
 * back unparseable and every long passage was rejected 'unverified'.
 *
 * Collect QUALITY_REQUIRED_VALID (5) valid runs over at most
 * QUALITY_MAX_CALLS (8); PASS = ≥ QUALITY_PASS_MIN_TRUE (3) of the 5 are
 * true. Budget spent short of 5 valid → 'unverified' (rejected as
 * retriable, like the other gates; no DB row). Every call's raw response is
 * kept on the verdict — the dashboard shows them and the retro sweep
 * report archives them.
 */
import { SpanStatusCode } from '@opentelemetry/api';
import { tracer } from '../otel/otel';
import type {
  LlmBatchOptions,
  LlmRequest,
  LlmResponseFormat,
} from '../interfaces/llm/llm.dto';
import {
  GATE_JUDGE_MODEL,
  GateBatchRunner,
  GateRunStats,
  setGateSpanAttributes,
  GATE_TEMPERATURE_RATIO,
} from './gate-shared';

/** The verdict is computed over exactly this many valid runs. */
export const QUALITY_REQUIRED_VALID = 5;
/** Hard call budget; spent before 5 valid runs → 'unverified'. */
export const QUALITY_MAX_CALLS = 8;
/** PASS when at least this many of the 5 valid runs answered true. */
export const QUALITY_PASS_MIN_TRUE = 3;

// The exact rubric — the passage text is prepended above it, nothing else.
export const QUALITY_PROMPT = `You are evaluating a short passage intended for children aged 8–10.
Answer by filling every field of the required JSON object. Do not write anything outside it.

FIRST STEP: Count the total number of words in the passage (word_count).

IF THE PASSAGE IS 50 WORDS OR LESS:
• Do not evaluate literary quality or educational value.
• Check only language accuracy.
• If there are any clear spelling or grammar errors, verdict is false.
• If there are no spelling or grammar errors, verdict is true.
• Set spelling_grammar_errors to the number of errors and every other score to 0.

IF THE PASSAGE IS MORE THAN 50 WORDS:
Evaluate the passage using the criteria below.

1. Language accuracy (spelling_grammar_errors)
• Count clear spelling and grammar errors.
• Deduct 1 point for each clear error.

2. Naturalness of language (naturalness)
Score:
0 = unnatural, translated-sounding, or awkward
1 = understandable but some sentences feel forced
2 = smooth, child-friendly, and natural

3. Readability (readability)
Consider vocabulary, sentence length, sentence structure, and cognitive load.

Score:
0 = too difficult or dense for 8–10 year olds
1 = acceptable but occasionally difficult
2 = appropriate for independent reading by 8–10 year olds

4. Narrative quality (narrative_or_value_score, only if the passage is a story/narrative)

Score:
0 = boring, confusing, unrealistic, has no clear problem or resolution
1 = has a basic story but limited interest, weak conflict, or predictable ending
2 = engaging plot with clear characters, meaningful conflict, curiosity/suspense, and satisfying resolution

A narrative has a fatal flaw (fatal_narrative_flaw = true) and MUST FAIL if:
• the sequence of events is confusing
• the problem/conflict feels artificial or unnecessary
• the ending does not resolve the problem
• characters behave in ways children would find unrealistic
• the reader has no reason to care about what happens

5. Educational/value quality (narrative_or_value_score, only if the passage is expository/informational)

Score:
0 = only obvious facts, no meaningful idea or connection
1 = useful information or relatable idea
2 = highly engaging, meaningful, or thought-provoking

Decide whether the passage is narrative or expository (passage_type).
Only score criterion 4 OR criterion 5, never both.

PASS RULE FOR PASSAGES OVER 50 WORDS:

total_score = naturalness + readability + narrative_or_value_score − spelling_grammar_errors.

verdict is true only if ALL conditions are met:
• total_score is at least 5 points
• Language accuracy has no serious errors
• Narrative quality is at least 1 for narratives
• Educational/value quality is at least 1 for expository passages
• No fatal narrative flaws are present

Otherwise verdict is false.`;

/**
 * Structured-output schema the gate model must fill. Field order is the
 * rubric's order so the model commits its scores BEFORE the verdict (the
 * JSON is its working). Score ranges are enums rather than minimum/maximum
 * because strict-mode decoders commonly reject numeric bounds.
 */
export const QUALITY_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: [
    'word_count',
    'passage_type',
    'spelling_grammar_errors',
    'naturalness',
    'readability',
    'narrative_or_value_score',
    'fatal_narrative_flaw',
    'total_score',
    'verdict',
  ],
  properties: {
    word_count: { type: 'integer' },
    passage_type: { type: 'string', enum: ['narrative', 'expository'] },
    spelling_grammar_errors: { type: 'integer' },
    naturalness: { type: 'integer', enum: [0, 1, 2] },
    readability: { type: 'integer', enum: [0, 1, 2] },
    narrative_or_value_score: { type: 'integer', enum: [0, 1, 2] },
    fatal_narrative_flaw: { type: 'boolean' },
    total_score: { type: 'integer' },
    verdict: { type: 'boolean' },
  },
} as const;

export const QUALITY_RESPONSE_FORMAT: LlmResponseFormat = {
  type: 'json_schema',
  json_schema: {
    name: 'passage_quality',
    strict: true,
    schema: QUALITY_SCHEMA as unknown as Record<string, unknown>,
  },
};

/**
 * Completion budget. The JSON object is ~60–90 tokens; the headroom keeps
 * a `length` finish (truncated, unparseable JSON) from ever being the
 * reason a run is lost.
 */
export const QUALITY_MAX_TOKENS = 200;

export type PassageQualityBatchRunner = GateBatchRunner;

export interface PassageQualityVerdict extends GateRunStats {
  status: 'passed' | 'failed_quality' | 'unverified';
  /** true-votes over the 5 scored valid runs; absent when unverified. */
  true_votes?: number;
  /**
   * Raw response of EVERY call in issue order — unparseable replies
   * verbatim; transport failures as a '[call failed: …]' marker so the
   * record stays index-aligned with total_calls.
   */
  runs: string[];
}

/**
 * A valid run is a JSON object with a `verdict`. The structure is strict
 * (no JSON → unparseable; so is truncated JSON, an array, or a missing
 * verdict); the verdict value is lenient: a boolean, or the word true/false
 * in any case, optionally quoted or followed by a full stop.
 */
export function parseQualityAnswer(text: string): boolean | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  const verdict = (parsed as Record<string, unknown>).verdict;
  if (typeof verdict === 'boolean') return verdict;
  if (typeof verdict === 'string') {
    const match = /^\s*["']?(true|false)["']?\.?\s*$/i.exec(verdict);
    if (match) return match[1].toLowerCase() === 'true';
  }
  return null;
}

function buildRequest(passageText: string): LlmRequest {
  return {
    model: GATE_JUDGE_MODEL,
    max_tokens: QUALITY_MAX_TOKENS,
    temperatureRatio: GATE_TEMPERATURE_RATIO,
    response_format: QUALITY_RESPONSE_FORMAT,
    messages: [
      { role: 'user', content: `${passageText}\n\n${QUALITY_PROMPT}` },
    ],
  };
}

export async function runPassageQuality(
  llm: PassageQualityBatchRunner,
  passageText: string,
  options?: LlmBatchOptions,
): Promise<PassageQualityVerdict> {
  return tracer.startActiveSpan('llm.passage_quality', async (span) => {
    try {
      // Same sequential deficit-sized collection as gate-shared's
      // collectValidRuns, but with the JSON-verdict parser (that helper is
      // hard-wired to option letters).
      const votes: boolean[] = [];
      const runs: string[] = [];
      let issued = 0;
      let callFailures = 0;
      let unparseable = 0;
      while (
        issued < QUALITY_MAX_CALLS &&
        votes.length < QUALITY_REQUIRED_VALID
      ) {
        const size = Math.min(
          1,
          QUALITY_REQUIRED_VALID - votes.length,
          QUALITY_MAX_CALLS - issued,
        );
        const items = await llm.completeBatch(
          Array.from({ length: size }, () => buildRequest(passageText)),
          options,
        );
        issued += size;
        for (const item of items) {
          if (!item.result) {
            callFailures++;
            runs.push(`[call failed: ${item.error?.message ?? 'unknown'}]`);
            continue;
          }
          runs.push(item.result.text);
          const vote = parseQualityAnswer(item.result.text);
          if (vote === null) {
            unparseable++;
            continue;
          }
          votes.push(vote);
        }
      }

      const stats: GateRunStats = {
        valid_runs: votes.length,
        total_calls: issued,
        call_failures: callFailures,
        unparseable,
      };
      let verdict: PassageQualityVerdict;
      if (votes.length < QUALITY_REQUIRED_VALID) {
        verdict = { status: 'unverified', runs, ...stats };
      } else {
        const trueVotes = votes.filter(Boolean).length;
        verdict = {
          status:
            trueVotes >= QUALITY_PASS_MIN_TRUE ? 'passed' : 'failed_quality',
          true_votes: trueVotes,
          runs,
          ...stats,
        };
      }

      span.setAttribute('pp.llm.quality.status', verdict.status);
      setGateSpanAttributes(span, stats);
      return verdict;
    } catch (err) {
      span.setStatus({
        code: SpanStatusCode.ERROR,
        message: (err as Error).message,
      });
      span.recordException(err as Error);
      throw err;
    } finally {
      span.end();
    }
  });
}
