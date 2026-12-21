// IPC handlers for the renderer, kept free of Electron so they can be unit-tested. main.cjs registers them with
// ipcMain.handle after checking the sender frame. Every argument is validated here; failures return
// { ok: false, code, message } with fixed text, never a stack, path or raw exception.
const { describeModes, modeById, MODES } = require('./modes.cjs');
const { fitContext } = require('./context.cjs');
const { POLICY, HASH, imageSize, imageTokens } = require('./images.cjs');
const fs = require('node:fs');
const path = require('node:path');

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_MESSAGES = 400;
const MAX_CONTENT = 200_000; // characters per message
const MAX_TOTAL = 2_000_000; // characters per request
const CAPS_TTL_MS = 60_000;

const FAIL = {
  'bad-args': 'Ouh Llama could not send that request.',
  busy: 'This chat is already answering. Stop it first.',
  'too-long': 'That message is too long for one turn (about 9,000 characters at most). Shorten it or split it up.',
  'unknown-request': 'That request has already finished.',
  'busy-pull': 'That model is already being installed.',
  'too-long-images': 'That message and its images don\'t fit in one turn. Remove an image or shorten the text.',
  'image-missing': 'An attached image is missing from the data folder. Remove it and attach it again.',
  'no-vision': 'This mode\'s model can\'t read images. Choose a mode that can, or remove the images.',
  'no-tools': 'This mode\'s model can\'t use tools, so Agent can\'t work with it. Choose another mode, or turn Agent off.',
  'no-folder': 'The working folder doesn\'t exist or isn\'t a folder any more. Choose another folder.',
  'no-agent': 'Agent mode isn\'t available.'
};

class IpcError extends Error {
  constructor(code) { super(FAIL[code] || FAIL['bad-args']); this.code = code; }
}

const plain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
const onlyKeys = (v, keys) => plain(v) && Object.keys(v).every((k) => keys.includes(k));

/**
 * chat.send arguments: { requestId, conversationId, modeId, messages: [{role: 'user'|'assistant', content}],
 * agent?: {workDir} } — agent turns the reply into an Agent-mode turn working in that folder.
 */
function validateSend(args) {
  if (!onlyKeys(args, ['requestId', 'conversationId', 'modeId', 'messages', 'agent'])) throw new IpcError('bad-args');
  const { requestId, conversationId, modeId, messages } = args;
  let agent = null;
  if (args.agent !== undefined) {
    const a = args.agent;
    const okPath = (p) => typeof p === 'string' && p.length <= 4096 && !p.includes('\0') && path.isAbsolute(p);
    if (!onlyKeys(a, ['workDir', 'folders', 'allowFiles']) || !okPath(a.workDir)) throw new IpcError('bad-args');
    if (a.allowFiles !== undefined && typeof a.allowFiles !== 'boolean') throw new IpcError('bad-args');
    if (a.folders !== undefined && (!Array.isArray(a.folders) || a.folders.length > 20 || !a.folders.every(okPath))) throw new IpcError('bad-args');
    const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
    if (!isDir(a.workDir)) throw new IpcError('no-folder');
    // Extra folders the person gave this chat; one that has gone missing is left out rather than blocking the turn.
    const folders = [...new Set((a.folders || []).map((p) => path.resolve(p)))].filter((p) => p !== path.resolve(a.workDir) && isDir(p));
    agent = { workDir: path.resolve(a.workDir), folders, allowFiles: a.allowFiles === true };
  }
  if (typeof requestId !== 'string' || !ID.test(requestId)) throw new IpcError('bad-args');
  if (typeof conversationId !== 'string' || !ID.test(conversationId)) throw new IpcError('bad-args');
  const mode = typeof modeId === 'string' ? modeById(modeId) : undefined;
  if (!mode) throw new IpcError('bad-args');
  if (!Array.isArray(messages) || messages.length < 1 || messages.length > MAX_MESSAGES) throw new IpcError('bad-args');
  let total = 0;
  const clean = messages.map((m) => {
    // The renderer may send only user and assistant turns; system prompts are main's business. Images are hashes of
    // files already in the store (at most 3, user turns only); main reads the bytes itself.
    if (!onlyKeys(m, ['role', 'content', 'images']) || !['user', 'assistant'].includes(m.role)) throw new IpcError('bad-args');
    if (typeof m.content !== 'string' || m.content.length > MAX_CONTENT) throw new IpcError('bad-args');
    if (m.images !== undefined && (m.role !== 'user' || !Array.isArray(m.images) || m.images.length > POLICY.maxPerMessage || !m.images.every((h) => typeof h === 'string' && HASH.test(h)))) throw new IpcError('bad-args');
    total += m.content.length;
    return m.images?.length ? { role: m.role, content: m.content, images: [...m.images] } : { role: m.role, content: m.content };
  });
  const last = clean.at(-1);
  if (total > MAX_TOTAL || last.role !== 'user' || (!last.content.trim() && !last.images?.length)) throw new IpcError('bad-args');
  return { requestId, conversationId, mode, messages: clean, agent };
}

/** agent.approve arguments: the person's answer to a waiting step. */
function validateApprove(args) {
  if (!onlyKeys(args, ['requestId', 'stepId', 'decision', 'command'])) throw new IpcError('bad-args');
  const { requestId, stepId, decision, command } = args;
  if (typeof requestId !== 'string' || !ID.test(requestId) || typeof stepId !== 'string' || !/^s\d{1,4}$/.test(stepId)) throw new IpcError('bad-args');
  if (!['once', 'chat', 'deny'].includes(decision)) throw new IpcError('bad-args');
  if (command !== undefined && (typeof command !== 'string' || command.length > 256 * 1024 || command.includes('\0'))) throw new IpcError('bad-args');
  return { requestId, stepId, decision, ...(command !== undefined ? { command } : {}) };
}

function validateStop(args) {
  if (!onlyKeys(args, ['requestId']) || typeof args.requestId !== 'string' || !ID.test(args.requestId)) throw new IpcError('bad-args');
  return args.requestId;
}

/** A link from a reply that the person asked to open: http(s) only, no credentials, at most 2048 characters. */
function validateExternal(url) {
  if (typeof url !== 'string' || url.length > 2048 || !/^https?:\/\/\S+$/i.test(url)) throw new IpcError('bad-args');
  let u;
  try { u = new URL(url); } catch { throw new IpcError('bad-args'); }
  if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || !u.hostname) throw new IpcError('bad-args');
  return u.href;
}

/** Text for the clipboard (Copy on a reply or a code block). */
function validateCopy(text) {
  if (typeof text !== 'string' || text.length > MAX_TOTAL) throw new IpcError('bad-args');
  return text;
}

const WINDOW_ACTIONS = ['minimize', 'maximize', 'close'];
function validateWindow(action) {
  if (!WINDOW_ACTIONS.includes(action)) throw new IpcError('bad-args');
  return action;
}

/** Wraps a handler so it never throws across IPC. */
const safe = (log, name, fn) => async (...args) => {
  try { return { ok: true, ...(await fn(...args)) }; }
  catch (error) {
    const code = error instanceof IpcError ? error.code : 'bad-args';
    log?.warn('ipc rejected', { kind: name, code });
    return { ok: false, code, message: FAIL[code] || FAIL['bad-args'] };
  }
};

/** models.pull / models.cancel arguments: {model} where model is one of the presets' tags, never anything else. */
function validateModel(args) {
  if (!onlyKeys(args, ['model']) || typeof args.model !== 'string' || !MODES.some((m) => m.model === args.model)) throw new IpcError('bad-args');
  return args.model;
}

/**
 * @param {{ollama: any, chat: ReturnType<import('./chat-stream.cjs').createChatStream>, endpoint: string,
 *   puller?: ReturnType<import('./pull.cjs').createPuller>, images?: {getImage: (hash: string) => {bytes: Buffer, mime: string} | null},
 *   log?: any, now?: () => number}} deps
 */
function createIpc({ ollama, chat, agent, endpoint, puller, images, log, now = Date.now }) {
  /** conversationId → requestId of the turn in flight (one per conversation). */
  const active = new Map();
  /** requestId → promise of the stream result (for tests and shutdown; never sent over IPC). */
  const turns = new Map();
  let caps = { at: 0, byModel: {} };

  async function capabilities(installed) {
    if (now() - caps.at < CAPS_TTL_MS) return caps.byModel;
    const byModel = {};
    const wanted = [...new Set(MODES.map((m) => m.model))].filter((m) => installed.includes(m));
    await Promise.all(wanted.map(async (model) => {
      try { byModel[model] = (await ollama.show(endpoint, model)).capabilities; } catch {}
    }));
    caps = { at: now(), byModel };
    return byModel;
  }

  const status = safe(log, 'status', async () => {
    const s = await ollama.status(endpoint);
    const byModel = s.running ? await capabilities(s.models) : {};
    if (!s.running) caps = { at: 0, byModel: {} };
    return {
      running: s.running,
      version: s.running ? s.version : '',
      code: s.running ? null : s.code,
      host: new URL(endpoint).hostname.replace(/^\[|\]$/g, ''),
      modes: describeModes(s.models, byModel)
    };
  });

  /**
   * Starts a turn and returns at once; events go to `deliver(event)` (the sender's webContents).
   * @param {(event: object) => void} deliver
   */
  const send = (deliver) => safe(log, 'chat.send', async (args) => {
    const { requestId, conversationId, mode, messages: requested, agent: agentArgs } = validateSend(args);
    if (active.has(conversationId)) throw new IpcError('busy');
    if (agentArgs) {
      if (!agent) throw new IpcError('no-agent');
      const c = caps.byModel?.[mode.model];
      if (Array.isArray(c) && !c.includes('tools')) throw new IpcError('no-tools');
    }
    // A model without vision: the latest turn's images are refused with an action; older turns go as text only.
    const modelCaps = caps.byModel?.[mode.model];
    const textOnly = Array.isArray(modelCaps) && !modelCaps.includes('vision');
    if (textOnly && requested.at(-1).images?.length) throw new IpcError('no-vision');
    const all = requested.map((m) => {
      if (!m.images?.length || textOnly) return { role: m.role, content: m.content };
      const loaded = m.images.map((hash) => {
        const img = images?.getImage(hash);
        const size = img && imageSize(img.bytes, img.mime);
        if (!size) throw new IpcError('image-missing');
        return { b64: img.bytes.toString('base64'), tokens: imageTokens(size) };
      });
      return { role: m.role, content: m.content, images: loaded.map((i) => i.b64), imageTokens: loaded.reduce((n, i) => n + i.tokens, 0) };
    });
    // Keep the latest user turn inside num_ctx; older turns are dropped oldest-first (src/main/context.cjs).
    const fit = fitContext(all);
    if (!fit.ok) throw new IpcError(all.at(-1).images?.length ? 'too-long-images' : 'too-long');
    const messages = fit.messages.map(({ imageTokens: _t, ...m }) => m);
    const { dropped } = fit;
    active.set(conversationId, requestId);
    const onEvent = (event) => deliver({ ...event, modeId: mode.id, model: mode.model });
    const started = agentArgs
      ? agent.run({ endpoint, requestId, conversationId, model: mode.model, think: mode.think, messages, workDir: agentArgs.workDir, folders: agentArgs.folders, allowFiles: agentArgs.allowFiles, deliver: onEvent })
      : chat.stream({ endpoint, requestId, conversationId, model: mode.model, think: mode.think, messages, onEvent });
    const finished = started.catch(() => deliver({ type: 'error', requestId, conversationId, code: 'bad-response', message: 'Ouh Llama could not send that request.' }))
      .finally(() => { if (active.get(conversationId) === requestId) active.delete(conversationId); turns.delete(requestId); });
    turns.set(requestId, finished);
    return { requestId, model: mode.model, dropped };
  });

  const stop = safe(log, 'chat.stop', async (args) => {
    const requestId = validateStop(args);
    // An agent turn may be between model rounds (a command running, a step waiting): its own cancel ends that too.
    const stoppedAgent = agent?.cancel(requestId) || false;
    const stoppedStream = ollama.cancel(requestId);
    if (!stoppedAgent && !stoppedStream) throw new IpcError('unknown-request');
    return { requestId };
  });

  const approve = safe(log, 'agent.approve', async (args) => {
    const a = validateApprove(args);
    if (!agent || !agent.approve(a)) throw new IpcError('unknown-request');
    return { requestId: a.requestId, stepId: a.stepId };
  });

  /** model → requestId of its install in flight */
  const pulls = new Map();

  /**
   * Installs one preset's model (only when the person asks; never automatically). Returns at once; progress and
   * the outcome go to `deliver(event)`.
   */
  const pull = (deliver) => safe(log, 'models.pull', async (args) => {
    const model = validateModel(args);
    if (!puller) throw new IpcError('bad-args');
    if (pulls.has(model)) throw new IpcError('busy-pull');
    const requestId = `pull-${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
    pulls.set(model, requestId);
    const finished = puller.pull({ endpoint, model, requestId, onEvent: deliver })
      .catch(() => deliver({ type: 'error', model, requestId, code: 'bad-response', message: 'Ouh Llama could not install that model.' }))
      .finally(() => { pulls.delete(model); caps = { at: 0, byModel: {} }; turns.delete(requestId); });
    turns.set(requestId, finished);
    return { requestId, model };
  });

  const cancelPull = safe(log, 'models.cancel', async (args) => {
    const model = validateModel(args);
    const requestId = pulls.get(model);
    if (!requestId || !ollama.cancel(requestId)) throw new IpcError('unknown-request');
    return { model };
  });

  /**
   * Where a model runs right now (for the mascot's "sweating" state): the share of it in GPU memory. Called once per
   * turn when the first tokens arrive, never on a timer.
   */
  const ps = safe(log, 'models.ps', async (model) => {
    if (typeof model !== 'string' || !MODES.some((m) => m.model === model)) throw new IpcError('bad-args');
    let list = [];
    try { list = await ollama.ps(endpoint); } catch {}
    const m = list.find((x) => x.name === model);
    return { loaded: !!m, gpuShare: m && m.size ? Math.round((m.sizeVram / m.size) * 100) / 100 : null };
  });

  /** Resolves when the turn has ended (immediately if unknown). */
  const settled = (requestId) => turns.get(requestId) || Promise.resolve();

  return { status, send, stop, approve, pull, cancelPull, ps, pulls, active, settled };
}

module.exports = { createIpc, validateSend, validateApprove, validateStop, validateWindow, validateExternal, validateCopy, validateModel, IpcError, WINDOW_ACTIONS, FAIL };
