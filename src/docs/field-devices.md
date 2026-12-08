# Field devices and trigger phrases

A **field device** is a phone a field worker carries into a school and
rotates among children (5–10 minutes each). It is an ordinary `users` row
with `role = 'field_device'`.

## The account

| | |
|---|---|
| Created | dashboard `/onboarding` → account type "Field device" (POST `/users/staff-create` with `role: "field_device"`); only the WhatsApp number is required |
| School / referrer | none — its usage counts toward no school |
| Onboarding | skipped (`UserService.isOnboarded` is true for every non-student role); no consent, name or birth year is collected |
| Metrics | excluded from traction, leaderboards, test results and teacher counts — those queries select `role = 'student'` / `'education_official'` |
| Still applies | ASER retests at 2 h / 5 h / … of use, the evening notifier, the morning update, hail-mary |
| Role changes | `PATCH /users/:id` may change an account into or out of `field_device`. Nothing else on the row changes — and the first `levelN` afterwards permanently deletes everything that account ever sent the bot |

## Trigger phrases

Only a `field_device` or `education_official` (any staff: teacher, BEO,
DEO…) account (`TRIGGER_ROLES`, since 2026-12-08), only a WhatsApp **text**,
only an **exact**
match (lowercase, no spaces, nothing else). `Level5`, `level 5` and a spoken
"level five" are not triggers. Anything else is handled as any text is: the
audio-only redirect.

Code: `src/interfaces/wabot/inbound/trigger-phrases.ts` (parsing, constants),
`inbound.processor.ts` steps 4a / 4b (handling).

### `timer5` `timer10` `timer15` `timer20` `timer30`

The bot goes quiet **N minutes from now, for 30 minutes**. One key on the
BullMQ Redis, `pp:mute:<user_id>` = `{from, until}` with a TTL of N + 30
minutes (`src/interfaces/redis/mute.ts`). Sending a timer again overwrites it.

There is no worker. Each inbound message from a field device reads the key
and is muted iff `from <= now < until`. The read **fails open**: no key, an
expired key, a malformed key, a Redis error or a read slower than 200 ms all
mean "not muted".

While muted, every message (voice, text, flow tap) is answered with the
`mute-active` media and is not stored, transcribed or graded. The notifier,
morning update and hail-mary are unaffected.

### `level2` … `level12`

Hands the phone to the next child:

1. read every `s3_key` under the device's inbound rows
2. delete those objects from the bucket
3. delete the device's inbound `media_metadata` rows (`source = 'whatsapp'`);
   the FK cascade removes transcripts, lesson states and their snapshots,
   graded scores, onboarding rows and the outbound audit rows tied to them.
   Seed scores have no message link, survive, and are now each letter's
   latest score — letter weighting is back to its starting state
4. store the trigger text (the new lesson row's anchor) and start a fresh
   lesson at exactly level N (`processAnswer({ forced_level })`: no ASER
   item, no one-step clamp; `MAX_LESSON_LEVEL_CAP` still applies)
5. delete the mute key, send the lesson prompt

If step 2 fails, step 3 is skipped (the keys would be lost), an error is
logged, and steps 4–5 still run. The next `levelN` retries the whole wipe.

Not removed: the `users` row, the chat history on the phone itself, audio
already sent to the STT providers, anything the weekly staging mirror copied
before the wipe, and the last child's data each day until the next `levelN`.

## Reply media

| stid | sent | until seeded |
|---|---|---|
| `timer-set` | after a `timerN` | "Timer set: the bot goes quiet in N min, for 30 min." |
| `mute-active` | to every message while muted | "समय पूरा हुआ। Time is up." |

Attach media on the dashboard's media-metadata page; no deploy needed. The
text fallback exists because sending nothing would let wabot's 20 s timeout
fallback reach the child.

## Observability

Dashboard JSON (import by hand): `src/docs/grafana/pp-field-device-dashboard.json`.

| Signal | Meaning |
|---|---|
| `pp_field_device_trigger_total{kind, outcome}` | triggers handled; `outcome="error"` = handler threw, BullMQ retries |
| `pp_field_device_wipe_total{outcome}` | `ok` / `empty` / `s3_failed` (rows kept) / `error`. **Alert on `s3_failed` or `error`: a child's data outlived the rotation** |
| `pp_field_device_muted_reply_total` | messages answered with `mute-active` |
| `pp_field_device_mute_read_failure_total` | mute reads that failed open — mutes are silently not applying |
| span `wabot-inbound-processor` | `pp.path` = `trigger-timer` / `trigger-level` / `muted`; `pp.trigger.kind`, `.minutes`, `.level`; `pp.mute.state`, `pp.mute.cleared`; `pp.wipe.outcome`, `.rows_deleted`, `.s3_objects`, `.s3_failed` |
| span `literacy.processAnswer` | `pp.lesson.path = forced-level`, `pp.lesson.forced_level` |
| logs | `field-device trigger timerN: … mute <from> → <until>`, `field-device wipe: … outcome=… rows_deleted=…`, `field-device trigger levelN: …`, `field-device muted: …`, `field-device wipe FAILED …` |
| `outbound_messages.trigger` | `field-device-trigger` on everything these paths send |

Phone numbers appear in logs only as `toLogId` hashes.

## Staff accounts (2026-12-08)

`education_official` accounts get the same triggers and mute, so staff can
demo on their own phones. A `levelN` from a staff number wipes that number's
own inbound history (recordings, transcripts, lesson progress, scores); the
users row, dashboard link, share link, geo entity and referred students are
untouched. Span attribute `pp.trigger.role` tells the two apart.
