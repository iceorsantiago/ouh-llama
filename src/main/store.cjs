// Local storage (Day 6). Adapted from an earlier Electron app src/main/store.cjs: atomic writes,
// a .bak of the previous version, daily snapshots (7 kept), schema version + migrations, a write lock after a
// failed read, kept copies of damaged files, and recovery choices that never delete anything. Encryption and
// the keyring were dropped. the earlier app's single data file became:
//
//   <data>/index.json                  schema, settings, one summary per conversation
//   <data>/conversations/<id>.json     one conversation: messages, draft, mode
//   <data>/images/<sha256>.<ext>       content-addressed image bytes (used from Day 13)
//   <data>/snapshots/<YYYY-MM-DD>/     a copy of index.json and conversations/ as they were before the day's first write
//
// Each JSON file has its own lock: a damaged conversation never blocks the others, and nothing can be saved over
// a file that could not be read until the person chooses what to do. Directories are 0700, files 0600.
// All file I/O is synchronous, so writes from one process never interleave.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const SCHEMA = 1;
const SNAPSHOTS_KEPT = 7;
const MAX_FILE_BYTES = 64 * 1024 * 1024;
const MAX_IMAGE_BYTES = 32 * 1024 * 1024;
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const HASH = /^[a-f0-9]{64}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const IMAGE_TYPES = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' };
const ROLES = ['user', 'assistant'];
const STATUSES = ['done', 'stopped', 'error'];
// Upgrades from older formats, one step each: MIGRATIONS[kind][n] turns schema n into n + 1.
const MIGRATIONS = { index: {}, conversation: {} };

/** Why a file could not be used. kind: 'newer-schema' | 'unknown-schema' | 'damaged' */
class StoreError extends Error {
  constructor(kind, message, details = {}) { super(message); this.kind = kind; Object.assign(this, details); }
}

/** Lower case without accents, for matching ("Ñandú" finds "nandu"). Keeps one folded char per source char. */
const fold = (text) => [...text].map((ch) => [...ch.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()][0] || ch).join('');
/** About 90 characters of `text` around the first match, on one line. */
function snippet(text, folded, word) {
  const chars = [...text], at = [...folded.slice(0, folded.indexOf(word))].length;
  let start = Math.max(0, at - 30);
  const end = Math.min(chars.length, at + 60);
  // Start on a word boundary rather than mid-word.
  if (start > 0 && !/\s/.test(chars[start - 1])) { const sp = chars.slice(start, at).findIndex((c) => /\s/.test(c)); if (sp >= 0) start += sp + 1; }
  return `${start > 0 ? '…' : ''}${chars.slice(start, end).join('').replace(/\s+/g, ' ').trim()}${end < chars.length ? '…' : ''}`;
}

const localDay = () => new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10);
const stamp = () => new Date().toISOString().replace(/[:.]/g, '-');
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const str = (v, max = Infinity) => (typeof v === 'string' ? v.slice(0, max) : '');
const num = (v) => (Number.isFinite(v) ? v : null);

function mkdir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(dir, 0o700); } catch {}
}

/**
 * Writes text to `file` atomically (tmp + fsync + rename), keeping the previous version as `${file}.bak`.
 * ownDir (default): the folder is the app's own, so it is created 0700. For a folder the person chose (exports),
 * pass ownDir: false: the folder must exist and its permissions are never changed; the OS decides what is allowed.
 */
function atomicWrite(file, text, { backup = true, ownDir = true, mode = 0o600 } = {}) {
  if (ownDir) mkdir(path.dirname(file));
  const temp = `${file}.tmp-${process.pid}`;
  const fd = fs.openSync(temp, 'w', mode);
  try { fs.writeSync(fd, text, null, 'utf8'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  if (backup && fs.existsSync(file)) { fs.copyFileSync(file, `${file}.bak`); fs.chmodSync(`${file}.bak`, 0o600); }
  try { fs.renameSync(temp, file); } catch (error) { try { fs.rmSync(temp, { force: true }); } catch {} throw error; }
  // Make the rename durable too.
  try { const d = fs.openSync(path.dirname(file), 'r'); try { fs.fsyncSync(d); } finally { fs.closeSync(d); } } catch {}
}

// ---- Shape checks. A file that parses but has bad records is repaired on load (the original is kept first).

const THEMES = ['system', 'light', 'dark', 'auto', 'hours'];

function cleanSettings(v) {
  const s = isObject(v) ? v : {};
  return {
    lastConversationId: typeof s.lastConversationId === 'string' && ID.test(s.lastConversationId) ? s.lastConversationId : null,
    modeId: typeof s.modeId === 'string' && ID.test(s.modeId) ? s.modeId : null,
    theme: THEMES.includes(s.theme) ? s.theme : 'system',
    mascot: s.mascot !== false,
    // Agent mode may change files without asking (the user's choice); commands always ask.
    agentFiles: s.agentFiles !== false,
    location: cleanLocation(s.location)
  };
}

/** Where the sunrise/sunset theme takes its times from: {lat, lon, label} or null. */
function cleanLocation(v) {
  if (!isObject(v) || !Number.isFinite(v.lat) || !Number.isFinite(v.lon) || Math.abs(v.lat) > 90 || Math.abs(v.lon) > 180) return null;
  return { lat: Math.round(v.lat * 1e4) / 1e4, lon: Math.round(v.lon * 1e4) / 1e4, label: typeof v.label === 'string' && v.label.trim() ? v.label.trim().slice(0, 60) : null };
}

function cleanSummary(v) {
  if (!isObject(v) || typeof v.id !== 'string' || !ID.test(v.id)) return null;
  return {
    id: v.id, title: str(v.title, 200), createdAt: str(v.createdAt, 40), updatedAt: str(v.updatedAt, 40),
    messageCount: Number.isInteger(v.messageCount) && v.messageCount >= 0 ? v.messageCount : 0,
    modeId: typeof v.modeId === 'string' && ID.test(v.modeId) ? v.modeId : null, preview: str(v.preview, 200)
  };
}

/** @returns {{problems: string[], data: object}} */
function validateIndex(value) {
  const problems = [];
  if (!isObject(value.settings)) problems.push('settings was not an object');
  if (!Array.isArray(value.conversations)) problems.push('conversations was not a list');
  const seen = new Set();
  const conversations = (Array.isArray(value.conversations) ? value.conversations : []).flatMap((c, i) => {
    const s = cleanSummary(c);
    if (!s) { problems.push(`conversation summary ${i} was not usable`); return []; }
    if (seen.has(s.id)) { problems.push(`conversation ${s.id} was listed twice`); return []; }
    seen.add(s.id);
    return [s];
  });
  return { problems, data: { schema: value.schema, settings: cleanSettings(value.settings), conversations } };
}

/** One Agent-mode step kept with its reply. Running or waiting steps (the app closed mid-turn) become "cancelled". */
const STEP_STATUSES = ['done', 'error', 'denied', 'cancelled'];
function cleanStep(v) {
  if (!isObject(v) || typeof v.id !== 'string' || !/^s\d{1,4}$/.test(v.id)) return null;
  const out = { id: v.id, tool: str(v.tool, 64), title: str(v.title, 300), target: str(v.target, 4096), status: STEP_STATUSES.includes(v.status) ? v.status : 'cancelled' };
  if (typeof v.command === 'string') out.command = v.command.slice(0, 8000);
  if (typeof v.note === 'string') out.note = v.note.slice(0, 500);
  if (typeof v.output === 'string') out.output = v.output.slice(-20000);
  if (Number.isInteger(v.exitCode)) out.exitCode = v.exitCode;
  if (Number.isFinite(v.durationMs) && v.durationMs >= 0) out.durationMs = Math.round(v.durationMs);
  if (v.edited === true) out.edited = true;
  if (v.auto === true) out.auto = true;
  return out;
}

function cleanMessage(m) {
  if (!isObject(m) || typeof m.id !== 'string' || !ID.test(m.id) || !ROLES.includes(m.role) || typeof m.content !== 'string') return null;
  const out = { id: m.id, role: m.role, content: m.content, createdAt: str(m.createdAt, 40) };
  if (m.role === 'user') {
    out.images = Array.isArray(m.images) ? m.images.filter((h) => typeof h === 'string' && HASH.test(h)).slice(0, 3) : [];
    return out;
  }
  return {
    ...out, thinking: str(m.thinking), model: str(m.model, 200), modeId: str(m.modeId, 64),
    status: STATUSES.includes(m.status) ? m.status : 'error',
    error: isObject(m.error) ? { code: str(m.error.code, 40), message: str(m.error.message, 500), ...(m.error.detail ? { detail: str(m.error.detail, 500) } : {}) } : null,
    timings: isObject(m.timings) ? Object.fromEntries(['totalMs', 'loadMs', 'promptTokens', 'promptMs', 'outputTokens', 'evalMs', 'tokensPerSecond', 'thinkMs'].map((k) => [k, num(m.timings[k])])) : {},
    doneReason: str(m.doneReason, 32), dropped: Number.isInteger(m.dropped) && m.dropped > 0 ? m.dropped : 0,
    ...stepsOf(m)
  };
}
/** Agent steps, only on replies that have them (plain chats keep their old shape). */
function stepsOf(m) {
  const steps = Array.isArray(m.steps) ? m.steps.slice(0, 200).map(cleanStep).filter(Boolean) : [];
  return steps.length ? { steps } : {};
}

/** @returns {{problems: string[], data: object}} */
function validateConversation(value, expectedId) {
  const problems = [];
  if (expectedId && value.id !== expectedId) problems.push('the conversation id did not match its file name');
  if (!Array.isArray(value.messages)) problems.push('messages was not a list');
  const messages = (Array.isArray(value.messages) ? value.messages : []).flatMap((m, i) => {
    const c = cleanMessage(m);
    if (!c) { problems.push(`message ${i} was not usable`); return []; }
    return [c];
  });
  return {
    problems,
    data: {
      schema: value.schema, id: expectedId || value.id, title: str(value.title, 200), createdAt: str(value.createdAt, 40),
      updatedAt: str(value.updatedAt, 40), modeId: typeof value.modeId === 'string' && ID.test(value.modeId) ? value.modeId : null,
      draft: str(value.draft, 200_000),
      draftImages: Array.isArray(value.draftImages) ? value.draftImages.filter((h) => typeof h === 'string' && HASH.test(h)).slice(0, 3) : [],
      agent: value.agent === true,
      workDir: typeof value.workDir === 'string' && value.workDir.startsWith('/') && !value.workDir.includes('\0') ? value.workDir.slice(0, 4096) : null,
      folders: Array.isArray(value.folders) ? [...new Set(value.folders.filter((p) => typeof p === 'string' && p.startsWith('/') && !p.includes('\0') && p.length <= 4096))].slice(0, 20) : [],
      messages
    }
  };
}

/**
 * One JSON file with the earlier app's safety rules: schema check and migrations, repair on load with a kept copy, a fallback
 * to the .bak, a lock after a failed read, and recovery that only renames.
 * @param {{file: string, kind: 'index' | 'conversation', label: string, validate: (v: object) => {problems: string[], data: object},
 *   schema?: number, migrations?: Record<number, (v: object) => object>, snapshotsOf: () => {day: string, file: string}[], log?: any}} opts
 */
function createJsonFile({ file, kind, label, validate, schema = SCHEMA, migrations = {}, snapshotsOf, log }) {
  const backup = `${file}.bak`;
  const name = path.basename(file);
  let lock = null;
  let repairs = { problems: [], kept: null };
  /** How the last successful read got its data: null (the file itself) or {from: 'backup', kept} */
  let recovered = null;

  const parse = (target) => {
    const stat = fs.statSync(target);
    if (stat.size > MAX_FILE_BYTES) throw new Error('too large');
    const value = JSON.parse(fs.readFileSync(target, 'utf8'));
    if (!isObject(value)) throw new Error('not a JSON object');
    return value;
  };

  function upgrade(value, source) {
    const found = value.schema;
    if (found === schema) return value;
    if (!Number.isInteger(found) || found < 1) throw new StoreError('unknown-schema', `${label} has no format version Ouh Llama understands (found ${JSON.stringify(found ?? null)}). It was left untouched.`, { found: found ?? null });
    if (found > schema) throw new StoreError('newer-schema', `${label} was made by a newer version of Ouh Llama (format ${found}; this version reads format ${schema}). Install the newer version to open it. The file was left untouched.`, { found, supported: schema });
    for (let n = found; n < schema; n++) if (typeof migrations[n] !== 'function') throw new StoreError('unknown-schema', `There is no upgrade for ${label} from format ${n}. The file was left untouched.`, { found });
    // Keep the file as it was before upgrading it.
    const kept = `${file}.before-schema${found + 1}-${stamp()}`;
    try { fs.copyFileSync(source, kept); fs.chmodSync(kept, 0o600); }
    catch { throw new StoreError('unknown-schema', `${label} needs an upgrade, but a copy could not be kept first. The file was left untouched.`, { found }); }
    let out = value;
    for (let n = found; n < schema; n++) { out = migrations[n](structuredClone(out)); out.schema = n + 1; }
    log?.info('store upgraded', { kind, status: `${found}->${schema}` });
    return out;
  }

  function repaired(value, source) {
    repairs = { problems: [], kept: null };
    const r = validate(value);
    if (!r.problems.length) return r.data;
    const kept = `${file}.before-repair-${stamp()}`;
    try { fs.copyFileSync(source, kept); fs.chmodSync(kept, 0o600); } catch { log?.warn('store repair copy failed', { kind }); }
    repairs = { problems: r.problems, kept: path.basename(kept) };
    log?.warn('store repaired on load', { kind, count: r.problems.length });
    return r.data;
  }

  const load = (target) => repaired(upgrade(parse(target), target), target);
  const fail = (error) => { lock = { kind: error.kind || 'damaged', message: error.message, ...(error.kept ? { kept: error.kept } : {}) }; log?.error('store locked', { kind, code: lock.kind }); throw error; };

  /** The file's data, the .bak's if the file is damaged, or null when it does not exist. Throws StoreError otherwise. */
  function read() {
    if (!fs.existsSync(file)) {
      // A crash between rename steps can leave only the .bak: use it rather than starting empty.
      if (!fs.existsSync(backup)) { lock = null; return null; }
    }
    recovered = null;
    try {
      if (!fs.existsSync(file)) throw new Error('missing');
      const value = load(file); lock = null; return value;
    } catch (error) {
      if (error instanceof StoreError) return fail(error);
      // Keep the damaged file for inspection, so the next save cannot overwrite the only copy.
      let kept = null;
      if (fs.existsSync(file)) {
        // One kept copy per distinct damaged content: reopening the same damaged file does not pile up copies.
        const dir = path.dirname(file);
        const bytes = fs.readFileSync(file);
        kept = fs.readdirSync(dir).find((n) => n.startsWith(`${name}.corrupt-`) && fs.readFileSync(path.join(dir, n)).equals(bytes)) || null;
        if (!kept) {
          kept = `${name}.corrupt-${stamp()}`;
          try { fs.copyFileSync(file, path.join(dir, kept)); fs.chmodSync(path.join(dir, kept), 0o600); } catch {}
        }
      }
      log?.error('store unreadable, trying backup', { kind });
      try {
        if (!fs.existsSync(backup)) throw new Error('no backup');
        const value = load(backup);
        // Put the good copy back in place, so the next save backs up good data, not the damaged file.
        fs.copyFileSync(backup, file); fs.chmodSync(file, 0o600);
        lock = null;
        recovered = { from: 'backup', kept };
        log?.warn('store recovered from backup', { kind });
        return value;
      } catch (error2) {
        if (error2 instanceof StoreError) return fail(error2);
        return fail(new StoreError('damaged', `${label} and its backup could not be read. Nothing has been overwritten${kept ? `; the damaged file was copied to ${kept}` : ''}.`, { kept }));
      }
    }
  }

  function write(payload) {
    if (!isObject(payload)) throw new Error('Refusing to save: data must be an object.');
    if (lock) throw new StoreError('locked', `Not saved: ${label} on disk could not be opened, so it is protected from being overwritten.`);
    if (payload.schema !== schema) throw new Error(`Refusing to save: data format ${JSON.stringify(payload.schema ?? null)} is not ${schema}.`);
    const text = JSON.stringify(payload, null, 1);
    if (Buffer.byteLength(text) > MAX_FILE_BYTES) throw new Error(`Refusing to save: ${label} would be larger than ${MAX_FILE_BYTES / 1024 / 1024} MB.`);
    atomicWrite(file, text);
    return true;
  }

  // ---- Recovery after a failed read. Nothing here deletes anything: replaced files are renamed and kept.
  function describe(target) {
    const stat = fs.statSync(target);
    const out = { modifiedAt: stat.mtime.toISOString(), bytes: stat.size };
    try {
      const value = upgrade(parse(target), target);
      return { ...out, readable: true, schema: value.schema, messages: Array.isArray(value.messages) ? value.messages.length : undefined, conversations: Array.isArray(value.conversations) ? value.conversations.length : undefined };
    } catch (error) { return { ...out, readable: false, reason: error.kind === 'newer-schema' ? 'made by a newer version' : error.kind === 'unknown-schema' ? 'unknown format' : 'damaged' }; }
  }

  /** Daily snapshots of this file (newest first), its .bak, and the kept damaged copies. */
  function recoveryOptions() {
    const dir = path.dirname(file);
    const snapshots = snapshotsOf().filter((s) => fs.existsSync(s.file)).map((s) => ({ day: s.day, ...describe(s.file) })).sort((a, b) => b.day.localeCompare(a.day));
    const kept = fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => n.startsWith(`${name}.corrupt-`) || n.startsWith(`${name}.set-aside-`) || n.startsWith(`${name}.bak.set-aside-`)).sort().reverse() : [];
    return { snapshots, kept, backup: fs.existsSync(backup) ? describe(backup) : null, lock };
  }

  /** Moves the file and its .bak out of the way (renamed, never deleted). */
  function setAside() {
    const tag = stamp(), moved = [];
    for (const f of [file, backup]) if (fs.existsSync(f)) { const to = `${f}.set-aside-${tag}`; fs.renameSync(f, to); moved.push(path.basename(to)); }
    return moved;
  }

  /** Puts the snapshot of `day` in place of the unusable file. */
  function restoreSnapshot(day) {
    const s = snapshotsOf().find((x) => x.day === day);
    if (!s || !DAY.test(String(day)) || !fs.existsSync(s.file)) throw new StoreError('not-found', 'That snapshot was not found.');
    const value = load(s.file); // throws for an unusable snapshot
    const moved = setAside();
    lock = null;
    write(value);
    log?.warn('store restored from snapshot', { kind });
    return { restored: day, moved };
  }

  /** "Start empty, keep the damaged files": they are renamed so a first run can begin. */
  function startEmpty() { const moved = setAside(); lock = null; log?.warn('store started empty', { kind }); return { moved }; }

  return { file, backup, read, write, recoveryOptions, restoreSnapshot, startEmpty, setAside, isLocked: () => !!lock, lockInfo: () => lock, lastRepairs: () => repairs, lastRecovery: () => recovered };
}

/**
 * @param {{paths: ReturnType<import('./paths.cjs').resolvePaths>, log?: any, today?: () => string, schema?: number,
 *   migrations?: typeof MIGRATIONS}} opts
 */
function createStore({ paths, log, today = localDay, schema = SCHEMA, migrations = MIGRATIONS }) {
  const dataDir = paths.data;
  const convDir = paths.conversations;
  const snapDir = paths.snapshots;

  const snapshotDays = () => (fs.existsSync(snapDir) ? fs.readdirSync(snapDir).filter((d) => DAY.test(d)).sort() : []);
  const rel = (file) => path.relative(dataDir, file);

  /** Before the first write of a day, copies index.json and every conversation file into snapshots/<day>/. */
  function snapshot() {
    const day = today();
    const target = path.join(snapDir, day);
    if (fs.existsSync(target) || !fs.existsSync(paths.index)) return;
    try {
      const temp = `${target}.tmp-${process.pid}`;
      fs.rmSync(temp, { recursive: true, force: true });
      mkdir(path.join(temp, 'conversations'));
      fs.copyFileSync(paths.index, path.join(temp, 'index.json'));
      if (fs.existsSync(convDir)) for (const n of fs.readdirSync(convDir).filter((x) => /^[A-Za-z0-9_-]{1,64}\.json$/.test(x))) fs.copyFileSync(path.join(convDir, n), path.join(temp, 'conversations', n));
      for (const f of walk(temp)) fs.chmodSync(f, 0o600);
      fs.renameSync(temp, target);
      const days = snapshotDays();
      for (const old of days.slice(0, Math.max(0, days.length - SNAPSHOTS_KEPT))) fs.rmSync(path.join(snapDir, old), { recursive: true, force: true });
    } catch { log?.warn('snapshot failed', { kind: 'snapshot' }); }
  }
  const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));

  const index = createJsonFile({
    file: paths.index, kind: 'index', label: 'The chat list (index.json)', validate: validateIndex, schema, migrations: migrations.index, log,
    snapshotsOf: () => snapshotDays().map((day) => ({ day, file: path.join(snapDir, day, rel(paths.index)) }))
  });
  /** @type {Map<string, ReturnType<typeof createJsonFile>>} */
  const files = new Map();
  function convFile(id) {
    if (typeof id !== 'string' || !ID.test(id)) throw new StoreError('bad-id', 'That is not a valid conversation id.');
    if (!files.has(id)) {
      const file = path.join(convDir, `${id}.json`);
      files.set(id, createJsonFile({
        file, kind: 'conversation', label: 'This conversation', validate: (v) => validateConversation(v, id), schema, migrations: migrations.conversation, log,
        snapshotsOf: () => snapshotDays().map((day) => ({ day, file: path.join(snapDir, day, rel(file)) }))
      }));
    }
    return files.get(id);
  }

  let state = null; // the index in memory once opened
  let lastStamp = 0;
  /** ISO time, strictly increasing within this process, so "most recently updated" is never a tie. */
  const nextStamp = () => { lastStamp = Math.max(Date.now(), lastStamp + 1); return new Date(lastStamp).toISOString(); };

  const emptyIndex = () => ({ schema, settings: cleanSettings({}), conversations: [] });

  /**
   * Opens the index. Conversation files missing from it (a crash between the two writes) are added back from their
   * own contents; summaries whose file is gone are kept but flagged. Throws the index's StoreError when it is locked.
   * @returns {{conversations: object[], settings: object, repairs: {problems: string[], kept: string | null}, orphans: number}}
   */
  function open() {
    mkdir(dataDir);
    state = index.read() || emptyIndex();
    let orphans = 0;
    const listed = new Set(state.conversations.map((c) => c.id));
    if (fs.existsSync(convDir)) {
      for (const n of fs.readdirSync(convDir)) {
        const m = /^([A-Za-z0-9_-]{1,64})\.json$/.exec(n);
        if (!m || listed.has(m[1])) continue;
        try { const c = convFile(m[1]).read(); if (c) { state.conversations.push(summaryOf(c)); orphans++; } } catch {}
      }
    }
    if (orphans) log?.warn('store found unlisted conversations', { count: orphans });
    return { conversations: list(), settings: { ...state.settings }, repairs: index.lastRepairs(), recovered: index.lastRecovery(), orphans };
  }

  const need = () => { if (!state) throw new Error('store not opened'); };

  function summaryOf(c) {
    const last = c.messages.at(-1);
    return cleanSummary({ id: c.id, title: c.title, createdAt: c.createdAt, updatedAt: c.updatedAt, messageCount: c.messages.length, modeId: c.modeId, preview: last ? last.content.replace(/\s+/g, ' ').trim().slice(0, 120) : '' });
  }

  /** Summaries, most recently updated first, with `missing: true` when the file is gone. */
  function list() {
    need();
    return state.conversations.map((c) => ({ ...c, missing: !fs.existsSync(path.join(convDir, `${c.id}.json`)) && !fs.existsSync(path.join(convDir, `${c.id}.json.bak`)) }))
      .sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
  }

  function saveIndex() {
    snapshot();
    index.write(state);
  }

  /** Loads one conversation; throws StoreError when it cannot be used (and locks it). */
  function load(id) {
    need();
    const c = convFile(id).read();
    if (!c) throw new StoreError('not-found', 'That conversation was not found.');
    return c;
  }

  /** Saves one conversation (validated and normalised) and its summary in the index. */
  function save(conversation) {
    need();
    if (!isObject(conversation)) throw new Error('Refusing to save: a conversation must be an object.');
    const f = convFile(conversation.id);
    const { data } = validateConversation({ ...conversation, schema }, conversation.id);
    data.schema = schema;
    const now = nextStamp();
    if (!data.createdAt) data.createdAt = now;
    data.updatedAt = now;
    if (index.isLocked()) throw new StoreError('locked', 'Not saved: the chat list could not be opened, so it is protected from being overwritten.');
    snapshot();
    f.write(data);
    const summary = summaryOf(data);
    const i = state.conversations.findIndex((c) => c.id === data.id);
    if (i >= 0) state.conversations[i] = summary; else state.conversations.push(summary);
    index.write(state);
    return { ...summary };
  }

  /** Deletes a conversation the person chose to delete (the daily snapshots still hold it for up to 7 days). */
  function remove(id) {
    need();
    const f = convFile(id);
    if (index.isLocked()) throw new StoreError('locked', 'Not saved: the chat list could not be opened, so it is protected from being overwritten.');
    snapshot();
    state.conversations = state.conversations.filter((c) => c.id !== id);
    if (state.settings.lastConversationId === id) state.settings.lastConversationId = null;
    index.write(state);
    for (const p of [f.file, f.backup]) fs.rmSync(p, { force: true });
    files.delete(id);
    return true;
  }

  /** Drops a conversation from the list without touching its files (used after setting a damaged one aside). */
  function forget(id) {
    need();
    convFile(id);
    if (index.isLocked()) throw new StoreError('locked', 'Not saved: the chat list could not be opened, so it is protected from being overwritten.');
    state.conversations = state.conversations.filter((c) => c.id !== id);
    if (state.settings.lastConversationId === id) state.settings.lastConversationId = null;
    saveIndex();
    return true;
  }

  /**
   * Local search over titles and message text: case- and accent-insensitive, every word must match somewhere in
   * the chat. Returns up to `limit` hits, most recent first, each with a short snippet around the first match.
   * Chats whose file cannot be read are matched by title only.
   */
  function search(query, limit = 50) {
    need();
    const words = fold(String(query || '')).split(/\s+/).filter(Boolean).slice(0, 8);
    if (!words.length) return [];
    const hits = [];
    for (const s of list()) {
      if (hits.length >= limit) break;
      let texts = [];
      if (!s.missing) { try { const c = convFile(s.id).isLocked() ? null : convFile(s.id).read(); texts = c ? c.messages.map((m) => m.content) : []; } catch {} }
      const title = fold(s.title), bodies = texts.map(fold);
      if (!words.every((w) => title.includes(w) || bodies.some((b) => b.includes(w)))) continue;
      const i = bodies.findIndex((b) => b.includes(words[0]));
      hits.push({ id: s.id, title: s.title, updatedAt: s.updatedAt, snippet: i >= 0 ? snippet(texts[i], bodies[i], words[0]) : '' });
    }
    return hits;
  }

  function settings() { need(); return { ...state.settings }; }
  function saveSettings(patch) {
    need();
    state.settings = cleanSettings({ ...state.settings, ...(isObject(patch) ? patch : {}) });
    saveIndex();
    return { ...state.settings };
  }

  /** Stores image bytes under their SHA-256; returns the hash. Identical images are stored once. */
  function putImage(bytes, mime) {
    const ext = IMAGE_TYPES[mime];
    if (!ext) throw new StoreError('bad-image', 'Only PNG, JPEG, WebP and GIF images can be attached.');
    if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > MAX_IMAGE_BYTES) throw new StoreError('bad-image', 'That image is empty or larger than 32 MB.');
    const hash = crypto.createHash('sha256').update(bytes).digest('hex');
    const file = path.join(paths.images, `${hash}.${ext}`);
    if (!fs.existsSync(file)) atomicWrite(file, bytes, { backup: false });
    return hash;
  }
  /** @returns {{bytes: Buffer, mime: string} | null} */
  function getImage(hash) {
    if (typeof hash !== 'string' || !HASH.test(hash)) return null;
    for (const [mime, ext] of Object.entries(IMAGE_TYPES)) {
      const file = path.join(paths.images, `${hash}.${ext}`);
      if (!fs.existsSync(file)) continue;
      const bytes = fs.readFileSync(file);
      // Content addressing doubles as an integrity check.
      if (crypto.createHash('sha256').update(bytes).digest('hex') !== hash) return null;
      return { bytes, mime };
    }
    return null;
  }

  return {
    open, list, load, save, remove, forget, search, settings, saveSettings, putImage, getImage,
    index, conversation: convFile, snapshotDays
  };
}

module.exports = { createStore, createJsonFile, atomicWrite, validateIndex, validateConversation, StoreError, SCHEMA, SNAPSHOTS_KEPT, MIGRATIONS };
