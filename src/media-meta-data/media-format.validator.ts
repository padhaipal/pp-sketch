import sharp from 'sharp';

// Checks that a media file's BYTES are something WhatsApp can deliver.
//
// Why this exists: WhatsApp's /media upload hands back an id for almost any
// bytes. A file it cannot process is only discovered at delivery, as a
// `131053 Media upload error` status — after the student has already missed
// the message. The upload path used to trust the browser's MIME label (taken
// from the file extension) plus a size cap, so a print-ready CMYK JPEG
// (2026-07 matra images) passed every check and failed every send.
//
// Rules follow WhatsApp Cloud API's supported-media table:
//   image   JPEG/PNG, 8-bit RGB(A), ≤ 5 MB
//   sticker WebP 512×512, static ≤ 100 KB / animated ≤ 500 KB
//   video   MP4 with H.264 video + AAC audio (or no audio), ≤ 16 MB
//   audio   OGG must be Opus; MP3 accepted; ≤ 16 MB
//
// Pure and dependency-light (sharp is already a dependency; containers are
// parsed by hand) so the upload guards, the generation pipelines, the
// WhatsApp preload worker and the one-off sweep all share one verdict.

export type CheckedMediaType = 'image' | 'sticker' | 'video' | 'audio';

export const CHECKED_MEDIA_TYPES: readonly CheckedMediaType[] = [
  'image',
  'sticker',
  'video',
  'audio',
];

export interface MediaFormatDetails {
  // Format read from the bytes, as a MIME type ('unknown' if unrecognised).
  detected_mime: string;
  byte_size: number;
  width?: number;
  height?: number;
  color_space?: string;
  channels?: number;
  depth?: string;
  animated?: boolean;
  video_codecs?: string[];
  audio_codecs?: string[];
  audio_codec?: string;
}

export interface MediaFormatResult {
  ok: boolean;
  // Every problem found, each phrased so an uploader can act on it.
  reasons: string[];
  details: MediaFormatDetails;
}

const MB = 1024 * 1024;
const KB = 1024;

const MAX_BYTES: Record<CheckedMediaType, number> = {
  image: 5 * MB,
  sticker: 500 * KB,
  video: 16 * MB,
  audio: 16 * MB,
};
const STICKER_STATIC_MAX_BYTES = 100 * KB;
const STICKER_DIMENSION = 512;
const IMAGE_MIN_SIDE = 16;
const IMAGE_MAX_SIDE = 8192;

// Declared MIME types accepted per media type.
const ALLOWED_MIMES: Record<CheckedMediaType, readonly string[]> = {
  image: ['image/jpeg', 'image/png'],
  sticker: ['image/webp'],
  video: ['video/mp4'],
  audio: ['audio/ogg', 'audio/mpeg'],
};

const H264_CODECS = new Set(['avc1', 'avc3']);
const AAC_CODECS = new Set(['mp4a']);

export function isCheckedMediaType(value: unknown): value is CheckedMediaType {
  return (
    typeof value === 'string' &&
    (CHECKED_MEDIA_TYPES as readonly string[]).includes(value)
  );
}

// Identifies the container from magic bytes. Never trusts a label.
export function sniffMime(buf: Buffer): string {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff)
    return 'image/jpeg';
  if (
    buf.length >= 8 &&
    buf
      .subarray(0, 8)
      .equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  )
    return 'image/png';
  if (
    buf.length >= 12 &&
    buf.toString('latin1', 0, 4) === 'RIFF' &&
    buf.toString('latin1', 8, 12) === 'WEBP'
  )
    return 'image/webp';
  if (buf.length >= 4 && buf.toString('latin1', 0, 4) === 'GIF8')
    return 'image/gif';
  if (buf.length >= 2 && buf.toString('latin1', 0, 2) === 'BM')
    return 'image/bmp';
  if (
    buf.length >= 4 &&
    (buf.toString('latin1', 0, 4) === 'II*\0' ||
      buf.toString('latin1', 0, 4) === 'MM\0*')
  )
    return 'image/tiff';
  if (buf.length >= 4 && buf.toString('latin1', 0, 4) === 'OggS')
    return 'audio/ogg';
  if (buf.length >= 3 && buf.toString('latin1', 0, 3) === 'ID3')
    return 'audio/mpeg';
  if (buf.length >= 2 && buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0)
    return 'audio/mpeg';
  if (buf.length >= 12 && buf.toString('latin1', 4, 8) === 'ftyp') {
    const brand = buf.toString('latin1', 8, 12);
    if (brand === 'qt  ') return 'video/quicktime';
    if (['heic', 'heix', 'hevc', 'hevx', 'mif1', 'msf1'].includes(brand))
      return 'image/heic';
    if (brand === 'avif' || brand === 'avis') return 'image/avif';
    if (brand === 'M4A ' || brand === 'M4B ') return 'audio/mp4';
    return 'video/mp4';
  }
  return 'unknown';
}

// ─── MP4 (ISO BMFF) ──────────────────────────────────────────────────────────

export interface Mp4Track {
  // hdlr handler type: 'vide' | 'soun' | others (e.g. 'meta', 'text').
  handler: string;
  // First sample entry's fourcc from stsd (e.g. 'avc1', 'hvc1', 'mp4a').
  codec: string | null;
}

interface Box {
  type: string;
  start: number; // payload start
  end: number; // box end (exclusive)
}

function* childBoxes(buf: Buffer, start: number, end: number): Generator<Box> {
  let pos = start;
  while (pos + 8 <= end) {
    let size = buf.readUInt32BE(pos);
    const type = buf.toString('latin1', pos + 4, pos + 8);
    let header = 8;
    if (size === 1) {
      if (pos + 16 > end) return;
      const big = buf.readBigUInt64BE(pos + 8);
      if (big > BigInt(Number.MAX_SAFE_INTEGER)) return;
      size = Number(big);
      header = 16;
    } else if (size === 0) {
      size = end - pos;
    }
    if (size < header || pos + size > end) return;
    yield { type, start: pos + header, end: pos + size };
    pos += size;
  }
}

function findChild(buf: Buffer, parent: Box, type: string): Box | null {
  for (const b of childBoxes(buf, parent.start, parent.end)) {
    if (b.type === type) return b;
  }
  return null;
}

// Returns null when there is no moov box (truncated file, or a fragmented MP4
// without a complete movie header).
export function parseMp4Tracks(buf: Buffer): Mp4Track[] | null {
  let moov: Box | null = null;
  for (const b of childBoxes(buf, 0, buf.length)) {
    if (b.type === 'moov') {
      moov = b;
      break;
    }
  }
  if (!moov) return null;

  const tracks: Mp4Track[] = [];
  for (const trak of childBoxes(buf, moov.start, moov.end)) {
    if (trak.type !== 'trak') continue;
    const mdia = findChild(buf, trak, 'mdia');
    if (!mdia) continue;
    const hdlr = findChild(buf, mdia, 'hdlr');
    // hdlr: version/flags (4) + pre_defined (4) + handler_type (4).
    const handler =
      hdlr && hdlr.start + 12 <= hdlr.end
        ? buf.toString('latin1', hdlr.start + 8, hdlr.start + 12)
        : '????';
    let codec: string | null = null;
    const minf = findChild(buf, mdia, 'minf');
    const stbl = minf ? findChild(buf, minf, 'stbl') : null;
    const stsd = stbl ? findChild(buf, stbl, 'stsd') : null;
    // stsd: version/flags (4) + entry_count (4) + first entry size (4) + fourcc (4).
    if (stsd && stsd.start + 16 <= stsd.end) {
      codec = buf.toString('latin1', stsd.start + 12, stsd.start + 16);
    }
    tracks.push({ handler, codec });
  }
  return tracks;
}

// ─── OGG ─────────────────────────────────────────────────────────────────────

// Codec of the first logical stream, read from the first packet of the first
// page (OpusHead / \x01vorbis / Speex / FLAC).
export function oggCodec(buf: Buffer): string {
  if (buf.length < 28 || buf.toString('latin1', 0, 4) !== 'OggS')
    return 'unknown';
  const segments = buf[26];
  const payload = 27 + segments;
  if (payload + 8 > buf.length) return 'unknown';
  const head = buf.toString('latin1', payload, payload + 8);
  if (head === 'OpusHead') return 'opus';
  if (head.slice(1, 7) === 'vorbis') return 'vorbis';
  if (head.startsWith('Speex')) return 'speex';
  if (head.slice(1, 5) === 'FLAC') return 'flac';
  return 'unknown';
}

// ─── Entry point ─────────────────────────────────────────────────────────────

function fmtBytes(n: number): string {
  return n >= MB ? `${(n / MB).toFixed(2)} MB` : `${Math.round(n / KB)} KB`;
}

export async function inspectMediaFormat(
  buffer: Buffer,
  declaredMime: string,
  mediaType: CheckedMediaType,
): Promise<MediaFormatResult> {
  const reasons: string[] = [];
  const detected = sniffMime(buffer);
  const details: MediaFormatDetails = {
    detected_mime: detected,
    byte_size: buffer.length,
  };

  if (buffer.length === 0) {
    return { ok: false, reasons: ['file is empty'], details };
  }

  const allowed = ALLOWED_MIMES[mediaType];
  if (!allowed.includes(declaredMime)) {
    reasons.push(
      `${mediaType} must be ${allowed.join(' or ')}, but it is labelled "${declaredMime}"`,
    );
  }
  if (detected !== declaredMime) {
    reasons.push(
      detected === 'unknown'
        ? `file contents are not a recognised ${mediaType} format (labelled "${declaredMime}")`
        : `file is really ${detected} but is labelled "${declaredMime}" — re-export it as ${allowed.join(' or ')}`,
    );
  }
  if (buffer.length > MAX_BYTES[mediaType]) {
    reasons.push(
      `${mediaType} is ${fmtBytes(buffer.length)}, over WhatsApp's ${fmtBytes(MAX_BYTES[mediaType])} limit`,
    );
  }

  // Content checks run on what the bytes really are, so a mislabelled file
  // still gets a useful diagnosis.
  if (mediaType === 'image' || mediaType === 'sticker') {
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(detected)) {
      return { ok: false, reasons, details };
    }
    let meta: sharp.Metadata;
    try {
      meta = await sharp(buffer, { animated: true }).metadata();
    } catch (err) {
      reasons.push(`image could not be decoded: ${(err as Error).message}`);
      return { ok: false, reasons, details };
    }
    const width = meta.width ?? 0;
    // For animated images sharp reports the stacked height; use pageHeight.
    const height = meta.pageHeight ?? meta.height ?? 0;
    const animated = (meta.pages ?? 1) > 1;
    Object.assign(details, {
      width,
      height,
      color_space: meta.space,
      channels: meta.channels,
      depth: meta.depth,
      animated,
    });

    if (meta.space !== 'srgb') {
      reasons.push(
        meta.space === 'cmyk'
          ? 'image is CMYK (print colours) — WhatsApp needs RGB: convert to sRGB and re-export'
          : `image colour space is "${meta.space}" — WhatsApp needs RGB: convert to sRGB and re-export`,
      );
    }
    if (meta.depth !== 'uchar') {
      reasons.push(
        `image is ${meta.depth ?? 'unknown'} bit depth — WhatsApp needs 8 bits per channel`,
      );
    }
    if (
      meta.channels !== undefined &&
      meta.channels !== 3 &&
      meta.channels !== 4
    ) {
      reasons.push(
        `image has ${meta.channels} colour channels — WhatsApp needs RGB or RGBA`,
      );
    }

    if (mediaType === 'image') {
      if (animated)
        reasons.push('image is animated — send it as a video instead');
      if (Math.min(width, height) < IMAGE_MIN_SIDE) {
        reasons.push(`image is only ${width}×${height} pixels`);
      }
      if (Math.max(width, height) > IMAGE_MAX_SIDE) {
        reasons.push(
          `image is ${width}×${height} pixels — keep each side at most ${IMAGE_MAX_SIDE}`,
        );
      }
    } else {
      if (width !== STICKER_DIMENSION || height !== STICKER_DIMENSION) {
        reasons.push(
          `sticker must be ${STICKER_DIMENSION}×${STICKER_DIMENSION}, got ${width}×${height}`,
        );
      }
      if (!animated && buffer.length > STICKER_STATIC_MAX_BYTES) {
        reasons.push(
          `static sticker is ${fmtBytes(buffer.length)}, over the ${fmtBytes(STICKER_STATIC_MAX_BYTES)} limit`,
        );
      }
    }
  } else if (mediaType === 'video') {
    if (detected === 'video/mp4' || detected === 'video/quicktime') {
      const tracks = parseMp4Tracks(buffer);
      if (!tracks) {
        reasons.push(
          'video has no movie header (moov) — the file is truncated or fragmented',
        );
      } else {
        const video = tracks.filter((t) => t.handler === 'vide');
        const audio = tracks.filter((t) => t.handler === 'soun');
        details.video_codecs = video.map((t) => t.codec ?? 'unknown');
        details.audio_codecs = audio.map((t) => t.codec ?? 'unknown');
        if (video.length === 0) reasons.push('video has no video track');
        if (video.length > 1)
          reasons.push(
            `video has ${video.length} video tracks — WhatsApp needs exactly one`,
          );
        for (const t of video) {
          if (!t.codec || !H264_CODECS.has(t.codec)) {
            reasons.push(
              `video codec is "${t.codec ?? 'unknown'}" — WhatsApp needs H.264 (re-export with H.264/AAC)`,
            );
          }
        }
        if (audio.length > 1) {
          reasons.push(
            `video has ${audio.length} audio tracks — WhatsApp allows at most one`,
          );
        }
        for (const t of audio) {
          if (!t.codec || !AAC_CODECS.has(t.codec)) {
            reasons.push(
              `video audio codec is "${t.codec ?? 'unknown'}" — WhatsApp needs AAC`,
            );
          }
        }
      }
    }
  } else if (mediaType === 'audio') {
    if (detected === 'audio/ogg') {
      const codec = oggCodec(buffer);
      details.audio_codec = codec;
      if (codec !== 'opus') {
        reasons.push(
          `OGG audio uses the "${codec}" codec — WhatsApp needs Opus (re-export as OGG/Opus)`,
        );
      }
    } else if (detected === 'audio/mpeg') {
      details.audio_codec = 'mp3';
    }
  }

  return { ok: reasons.length === 0, reasons, details };
}

// One-line summary for logs and HTTP errors.
export function summariseFormatResult(result: MediaFormatResult): string {
  return result.reasons.join('; ');
}
