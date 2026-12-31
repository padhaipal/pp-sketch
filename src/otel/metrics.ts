import { context, metrics, propagation } from '@opentelemetry/api';
import { BAGGAGE_LOAD_TEST, BAGGAGE_TEST_PHASE } from './baggage-keys';

const meter = metrics.getMeter('pp');

/**
 * Milliseconds spent inside pp-sketch handling a single wabot-inbound BullMQ job,
 * measured from dequeue to job-completion (success or terminal failure).
 *
 * Attributes:
 *   outcome: one of "success" | "skipped" | "error"
 *     - "success"  — the job ran through a terminal branch that delivered a reply to the user
 *                    (includes the audio-reply path, new-user onboarding, non-audio redirect,
 *                    and the system-message phone-update branch).
 *     - "skipped"  — the job short-circuited before doing meaningful work
 *                    (consecutive message, or the incoming WhatsApp timestamp was >20s stale).
 *     - "error"    — the job threw and will be retried / dead-lettered by BullMQ.
 *
 * Note: this is pp-internal stage latency. End-to-end user-perceived delivery latency
 * is already captured by `wabot.message.e2e_duration_ms` on the wabot side via W3C
 * Baggage propagation, so do NOT re-record that here.
 */
export const wabotInboundJobDuration = meter.createHistogram(
  'pp.wabot_inbound.job_duration_ms',
  {
    description:
      'Milliseconds pp-sketch spent handling a wabot-inbound BullMQ job, from dequeue to completion.',
    unit: 'ms',
    advice: {
      // Slimmed 19 → 10 boundaries (2026-07-13 series diet); dense
      // sub-second resolution kept where the healthy baseline lives
      // (measured p95 ~850 ms), sparse in the pathological tail.
      explicitBucketBoundaries: [
        50, 100, 250, 500, 1000, 2500, 5000, 10000, 20000, 60000,
      ],
    },
  },
);

export type WabotInboundJobOutcome = 'success' | 'skipped' | 'error';

// Builds the attribute set for wabotInboundJobDuration. Reads
// padhaipal.load_test + padhaipal.test_phase from the active context's
// W3C Baggage (set upstream in wabot's message.processor + accept
// controller; flows in via the OtelCarrier on the BullMQ job). load_test
// defaults to 'false' so the label is always present and Prometheus
// queries can use exact-match filters. test_phase is only attached when
// the upstream accept controller saw the x-test-phase header.
export function buildJobAttributes(
  outcome: WabotInboundJobOutcome,
): Record<string, string> {
  const baggage = propagation.getBaggage(context.active());
  const loadTest = baggage?.getEntry(BAGGAGE_LOAD_TEST)?.value ?? 'false';
  const testPhase = baggage?.getEntry(BAGGAGE_TEST_PHASE)?.value;

  const attrs: Record<string, string> = { outcome, load_test: loadTest };
  if (typeof testPhase === 'string' && testPhase.length > 0) {
    attrs.test_phase = testPhase;
  }
  return attrs;
}

// Counts failed attempts to auto-create the drill-word text media row on a
// findMediaByStateTransitionId miss ({word}-sentence-word-drillWord stids).
// `final=true` means the ~20s retry budget was exhausted and the turn failed
// (wabot's timeout fallback reaches the user). A non-zero rate here is an
// early signal of database pressure.
export const drillWordMediaCreateFailure = meter.createCounter(
  'pp.media.drill_word_create_failure_total',
  {
    description:
      'Failed attempts to auto-create a drill-word text media row (final=true when the retry budget was exhausted).',
  },
);

// Duration of one LLM chat-completions call (src/interfaces/llm), including
// in-process retries. Attributes: provider ("openai" | "anthropic" | "google"
// | "mistral" | "sarvam"), outcome ("success" | "error"). Request counts and
// error rates are derived from the histogram count. Boundaries reflect the
// LLM_TIME_CAP default of 45 s plus retry headroom.
export const llmRequestDuration = meter.createHistogram(
  'pp.llm.request_duration_ms',
  {
    description:
      'Milliseconds per LLM chat-completions call, retries included.',
    unit: 'ms',
    advice: {
      explicitBucketBoundaries: [
        250, 500, 1000, 2500, 5000, 10000, 20000, 45000, 90000, 180000,
      ],
    },
  },
);

// Counts failed writes to the outbound_messages audit log (recordSent never
// throws — delivery proceeds, but the audit trail has a hole). A non-zero
// rate means "what did we send this user" queries are incomplete for the
// affected window.
/**
 * Milliseconds per speech-to-text provider call, one record per call.
 * Attributes (low cardinality on purpose — Grafana Cloud series cap):
 *   provider: "bodhan" (Sarvam / Azure / Reverie predate this instrument)
 *   outcome:  "ok" | "timeout" | "network" | "rate_limited" | "rejected"
 *             | "decode" | "http_4xx" | "http_5xx" | "error"
 *             (rejected = clip ≥ 29 s, never sent; decode = Opus → WAV failed)
 * Error rate = sum(outcome!="ok") / sum(all) over the histogram count.
 * Boundaries sit under the 5 s STT_TIME_CAP default with tail headroom.
 */
export const sttRequestDuration = meter.createHistogram(
  'pp.stt.request_duration_ms',
  {
    description: 'Milliseconds per STT provider call (one record per call).',
    unit: 'ms',
    advice: {
      explicitBucketBoundaries: [
        100, 250, 500, 1000, 2000, 3000, 5000, 10000, 20000,
      ],
    },
  },
);

export type SttOutcome =
  | 'ok'
  | 'timeout'
  | 'network'
  | 'rate_limited'
  | 'rejected'
  | 'decode'
  | 'http_4xx'
  | 'http_5xx'
  | 'error';

export const outboundRecordFailure = meter.createCounter(
  'pp.outbound.record_failure_total',
  {
    description:
      'Failed outbound_messages audit-log writes (delivery unaffected; audit trail has a hole).',
  },
);

// ─── Field devices (trigger phrases, 2026-12) ────────────────────────────────
// All four are low-volume and low-cardinality (a handful of phones).

// One per handled trigger phrase. Attributes: kind ("timer" | "level"),
// outcome ("ok" | "error" — error = the handler threw, BullMQ retries).
export const fieldDeviceTrigger = meter.createCounter(
  'pp.field_device.trigger_total',
  {
    description:
      'Field-device trigger phrases handled (timerN / levelN / swap / child / guest), by kind and outcome.',
  },
);

// One per `levelN` data wipe. Attribute: outcome
//   "ok"        — bucket objects and media rows deleted
//   "empty"     — nothing to delete
//   "s3_failed" — a bucket delete failed, so the rows were KEPT (the next
//                 levelN retries); the previous child's data is still stored
//   "error"     — the wipe threw (database)
// A sustained non-zero s3_failed / error rate means recordings are being
// retained past the rotation that should have removed them.
export const fieldDeviceWipe = meter.createCounter(
  'pp.field_device.wipe_total',
  {
    description:
      'Field-device data wipes run by a levelN trigger, by outcome (s3_failed = rows kept for retry).',
  },
);

// Shared-phone recordings handled by the hourly deletion. Attribute: outcome
// (deleted / failed = file still in the bucket, retried next hour).
export const deviceAudioPurge = meter.createCounter(
  'pp.field_device.audio_purge_total',
  {
    description:
      'Voice recordings from shared phones deleted after 24 h, by outcome.',
  },
);

// Inbound messages answered with the mute-active reply instead of a lesson.
export const fieldDeviceMutedReply = meter.createCounter(
  'pp.field_device.muted_reply_total',
  {
    description:
      'Inbound messages from a muted field device (answered with mute-active, not processed).',
  },
);

// Mute-window reads that failed or timed out. The read fails open (treated
// as not muted), so a non-zero rate means mutes are silently not applying.
export const fieldDeviceMuteReadFailure = meter.createCounter(
  'pp.field_device.mute_read_failure_total',
  {
    description:
      'Field-device mute reads that failed or timed out (fail-open: treated as not muted).',
  },
);
