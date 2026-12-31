import { Logger } from '@nestjs/common';
import type { Context, Span } from '@opentelemetry/api';
import { MessageJobDto } from './wabot-inbound.dto';
import type { User } from '../../../users/user.dto';
import { MediaMetaDataService } from '../../../media-meta-data/media-meta-data.service';
import type { MediaMetaData } from '../../../media-meta-data/media-meta-data.dto';
import { WabotOutboundService } from '../outbound/outbound.service';
import {
  COMPREHENSION_FLOW_SCREEN,
  OutboundMediaItem,
} from '../outbound/outbound.dto';
import type { FlowMediaPayload } from '../../../media-meta-data/llm-generate.dto';
import { injectCarrier, injectCarrierFromContext } from '../../../otel/otel';
import { toLogId } from '../../../otel/pii';
import { FindMediaByStateTransitionIdResult } from '../../../media-meta-data/media-meta-data.dto';
import { AUDIO_ONLY_REQUEST_STATE_TRANSITION_ID } from '../../../literacy/literacy-lesson/literacy-lesson.machine';
import { rearmHailMary } from '../../../notifier/hail-mary.processor';
import { OutboundMessageService } from '../../../outbound-messages/outbound-message.service';
import type { OutboundSentItem } from '../../../outbound-messages/outbound-message.dto';

// Same logger context as the processor these helpers were lifted out of, so
// existing log-based alerts and searches keep matching.
const logger = new Logger('WabotInboundProcessor');

// Static copy for the flow message wrapper; the question itself renders
// inside the flow.
const FLOW_MESSAGE_BODY = 'सवाल का जवाब देने के लिए नीचे बटन दबाओ 👇';
const FLOW_MESSAGE_CTA = 'जवाब दें';
// Level 11+ passage-in-flow variant (2026-09): a separately published asset
// with a passage TextBody above the question (WHATSAPP_COMPREHENSION_
// PASSAGE_FLOW_ID); the wrapper copy asks the child to read, then answer.
const FLOW_PASSAGE_MESSAGE_BODY =
  'पाठ पढ़कर सवाल का जवाब देने के लिए नीचे बटन दबाओ 👇';
const FLOW_PASSAGE_MESSAGE_CTA = 'पढ़ो';
const FLOW_OPTION_LETTERS = ['A', 'B', 'C', 'D'] as const;

// The question as shown in the flow: "Q: " + the question, in bold when the
// flow asset renders markdown. Any markdown the raw question happens to carry
// (a stray ** from the LLM, a leading #) is stripped first so it can neither
// break the bold nor render oddly. The passage-in-flow asset has always been
// published with markdown on its question; the read-first (mcq) asset only
// from the comprehension-mcq-v2 publish — until that id is live,
// WHATSAPP_COMPREHENSION_FLOW_MARKDOWN=1 is what turns bold on for it
// (literal asterisks would show otherwise).
export function formatFlowQuestion(raw: string, markdown: boolean): string {
  const plain = raw
    .replace(/[*_~`]+/g, '')
    .replace(/^\s*#+\s*/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^q[:.]\s*/i, '');
  const text = `Q: ${plain}`;
  return markdown ? `**${text}**` : text;
}
// Meta cap on RadioButtonsGroup option descriptions (also enforced at
// creation time in llm-generate.dto.ts and at send time in wabot-sketch).
const FLOW_OPTION_DESCRIPTION_MAX = 300;

// Extracts the tapped option id from an nfm_reply. response_json comes from
// the user's device — parse defensively, accept only a modest-length string
// answer_id, and let processAnswer do the real ownership validation.
export function parseNfmReplyAnswerId(
  interactive?: { type: string; nfm_reply?: { response_json: string } } | null,
): string | null {
  const raw = interactive?.nfm_reply?.response_json;
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 10_000) {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const answerId = parsed?.answer_id;
    if (
      typeof answerId === 'string' &&
      answerId.length > 0 &&
      answerId.length <= 100
    ) {
      return answerId;
    }
  } catch {
    // fall through — unparseable device payload
  }
  return null;
}

export function shuffled<T>(items: readonly T[]): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

// Builds the outbound flow item from a media_type='flow' row: parse the
// stored FlowMediaPayload, shuffle the options (fresh order every send) and
// assign the fixed A-D titles. Config/data problems log an error and skip
// the item — the rest of the bundle still goes out.
export function appendFlowItem(
  items: OutboundMediaItem[],
  entity: { id: string; text?: string | null },
  records?: OutboundSentItem[],
  stateTransitionId?: string,
  // Set for a level 11+ flow-mode lesson: the passage text rendered inside
  // the flow → the passage-variant asset is used instead.
  passageText?: string,
): void {
  const withPassage = passageText !== undefined;
  const flowIdEnv = withPassage
    ? 'WHATSAPP_COMPREHENSION_PASSAGE_FLOW_ID'
    : 'WHATSAPP_COMPREHENSION_FLOW_ID';
  const flowId = process.env[flowIdEnv];
  if (!flowId) {
    logger.error(`${flowIdEnv} is not set — cannot send comprehension flow`);
    return;
  }
  let payload: FlowMediaPayload;
  try {
    payload = JSON.parse(entity.text ?? '') as FlowMediaPayload;
  } catch {
    logger.error(`Flow media ${entity.id} has unparseable payload — skipping`);
    return;
  }
  if (
    typeof payload?.question_text !== 'string' ||
    !Array.isArray(payload.options) ||
    payload.options.length < 2 ||
    payload.options.length > FLOW_OPTION_LETTERS.length
  ) {
    logger.error(`Flow media ${entity.id} has malformed payload — skipping`);
    return;
  }
  const options = shuffled(payload.options).map((option, i) => ({
    id: option.id,
    title: FLOW_OPTION_LETTERS[i],
    description: option.text.slice(0, FLOW_OPTION_DESCRIPTION_MAX),
  }));
  items.push({
    type: 'flow',
    flow: {
      flow_id: flowId,
      body: withPassage ? FLOW_PASSAGE_MESSAGE_BODY : FLOW_MESSAGE_BODY,
      cta: withPassage ? FLOW_PASSAGE_MESSAGE_CTA : FLOW_MESSAGE_CTA,
      screen: COMPREHENSION_FLOW_SCREEN,
      data: {
        ...(withPassage && { passage_text: passageText }),
        question_text: formatFlowQuestion(
          payload.question_text,
          withPassage ||
            process.env.WHATSAPP_COMPREHENSION_FLOW_MARKDOWN === '1',
        ),
        options,
      },
    },
  });
  if (records) {
    records.push({
      media_metadata_id: entity.id,
      state_transition_id: stateTransitionId ?? null,
    });
  }
}

export function appendMediaItems(
  items: OutboundMediaItem[],
  media: FindMediaByStateTransitionIdResult,
  records?: OutboundSentItem[],
  stateTransitionId?: string,
  flowPassageText?: string,
): void {
  for (const type of ['video', 'audio', 'image', 'sticker', 'text'] as const) {
    const entity = media[type];
    if (!entity) continue;
    if (type === 'text') {
      items.push({ type: 'text', body: entity.text! });
    } else {
      const mime_type = (entity.media_details as { mime_type?: string } | null)
        ?.mime_type;
      items.push({
        type,
        url: entity.wa_media_url!,
        mime_type,
        media_metadata_id: entity.id,
        ...(stateTransitionId
          ? { state_transition_id: stateTransitionId }
          : {}),
      });
    }
    if (records) {
      records.push({
        media_metadata_id: entity.id,
        state_transition_id: stateTransitionId ?? null,
      });
    }
  }
  // Flows go LAST so the question lands after any praise/prompt media (order
  // within one bundle is best-effort on WhatsApp's side regardless).
  if (media.flow) {
    appendFlowItem(
      items,
      media.flow,
      records,
      stateTransitionId,
      flowPassageText,
    );
  }
}

export async function sendFallbackAndHandle(
  wabotOutbound: WabotOutboundService,
  payload: MessageJobDto,
  ctx: Context,
): Promise<void> {
  try {
    const fallbackUrl = process.env.FALL_BACK_MESSAGE_PUBLIC_URL!;
    await wabotOutbound.sendMessage({
      user_external_id: payload.message.from,
      wamid: payload.message.id,
      media: [{ type: 'video', url: fallbackUrl }],
      otel_carrier: injectCarrierFromContext(ctx),
    });
  } catch (err) {
    logger.warn(`Failed to send fallback message: ${(err as Error).message}`);
  }
}

export function handleSendResult(
  result: { status: number; body: any },
  label: string,
): void {
  if (result.status >= 400 && result.status < 500) {
    logger.error(`${label} sendMessage 4XX: ${result.status}`);
  } else if (result.status >= 500) {
    logger.warn(`${label} sendMessage 5XX: ${result.status}`);
  }
}

// Sends the "please send a voice note" video to a user whose message was not
// audio. The prompt media must be seeded for AUDIO_ONLY_REQUEST_STATE_TRANSITION_ID:
// a missing row is a config/data bug, so it fails loud (the user still gets
// wabot's timeout fallback). Send failures are logged and swallowed.
export async function sendAudioOnlyRedirect(
  mediaMetaDataService: MediaMetaDataService,
  wabotOutbound: WabotOutboundService,
  options: { user: User; payload: MessageJobDto; ctx: Context },
): Promise<void> {
  const { user, payload, ctx } = options;
  const audioOnlyMedia =
    await mediaMetaDataService.findMediaByStateTransitionId(
      AUDIO_ONLY_REQUEST_STATE_TRANSITION_ID,
    );
  if (!audioOnlyMedia.video) {
    logger.error(
      `Missing media for ${AUDIO_ONLY_REQUEST_STATE_TRANSITION_ID} — cannot send audio-only prompt`,
    );
    throw new Error(
      `audio-only redirect media missing for ${AUDIO_ONLY_REQUEST_STATE_TRANSITION_ID}`,
    );
  }
  try {
    const result = await wabotOutbound.sendMessage({
      user_external_id: user.external_id,
      wamid: payload.message.id,
      media: [
        {
          type: 'video',
          url: audioOnlyMedia.video.wa_media_url!,
        },
      ],
      otel_carrier: injectCarrierFromContext(ctx),
    });
    handleSendResult(result, 'audio-only');
  } catch (err) {
    logger.warn(`Failed to send audio-only message: ${(err as Error).message}`);
  }
}

// Replies with the media seeded for `stateTransitionId`, or — while nothing
// is seeded — with `fallbackText`. Something is ALWAYS sent: silence would
// let wabot's 20 s timeout fallback reach the user. Used by the field-device
// trigger replies (timer-set, mute-active), which have no user-message row,
// so the audit rows carry user_message_id null. Send failures are logged and
// swallowed, like the audio-only redirect.
export async function sendStidOrFallbackText(
  mediaMetaDataService: MediaMetaDataService,
  wabotOutbound: WabotOutboundService,
  outboundMessages: OutboundMessageService,
  options: {
    user: User;
    payload: MessageJobDto;
    ctx: Context;
    stateTransitionId: string;
    fallbackText: string;
  },
): Promise<void> {
  const { user, payload, ctx, stateTransitionId, fallbackText } = options;
  const media =
    await mediaMetaDataService.findMediaByStateTransitionId(stateTransitionId);
  const items: OutboundMediaItem[] = [];
  const records: OutboundSentItem[] = [];
  appendMediaItems(items, media, records, stateTransitionId);
  if (items.length === 0) {
    items.push({ type: 'text', body: fallbackText });
  }
  try {
    const result = await wabotOutbound.sendMessage({
      user_external_id: user.external_id,
      wamid: payload.message.id,
      media: items,
      otel_carrier: injectCarrierFromContext(ctx),
    });
    handleSendResult(result, stateTransitionId);
    if (result.status >= 200 && result.status < 300 && records.length > 0) {
      await outboundMessages.recordSent({
        user_id: user.id,
        user_message_id: null,
        trigger: 'field-device-trigger',
        items: records,
      });
    }
  } catch (err) {
    logger.warn(
      `Failed to send ${stateTransitionId} reply: ${(err as Error).message}`,
    );
  }
}

// Re-arms the user's hail-mary timer against their latest inbound message
// (a voice note or a comprehension flow tap — the hail-mary job treats any
// whatsapp media row as "the latest message"). Best effort: a failure is
// logged and never fails the turn.
export async function rearmHailMaryBestEffort(options: {
  user: User;
  userMessageId: string;
  span: Span;
}): Promise<void> {
  const { user, userMessageId, span } = options;
  // A nudge belongs on the child's own phone, not on a shared one.
  if (user.via_device_user_id) return;
  try {
    await rearmHailMary({
      user_id: user.id,
      user_external_id: user.external_id,
      user_message_id: userMessageId,
      otel_carrier: injectCarrier(span),
    });
  } catch (err) {
    logger.warn(
      `rearmHailMary failed for user ${toLogId(user.external_id)}: ${(err as Error).message}`,
    );
  }
}

// Persists an inbound voice note (idempotent by wa_media_url, so retries
// reuse the same entity), re-arms the hail-mary timer (best effort) and
// returns the STT transcripts. Throws when no transcript exists — the job
// cannot proceed without one.
export async function persistAndTranscribeAudio(
  mediaMetaDataService: MediaMetaDataService,
  options: { payload: MessageJobDto; user: User; span: Span },
): Promise<{ audioEntity: MediaMetaData; transcripts: MediaMetaData[] }> {
  const { payload, user, span } = options;
  const audioEntity = await mediaMetaDataService.createWhatsappAudioMedia({
    wa_media_url: payload.message.audio!.url,
    user,
    otel_carrier: injectCarrier(span),
  });

  await rearmHailMaryBestEffort({ user, userMessageId: audioEntity.id, span });

  const transcripts = await mediaMetaDataService.findTranscripts({
    media_metadata: audioEntity,
  });

  if (transcripts.length === 0) {
    logger.error(`No transcripts found for audio ${audioEntity.id}`);
    throw new Error('No transcripts');
  }

  return { audioEntity, transcripts };
}
