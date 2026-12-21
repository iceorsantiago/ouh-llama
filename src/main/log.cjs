// Structured JSON-lines log in ~/.local/state/local-chat/logs/main.log, rotated at 1 MB (one old file kept).
// Ported from an earlier Electron app src/main/log.cjs and narrowed: only allowlisted metadata fields are written,
// so prompts, replies, file contents and paths cannot reach the log.
const fs = require('node:fs');
const path = require('node:path');

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const MAX_BYTES = 1024 * 1024;
const MAX_STRING = 120;
const SECRET = /(sk-ant-[A-Za-z0-9_-]{6})[A-Za-z0-9_-]+|(AIza[A-Za-z0-9_-]{4})[A-Za-z0-9_-]+|(AQ\.[A-Za-z0-9_-]{4})[A-Za-z0-9._-]+/g;
// Messages are fixed event names written in code, never interpolated text.
const MESSAGE = /^[a-z][a-z0-9 ._:-]{0,59}$/;

/** Metadata fields that may be logged. Anything else is dropped and counted. */
const ALLOWED_FIELDS = new Set([
  'version', 'electron', 'node', 'platform', 'arch',
  'reason', 'exitCode', 'kind', 'code', 'status', 'scheme', 'permission',
  'requestId', 'conversationId', 'model', 'mode', 'think',
  'durationMs', 'bytes', 'count', 'attempt', 'error'
]);

const redact = (text) => String(text).replace(SECRET, (_m, a, b, c) => `${a || b || c}…[redacted]`);

/** Errors keep only their class name and code: messages can quote paths or user text. */
function scalar(value) {
  if (value instanceof Error) return value.code ? `${value.name}:${value.code}` : value.name;
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') return redact(value.length > MAX_STRING ? value.slice(0, MAX_STRING) + '…' : value);
  return undefined; // objects, arrays and functions are not metadata
}

function sanitize(fields) {
  const out = {};
  let dropped = 0;
  for (const [key, value] of Object.entries(fields || {})) {
    const clean = ALLOWED_FIELDS.has(key) ? scalar(value) : undefined;
    if (clean === undefined) dropped++;
    else out[key] = clean;
  }
  if (dropped) out.dropped = dropped;
  return out;
}

function createLogger({ dir, level = process.env.LC_LOG_LEVEL || 'info', echo = !!process.env.LC_LOG_STDERR } = {}) {
  const threshold = LEVELS[level] ?? LEVELS.info;
  const file = dir ? path.join(dir, 'main.log') : null;
  let ready = false;
  const write = (lvl, msg, fields) => {
    if (LEVELS[lvl] < threshold) return;
    const name = typeof msg === 'string' && MESSAGE.test(msg) ? msg : 'invalid-message';
    const line = JSON.stringify({ t: new Date().toISOString(), level: lvl, msg: name, ...sanitize(fields) }) + '\n';
    if (echo) process.stderr.write(line);
    if (!file) return;
    try {
      if (!ready) { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); ready = true; }
      try { if (fs.statSync(file).size > MAX_BYTES) fs.renameSync(file, file + '.1'); } catch {}
      fs.appendFileSync(file, line, { mode: 0o600 });
    } catch {}
  };
  return {
    file,
    debug: (m, f) => write('debug', m, f),
    info: (m, f) => write('info', m, f),
    warn: (m, f) => write('warn', m, f),
    error: (m, f) => write('error', m, f)
  };
}

module.exports = { createLogger, redact, sanitize, ALLOWED_FIELDS };
