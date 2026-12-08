# media-format-sweep.ts — one-off sweep for undeliverable media (CLI)

Run ONCE after the media-format guards ship, then delete the four
`media-format-sweep.*` files and the `media-format-sweep` line in
package.json. The validator (`media-meta-data/media-format.validator.ts`)
stays: the upload and preload guards use it.

## How to run (Railway, pp-sketch production service)

The runtime image has `dist/` but not `src/`, so run the compiled file from
a shell on the service (Railway → pp-sketch → ⋯ → SSH / `railway ssh`):

    node dist/scripts/media-format-sweep.main.js             # report (read-only)
    node dist/scripts/media-format-sweep.main.js --execute   # take bad rows out of service

Locally with prod env (`railway run npm run media-format-sweep`) also works
if the database and bucket are reachable from your machine.

Output: a human summary + the full JSON on stdout (also in Railway logs), and
the same JSON in `media-format-sweep-<mode>-<timestamp>.json` in the working
directory (`/app` on Railway — container storage is ephemeral, so copy it or
rely on stdout).

## What it checks

Every live, hosted, sendable library row: status 'ready', rolled_back =
false, s3_key set, user_id IS NULL, media_type image/sticker/video/audio.
Each file is downloaded from the bucket and run through
`inspectMediaFormat` (CMYK / non-8-bit / mislabelled images, non-512×512
stickers, non-H.264/AAC video, non-Opus OGG, size limits).

## Modes

- `--report` (default): STRICTLY READ-ONLY on the DB (pinned by spec). Bad
  rows are listed with reasons; `leaves_stid_without_type` marks rows whose
  removal leaves that lesson step without that media type. Download
  failures are listed as `unchecked`, never as bad.
- `--execute`: per bad row, `markMediaFailed` (status 'failed', reasons in
  media_details.failure, stid cache dropped) then `markRolledBack` (soft
  delete). Bucket files are never deleted. A failed write is reported per
  row (`action: 'error'`) and the sweep carries on.
