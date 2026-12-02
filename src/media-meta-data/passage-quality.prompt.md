# passage-quality.ts — passage-quality gate

The FIRST gate in the llm-generate pipeline (before passage-judge): scores
the passage TEXT alone — no question, options, or explanations. Same
sequential single-call collection as gate-shared, but with a JSON-verdict
parser instead of option letters (collectValidRuns is hard-wired
to letters, so the loop lives here).

- Request: one user message — the passage text prepended above the exact
  QUALITY_PROMPT rubric (v4, 2026-12: children's-book framing — passages
  ≤ 50 words are checked for spelling/grammar ONLY (any clear error →
  false); longer passages score language accuracy, naturalness,
  readability, narrative OR educational value; total ≥ 5 of 6 AND no fatal
  narrative flaw → true). The dead question/distractor criteria of v3 are
  gone (this gate never sees a question). `max_tokens` = QUALITY_MAX_TOKENS
  (200) and `response_format` = QUALITY_RESPONSE_FORMAT: strict
  structured output over QUALITY_SCHEMA (scores first, `verdict` last), so
  the decoder cannot prefix or decorate the answer.
- A run is VALID only when the reply parses as a JSON object with a
  `verdict`. JSON structure is strict (no JSON, truncated JSON, an array, a
  missing verdict → unparseable); the verdict VALUE is lenient (boolean, or
  the word true/false in any case, optionally quoted / with a full stop).
- Why (2026-12-02): v1–v3 asked for the bare word true/false under a
  10-token cap with an exact-match parser. Sarvam's 2026-11-22 silent
  weight swap (sarvam-105b → 105B-1711 weights, same model id) made the
  model prefix its answer with scoring → 7 of 8 calls unparseable → every
  level-12 upload rejected 'unverified'. Structured output removes the
  parse failure by construction; verdict quality still rides on the
  vendor's weights.
- QUALITY_REQUIRED_VALID = 5 valid runs over ≤ QUALITY_MAX_CALLS = 8;
  PASS = ≥ QUALITY_PASS_MIN_TRUE = 3 true votes.
- < 5 valid → 'unverified' (rejected retriable, no DB row — same as the
  other gates).
- The verdict carries `runs`: the raw response of EVERY call in order
  (unparseable verbatim; transport failures as '[call failed: …]' markers),
  plus the usual GateRunStats counters and `true_votes`.

Consumers: createLlmGeneratedMedia (fail → family persisted soft-deleted
with gate_failure {gate:'quality'}, judge/solvability skipped; the passage
row records media_details.quality = {version:1, verdict, true_votes, runs,
counters} on pass AND fail; every verdict also logs one line
`<prefix>: passage-quality <status> (...) runs=[...]` — Loki
`|= "passage-quality"` — and an 'unverified' rejection carries `runs` in
the response's question.quality, since no row archives them) and the
retro sweep (src/scripts/passage-quality-sweep.ts).
