// Streams one /api/chat reply from Ollama as NDJSON. New for Ouh Llama (the earlier app's chat() was stream:false); the
// line loop follows pull(). Contract (Day 3):
// - bytes go through one streaming TextDecoder, so a UTF-8 character split across chunks is never mangled;
// - lines are buffered until '\n', so a JSON object split across chunks parses once whole;
// - an `{error}` line, a non-200 status, a malformed line or an over-long line ends the turn as an error;
// - the body ending without `done: true` (premature EOF) or the socket dropping is an error too;
// - the abort controller stays registered (cancel(requestId) works) until the body has ended, not just the headers;
// - every event carries requestId and conversationId; after the terminal event nothing else is emitted;
// - partial content and thinking are kept in every outcome (done, error, cancelled).
const { TransportError, MODEL_NAME, parseEndpoint } = require('./ollama.cjs');

const DEFAULT_NUM_CTX = 4096;
const IDLE_TIMEOUT_MS = 300000; // no byte for 5 minutes (a cold model load can take a while)
const MAX_LINE_BYTES = 4 * 1024 * 1024;
const ROLES = new Set(['system', 'user', 'assistant', 'tool']);
const MAX_TOOL_CALLS = 8; // per reply round
const ID = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * @typedef {{totalMs: number, loadMs: number, promptTokens: number, promptMs: number, outputTokens: number,
 *   evalMs: number, tokensPerSecond: number | null, doneReason: string}} Metrics
 * @typedef {{type: 'content' | 'thinking', text: string} | {type: 'done', metrics: Metrics}
 *   | {type: 'error', code: string, message: string, detail?: string} | {type: 'cancelled'}} StreamEventBody
 * @typedef {StreamEventBody & {requestId: string, conversationId: string}} StreamEvent
 * @typedef {{status: 'done' | 'error' | 'cancelled', content: string, thinking: string, metrics: Metrics | null,
 *   error: {code: string, message: string, detail?: string} | null, toolCalls: object[]}} StreamResult
 */

const ns = (v) => (Number.isFinite(v) && v >= 0 ? v / 1e6 : 0);
const int = (v) => (Number.isInteger(v) && v >= 0 ? v : 0);

/** @returns {Metrics} */
function metricsFrom(line) {
  const outputTokens = int(line.eval_count), evalMs = ns(line.eval_duration);
  return {
    totalMs: Math.round(ns(line.total_duration)), loadMs: Math.round(ns(line.load_duration)),
    promptTokens: int(line.prompt_eval_count), promptMs: Math.round(ns(line.prompt_eval_duration)),
    outputTokens, evalMs: Math.round(evalMs),
    tokensPerSecond: outputTokens && evalMs ? Math.round((outputTokens / (evalMs / 1000)) * 10) / 10 : null,
    doneReason: typeof line.done_reason === 'string' ? line.done_reason.slice(0, 32) : ''
  };
}

/** Validates and copies the request; throws TransportError('invalid-model') or TypeError on anything unexpected. */
function buildBody({ model, messages, think, options, tools }) {
  if (!MODEL_NAME.test(String(model || ''))) throw new TransportError('invalid-model');
  if (!Array.isArray(messages) || messages.length === 0) throw new TypeError('messages must be a non-empty array');
  const clean = messages.map((m) => {
    if (!m || !ROLES.has(m.role) || typeof m.content !== 'string') throw new TypeError('invalid message');
    const out = { role: m.role, content: m.content };
    // Agent mode: an assistant turn that asked for tools, and the tools' results (role "tool").
    if (m.tool_calls !== undefined) {
      if (m.role !== 'assistant' || !Array.isArray(m.tool_calls)) throw new TypeError('invalid tool_calls');
      out.tool_calls = m.tool_calls.map((c) => ({ function: { name: String(c?.function?.name || ''), arguments: c?.function?.arguments ?? {} } }));
    }
    if (m.role === 'tool') {
      if (typeof m.tool_name !== 'string' || !m.tool_name) throw new TypeError('invalid tool message');
      out.tool_name = m.tool_name;
    }
    if (m.images !== undefined) {
      if (!Array.isArray(m.images) || !m.images.every((i) => typeof i === 'string')) throw new TypeError('invalid images');
      out.images = m.images;
    }
    return out;
  });
  const body = { model, messages: clean, stream: true, options: { num_ctx: DEFAULT_NUM_CTX, ...(options || {}) } };
  if (tools !== undefined) {
    if (!Array.isArray(tools) || !tools.every((t) => t?.type === 'function' && typeof t.function?.name === 'string')) throw new TypeError('invalid tools');
    body.tools = tools;
  }
  if (think !== undefined) {
    if (typeof think !== 'boolean' && !['low', 'medium', 'high'].includes(think)) throw new TypeError('invalid think');
    body.think = think;
  }
  return body;
}

/**
 * @param {{ollama: ReturnType<import('./ollama.cjs').createOllama>, log?: ReturnType<import('./log.cjs').createLogger>,
 *   idleTimeoutMs?: number}} deps
 */
function createChatStream({ ollama, log, idleTimeoutMs = IDLE_TIMEOUT_MS }) {
  /**
   * Streams one reply. Throws only for invalid arguments (before any request); otherwise resolves with the
   * outcome once the body has ended.
   * @param {{endpoint: string, requestId: string, conversationId: string, model: string,
   *   messages: {role: string, content: string, images?: string[]}[], think?: boolean | 'low' | 'medium' | 'high',
   *   options?: Record<string, number>, onEvent?: (event: StreamEvent) => void}} args
   * @returns {Promise<StreamResult>}
   */
  async function stream({ endpoint, requestId, conversationId, model, messages, think, options, tools, onEvent = () => {} }) {
    if (!ID.test(String(requestId)) || !ID.test(String(conversationId))) throw new TypeError('invalid ids');
    parseEndpoint(endpoint);
    const body = buildBody({ model, messages, think, options, tools });
    const { controller, release } = ollama.track(requestId);
    const started = Date.now();
    let content = '', thinking = '', metrics = null, finished = false;
    /** Tool calls the model asked for in this reply (agent mode). */
    const toolCalls = [];

    const emit = (event) => { if (!finished) { try { onEvent({ ...event, requestId, conversationId }); } catch {} } };
    /** Ends the turn exactly once. */
    const finish = (status, error = null) => {
      emit(status === 'done' ? { type: 'done', metrics } : status === 'cancelled' ? { type: 'cancelled' } : { type: 'error', ...error });
      finished = true;
      log?.[status === 'error' ? 'warn' : 'info']('chat end', { requestId, conversationId, model, status, code: error?.code, count: metrics?.outputTokens, durationMs: Date.now() - started });
      return { status, content, thinking, metrics, error, toolCalls };
    };
    const toError = (e) => ({ code: e.code, message: e.message, ...(e.detail ? { detail: e.detail } : {}) });

    // Idle timer: aborts with a TimeoutError reason when no bytes arrive for idleTimeoutMs.
    let idle = null;
    const idleAbort = new AbortController();
    const touch = () => { clearTimeout(idle); idle = setTimeout(() => idleAbort.abort(new DOMException('idle', 'TimeoutError')), idleTimeoutMs); };
    const signal = AbortSignal.any([controller.signal, idleAbort.signal]);
    const failure = (fallback) => (controller.signal.aborted ? 'cancelled' : idleAbort.signal.aborted ? new TransportError('timeout') : fallback);

    try {
      touch();
      let res;
      try { res = await ollama.request(endpoint, { method: 'POST', route: '/api/chat', body, signal }); }
      catch (e) {
        const f = failure(e instanceof TransportError ? e : new TransportError('unreachable'));
        return f === 'cancelled' ? finish('cancelled') : finish('error', toError(f));
      }

      const decoder = new TextDecoder('utf-8', { fatal: false });
      let buffer = '', done = false;
      /** Handles one complete line; returns an error to stop, or null. */
      const handle = (raw) => {
        const line = raw.trim();
        if (!line) return null;
        let event;
        try { event = JSON.parse(line); } catch { return new TransportError('bad-response'); }
        if (!event || typeof event !== 'object') return new TransportError('bad-response');
        if (event.error) return new TransportError('ollama-error', { detail: String(event.error) });
        const t = event.message?.thinking, c = event.message?.content;
        if (typeof t === 'string' && t) { thinking += t; emit({ type: 'thinking', text: t }); }
        if (typeof c === 'string' && c) { content += c; emit({ type: 'content', text: c }); }
        const calls = event.message?.tool_calls;
        if (Array.isArray(calls)) for (const call of calls) if (call?.function?.name && toolCalls.length < MAX_TOOL_CALLS) toolCalls.push({ function: { name: String(call.function.name).slice(0, 64), arguments: call.function.arguments ?? {} } });
        if (event.done === true) { metrics = metricsFrom(event); done = true; }
        return null;
      };

      try {
        for await (const chunk of res) {
          touch();
          if (done) continue; // drain anything after the final line
          buffer += decoder.decode(chunk, { stream: true });
          let nl;
          while (!done && (nl = buffer.indexOf('\n')) >= 0) {
            const problem = handle(buffer.slice(0, nl));
            buffer = buffer.slice(nl + 1);
            if (problem) { res.destroy(); return finish('error', toError(problem)); }
          }
          if (buffer.length > MAX_LINE_BYTES) { res.destroy(); return finish('error', toError(new TransportError('bad-response'))); }
        }
        buffer += decoder.decode(); // flush a trailing partial character
        if (!done && buffer.trim()) {
          const problem = handle(buffer);
          if (problem) return finish('error', toError(problem));
        }
      } catch {
        const f = failure(new TransportError('interrupted'));
        return f === 'cancelled' ? finish('cancelled') : finish('error', toError(f));
      }
      if (controller.signal.aborted && !done) return finish('cancelled');
      if (!done) return finish('error', toError(new TransportError('incomplete')));
      return finish('done');
    } finally {
      clearTimeout(idle);
      release(); // only now: cancel() stays live for the whole body
    }
  }

  return { stream };
}

module.exports = { createChatStream, buildBody, metricsFrom, DEFAULT_NUM_CTX };
