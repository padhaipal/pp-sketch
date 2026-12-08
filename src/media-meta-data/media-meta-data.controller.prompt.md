// pp-sketch/src/media-meta-data/media-meta-data.controller.prompt.md

// POST endpoint accepting a generation request JSON package from the dashboard.
// Called by the dev React dashboard via Swagger.
// No authentication or authorization — any entity with dashboard access is trusted.
// Body limit: heygen-generate and elevenlabs-generate routes override the default 100kb body limit to 5mb (route-scoped json() middleware in media-meta-data.module.ts) since bulk batches can be many MB.

// Swagger: @ApiTags('media-meta-data'), @ApiBody({ type: CreateHeygenMediaOptions }), @ApiResponse(202)

// POST /media-meta-data/heygen-generate
generateHeygenMedia()
1.) Validate the request body against src/media-meta-data/media-meta-data.dto.ts (CreateHeygenMediaOptions)
    using validateCreateHeygenMediaOptions().
  * If validation fails: return 400.
2.) Start a root span: `startRootSpan('heygen-generate-controller')` (no incoming OTel carrier — dashboard request). See src/otel/otel.prompt.md for helpers.
3.) Call src/media-meta-data/media-meta-data.service.ts/createHeygenMedia() with the validated options and `injectCarrier(span)`.
  * If the service throws: let it propagate (NestJS will map to the appropriate HTTP status).
4.) Return 202 Accepted with body: { created: <number of items>, entities: <returned MediaMetaData[]> }.
5.) End the span.

// POST /media-meta-data/elevenlabs-generate
// Same pattern as heygen-generate but uses CreateElevenlabsMediaOptions / validateCreateElevenlabsMediaOptions.
// Swagger: @ApiTags('media-meta-data'), @ApiBody({ type: CreateElevenlabsMediaOptions }), @ApiResponse(202)
generateElevenlabsMedia()
1.) Validate request body with validateCreateElevenlabsMediaOptions(). If fails: return 400.
2.) Start root span: startRootSpan('elevenlabs-generate-controller').
3.) Call mediaMetaDataService.createElevenlabsMedia(validated, injectCarrier(span)).
4.) Return 202 with { created: <count>, entities }.
5.) End span.

// POST /media-meta-data/upload-static
// Creates static media_metadata rows from the admin dashboard. Supports all media types:
//   * image / video (MP4 "GIF") / audio — file bytes uploaded as multipart, written to S3, then WHATSAPP_PRELOAD jobs enqueued.
//   * text — no file, no S3 upload, no WHATSAPP_PRELOAD; the row is created directly with the inline `text` field and is immediately ready.
// Each items[i] declares its media_type. For non-text types there must be a corresponding files[i]; for text there must NOT be a file (text items carry their content inline in the `text` field).
// Swagger: @ApiTags('media-meta-data'), @ApiConsumes('multipart/form-data'), @ApiResponse(201)
// @UseInterceptors(FilesInterceptor('files', 50))
uploadStaticMedia()
1.) Parse the `items` form field (JSON string) into an array via JSON.parse.
  * If JSON.parse fails: return 400.
  * Validate with validateUploadStaticMediaItems(). If validation fails: return 400. Validation must enforce: text items have a non-empty `text` field and no associated file; non-text items have no `text` field.
2.) Validate files against items:
  * Let nonTextItems = items where media_type !== 'text'. files.length must equal nonTextItems.length (files may be empty if all items are text). If not: return 400.
  * Files are matched to non-text items in order. For each non-text item at non-text-index j: call assertValidStaticMediaFile(files[j], j). If any fails: return 400.
3.) Start a root span: `startRootSpan('upload-static-controller')` (no incoming OTel carrier — dashboard request).
4.) Call src/media-meta-data/media-meta-data.service.ts/uploadStaticMedia(files, validatedItems, injectCarrier(span)). The service is responsible for skipping S3 upload and WHATSAPP_PRELOAD enqueue for text items, and for inserting them with status='ready'.
5.) End the span.
6.) Return 201 with UploadStaticMediaResult body.

## 2026-07 additions

- `GET /media-meta-data/comprehension-stids?limit&offset` — paginated distinct
  comprehension stids for the dashboard table.
- `DELETE /media-meta-data/by-state-transition-id?state_transition_id=…` —
  declared before `DELETE :id`; delegates to
  `MediaMetaDataService.deleteByStateTransitionId`.
- `POST /media-meta-data/llm-generate` (200, slow ~1-2 min/question) —
  synchronous seeding; body `{provider, model, messages}`; returns
  `LlmGenerateResponse` (per-question outcomes, `retriable` flags).

## 2026-08 additions

- `GET /media-meta-data/:id` — single non-rolled-back row as
  `MediaItemResponse`, for the dashboard's read-only views (e.g. the
  comprehension modal fetching the stid-less passage row by the
  `…-sentence-comprehension` prefix). Declared after every named `@Get`;
  a uuid guard rejects route-capture strays like `coverage`.
- `GET /media-meta-data/stid-counts?suffix=…` — media counts grouped by
  (stid, media_type) for every stid ending in the suffix (≤64 chars); one
  query per family via right()/length(), never LIKE ('_' would be a
  wildcard). Declared before `@Get(':id')`.
- `PATCH /media-meta-data/:id` `{ sendable: boolean }` (2026-09) — flips
  `media_details.sendable`, the reversible per-row opt-out from random
  selection (see service `setSendable`). uuid-guarded. `MediaItemResponse`
  carries `sendable` (`media_details.sendable !== false`). Coverage counts
  exclude switched-off rows.
- `GET /media-meta-data/passage-stats` — live passage counts per (level,
  passage_type, question_type) for the dashboard's seeding counters, plus
  `levels[]` = per passage level `{passages, max_seen}`: total live passages
  and the most distinct live passages any one live student (role student,
  not deleted) has been assigned at that level — the "about to run out"
  signal. Derived by scanning literacy_lesson_states on every call
  (deliberate: internal page, small user base; swap for a counter table when
  slow).
- `GET /media-meta-data/passages.csv` — every passage family as a CSV
  download (`passages-csv.ts`: UTF-8 BOM, CRLF, one line per question with
  the passage repeated: passage_id, level, passage_type, status
  (active | rolled_back | gate_failed | other p.status), gate_failure
  ("gate: reason"), quality_verdict, model, passage_created_at,
  passage_text, question_id, question_type, question_text, option_a…d,
  correct_option (letters, `;`-joined), explanation_a…d). Rolled-back and
  gate-failed families INCLUDED by design. Built in memory; declared before
  `@Get(':id')`.
- `GET /media-meta-data/passages?q&passage_type&question_type&media_type&created_after&created_before&quality&judge&solvability&limit&offset`
  — paginated passage search (ILIKE substring on text, wildcards escaped;
  type filters validated against VALID_PASSAGE_TYPES/VALID_QUESTION_TYPES/
  VALID_MEDIA_TYPES — media_type matches any live row of the passage's
  derivation subtree, e.g. 'flow'; created_* are ISO bounds on the passage
  row's created_at; quality/judge/solvability ∈
  passed|failed|skipped|not_run, derived from stored media_details —
  quality from the passage row's quality.verdict, judge/solvability from
  the question row's records/gate_failure; rows now also carry the passage's
  stored quality record).
- `GET /media-meta-data/comprehension-stids` rows now carry `level`,
  `passage_type`, `question_type` resolved from the stid prefix (passage id
  for flow stids; option → question → passage for explanation stids).

## 2026-10 additions

- `POST /media-meta-data/manual-passage` (200, slow ~1-2.5 min/row) — one
  hand-written passage family from the dashboard CSV upload. Body = the
  GeneratedContent shape (`passage`, `question`) + optional provenance
  `filename`, `row`. Root span `manual-passage-controller`; delegates to
  `MediaMetaDataService.createManualPassageMedia`; returns
  `LlmGenerateResponse`. Declared before `DELETE :id`.

## 2026-12 additions (media-format guards)

- `upload-static`: after assertValidStaticMediaFile, every image/sticker/video/audio
  file is checked by `inspectMediaFormat` (magic bytes vs label, CMYK/16-bit/grey
  images, sticker 512×512 + size, H.264/AAC MP4, Opus-only OGG, size caps). Any
  failure → 400 `WhatsApp cannot deliver N file(s). files[i] "name": reasons | …`
  (pp-dashboard formats this one file per line).
- `POST /media-meta-data/:id/delivery-rejected` (200) — wabot reports a row WhatsApp
  keeps failing to deliver. Body `{code, failures, users, detail?}` (positive ints,
  detail ≤ 500). 400 bad uuid/body; 404 missing; `{status:'unchanged'}` if rolled
  back or already failed; else `markMediaFailed(id, {source:'delivery-rejected', …})`
  → `{status:'failed'}`. Reachable with wabot's key (auth/api-keys.ts CALLER_ROUTES).
