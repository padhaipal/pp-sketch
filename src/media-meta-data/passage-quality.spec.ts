import {
  QUALITY_MAX_CALLS,
  QUALITY_MAX_TOKENS,
  QUALITY_PROMPT,
  QUALITY_REQUIRED_VALID,
  QUALITY_RESPONSE_FORMAT,
  parseQualityAnswer,
  runPassageQuality,
  PassageQualityBatchRunner,
} from './passage-quality';
import { GATE_JUDGE_MODEL, GATE_TEMPERATURE_RATIO } from './gate-shared';
import type { LlmBatchItem, LlmRequest } from '../interfaces/llm/llm.dto';

const PASSAGE = 'नीली पहाड़ी गाँव में अमन नाम का लड़का रहता था।';
const T = '{"verdict":true}';
const F = '{"verdict":false}';
const FULL_TRUE =
  '{"word_count":152,"passage_type":"narrative","spelling_grammar_errors":0,"naturalness":2,"readability":2,"narrative_or_value_score":2,"fatal_narrative_flaw":false,"total_score":6,"verdict":true}';

// `answer` gets the global 0-based call index; null = transport failure.
function runner(
  answer: (index: number) => string | null,
): PassageQualityBatchRunner & { calls: LlmRequest[][] } {
  const calls: LlmRequest[][] = [];
  let index = 0;
  return {
    calls,
    completeBatch: async (requests: LlmRequest[]): Promise<LlmBatchItem[]> => {
      calls.push(requests);
      return requests.map(() => {
        const text = answer(index++);
        return text === null
          ? { result: null, error: { message: 'down', retriable: true } }
          : {
              result: {
                text,
                model: GATE_JUDGE_MODEL,
                prompt_tokens: 1,
                completion_tokens: 1,
                duration_ms: 1,
              },
            };
      });
    },
  };
}

describe('parseQualityAnswer', () => {
  it.each([
    [FULL_TRUE, true],
    [T, true],
    [F, false],
    ['  {"verdict": true}\n', true],
    ['{"verdict":"true"}', true],
    ['{"verdict":"True"}', true],
    ['{"verdict":"FALSE"}', false],
    ['{"verdict":" \\"false\\" "}', false],
    ['{"verdict":"true."}', true],
    ['{"scores":{"x":1},"verdict":false}', false],
  ])('accepts %j → %s (strict JSON, lenient verdict value)', (raw, want) => {
    expect(parseQualityAnswer(raw)).toBe(want);
  });

  it.each([
    'true',
    'True',
    '"true"',
    '{true}',
    'the answer is true',
    '{"verdict":true', // truncated (length finish)
    'Here is my answer: {"verdict":true}',
    '[true]',
    '[{"verdict":true}]',
    '{"verdict":"yes"}',
    '{"verdict":"true false"}',
    '{"verdict":1}',
    '{"verdict":null}',
    '{"result":true}',
    '{}',
    'null',
    '',
    '   ',
  ])('rejects %j as unparseable', (raw) => {
    expect(parseQualityAnswer(raw)).toBeNull();
  });
});

describe('runPassageQuality', () => {
  it('prepends the passage above the exact rubric, requests the JSON schema, and uses the gate model', async () => {
    const llm = runner(() => FULL_TRUE);
    await runPassageQuality(llm, PASSAGE);
    const requests = llm.calls.flat();
    expect(requests).toHaveLength(QUALITY_REQUIRED_VALID);
    for (const request of requests) {
      expect(request.model).toBe(GATE_JUDGE_MODEL);
      expect(request.temperatureRatio).toBe(GATE_TEMPERATURE_RATIO); // cold
      expect(request.max_tokens).toBe(QUALITY_MAX_TOKENS);
      expect(request.response_format).toEqual(QUALITY_RESPONSE_FORMAT);
      expect(request.response_format?.json_schema.strict).toBe(true);
      expect(request.messages).toHaveLength(1);
      expect(request.messages[0].content).toBe(
        `${PASSAGE}\n\n${QUALITY_PROMPT}`,
      );
    }
  });

  it('3 of 5 true → passed', async () => {
    const llm = runner((i) => (i < 3 ? T : F));
    const verdict = await runPassageQuality(llm, PASSAGE);
    expect(verdict).toMatchObject({
      status: 'passed',
      true_votes: 3,
      valid_runs: 5,
      total_calls: 5,
      call_failures: 0,
      unparseable: 0,
    });
  });

  it('2 of 5 true → failed_quality', async () => {
    const llm = runner((i) => (i < 2 ? T : F));
    const verdict = await runPassageQuality(llm, PASSAGE);
    expect(verdict).toMatchObject({ status: 'failed_quality', true_votes: 2 });
  });

  it('tops up unparseable replies and keeps every raw response in order', async () => {
    // Calls 0 and 2 are not JSON objects → 7 calls for 5 valid runs.
    const replies = ['True', T, '{"verdict":true', F, T, FULL_TRUE, F];
    const llm = runner((i) => replies[i]);
    const verdict = await runPassageQuality(llm, PASSAGE);
    expect(verdict).toMatchObject({
      status: 'passed',
      true_votes: 3,
      valid_runs: 5,
      total_calls: 7,
      unparseable: 2,
    });
    expect(verdict.runs).toEqual(replies);
  });

  it('budget spent short of 5 valid → unverified, with call-failure markers in runs', async () => {
    expect(QUALITY_MAX_CALLS).toBe(8);
    const llm = runner((i) => (i % 2 === 0 ? T : null));
    const verdict = await runPassageQuality(llm, PASSAGE);
    expect(verdict).toMatchObject({
      status: 'unverified',
      valid_runs: 4,
      total_calls: 8,
      call_failures: 4,
      unparseable: 0,
    });
    expect(verdict.true_votes).toBeUndefined();
    expect(verdict.runs).toHaveLength(8);
    expect(verdict.runs[1]).toBe('[call failed: down]');
  });
});
