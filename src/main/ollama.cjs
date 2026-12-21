// Loopback-only HTTP to Ollama. Ported from an earlier Electron app src/main/llm/ollama.cjs (baseUrl, status, cancel) and
// tightened for Ouh Llama:
// - only `http://127.0.0.1:<port>`, `http://localhost:<port>` or `http://[::1]:<port>`, matched on the raw
//   string, so encoded forms (`2130706433`, `0x7f.1`, `localhost.evil.com`, userinfo, paths) never pass;
// - `localhost` is connected as 127.0.0.1, so /etc/hosts or DNS cannot send traffic elsewhere;
// - requests go through node:http with a private Agent: proxy variables (HTTP_PROXY, NODE_USE_ENV_PROXY) are
//   never consulted, and node:http never follows redirects; any 3xx is refused as `redirect` (fetch's
//   `redirect: 'error'`, enforced here rather than trusted to a library);
// - errors are TransportError with a fixed `code` and a user-facing message: no URLs, bodies or paths.
const http = require('node:http');

const DEFAULT_ENDPOINT = 'http://127.0.0.1:11434';
const PROBE_TIMEOUT_MS = 4000;
const SHOW_TIMEOUT_MS = 15000;
const MAX_JSON_BYTES = 8 * 1024 * 1024;
const ENDPOINT = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):([0-9]{1,5})\/?$/;
const MODEL_NAME = /^[a-z0-9][a-z0-9._\-/]{0,199}(:[a-z0-9._\-]{1,128})?$/i;

const MESSAGES = {
  'invalid-endpoint': 'Only a local Ollama address (http://127.0.0.1:<port>) is allowed.',
  'invalid-model': 'That is not a valid model name.',
  unreachable: 'Ollama is not running on this computer.',
  timeout: 'Ollama took too long to answer.',
  redirect: 'Ollama answered with a redirect, which Ouh Llama does not follow.',
  'model-missing': 'That model is not installed.',
  http: 'Ollama returned an error.',
  'bad-response': 'Ollama sent a response Ouh Llama could not read.',
  cancelled: 'The request was cancelled.',
  incomplete: 'Ollama stopped before finishing the reply.',
  interrupted: 'The connection to Ollama was lost during the reply.',
  'ollama-error': 'Ollama reported an error during the reply.'
};

class TransportError extends Error {
  /** @param {keyof MESSAGES} code @param {{status?: number, detail?: string}} [extra] */
  constructor(code, { status, detail } = {}) {
    super(MESSAGES[code] || MESSAGES.http);
    this.name = 'TransportError';
    this.code = code;
    if (status) this.status = status;
    // Ollama's own error text (e.g. "model 'x' not found"), capped; shown to the user, never logged.
    if (detail) this.detail = String(detail).slice(0, 300);
  }
}

/**
 * Validates an Ollama endpoint and returns its normalised origin.
 * @param {string} endpoint
 * @returns {{origin: string, host: string, port: number}}
 */
function parseEndpoint(endpoint) {
  const match = ENDPOINT.exec(String(endpoint ?? ''));
  const port = match ? Number(match[2]) : 0;
  if (!match || port < 1 || port > 65535 || String(port) !== match[2]) throw new TransportError('invalid-endpoint');
  const host = match[1] === '[::1]' ? '::1' : '127.0.0.1';
  return { origin: host === '::1' ? `http://[::1]:${port}` : `http://127.0.0.1:${port}`, host, port };
}

/** @param {string} endpoint @returns {string} */
const baseUrl = (endpoint) => parseEndpoint(endpoint).origin;

/** The endpoint to use: LC_OLLAMA_URL (tests, mock Ollama) or the default. Validated. */
const resolveEndpoint = (env = process.env) => baseUrl(env.LC_OLLAMA_URL || DEFAULT_ENDPOINT);

/**
 * @param {{log?: ReturnType<import('./log.cjs').createLogger>}} [opts]
 */
function createOllama({ log } = {}) {
  // A private agent: never the global one, which Node may wrap with an env-configured proxy.
  const agent = new http.Agent({ keepAlive: true, maxSockets: 8 });
  /** @type {Map<string, AbortController>} */
  const inflight = new Map();

  /**
   * One HTTP request. Resolves with the live response (status 200–299, body unread) for streaming callers.
   * @param {string} endpoint
   * @param {{method?: string, route: string, body?: unknown, signal?: AbortSignal, timeoutMs?: number}} opts
   * @returns {Promise<import('node:http').IncomingMessage>}
   */
  function request(endpoint, { method = 'GET', route, body, signal, timeoutMs }) {
    const { host, port } = parseEndpoint(endpoint);
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const signals = [signal, timeoutMs ? AbortSignal.timeout(timeoutMs) : null].filter(Boolean);
    const combined = signals.length ? AbortSignal.any(signals) : undefined;
    return new Promise((resolve, reject) => {
      if (combined?.aborted) return reject(abortError(combined));
      const req = http.request({
        host, port, method, path: route, agent, signal: combined,
        headers: { accept: 'application/json, application/x-ndjson', ...(payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {}) }
      }, async (res) => {
        const status = res.statusCode || 0;
        if (status >= 300 && status < 400) { res.resume(); return reject(new TransportError('redirect', { status })); }
        if (status >= 200 && status < 300) { res.lcSignal = combined; return resolve(res); }
        let detail = '';
        try { detail = JSON.parse((await readBody(res, 64 * 1024)).toString('utf8'))?.error || ''; } catch {}
        reject(new TransportError(status === 404 ? 'model-missing' : 'http', { status, detail }));
      });
      req.on('error', () => reject(combined?.aborted ? abortError(combined) : new TransportError('unreachable')));
      req.end(payload || undefined);
    });
  }

  /** Reads a JSON response, capped. */
  async function json(endpoint, opts) {
    const res = await request(endpoint, opts);
    let buffer;
    try { buffer = await readBody(res, MAX_JSON_BYTES); }
    catch (error) { throw error instanceof TransportError ? error : res.lcSignal?.aborted ? abortError(res.lcSignal) : new TransportError('bad-response'); }
    try { return JSON.parse(buffer.toString('utf8')); } catch { throw new TransportError('bad-response'); }
  }

  /** Installed model names from /api/tags. */
  async function tags(endpoint) {
    const list = await json(endpoint, { route: '/api/tags', timeoutMs: PROBE_TIMEOUT_MS });
    return (Array.isArray(list?.models) ? list.models : []).map((m) => m?.name || m?.model).filter((n) => typeof n === 'string');
  }

  /**
   * Probes the running service; never starts, stops or changes it, and never throws.
   * @returns {Promise<{running: true, version: string, models: string[]} | {running: false, code: string, error: string, models: []}>}
   */
  async function status(endpoint) {
    const started = Date.now();
    try {
      const [version, models] = await Promise.all([json(endpoint, { route: '/api/version', timeoutMs: PROBE_TIMEOUT_MS }), tags(endpoint)]);
      log?.info('ollama status', { status: 'running', count: models.length, durationMs: Date.now() - started });
      return { running: true, version: typeof version?.version === 'string' ? version.version : '', models };
    } catch (error) {
      const e = error instanceof TransportError ? error : new TransportError('bad-response');
      log?.warn('ollama status', { status: 'down', code: e.code, durationMs: Date.now() - started });
      return { running: false, code: e.code, error: e.message, models: [] };
    }
  }

  /**
   * What a model can do, from /api/show (e.g. ['completion', 'vision', 'tools', 'thinking']).
   * @param {string} endpoint @param {string} model
   * @returns {Promise<{model: string, capabilities: string[], family: string, parameterSize: string}>}
   */
  async function show(endpoint, model) {
    if (!MODEL_NAME.test(String(model || ''))) throw new TransportError('invalid-model');
    const info = await json(endpoint, { method: 'POST', route: '/api/show', body: { model }, timeoutMs: SHOW_TIMEOUT_MS });
    const capabilities = Array.isArray(info?.capabilities) ? info.capabilities.filter((c) => typeof c === 'string') : [];
    return { model, capabilities, family: String(info?.details?.family || ''), parameterSize: String(info?.details?.parameter_size || '') };
  }

  /**
   * Models loaded in memory, from /api/ps: how much of each sits in GPU memory (size_vram) versus in total (size).
   * Probe only. @returns {Promise<{name: string, size: number, sizeVram: number}[]>}
   */
  async function ps(endpoint) {
    const r = await json(endpoint, { route: '/api/ps', timeoutMs: PROBE_TIMEOUT_MS });
    return (Array.isArray(r?.models) ? r.models : []).flatMap((m) => {
      const name = m?.name || m?.model;
      if (typeof name !== 'string') return [];
      const n = (v) => (Number.isFinite(v) && v >= 0 ? v : 0);
      return [{ name, size: n(m.size), sizeVram: n(m.size_vram) }];
    });
  }

  /** Registers an AbortController under requestId for cancel(); returns it and a release function. */
  function track(requestId) {
    const controller = new AbortController();
    if (requestId) { inflight.get(requestId)?.abort(); inflight.set(requestId, controller); }
    return { controller, release: () => { if (requestId && inflight.get(requestId) === controller) inflight.delete(requestId); } };
  }

  /** Aborts an in-flight request. Returns whether one was found. */
  function cancel(requestId) {
    const controller = inflight.get(requestId);
    inflight.delete(requestId);
    controller?.abort();
    return !!controller;
  }

  const close = () => { for (const c of inflight.values()) c.abort(); inflight.clear(); agent.destroy(); };

  return { request, json, tags, status, show, ps, track, cancel, close };
}

function abortError(signal) {
  return signal.reason?.name === 'TimeoutError' ? new TransportError('timeout') : new TransportError('cancelled');
}

/** Reads a response body into a Buffer, failing past `limit` bytes. */
async function readBody(res, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of res) {
    size += chunk.length;
    if (size > limit) { res.destroy(); throw new TransportError('bad-response'); }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

module.exports = { createOllama, baseUrl, parseEndpoint, resolveEndpoint, TransportError, DEFAULT_ENDPOINT, MODEL_NAME };
