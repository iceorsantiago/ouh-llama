// Image attachments (Day 13). Electron-free so it can be unit-tested.
//
// Policy (shown to the person in the attach errors and in README):
// - PNG, JPEG and WebP only, recognised by their bytes (the file name and extension are not trusted);
// - at most 10 MB per file as picked, at most 3 images per message;
// - what is stored and sent fits 1024×768 pixels (786,432) — the renderer scales larger images down before adding
//   them, and main refuses anything bigger. Measured on qwen3.5:4b (2026-11-22): a 1024×768 image costs about 790
//   prompt tokens and a 2000×1500 one about 2,940, out of num_ctx 4096;
// - each image is stored once as images/<sha256>.<ext> in the data folder (store.putImage).
const fs = require('node:fs');
const path = require('node:path');

const POLICY = Object.freeze({
  types: Object.freeze(['image/png', 'image/jpeg', 'image/webp']),
  maxFileBytes: 10 * 1024 * 1024,
  maxPerMessage: 3,
  maxSide: 1024,
  maxPixels: 1024 * 768
});

const HASH = /^[a-f0-9]{64}$/;

/** The image type from its first bytes, or null. */
function sniffType(bytes) {
  if (!bytes || bytes.length < 12) return null;
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) return 'image/png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (String.fromCharCode(...bytes.subarray(0, 4)) === 'RIFF' && String.fromCharCode(...bytes.subarray(8, 12)) === 'WEBP') return 'image/webp';
  return null;
}

/**
 * Pixel size from the image header (no decoding). Returns null when the header is not where it should be.
 * @param {Uint8Array} b @param {string} mime @returns {{width: number, height: number} | null}
 */
function imageSize(b, mime) {
  const buf = Buffer.from(b.buffer, b.byteOffset, b.byteLength);
  try {
    if (mime === 'image/png') {
      if (buf.toString('ascii', 12, 16) !== 'IHDR') return null;
      return ok(buf.readUInt32BE(16), buf.readUInt32BE(20));
    }
    if (mime === 'image/jpeg') {
      let i = 2;
      while (i + 9 < buf.length) {
        if (buf[i] !== 0xff) { i++; continue; }
        const marker = buf[i + 1];
        if (marker === 0xff) { i++; continue; }
        if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
        const len = buf.readUInt16BE(i + 2);
        // SOF0–SOF15 except DHT (C4), JPG (C8) and DAC (CC) carry the frame size.
        if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return ok(buf.readUInt16BE(i + 7), buf.readUInt16BE(i + 5));
        if (len < 2) return null;
        i += 2 + len;
      }
      return null;
    }
    if (mime === 'image/webp') {
      const kind = buf.toString('ascii', 12, 16);
      if (kind === 'VP8X') return ok(1 + buf.readUIntLE(24, 3), 1 + buf.readUIntLE(27, 3));
      if (kind === 'VP8 ') return ok(buf.readUInt16LE(26) & 0x3fff, buf.readUInt16LE(28) & 0x3fff);
      if (kind === 'VP8L') { const v = buf.readUInt32LE(21); return ok(1 + (v & 0x3fff), 1 + ((v >>> 14) & 0x3fff)); }
    }
  } catch {}
  return null;
}
const ok = (width, height) => (width > 0 && height > 0 ? { width, height } : null);

/** Whether an image of this size may be stored and sent as it is (otherwise the renderer scales it first). */
const fitsPolicy = ({ width, height }) => width <= POLICY.maxSide && height <= POLICY.maxSide && width * height <= POLICY.maxPixels;

/** Estimated prompt tokens for one image (measured: about 1 token per 1,000 pixels, plus a little overhead). */
const imageTokens = ({ width, height }) => Math.ceil((width * height) / 1000) + 16;

/** Fixed, actionable wording for each problem. `name` is the file's base name, shown to the person only. */
const PROBLEMS = {
  'not-found': (n) => `${n} is no longer there. Choose the file again.`,
  denied: (n) => `Ouh Llama isn't allowed to read ${n} (permission denied). Check the file's permissions, or copy it to a folder you can read.`,
  'not-file': (n) => `${n} is not a file. Choose an image file.`,
  'too-big': (n) => `${n} is larger than 10 MB. Choose a smaller image or export a smaller copy.`,
  type: (n) => `${n} isn't a PNG, JPEG or WebP image.`,
  unreadable: (n) => `${n} couldn't be read as an image.`,
  'too-large-pixels': (n) => `${n} is larger than 1024×768 pixels.`,
  count: () => `Up to ${POLICY.maxPerMessage} images per message. Remove one to add another.`,
  io: (n) => `Ouh Llama couldn't read ${n}.`
};

class ImageError extends Error {
  constructor(code, name = 'That file') { super(PROBLEMS[code]?.(name) || PROBLEMS.io(name)); this.code = code; }
}

/**
 * Reads an image the person picked, anywhere their OS permissions allow. Checks it is a regular file of at most
 * 10 MB whose bytes are PNG, JPEG or WebP. Throws ImageError with an actionable message.
 * @param {string} file absolute path
 * @returns {Promise<{name: string, mime: string, bytes: Buffer}>}
 */
async function readImageFile(file) {
  const name = path.basename(String(file || '')) || 'That file';
  if (typeof file !== 'string' || !path.isAbsolute(file)) throw new ImageError('not-found', name);
  let handle;
  try {
    handle = await fs.promises.open(file, 'r');
    const st = await handle.stat();
    if (!st.isFile()) throw new ImageError('not-file', name);
    if (st.size > POLICY.maxFileBytes) throw new ImageError('too-big', name);
    const bytes = await handle.readFile();
    if (bytes.length > POLICY.maxFileBytes) throw new ImageError('too-big', name);
    const mime = sniffType(bytes);
    if (!mime) throw new ImageError('type', name);
    if (!imageSize(bytes, mime)) throw new ImageError('unreadable', name);
    return { name, mime, bytes };
  } catch (error) {
    if (error instanceof ImageError) throw error;
    const code = { ENOENT: 'not-found', ENOTDIR: 'not-found', EACCES: 'denied', EPERM: 'denied', EISDIR: 'not-file' }[error?.code] || 'io';
    throw new ImageError(code, name);
  } finally {
    await handle?.close().catch(() => {});
  }
}

/**
 * Checks bytes the renderer wants to store (already scaled to the policy): type by content, size, pixel limits.
 * @returns {{mime: string, width: number, height: number}}
 */
function checkForStore(bytes) {
  if (!(bytes instanceof Uint8Array) || !bytes.length) throw new ImageError('unreadable');
  if (bytes.length > POLICY.maxFileBytes) throw new ImageError('too-big');
  const mime = sniffType(bytes);
  if (!mime) throw new ImageError('type');
  const size = imageSize(bytes, mime);
  if (!size) throw new ImageError('unreadable');
  if (!fitsPolicy(size)) throw new ImageError('too-large-pixels');
  return { mime, ...size };
}

/**
 * IPC for attachments. `choose()` shows the system file picker (or returns test paths) and resolves with absolute
 * paths, or null when cancelled. Results carry file names (for the person) but are never logged with them.
 * @param {{store: {putImage: Function, getImage: Function}, choose: () => Promise<string[] | null>, log?: any}} deps
 */
function createImageIpc({ store, choose, log }) {
  async function pick() {
    let files;
    try { files = await choose(); } catch { files = null; }
    if (!files) return { ok: false, code: 'cancelled', message: '' };
    const out = [], problems = [];
    for (const file of files.slice(0, 20)) {
      try { out.push(await readImageFile(file)); }
      catch (error) { problems.push({ code: error.code || 'io', message: error.message }); }
    }
    log?.info('images picked', { count: out.length, error: problems.length, code: problems[0]?.code });
    return { ok: true, files: out.map((f) => ({ name: f.name, mime: f.mime, bytes: new Uint8Array(f.bytes.buffer, f.bytes.byteOffset, f.bytes.length) })), problems };
  }

  /** Stores bytes the renderer prepared (picked or pasted, scaled to the policy). */
  function add(args) {
    if (!args || typeof args !== 'object' || Object.keys(args).some((k) => k !== 'bytes')) return { ok: false, code: 'bad-args', message: PROBLEMS.unreadable('That image') };
    try {
      const { mime, width, height } = checkForStore(args.bytes);
      const hash = store.putImage(Buffer.from(args.bytes), mime);
      log?.info('image stored', { bytes: args.bytes.length });
      return { ok: true, hash, mime, width, height, size: args.bytes.length };
    } catch (error) {
      const code = error instanceof ImageError ? error.code : 'io';
      log?.warn('image refused', { code });
      return { ok: false, code, message: error instanceof ImageError ? error.message : 'Ouh Llama could not save that image.' };
    }
  }

  function get(hash) {
    if (typeof hash !== 'string' || !HASH.test(hash)) return { ok: false, code: 'bad-args', message: 'Not an image.' };
    let img = null;
    try { img = store.getImage(hash); } catch {}
    if (!img) return { ok: false, code: 'image-missing', message: 'This image is missing from the data folder.' };
    return { ok: true, mime: img.mime, bytes: new Uint8Array(img.bytes.buffer, img.bytes.byteOffset, img.bytes.length) };
  }

  return { pick, add, get };
}

module.exports = { createImageIpc, POLICY, HASH, sniffType, imageSize, fitsPolicy, imageTokens, readImageFile, checkForStore, ImageError, PROBLEMS };
