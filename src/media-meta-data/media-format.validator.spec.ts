import sharp from 'sharp';
import {
  inspectMediaFormat,
  oggCodec,
  parseMp4Tracks,
  sniffMime,
} from './media-format.validator';

// Image fixtures are rendered by sharp; container fixtures (MP4, OGG) are
// synthesized with only the fields the parsers read.

function solid(width: number, height: number, channels: 3 | 4 = 3) {
  return sharp({
    create: {
      width,
      height,
      channels,
      background: { r: 200, g: 120, b: 60, alpha: 1 },
    },
  });
}

// ─── MP4 helpers ─────────────────────────────────────────────────────────────
function box(type: string, ...children: Buffer[]): Buffer {
  const payload = Buffer.concat(children);
  const header = Buffer.alloc(8);
  header.writeUInt32BE(8 + payload.length, 0);
  header.write(type, 4, 'latin1');
  return Buffer.concat([header, payload]);
}
function hdlr(handler: string): Buffer {
  const p = Buffer.alloc(24);
  p.write(handler, 8, 'latin1');
  return box('hdlr', p);
}
function stsd(codec: string): Buffer {
  const p = Buffer.alloc(16);
  p.writeUInt32BE(1, 4); // entry_count
  p.writeUInt32BE(8, 8); // entry size
  p.write(codec, 12, 'latin1');
  return box('stsd', p);
}
function trak(handler: string, codec: string): Buffer {
  return box(
    'trak',
    box('mdia', hdlr(handler), box('minf', box('stbl', stsd(codec)))),
  );
}
function mp4(brand: string, ...traks: Buffer[]): Buffer {
  const ftypPayload = Buffer.alloc(8);
  ftypPayload.write(brand, 0, 'latin1');
  return Buffer.concat([
    box('ftyp', ftypPayload),
    box('mdat', Buffer.alloc(32)),
    box('moov', ...traks),
  ]);
}

// ─── OGG helpers ─────────────────────────────────────────────────────────────
function oggFirstPage(packet: Buffer): Buffer {
  const header = Buffer.alloc(27);
  header.write('OggS', 0, 'latin1');
  header[26] = 1;
  return Buffer.concat([header, Buffer.from([packet.length]), packet]);
}
const opusHead = Buffer.concat([Buffer.from('OpusHead'), Buffer.alloc(11)]);
const vorbisHead = Buffer.concat([
  Buffer.from([0x01]),
  Buffer.from('vorbis'),
  Buffer.alloc(23),
]);

describe('sniffMime', () => {
  it('recognises containers from magic bytes, not labels', async () => {
    expect(sniffMime(await solid(20, 20).jpeg().toBuffer())).toBe('image/jpeg');
    expect(sniffMime(await solid(20, 20).png().toBuffer())).toBe('image/png');
    expect(sniffMime(await solid(20, 20).webp().toBuffer())).toBe('image/webp');
    expect(sniffMime(oggFirstPage(opusHead))).toBe('audio/ogg');
    expect(sniffMime(Buffer.from('ID3\x04\x00'))).toBe('audio/mpeg');
    expect(sniffMime(mp4('isom'))).toBe('video/mp4');
    expect(sniffMime(mp4('qt  '))).toBe('video/quicktime');
    expect(sniffMime(mp4('heic'))).toBe('image/heic');
    expect(sniffMime(Buffer.from('hello world'))).toBe('unknown');
  });
});

describe('inspectMediaFormat — images', () => {
  it('passes an 8-bit sRGB PNG and JPEG', async () => {
    const png = await solid(600, 600).png().toBuffer();
    const jpg = await solid(600, 600).jpeg().toBuffer();
    expect((await inspectMediaFormat(png, 'image/png', 'image')).ok).toBe(true);
    expect((await inspectMediaFormat(jpg, 'image/jpeg', 'image')).ok).toBe(
      true,
    );
  });

  it('rejects a CMYK JPEG (the 2026-07 matra images)', async () => {
    const cmyk = await solid(600, 600).toColourspace('cmyk').jpeg().toBuffer();
    const r = await inspectMediaFormat(cmyk, 'image/jpeg', 'image');
    expect(r.ok).toBe(false);
    expect(r.details.color_space).toBe('cmyk');
    expect(r.reasons.join()).toMatch(/CMYK/);
  });

  it('rejects a 16-bit PNG', async () => {
    const png16 = await solid(64, 64).toColourspace('rgb16').png().toBuffer();
    const r = await inspectMediaFormat(png16, 'image/png', 'image');
    expect(r.ok).toBe(false);
    expect(r.reasons.join()).toMatch(/bit depth/);
  });

  it('rejects a grayscale image', async () => {
    const gray = await solid(64, 64).toColourspace('b-w').png().toBuffer();
    const r = await inspectMediaFormat(gray, 'image/png', 'image');
    expect(r.ok).toBe(false);
    expect(r.reasons.join()).toMatch(/colour space|channels/);
  });

  it('rejects a file whose bytes do not match its label', async () => {
    const webp = await solid(64, 64).webp().toBuffer();
    const r = await inspectMediaFormat(webp, 'image/png', 'image');
    expect(r.ok).toBe(false);
    expect(r.details.detected_mime).toBe('image/webp');
    expect(r.reasons.join()).toMatch(/really image\/webp/);
  });

  it('rejects images that are too small or too large in pixels', async () => {
    const tiny = await solid(8, 8).png().toBuffer();
    expect((await inspectMediaFormat(tiny, 'image/png', 'image')).ok).toBe(
      false,
    );
  });

  it('rejects undecodable bytes behind a valid header', async () => {
    const broken = Buffer.concat([
      Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
      Buffer.alloc(64),
    ]);
    const r = await inspectMediaFormat(broken, 'image/jpeg', 'image');
    expect(r.ok).toBe(false);
    expect(r.reasons.join()).toMatch(/could not be decoded/);
  });

  it('rejects an empty file', async () => {
    const r = await inspectMediaFormat(Buffer.alloc(0), 'image/png', 'image');
    expect(r).toEqual(
      expect.objectContaining({ ok: false, reasons: ['file is empty'] }),
    );
  });
});

describe('inspectMediaFormat — stickers', () => {
  it('passes a 512×512 static WebP under 100 KB', async () => {
    const webp = await solid(512, 512, 4).webp().toBuffer();
    expect((await inspectMediaFormat(webp, 'image/webp', 'sticker')).ok).toBe(
      true,
    );
  });

  it('rejects a sticker that is not 512×512', async () => {
    const webp = await solid(300, 300, 4).webp().toBuffer();
    const r = await inspectMediaFormat(webp, 'image/webp', 'sticker');
    expect(r.ok).toBe(false);
    expect(r.reasons.join()).toMatch(/512×512/);
  });
});

describe('inspectMediaFormat — video', () => {
  it('passes H.264 + AAC MP4', async () => {
    const v = mp4('isom', trak('vide', 'avc1'), trak('soun', 'mp4a'));
    const r = await inspectMediaFormat(v, 'video/mp4', 'video');
    expect(r.ok).toBe(true);
    expect(r.details.video_codecs).toEqual(['avc1']);
  });

  it('passes H.264 with no audio track', async () => {
    const v = mp4('isom', trak('vide', 'avc1'));
    expect((await inspectMediaFormat(v, 'video/mp4', 'video')).ok).toBe(true);
  });

  it('rejects HEVC video', async () => {
    const v = mp4('isom', trak('vide', 'hvc1'), trak('soun', 'mp4a'));
    const r = await inspectMediaFormat(v, 'video/mp4', 'video');
    expect(r.ok).toBe(false);
    expect(r.reasons.join()).toMatch(/hvc1.*H\.264/);
  });

  it('rejects non-AAC audio and multiple audio tracks', async () => {
    const v = mp4(
      'isom',
      trak('vide', 'avc1'),
      trak('soun', 'Opus'),
      trak('soun', 'mp4a'),
    );
    const r = await inspectMediaFormat(v, 'video/mp4', 'video');
    expect(r.ok).toBe(false);
    expect(r.reasons.join()).toMatch(/AAC/);
    expect(r.reasons.join()).toMatch(/2 audio tracks/);
  });

  it('rejects a QuickTime .mov labelled video/mp4', async () => {
    const v = mp4('qt  ', trak('vide', 'avc1'));
    const r = await inspectMediaFormat(v, 'video/mp4', 'video');
    expect(r.ok).toBe(false);
    expect(r.details.detected_mime).toBe('video/quicktime');
  });

  it('rejects an MP4 with no moov box', async () => {
    const ftyp = box('ftyp', Buffer.from('isom\0\0\0\0', 'latin1'));
    const r = await inspectMediaFormat(
      Buffer.concat([ftyp, box('mdat', Buffer.alloc(16))]),
      'video/mp4',
      'video',
    );
    expect(r.ok).toBe(false);
    expect(r.reasons.join()).toMatch(/moov/);
  });

  it('parseMp4Tracks reads handler and codec per track', () => {
    expect(
      parseMp4Tracks(mp4('isom', trak('vide', 'avc1'), trak('soun', 'mp4a'))),
    ).toEqual([
      { handler: 'vide', codec: 'avc1' },
      { handler: 'soun', codec: 'mp4a' },
    ]);
  });
});

describe('inspectMediaFormat — audio', () => {
  it('passes OGG/Opus', async () => {
    const r = await inspectMediaFormat(
      oggFirstPage(opusHead),
      'audio/ogg',
      'audio',
    );
    expect(r.ok).toBe(true);
    expect(r.details.audio_codec).toBe('opus');
  });

  it('rejects OGG/Vorbis', async () => {
    const r = await inspectMediaFormat(
      oggFirstPage(vorbisHead),
      'audio/ogg',
      'audio',
    );
    expect(r.ok).toBe(false);
    expect(r.reasons.join()).toMatch(/vorbis.*Opus/);
    expect(oggCodec(oggFirstPage(vorbisHead))).toBe('vorbis');
  });

  it('passes MP3 (ElevenLabs output)', async () => {
    const mp3 = Buffer.concat([Buffer.from('ID3\x04\x00'), Buffer.alloc(64)]);
    expect((await inspectMediaFormat(mp3, 'audio/mpeg', 'audio')).ok).toBe(
      true,
    );
  });

  it('rejects audio that is not audio', async () => {
    const r = await inspectMediaFormat(
      Buffer.from('<html>error</html>'),
      'audio/mpeg',
      'audio',
    );
    expect(r.ok).toBe(false);
  });
});
