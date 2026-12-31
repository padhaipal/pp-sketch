// pp-sketch/src/interfaces/wabot/inbound/inbound.processor.prompt.md
Processes jobs from the `wabot-inbound` BullMQ queue. Job payload: src/interfaces/wabot/inbound/wabot-inbound.dto.ts (MessageJobDto).

0.) Start a child span AND preserve the incoming baggage so that every outbound HTTP call back to wabot in this processor carries it onwards: `const { span, ctx } = startChildSpanWithContext('wabot-inbound-processor', payload.otel.carrier)`. See src/otel/otel.prompt.md for helpers. Whenever this processor calls `src/interfaces/wabot/outbound/outbound.service.ts/sendMessage()`, pass `otel_carrier: injectCarrierFromContext(ctx)` (NOT `injectCarrier(span)`) so wabot's outbound pipeline can read `wabot.msg.ts_ms` baggage and record true user-perceived delivery latency. Purely internal fan-out (e.g. `mediaMetaDataService.createWhatsappAudioMedia(...)`, elevenlabs/heygen preload jobs) may keep using `injectCarrier(span)` since those paths never call back to wabot.

1.) If payload.message.type is "system" (Note that system messages are only used to communicate changes to the user's phone number and nothing else. It is important not to miss these because if we do the user with the new phone number will look like a new user. payload.message.from is the user's OLD phone number. payload.message.system.wa_id is the user's NEW phone number).
* Call users/user.service.ts/update() with external_id = payload.message.from (identifies the existing user by their old number) and new_external_id = payload.message.system.wa_id (sets their new number).
* If the user can't be found in the database then log a ERROR, end the span, fail the job.
* Else, then I have successfully updated the user entity in the database. Log INFO. End span. Complete the job.

2.) If payload.consecutive is truthy then ignore this message from the user since we only respond to the first message that the user sends us. Log an INFO, end the span and mark the job as successful.

3.) Attempt user.service.ts/find() with payload.message.from as the externalID.
* If user doesn't exist in the database and payload.message.type is "text":
	* Search payload.message.text.body for valid phone numbers using `libphonenumber-js` with `parsePhoneNumberFromString(candidate, 'IN')` (default country India). Try each whitespace-delimited token or match digit sequences of 7+ characters.
		* If there are any valid phone numbers that are different from payload.message.from then pick the first one. This is the referrer's phone number.
* If the user doesn't exist in the database:
  * user.service.ts/create() with payload.message.from as the externalID and the referrer's externalID as the phone number found in payload.message.text.body (if it exists). 
	  * If the referrer couldn't be identified in the database then log an INFO and move on. Don't let that block you.
	* If the new user failed to create then log ERROR and call src/interfaces/wabot/outbound/outbound.service.ts/sendMessage() with .env/FALL_BACK_MESSAGE_PUBLIC_URL.
	  * See sendMessage() notes below for how to handle the http response.
  * If a new user was created:
    * Save the user's inbound message:
      * If payload.message.type is "text": call mediaMetaDataService.createTextMedia({ text: payload.message.text.body, user }). Store returned entity's id as userMessageId.
      * If payload.message.type is "audio": call mediaMetaDataService.createWhatsappAudioMedia({ wa_media_url: payload.message.audio.url, user, otel_carrier }). Store returned entity's id as userMessageId. (STT work runs but transcripts are not used here.)
      * If any other type: log ERROR, skip saving (userMessageId stays undefined).
      * If saving throws: log WARN, continue without userMessageId.
    * Build an OutboundMediaItem[] array for the welcome bundle:
      * Fetch welcome media via findMediaByStateTransitionId(WELCOME_MESSAGE_STATE_TRANSITION_ID), append items. If fetch fails, log WARN, continue.
      * If userMessageId is defined: call `onboardingService.handleTurn({ user, user_message_id: userMessageId })` (src/onboarding/onboarding.service.prompt.md — first turn: inserts the askGuardian row, returns `['onboarding-ask-guardian']`, no classification). For each returned stid, fetch media via findMediaByStateTransitionId() (WARN if empty — the prompt must be seeded) and append items; append each returned `texts` entry as a text item. If handleTurn or a media fetch throws, log WARN and continue with the welcome only — the gate in step 4a starts onboarding on the user's next message.
      * If userMessageId is undefined (unsupported type): log WARN, welcome only.
      * NO first lesson and NO referral link here any more: both are sent when onboarding completes (handleTurn, done state).
    * If the outbound array is non-empty: send via sendMessage() (audit trigger `new-user-onboarding`). See sendMessage() notes below for how to handle the http response.
    * End span, return.
* Else: I now have the existing user's information and continue to the next step. 

4.) Check payload.message.timestamp (Unix epoch — may be seconds or milliseconds. If the value has 10 or fewer digits, treat it as seconds and convert to milliseconds by multiplying by 1000, i.e. assume the event happened at the first millisecond of that second).
* If it is more than 20 seconds old then log a WARN, end the span, complete the job. Note that wabot will handle sending the "please try again" message to the user. Interactive (flow tap) messages are exempt.

4a.) Parent onboarding gate — `if (!userService.isOnboarded(user))` (user.service.prompt.md: staff role, pre-ONBOARDING_CUTOFF, or birth_year + recording permission recorded ⇒ onboarded). Un-onboarded users only ever talk to the onboarding machine; `path = 'onboarding'`.
* Not audio (text, interactive, anything): `sendAudioOnlyRedirect(...)` as in step 5, end span, complete the job.
* Audio: `persistAndTranscribeAudio(...)` as in step 6 → `userMessageId`. If `job.attemptsMade > 0`: `onboardingService.rollback(userMessageId)` first (the previous attempt may have written this message's row). Then `({ stateTransitionIds, texts } = await onboardingService.handleTurn({ user, transcripts, user_message_id: userMessageId }))`; `trigger = 'onboarding'`. No lesson processing, no cleanupPartialState, no active-minute milestones. Fall through to step 9.
* Runtime text lives in `texts: string[]` (hoisted with userMessageId/stateTransitionIds/sentenceText above the gate); the lesson paths push `sentenceText` into it so step 9 has one path.

5.) If payload.message.type is not "audio" then: `sendAudioOnlyRedirect(mediaMetaDataService, wabotOutbound, { user, payload, ctx })` (src/interfaces/wabot/inbound/inbound.utils.prompt.md) — looks up AUDIO_ONLY_REQUEST_STATE_TRANSITION_ID and sends the video; a missing media row throws (fails the job so it alerts), send failures are logged and swallowed. Then end the span, complete the job.

6.) (Note that now we should have the user entity data from the database and have screened out/handled all first time users and non-audio messages and so only have normal user interaction audio messages left.) Call `persistAndTranscribeAudio(mediaMetaDataService, { payload, user, span })` (inbound.utils.prompt.md). It:
  * calls src/media-meta-data/media-meta-data.service.ts/createWhatsappAudioMedia() with wa_media_url: payload.message.audio.url and user: the User entity from step 3 (trusted path, no extra DB hit). This returns a mediaMetaData entity for the user's audio message which will contain a link to where that audio is stored in the S3 bucket. There will also be several mediaMetaData text entities associated with that mediaMetaData entity which will contain the transcripts of the audio message.
  * re-arms the hail-mary timer for the user (best effort — a failure is WARN-logged and ignored).
  * runs step 7 (below) and returns `{ audioEntity, transcripts }`.
* Store `audioEntity.id` as `userMessageId` — this will be passed to downstream services as the FK linking all writes back to this interaction.

6.5.) If `job.attemptsMade > 0` then this is a BullMQ retry and a prior attempt may have partially written lesson state and/or score rows for this `userMessageId` before failing downstream (e.g. in sendMessage()). Call `literacyLessonService.cleanupPartialState(userMessageId)` to delete any such rows so the rest of the job runs against a clean slate. Runs exactly once per job, after `persistAndTranscribeAudio` returns and before any `processAnswer` call, so the step-8 `isComplete` double-call is unaffected (the second call wouldn't re-enter the cleanup gate anyway). `createWhatsappAudioMedia()` is already idempotent by `wa_media_url`, so retries reuse the same `userMessageId`.

7.) (Inside `persistAndTranscribeAudio`.) Call src/media-meta-data/media-meta-data.service.ts/findTranscripts() with:
  * media_metadata: the audio mediaMetaData entity from step 6 (trusted path — uses .id directly)
* If no transcripts are returned then log ERROR, end the span, fail the job.
* Else: continue

8.) Call src/literacy/literacy-lesson/literacy-lesson.service.ts/processAnswer() with:
  * user: the User entity from step 3 (trusted path, no extra DB hit)
  * transcripts: the transcript mediaMetaData entities obtained in step 7
  * user_message_id: the `userMessageId` from step 6
* processAnswer() internally handles: finding or creating the lesson state, rehydrating or starting a fresh machine, running the ANSWER event, and persisting the new snapshot. It returns `{ stateTransitionIds, isComplete }`. Spread `stateTransitionIds` into a local array.
* If processAnswer() throws then log ERROR, end the span and fail the job.
* If processAnswer() returns isComplete === true then call processAnswer() again with just user and user_message_id (omit transcripts — this starts a fresh lesson without sending an ANSWER event). Spread the second result's `stateTransitionIds` into the same local array. 

9.) For each stateTransitionId in the array, call src/media-meta-data/media-meta-data.service.ts/findMediaByStateTransitionId().
  * Each call returns a `FindMediaByStateTransitionIdResult` with one randomly selected entity per media type (audio, video, text, image, sticker, flow), or undefined for types with no matching media.
  * Build an ordered `OutboundMediaItem[]` array from the results with `appendMediaItems(items, media, records, stid)` (inbound.utils.prompt.md): per stateTransitionId, items in the order video, audio, image, sticker, text, then the comprehension flow last (skipping any type that is undefined). If there are two stateTransitionIds, the first stateTransitionId's items come before the second's. `records` collects the entity-backed items for the outbound_messages audit row in step 10.
  * Flows are moved to the END of the whole bundle after every stid's media and the runtime texts (2026-09: reading-speed video, then the comprehension flow); appendMediaItems only orders within one stid.
  * On the onboarding path an empty lookup logs a WARN (`No media seeded for <stid>`) — onboarding prompts are fixed stids that must be seeded; lesson-path stids (reading-speed, milestones) may legitimately be empty.
  * Then append each entry of `texts` (sentence prompt, referral link, lesson-one passage) as `{ type: 'text', body }` AFTER all stid media.

10.) Send the outbound message(s) to the student via src/interfaces/wabot/outbound/outbound.service.ts/sendMessage() with:
  * user_external_id: the User entity's external_id from step 3
  * wamid: payload.message.id
  * consecutive: payload.consecutive
  * media: the OutboundMediaItem[] array built in step 9
  * otel_carrier: injectCarrierFromContext(ctx)
Note that sendMessage() returns { status, body } where body has a `delivered` flag.
  * If 2XX and `delivered: true` then log INFO, end the span and mark the job as successful.
  * The audit row (`outboundMessages.recordSent`) uses `trigger` — `'inbound-reply'` for the lesson paths, `'onboarding'` for the onboarding path — and is written BEFORE the delivered check so a rolled-back send can still flip it.
  * If 2XX and `delivered: false` then the inflight window expired and wabot already sent the fallback message. Roll back all writes associated with this interaction:
    * Call `mediaMetaDataService.markRolledBack(userMessageId)` — sets `rolled_back = true` on the audio mediaMetaData entity, deleting any fk rows in the database that are associated with that userMessageId and preventing any late/out-of-order writes from referencing it.
    * On the onboarding path also `onboardingService.rollback(userMessageId)` — deletes this turn's onboarding row (and, for a done turn, resets the user's columns and lesson-one rows).
    * Log INFO, end the span and mark the job as successful.
  * If 4XX then log ERROR, end the span and fail the job.
  * If 5XX then log ERROR, end the span and fail the job.

Note
* How to handle sendMessage() responses unless otherwise specified.  
  * If 2XX. Then log INFO, end the span and complete the job. 
  * If 4XX. Then log ERROR, end the span and fail the job. 
  * If 5XX. Then log WARN, end the span and fail the job. 

## 2026-09: level 11+ passage-in-flow

`ProcessAnswerResult.flowPassageText` (result1, overridden by result2 when a
fresh lesson is chained) is threaded through `appendMediaItems` →
`appendFlowItem(…, passageText)`. When set, the flow item uses
`WHATSAPP_COMPREHENSION_PASSAGE_FLOW_ID` (a separately published asset with a
passage TextBody above the question — wabot-sketch scripts/publish-flow.mjs
FLOW_VARIANT=passage), the wrapper copy "पाठ पढ़कर सवाल का जवाब देने के लिए
नीचे बटन दबाओ 👇" / CTA "पढ़ो", and `data.passage_text`. Missing env → error
log, flow skipped (same as the read-first flow). At most one flow per turn, so
one value covers the bundle. Milestones, stale restart and the audio-only
redirect are unaffected; no reading-speed stid is emitted in flow mode
(there is no read).

## 2026-09: a flow tap is a full turn (hail-mary, usage milestones)

Step 4b (comprehension flow submission) now also:

- rolls back the tap's anchor row when `processAnswer` returns
  `ignored: true` (`markRolledBack`, best effort — a failure is WARN-logged
  and the job still ends `skipped`): a tap that did nothing must not count
  as an activity event (users/active-time.ts reads `rolled_back = false`)
  nor as the user's latest message. No hail-mary re-arm, no milestones.
- re-arms the hail-mary timer against the tap row
  (`rearmHailMaryBestEffort`, inbound.utils) — a tap-only (level 11+)
  student otherwise never re-arms it.
- prepends the usage milestones the tap crossed
  (`usageMilestoneStids(userActivityService, user.id)` — the same helper
  the audio path uses; one `getTodayActiveTime` call). A tap is an activity
  event: it closes the time spent reading the passage and question (up to
  298 s), so it can cross the daily-minutes, day-streak and total-hours
  thresholds. At most one threshold of each kind per turn still holds
  (a turn adds < 298 s; thresholds are ≥ 5 min apart).

Reading-speed stays voice-only (a tap has no recording).


## 2026-12: field-device trigger phrases, mute, and branch order

Full description: `src/docs/field-devices.md`. After the staleness guard the
order is now:

- 4a. trigger parse — `user.role === 'field_device'` AND type `text` AND
  `parseTriggerPhrase(body)` (trigger-phrases.ts, exact match).
  - `timerN` → `setMute({userId, delayMinutes: N, durationMinutes: 30})`,
    reply `sendStidOrFallbackText('timer-set', …)`, path `trigger-timer`,
    return. A failed `setMute` fails the job (no "timer set" reply).
- 4b. mute check — field devices only, never for a trigger:
  `getMuteState(user.id) === 'muted'` → reply `mute-active`, path `muted`,
  return. The message is not stored / transcribed / graded.
  - `levelN` → `mediaMetaDataService.deleteUserInboundMedia(user.id)` (a
    failed or throwing wipe is counted + logged and does NOT stop the turn)
    → `createTextMedia` (after the wipe) → `processAnswer({forced_level})` →
    `clearMute` → hail-mary re-arm → falls through to step 9 with trigger
    `field-device-trigger`. No usage milestones.
- 4c. interactive (flow tap) — now BEFORE the onboarding gate: an
  un-onboarded user's tap goes to `processAnswer`, which ignores it.
- 5. non-audio → audio-only redirect, onboarded or not (path
  `non-audio-redirect` for both).
- 5a. onboarding gate — un-onboarded voice notes only.
- 6+. audio lesson turn, unchanged.

Counters: `fieldDeviceTrigger{kind,outcome}`, `fieldDeviceWipe{outcome}`,
`fieldDeviceMutedReply`. Span attributes: `pp.trigger.*`, `pp.mute.*`,
`pp.wipe.*`.

### 2026-12-08: staff accounts

The trigger parse (4a) and mute check (4b) gate on
`canUseTriggers(user.role)` (trigger-phrases.ts `TRIGGER_ROLES` =
`field_device`, `education_official`), not `field_device` alone. Span
attribute `pp.trigger.role`.

## Shared phones (2026-12)

Child commands (`Child Insha 6`, `Swap`, `New child`, a tapped list row) and who a message on a shared phone belongs to: steps 2, 3a, 4c, 4d and 8a. `device` stays the phone's account; `user` becomes the reader. See src/docs/field-devices.md.
