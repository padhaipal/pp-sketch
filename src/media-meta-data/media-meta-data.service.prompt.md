// pp-sketch/src/media-meta-data/media-meta-data.service.prompt.md
See src/docs/database.md for redis/database details and fallback patterns.
Inject CacheService from src/interfaces/redis/cache.ts. See cache.dto for key builders and TTLs.

## DB access pattern
Uses TypeORM Repository API (`@InjectRepository(MediaMetaDataEntity)`) for all simple CRUD (findOneBy, find, save, update).
Uses raw SQL via `DataSource.query()` only for:
- `findMediaByStateTransitionId`: uses `ANY($1::text[])` for multi-key lookup
- `markRolledBack`: PL/pgSQL block with dynamic FK discovery
Do NOT use `DataSource.query()` for simple reads/writes — use the Repository.

Enum enforcement: MediaStatus, MediaType, and MediaSource are stored as plain text in pg (no custom pg enum types).
All writes and updates MUST call the assertion helpers (assertValidMediaStatus, assertValidMediaType, assertValidMediaSource) from media-meta-data.dto before touching the database, so that adding or removing enum values is a code-only change.

createWhatsappAudioMedia(options: CreateWhatsappAudioMediaOptions): Promise<MediaMetaData>
1.) Validate options at runtime with validateCreateWhatsappAudioMediaOptions(). If it fails, log WARN and let the BadRequestException propagate.
2.) Resolve the user (exactly one identifier was provided):
  * If options.user is provided, use its .id as user_id directly (trusted, no DB hit).
  * If options.user_external_id is provided, call user.service.ts/find() to resolve user_id. If not found, log ERROR and throw.
3.) Check if a mediaMetaData row with this wa_media_url already exists in the database.
  * If it exists and its status is 'failed', reuse that row: update its status to 'created' and continue to step 4.
  * If it exists and its status is anything other than 'failed', log WARN and return the existing entity (no-op).
  * If it does not exist, create a new mediaMetaData database row with wa_media_url = options.wa_media_url, status = 'created', rolled_back = false.
4.)
* Hit pp-sketch/src/interfaces/wabot/outbound/outbound.service.ts/downloadMedia() with options.wa_media_url and get it to start streaming the audio file to this worker.
* Direct this byte flow to the following sinks. STT_TIME_CAP is a .env variable. 
  * src/media-bucket/outbound/outbound.service.ts/stream()
  * interfaces/stt/sarvam/sarvam.service.ts/run(), interfaces/stt/azure/azure.service.ts/run(), interfaces/stt/reverie/reverie.service.ts/run(), interfaces/stt/bodhan/bodhan.service.ts/run(), etc (as turned on and off by feature flags, see docs). Each run() receives the audio mediaMetaData entity and sets input_media_id on the text entity it creates.
* All of these streams will be processed in parallel asynchronously.
  * If the byte flow to the S3 bucket fails then stop all streaming immediately, make a db hit to mark this mediaMetaData entity as 'failed', log a WARN and stop this worker and mark it such that BullMQ retries it. 
  * If the byte flow to the S3 bucket succeeds but all of the speech to text ais either time out or fail then make a db hit to mark this mediaMetaData entity as 'failed', log a WARN and stop this worker and mark it such that BullMQ retries it.
  * Else: Wait until all streams are finished, error or timeout. 
    * src/media-bucket/outbound/outbound.service.ts/stream() should return the S3 bucket location for this media resource.
    * Each interfaces/stt/*/*.service.ts/run() will return either a mediaMetaData entity or its id.
5.) Update the audio mediaMetaData row (single row update):
* update s3_key
* update the mediaDetails field
* Update status to 'ready'
6.) Return the newly created mediaMetadata entity.

## createTextMedia(options: CreateTextMediaOptions): Promise<MediaMetaData>

Creates a text media_metadata row. Used by: inbound processor (WhatsApp text messages) and STT services (transcripts). No S3 upload — the row is immediately 'ready'.

1.) Validate options at runtime with validateCreateTextMediaOptions(). If it fails, log WARN and let the BadRequestException propagate.
2.) Resolve the user (exactly one identifier was provided):
  * If options.user is provided, use its .id as user_id directly (trusted, no DB hit).
  * If options.user_external_id is provided, call user.service.ts/find() to resolve user_id. If not found, log ERROR and throw.
3.) Determine source: options.source ?? 'whatsapp'. Assert enums: assertValidMediaType('text'), assertValidMediaSource(source), assertValidMediaStatus('ready').
4.) INSERT a new media_metadata row: id = uuid(), text = options.text, status = 'ready', media_type = 'text', source = resolved source, user_id = resolved user_id, input_media_id = options.input_media_id ?? NULL, media_details = options.media_details ?? NULL, rolled_back = false. All other columns NULL.
5.) Return the created entity.

## createRenderedImageMedia(options: CreateRenderedImageMediaOptions): Promise<MediaMetaData>

Persists a server-rendered image (e.g. the morning-update report card) and
kicks off the WhatsApp pre-load.

1.) Validate options at runtime with validateCreateRenderedImageMediaOptions().
    Buffer must be non-empty; mime_type ∈ {image/png, image/jpeg}; user_id and
    source required. assertValidMediaSource on source.
2.) Compute SHA-256 content_hash of the buffer.
3.) INSERT a media_metadata row: id = uuid(), media_type = 'image',
    source = options.source, status = 'created', user_id = options.user_id,
    state_transition_id = options.state_transition_id ?? NULL,
    media_details = { mime_type, byte_size, ...options.media_details },
    rolled_back = false. wa_media_url stays NULL until WHATSAPP_PRELOAD runs.
4.) Stream the buffer to S3 via media-bucket/outbound/stream(). On failure:
    UPDATE the row to status='failed' and rethrow.
5.) UPDATE the row with the returned s3_key.
6.) Enqueue a WHATSAPP_PRELOAD job with media_metadata_id, s3_key, reload=false,
    otel_carrier. On enqueue failure: UPDATE status='failed' and rethrow.
7.) UPDATE status='queued'. Return the entity.

The WHATSAPP_PRELOAD worker drives status to 'ready' once the WhatsApp upload
returns a wa_media_url. Per-user image renderers (e.g. report card) typically
read the entity back later to check for status='ready' before using
wa_media_url.

## findTranscripts(options: FindTranscriptsOptions): Promise<MediaMetaData[]>

Single DB round-trip. Returns all text transcript entities that are children of the given media entity.

1.) Validate options at runtime with `validateFindTranscriptsOptions()`. If it fails, let the BadRequestException propagate.
2.) Resolve the parent media entity's id:
  * If `options.media_metadata` is provided, use its `.id` directly (trusted, no DB hit).
  * If `options.media_metadata_id` is provided, use it directly (no DB hit — the FK relationship in the query will fail gracefully if the id doesn't exist).
  * If `options.media_metadata_wa_media_url` is provided, resolve via subquery: `(SELECT id FROM media_metadata WHERE wa_media_url = $1)`.
3.) Query: `SELECT * FROM media_metadata WHERE input_media_id = $resolvedId AND media_type = 'text' AND status = 'ready' ORDER BY created_at ASC`.
4.) Returns an empty array if no transcripts exist (caller decides whether that is an error).

## findMediaByStateTransitionId(stateTransitionId: string): Promise<FindMediaByStateTransitionIdResult>

Looks up all ready, deliverable media entities whose `state_transition_id` matches the given `stateTransitionId`, then randomly selects one entity per media type. Falls back per-media-type to a generic key when the specific key has no row of that type. Uses the `(state_transition_id, status)` index.

Generic key derivation: replace the substring before the first `-` with `_`. Example: `शब्द-start-word-initial` → `_-start-word-initial`. If `stateTransitionId` contains no `-`, there is no generic key — skip the fallback entirely.

1.) If `stateTransitionId` is not a valid non-empty string, throw BadRequestException.
2.) Compute `genericKey` (or null if no `-`).
3.) Check cache: call `cacheService.get<FindMediaByStateTransitionIdResult>(CACHE_KEYS.mediaByStateTransitionId(stateTransitionId))`.
  * If cache hit: return immediately (no DB hit). The cached value already encodes any generic fallbacks resolved on a previous call.
4.) Query (single DB round-trip — use `= ANY($1::text[])` so both keys are fetched together; pass `[stateTransitionId]` if `genericKey` is null):
  ```sql
  SELECT * FROM media_metadata
  WHERE state_transition_id = ANY($1::text[])
    AND status = 'ready'
    AND rolled_back = false
    AND (wa_media_url IS NOT NULL OR media_type IN ('text', 'flow'))
    AND COALESCE(media_details->>'sendable', 'true') <> 'false'   -- SENDABLE_SQL
  ```
  `media_details.sendable === false` (2026-09) is a reversible per-row
  opt-out from random selection — e.g. a word's text row when an image
  exists, or a passage explanation's TTS audio row (text is the delivery). Absent
  key or any other value = sendable. Rollback is NOT the tool for this: it
  deletes S3 and cascades to children. Drill-word auto-create honours it too:
  when the `drill-word-auto` row exists but is switched off (or rolled back)
  the turn sends no text rather than re-sending it. Auto-create only runs
  when the lookup returned NO text, image or sticker — a word sticker
  already carries the word, so no text row is created beside it (2026-09).
5.) Partition rows into two groups by `state_transition_id`: specific-rows and generic-rows. Within each group, sub-group by `media_type`.
6.) For each media type (audio, video, text, image, sticker):
  * If specific-rows has one or more entries of that type, randomly select one from specific-rows.
  * Else if generic-rows has one or more entries of that type, randomly select one from generic-rows.
  * Else omit the key.
7.) If the result is non-empty, cache it under the **specific** key only with `cacheService.set(CACHE_KEYS.mediaByStateTransitionId(stateTransitionId), result, CACHE_TTL.MEDIA_BY_STATE_TRANSITION)`. Do not write a separate generic-key cache entry.
8.) Return the `FindMediaByStateTransitionIdResult` object.

## setSendable(mediaId: string, sendable: boolean): Promise<void>

`UPDATE media_metadata SET media_details = COALESCE(media_details,'{}') ||
jsonb_build_object('sendable', $2::boolean) WHERE id = $1 RETURNING
state_transition_id` (shallow merge — sibling keys untouched), NotFound on
zero rows, then `cacheService.del(CACHE_KEYS.mediaByStateTransitionId(stid))`
so the flip is live on the next turn. Exposed as `PATCH /media-meta-data/:id`
`{ sendable }`. Ops flipping rows by hand in SQL must also clear the
`media:stid:<stid>` Redis keys (24h TTL otherwise).

## markRolledBack(mediaId: string): Promise<void>

Rollback is a TRUE SOFT DELETE: `rolled_back = true` is the single
visibility flag, and no row that merely REFERENCES the rolled-back media is
ever hard-deleted. The FK sweep covers PROVENANCE FKs only — the inbound
unit-of-work convention where rows caused by processing a user message all
carry `user_message_id` (scores, literacy_lesson_states) and are removed
with it. Reference FKs that must never be swept:
`literacy_lesson_states.passage_id` (student lesson history),
`media_metadata.input_media_id` (derived children), and
`letters.media_metadata_id` (letter catalog). `outbound_messages` (audit
log) is excluded by table and gets `status = 'rolled_back'` instead.

1.) If `mediaId` is not a valid non-empty string, throw BadRequestException.
2.) Fetch `s3_key` + `state_transition_id` before the DB transaction.
3.) Inside one transaction:
  * `UPDATE media_metadata SET rolled_back = true WHERE id = $1` —
    unconditional so a re-rollback stays a 200; rowCount 0 →
    NotFoundException.
  * Soft-flag the derivation subtree: `WITH RECURSIVE` over
    `input_media_id` from `$1`, `UPDATE … SET rolled_back = true WHERE
    rolled_back = false RETURNING id, state_transition_id`. Returned stids
    join the cache-invalidation set. Descendants' S3 objects are NOT
    deleted here (deleteByStateTransitionId calls markRolledBack per
    subtree row for that; inbound STT transcripts have no S3 object).
  * `UPDATE outbound_messages SET status = 'rolled_back' WHERE
    user_message_id = $1`.
  * Discover FK cleanup statements from `pg_constraint` + `pg_attribute`
    with `format('DELETE FROM %s WHERE %I = $1', …)`, filtered to
    `con.conrelid <> 'outbound_messages'::regclass` AND
    `att.attname = ANY(ROLLBACK_SWEEP_COLUMNS)` (currently just
    `user_message_id`); execute each with `[mediaId]`.
4.) Schema-aware for provenance: a new table whose FK column is named
    `user_message_id` is swept automatically; any other FK to
    `media_metadata.id` is treated as a reference and left alone.
5.) After commit: invalidate the stid cache for the root and every returned
    descendant stid; if `s3_key` exists, delete the S3 object (best-effort,
    WARN on failure).


createHeygenMedia(options: CreateHeygenMediaOptions, otel_carrier: Record<string, string>): Promise<MediaMetaData[]>

1.) Validate options at runtime with validateCreateHeygenMediaOptions(). If it fails, log WARN and let the BadRequestException propagate.

2.) For each item in options.items:
  a.) Assert enum values: assertValidMediaType(item.media_type), assertValidMediaSource('heygen').
  b.) Create a media_metadata database row:
    * id = uuid()
    * state_transition_id = item.state_transition_id
    * wa_media_url = NULL (set later by WHATSAPP_PRELOAD worker)
    * status = 'created'
    * media_type = item.media_type
    * source = 'heygen'
    * user_id = NULL (HeyGen media is not user-scoped)
    * rolled_back = false
    * generation_request_json = the sanitized item payload (no secrets — strip any avatar_id / voice_id that match env defaults, keep the rest)
  c.) Build a BullMQ job payload:
    {
      media_metadata_id: the row's id,
      media_type: item.media_type,
      otel_carrier: otel_carrier,
      heygen_params: {
        script_text: item.script_text,
        avatar_id: item.avatar_id,        // undefined if not overridden
        avatar_style: item.avatar_style,
        voice_id: item.voice_id,           // undefined if not overridden
        speed: item.speed,
        emotion: item.emotion,
        locale: item.locale,
        language: item.language,
        title: item.title,
        dimension: item.dimension,
        background: item.background,
      }
    }
  d.) Collect the row and job payload.

3.) Enqueue all job payloads atomically using queue.addBulk() on the HEYGEN_GENERATE queue.
  * If addBulk() fails: retry with exponential backoff (10s cap).
    * If the cap is reached:
      - Mark ALL created media_metadata rows as status = 'failed' (batch update).
      - Log ERROR.
      - Throw an InternalServerErrorException.

4.) Once addBulk() succeeds: update all created media_metadata rows to status = 'queued' (batch update).

5.) Return the created media_metadata entities (with status = 'queued').


createElevenlabsMedia(options: CreateElevenlabsMediaOptions, otel_carrier: Record<string, string>): Promise<MediaMetaData[]>

Identical pattern to createHeygenMedia, but source = 'elevenlabs', media_type always 'audio', queue = ELEVENLABS_GENERATE.

1.) Validate with validateCreateElevenlabsMediaOptions().

2.) For each item in options.items:
  a.) Assert enums: assertValidMediaType('audio'), assertValidMediaSource('elevenlabs').
  b.) Create media_metadata row:
    * id = uuid(), state_transition_id, wa_media_url = NULL, status = 'created',
      media_type = 'audio', source = 'elevenlabs', user_id = NULL, rolled_back = false,
      generation_request_json = sanitized item payload (no secrets — strip voice_id matching env default)
  c.) Build BullMQ job payload:
    {
      media_metadata_id: row id,
      otel_carrier,
      elevenlabs_params: {
        script_text, voice_id, model_id, language_code, voice_settings
      }
    }

3.) Enqueue all jobs via queue.addBulk() on ELEVENLABS_GENERATE queue.
  * Retry with exponential backoff (10s cap). On cap: mark all rows 'failed', log ERROR, throw.

4.) Update all rows to status = 'queued'.

5.) Return entities (status = 'queued').


uploadStaticMedia(files: Express.Multer.File[], items: UploadStaticMediaItem[], otel_carrier: Record<string, string>): Promise<UploadStaticMediaResult>

Creates admin-supplied static media_metadata rows. Handles two flows:
  * Non-text items (image/video/audio/sticker): upload bytes to S3, INSERT/UPDATE row (status 'created' → 'queued'), enqueue WHATSAPP_PRELOAD.
  * Text items: no S3 upload, no preload — INSERT row directly with status 'ready' and the inline `text` field.
Processes items sequentially in items[] order. Files are matched to non-text items in order: maintain a running `fileCursor` that advances only when the current item is non-text; files[fileCursor] is the file for the current non-text item.
Dedup (non-text only): SHA-256 content hash + state_transition_id prevents re-uploading identical bytes for the same transition.
Dedup (text): state_transition_id + media_type='text' + text content prevents inserting an identical text row twice.

For each item at index i:

  --- Text item branch (items[i].media_type === 'text') ---

  T1.) Assert enums: assertValidMediaType('text'), assertValidMediaSource('dashboard').

  T2.) Dedup check (single DB query):
      ```sql
      SELECT * FROM media_metadata
      WHERE state_transition_id = $state_transition_id
        AND media_type = 'text'
        AND text = $text
      LIMIT 1
      ```
      * If found with status 'ready': collect { index: i, status: 'duplicate_skipped', entity: existingRow }. Continue to next item.
      * If found with status 'failed': reuse this row — UPDATE to status='ready', rolled_back=false. Continue to T4.
      * If not found: continue to T3.

  T3.) INSERT new row: id = uuid(), state_transition_id = items[i].state_transition_id, media_type = 'text', source = 'dashboard', status = 'ready', text = items[i].text, s3_key = NULL, content_hash = NULL, wa_media_url = NULL, user_id = NULL, rolled_back = false, media_details = NULL.
      * If PG write throws: log WARN (index, error). Collect as 'failed'. Continue to next item.

  T4.) Collect { index: i, status: 'created', entity: row (status 'ready') }. Continue to next item. (Do NOT advance fileCursor.)

  --- Non-text item branch (image/video/audio) ---

  Let f = files[fileCursor].

  1.) Compute SHA-256 hex digest of f.buffer → content_hash.

  2.) Infer media_type from f.mimetype using MIME_TO_MEDIA_TYPE. It must equal items[i].media_type — if not, collect 'failed' with mismatch error and continue.
      Assert enums: assertValidMediaType(media_type), assertValidMediaSource('dashboard').

  3.) Dedup check (single DB query):
      ```sql
      SELECT * FROM media_metadata
      WHERE content_hash = $content_hash
        AND state_transition_id = $state_transition_id
      LIMIT 1
      ```
      * If found with status 'created', 'queued', or 'ready': collect { index: i, status: 'duplicate_skipped', entity: existingRow }. Advance fileCursor. Continue to next item.
      * If found with status 'failed': reuse this row — continue to step 4 (re-upload to S3 and re-enqueue). The existing row's id is preserved; s3_key, media_details, and status will be overwritten in step 5.
      * If not found: continue to step 4 (create new row).

  4.) Upload to S3: call media-bucket stream(Readable.from(f.buffer), f.mimetype). Returns s3_key.
      * If stream() throws: log WARN (index, error, items[i].state_transition_id). Collect 'failed'. Advance fileCursor. Continue to next item.

  5.) Create or update media_metadata row:
      * If reusing a failed row from step 3: UPDATE the existing row — set s3_key = returned key, status = 'created', media_details = { mime_type: f.mimetype, byte_size: f.size }, rolled_back = false.
      * If creating new: INSERT with id = uuid(), state_transition_id = items[i].state_transition_id, s3_key = returned key, content_hash = computed hash, wa_media_url = NULL (set later by WHATSAPP_PRELOAD worker), media_type = inferred type, source = 'dashboard', status = 'created', user_id = NULL, rolled_back = false, media_details = { mime_type: f.mimetype, byte_size: f.size }, text = NULL.
      * If PG write throws: log WARN (index, error). Collect as 'failed'. Advance fileCursor. Continue to next item.

  6.) Enqueue WHATSAPP_PRELOAD job:
      { media_metadata_id: row.id, s3_key, reload: false, otel_carrier }.
      * If enqueue throws: log WARN. Update row status to 'failed'. Collect 'failed'. Advance fileCursor. Continue to next item.

  7.) Update media_metadata status to 'queued'.

  8.) Collect { index: i, status: 'created', entity: row (with status 'queued') }. Advance fileCursor.

After all items processed:
  Compute summary: { created: count('created'), duplicate_skipped: count('duplicate_skipped'), failed: count('failed') }.
  Return { results, summary }.

## LLM seeding pipeline (2026-07, reworked 2026-08)

- `createLlmGeneratedMedia(body, otel_carrier)` — synchronous (no queue), one
  passage with exactly ONE question per generation. Gate order, cheap-first:
  validate request (`llm-generate.dto.ts`) → provider `complete()`
  (`src/interfaces/llm/<provider>`) → parse/validate the untrusted completion
  (DTO shape, question_type ∈ R1.1-R3.2) → passage level from word count
  (<10→8, <40→9, <70→10, <110→11, <250→12, else 13; 13 is storage-only) →
  passage-quality gate (`passage-quality.ts`: passage TEXT alone, 5 valid
  strict true/false votes over ≤8 calls, pass = ≥3 true; fail persists the
  family soft-deleted with gate_failure {gate:'quality'} and SKIPS
  judge/solvability; verdict + raw runs recorded as
  passage media_details.quality {version:1,…} on pass and fail;
  unverified → nothing written, retriable) →
  passage-judge gate (`passage-judge.ts`: collects JUDGE_REQUIRED_VALID = 10
  valid GATE_JUDGE_MODEL runs WITH the passage over ≤ JUDGE_MAX_CALLS = 14
  calls; pass = all 10 valid runs correct; budget spent short of 10 valid →
  'unverified') → zero-context solvability (`zero-context-solvability.ts`:
  narrative R1.2/R1.3 questions ONLY (`solvabilityGateApplies`; everything
  else skips the gate and the question row records
  `media_details.solvability = { skipped: true }`); collects
  SOLVABILITY_REQUIRED_VALID = 24 valid runs (= the 4! orderings of a
  4-option question, divisible by the 2/6 orderings of 2-/3-option ones),
  shuffled options, no passage, over ≤ SOLVABILITY_MAX_CALLS = 50 calls;
  reject when correct picks ≥ SOLVABILITY_REJECT_MIN_CORRECT per option
  count {2: 18, 3: 14, 4: 12}; budget spent short of 24 valid →
  'unverified'; scaled down from 144/300/{91,67,54} 2026-08 to fit
  sarvam-105b's 40 req/min Starter-tier limit) → transactional
  insert of passage → question → options →
  explanations (+ one `media_type='flow'` row when `send_as_flow`) →
  Explanation TTS AUDIO rows are written with `media_details.sendable=false`
  (2026-12; was the text row 2026-09→12): the student gets the text only, so
  an ElevenLabs failure never drops the explanation. Audio is still generated
  to keep audio delivery an option (flip both rows' flags via PATCH).
  ElevenLabs TTS enqueue for each EXPLANATION only (`input_media_id` =
  explanation text row, stid `${optionId}-comprehension-complete`);
  passage/question/option rows are text-only (2026-08).
  Gate failures are NOT discarded: the whole family is inserted
  `rolled_back = true` with `media_details.gate_failure` on the question row
  ({gate, reason, judge_picks?, valid_runs, correct, total_calls,
  call_failures, unparseable, model}); no TTS for soft-deleted content.
  'unverified' inserts nothing (retriable). Returns `LlmGenerateResponse`
  with a single `question` outcome ('created' | 'discarded' | 'unverified')
  carrying per-gate observability counters (`judge`/`solvability`:
  { valid_runs, correct?, total_calls, call_failures, unparseable }); TTS
  enqueue failure sets `tts_error` without failing the generation.
- Both gates share `GATE_JUDGE_MODEL = 'sarvam-105b'` and the
  sequential collector `collectValidRuns` (`gate-shared.ts`:
  GATE_BATCH_SIZE = 1 since the 2026-08 rate-limit redesign — calls issue
  one at a time, and the shared llm-client additionally paces consecutive
  sarvam sends 2s apart (~30 rpm, under the 40 req/min Starter cap); the
  loop stops exactly at the valid target, so an all-valid run issues
  exactly the target — judge 10, solvability 24 — and invalid runs trigger
  top-up calls until the budget runs out; verdicts always score exactly the
  target number of valid runs). Every verdict carries { valid_runs, correct?, total_calls,
  call_failures, unparseable } (the split counters partition invalid runs:
  transport failure after client retries vs no parseable letter); the same
  values go on the `llm.passage_judge` / `llm.solvability_filter` spans as
  `pp.gate.valid`, `pp.gate.issued`, `pp.gate.call_failures`,
  `pp.gate.unparseable`. Note the self-agreement caveat comment in
  `gate-shared.ts`.
- Stid scheme: flow rows `${passageId}-sentence-comprehension` (runtime stids
  `…-correct-first|retry` are mapped back in findMediaByStateTransitionId);
  explanation rows `${optionId}-comprehension-complete`. UUID prefixes mean
  the `_` generic key does NOT apply to these.
- `listComprehensionStids({limit, offset})` — paginated distinct comprehension
  stids (limit clamped to 500) for the dashboard table.
- `listGenerationFailures({limit})` — recent question rows with
  `media_details ? 'gate_failure'` (intentionally rolled-back rows), newest
  first, LEFT JOINed to the parent passage preview and carrying the question's
  option rows as `options: [{text, correct}]` (children via `input_media_id`
  with role 'option', jsonb_agg in created_at order, no rolled_back filter —
  the options of a gate-failed question are rolled back too); dashboard
  "Filter failures" list.
- `listPassageQuestionsForExport()` — GET /media-meta-data/passages.csv
  source: passage ⟶ question rows (role links via input_media_id) with the
  question's options and each option's explanation TEXT row aggregated
  (`options: [{text, correct, explanation}]`, creation order); NO
  rolled_back/status filter — `status` column derives gate_failed /
  rolled_back / active / p.status. Ordered by level, passage, question.
- `recordPassageQuality(passageId, quality)` — jsonb-merges a quality record
  onto a passage row (used by src/scripts/passage-quality-sweep).
- `deleteByStateTransitionId(stid)` — rolls back every row carrying the stid;
  for `…-sentence-comprehension` the whole passage family (prefix = passage
  id). Pure soft delete; the per-row markRolledBack calls handle each row's
  S3 object + stid cache. Deepest-first ordering retained but no longer
  load-bearing (rollback never hard-deletes children). TTS audio is reached
  by the `input_media_id` CTE walk — the old orphan-audio-by-stid sweep is
  gone.
- findMediaByStateTransitionId now also serves `media_type='flow'` rows (no
  wa_media_url required — flows are never preloaded to WhatsApp).

## Manual passage upload (2026-10)

- `createManualPassageMedia(body, otel_carrier)` — the LLM-free twin of
  createLlmGeneratedMedia for families an author wrote by hand (dashboard
  CSV upload, one row per request). Order: `validateManualPassageRequest`
  (provenance; 400 on bad filename/row) → `validateGeneratedContent` (the
  SAME content gate as LLM output; failure → `rejected`, retriable false) →
  duplicate check (any live — ready, not rolled back — passage whose
  whitespace-normalised text matches → `rejected`, retriable false, before
  any gate; questions don't matter) → `gateAndPersistPassageFamily`.
- `gateAndPersistPassageFamily(content, provenance, carrier)` — private;
  the shared back half of both paths (level → quality → judge →
  solvability → insert → explanation TTS), unchanged behaviour.
  Provenance sets source/model/generation_request_json/log prefix and
  whether a gate failure is retriable (LLM: true, fresh sample may pass;
  manual: false, no override — the author fixes the row).
- Manual rows: source `dashboard`, `media_details.model = 'manual'`,
  `generation_request_json = { origin: 'manual_upload', filename?, row? }`.
- Every discarded question (both paths) now carries
  `question.explanation` from `explainGateFailure` — plain-language why
  (what the check tests, tally, judge's wrong picks by option letter).


## 2026-12: `deleteUserInboundMedia(userId)`

HARD delete for the field-device `levelN` wipe (`src/docs/field-devices.md`).
Collects the `s3_key`s under the user's `source = 'whatsapp'` rows (recursive
over `input_media_id`), deletes the bucket objects (20 at a time,
`allSettled`), then `DELETE FROM media_metadata WHERE user_id = $1 AND
source = 'whatsapp'` — the FK cascade removes transcripts, lesson states,
graded scores, onboarding and outbound audit rows. Any failed bucket delete →
the rows are kept and the outcome is `s3_failed`. Returns
`{ outcome: 'ok' | 'empty' | 's3_failed', rows_deleted, s3_objects, s3_failed }`.
Note `dataSource.query` answers a DELETE with `[rows, rowCount]`.

## markMediaFailed(id, failure?)

No `failure` → plain `status='failed'` (legacy callers). With a `MediaFailure`
(`source: 'whatsapp-upload'|'format-check'|'delivery-rejected'`, reasons, details):
single UPDATE sets status 'failed' and merges `{failure: {...failure, at}}` into
media_details, drops the `media:stid:<stid>` cache so lessons stop selecting it,
logs WARN `markMediaFailed: media=… stid=… source=… reasons=…`.
