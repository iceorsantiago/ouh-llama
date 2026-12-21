// Model install (Day 10): streams /api/pull through the same loopback transport as chat. Ported from the earlier app's
// llm/ollama.cjs pull(). Unlike that version: a malformed line fails the install instead of being
// skipped, the abort stays registered until the body ends, a 5-minute idle timer replaces no timer at all,
// progress is throttled, and the outcome is a result object with a fixed code, never a thrown message.
const { TransportError, MODEL_NAME, parseEndpoint } = require('./ollama.cjs');

const IDLE_TIMEOUT_MS = 300000;
const PROGRESS_EVERY_MS = 200;
const MAX_LINE_BYTES = 1024 * 1024;

/**
 * @param {{ollama: ReturnType<import('./ollama.cjs').createOllama>, log?: any, idleTimeoutMs?: number}} deps
 */
function createPuller({ ollama, log, idleTimeoutMs = IDLE_TIMEOUT_MS }) {
  /**
   * Installs `model`. onEvent gets {type: 'progress', status, completed, total} (throttled; always on a new
   * status), then exactly one of {type: 'done'} | {type: 'error', code, message, detail?} | {type: 'cancelled'}.
   * cancel(requestId) on the ollama transport stops it.
   * @param {{endpoint: string, model: string, requestId: string, onEvent?: (e: object) => void}} args
   * @returns {Promise<{status: 'done' | 'error' | 'cancelled', error: object | null}>}
   */
  async function pull({ endpoint, model, requestId, onEvent = () => {} }) {
    parseEndpoint(endpoint);
    if (!MODEL_NAME.test(String(model || ''))) throw new TransportError('invalid-model');
    const { controller, release } = ollama.track(requestId);
    const started = Date.now();
    let finished = false, lastStatus = '', lastSent = 0;
    const emit = (e) => { if (!finished) { try { onEvent({ ...e, model, requestId }); } catch {} } };
    const finish = (status, error = null) => {
      emit(status === 'done' ? { type: 'done' } : status === 'cancelled' ? { type: 'cancelled' } : { type: 'error', ...error });
      finished = true;
      log?.[status === 'error' ? 'warn' : 'info']('model pull end', { model, status, code: error?.code, durationMs: Date.now() - started });
      return { status, error };
    };
    const toError = (e) => ({ code: e.code, message: e.message, ...(e.detail ? { detail: e.detail } : {}) });
    let idle = null;
    const idleAbort = new AbortController();
    const touch = () => { clearTimeout(idle); idle = setTimeout(() => idleAbort.abort(new DOMException('idle', 'TimeoutError')), idleTimeoutMs); };
    const signal = AbortSignal.any([controller.signal, idleAbort.signal]);
    const failure = (fallback) => (controller.signal.aborted ? 'cancelled' : idleAbort.signal.aborted ? new TransportError('timeout') : fallback);

    try {
      touch();
      let res;
      try { res = await ollama.request(endpoint, { method: 'POST', route: '/api/pull', body: { model, stream: true }, signal }); }
      catch (e) {
        const f = failure(e instanceof TransportError ? e : new TransportError('unreachable'));
        return f === 'cancelled' ? finish('cancelled') : finish('error', toError(f));
      }
      const decoder = new TextDecoder('utf-8');
      let buffer = '', success = false;
      const handle = (raw) => {
        const line = raw.trim();
        if (!line) return null;
        let ev;
        try { ev = JSON.parse(line); } catch { return new TransportError('bad-response'); }
        if (!ev || typeof ev !== 'object') return new TransportError('bad-response');
        if (ev.error) return new TransportError('ollama-error', { detail: String(ev.error).slice(0, 300) });
        const status = String(ev.status || '').slice(0, 80);
        const completed = Number.isFinite(ev.completed) && ev.completed >= 0 ? ev.completed : 0;
        const total = Number.isFinite(ev.total) && ev.total >= 0 ? ev.total : 0;
        const now = Date.now();
        if (status !== lastStatus || now - lastSent >= PROGRESS_EVERY_MS) { lastStatus = status; lastSent = now; emit({ type: 'progress', status, completed, total }); }
        if (status === 'success') success = true;
        return null;
      };
      try {
        for await (const chunk of res) {
          touch();
          buffer += decoder.decode(chunk, { stream: true });
          let nl;
          while ((nl = buffer.indexOf('\n')) >= 0) {
            const problem = handle(buffer.slice(0, nl));
            buffer = buffer.slice(nl + 1);
            if (problem) { res.destroy(); return finish('error', toError(problem)); }
          }
          if (buffer.length > MAX_LINE_BYTES) { res.destroy(); return finish('error', toError(new TransportError('bad-response'))); }
        }
        buffer += decoder.decode();
        if (buffer.trim()) { const problem = handle(buffer); if (problem) return finish('error', toError(problem)); }
      } catch {
        const f = failure(new TransportError('interrupted'));
        return f === 'cancelled' ? finish('cancelled') : finish('error', toError(f));
      }
      if (controller.signal.aborted && !success) return finish('cancelled');
      if (!success) return finish('error', toError(new TransportError('incomplete')));
      return finish('done');
    } finally {
      clearTimeout(idle);
      release();
    }
  }
  return { pull };
}

module.exports = { createPuller };
