// Turn state machine for one conversation (Day 5). Pure: no DOM, no IPC, so test/unit/turn.test.cjs can drive it
// in Node. The renderer (app.js) owns one Conversation per chat and renders from it.
//
// Rules:
// - one active turn per conversation: begin() and retry() refuse while a reply is in flight (double-submit guard);
// - events are applied only if they carry this conversation's id and the active requestId, and only until the
//   turn's terminal event; anything else is stale and ignored;
// - Stop and errors keep the partial reply (content and thinking);
// - retry replaces the last assistant reply and re-sends the last user turn; it never adds a user turn;
// - a request main refused (nothing started) is rolled back: the user turn is removed and its text goes back to
//   the draft, or a retried reply is put back as it was;
// - the draft is never touched by a failure that happens after the request started.

/** @typedef {'waiting' | 'thinking' | 'streaming' | 'working' | 'done' | 'stopped' | 'error'} ReplyStatus ('working': an Agent step) */
/** @typedef {{kind: 'user', id: string, content: string, images?: string[]}} UserMsg (images: store hashes) */
/**
 * @typedef {{kind: 'assistant', id: string, requestId: string, modeId: string, model: string, status: ReplyStatus,
 *   content: string, thinking: string, stopping: boolean, error: null | {code: string, message: string, detail?: string},
 *   metrics: object | null, startedAt: number, thinkStartedAt: number | null, thinkMs: number | null}} Reply
 */

export const TERMINAL = Object.freeze(['done', 'stopped', 'error']);
const isTerminal = (status) => TERMINAL.includes(status);

/**
 * How a finished reply ended short of a real answer: 'cut-off' when Ollama stopped at the context limit
 * (done_reason "length"; with thinking on, the model can spend all of num_ctx thinking), 'empty' when it wrote
 * no answer text, or null for a normal reply.
 * @param {Reply} r
 */
export function shortfall(r) {
  if (r.status !== 'done') return null;
  if (r.metrics?.doneReason === 'length') return 'cut-off';
  return r.content.trim() ? null : 'empty';
}

export class Conversation {
  /** @param {{id: string, now?: () => number, newId?: (kind: 'u' | 'a') => string}} opts */
  constructor({ id, now = () => Date.now(), newId = null }) {
    this.id = id;
    this.now = now;
    /** @type {(UserMsg | Reply)[]} */
    this.messages = [];
    this.draft = '';
    /** Image hashes attached to the draft (not sent yet). */
    this.draftImages = [];
    /** @type {Reply | null} */
    this.active = null;
    /** Set by begin()/retry() until accepted() or refused(): what to undo if main refuses. */
    this.pending = null;
    this.seq = 0;
    /** Message ids: injected by the app (UUIDs, stable across saves); a counter in tests. */
    this.newId = newId || ((kind) => `${kind}${++this.seq}`);
    /** Per-conversation settings kept with it. */
    this.title = '';
    this.modeId = null;
    this.createdAt = '';
    /** Agent mode for this chat, and the folder it works in (null: the home folder). */
    this.agent = false;
    this.workDir = null;
    /** More folders the person gave this chat (besides the working folder). */
    this.folders = [];
  }

  get busy() { return this.active !== null; }

  /** The last assistant reply, if it is the last message. */
  get lastReply() {
    const m = this.messages.at(-1);
    return m?.kind === 'assistant' ? m : null;
  }

  /** True when the last turn can be retried: nothing in flight and the conversation ends with a user turn or a reply. */
  get canRetry() {
    if (this.busy || !this.messages.length) return false;
    return this.lastUserIndex() >= 0;
  }

  lastUserIndex() {
    for (let i = this.messages.length - 1; i >= 0; i--) if (this.messages[i].kind === 'user') return i;
    return -1;
  }

  /**
   * Messages for Ollama, oldest first. Every user turn, and every assistant reply that has text (done, stopped or
   * failed with partial text). The reply in flight is never included.
   * @param {number} [end] index to stop before
   */
  history(end = this.messages.length) {
    const out = [];
    for (const m of this.messages.slice(0, end)) {
      if (m.kind === 'user') out.push(m.images?.length ? { role: 'user', content: m.content, images: [...m.images] } : { role: 'user', content: m.content });
      else if (m !== this.active && isTerminal(m.status) && m.content) out.push({ role: 'assistant', content: m.content });
    }
    return out;
  }

  /** @returns {Reply} */
  newReply({ requestId, modeId, model }) {
    return {
      kind: 'assistant', id: this.newId('a'), requestId, modeId, model, status: 'waiting', content: '', thinking: '',
      stopping: false, error: null, metrics: null, startedAt: this.now(), thinkStartedAt: null, thinkMs: null,
      createdAt: new Date().toISOString(), dropped: 0, steps: []
    };
  }

  /**
   * Starts a new turn from `text`. Refuses while a turn is active or when the text is blank.
   * @returns {{ok: true, user: UserMsg, reply: Reply, messages: {role: string, content: string}[]} | {ok: false, reason: 'busy' | 'empty'}}
   */
  begin({ text, images = [], requestId, modeId, model }) {
    if (this.busy) return { ok: false, reason: 'busy' };
    if (typeof text !== 'string' || (!text.trim() && !images.length)) return { ok: false, reason: 'empty' };
    /** @type {UserMsg} */
    const user = { kind: 'user', id: this.newId('u'), content: text, createdAt: new Date().toISOString(), images: [...images] };
    const reply = this.newReply({ requestId, modeId, model });
    this.messages.push(user, reply);
    this.active = reply;
    this.pending = { type: 'begin', requestId, user };
    this.draft = '';
    this.draftImages = [];
    return { ok: true, user, reply, messages: this.history(this.messages.length - 1) };
  }

  /**
   * Re-sends the last user turn, replacing the reply after it (if any). Never adds a user turn.
   * @returns {{ok: true, reply: Reply, replaced: Reply | null, messages: {role: string, content: string}[]} | {ok: false, reason: 'busy' | 'nothing'}}
   */
  retry({ requestId, modeId, model }) {
    if (this.busy) return { ok: false, reason: 'busy' };
    const u = this.lastUserIndex();
    if (u < 0) return { ok: false, reason: 'nothing' };
    // Everything after the last user turn is that turn's reply (at most one).
    const removed = this.messages.splice(u + 1);
    const replaced = /** @type {Reply | null} */ (removed.find((m) => m.kind === 'assistant') || null);
    const reply = this.newReply({ requestId, modeId, model });
    this.messages.push(reply);
    this.active = reply;
    this.pending = { type: 'retry', requestId, removed, replaced };
    return { ok: true, reply, replaced, messages: this.history(this.messages.length - 1) };
  }

  /** Main accepted the request: the turn is now live. */
  accepted(requestId) {
    if (this.pending?.requestId === requestId) this.pending = null;
  }

  /**
   * Main refused the request (nothing was sent to Ollama). Undoes begin()/retry().
   * @returns {{draft: string, images: string[]} | null} the new draft after a refused begin(), or null
   */
  refused(requestId) {
    const p = this.pending;
    if (!p || p.requestId !== requestId || this.active?.requestId !== requestId) return null;
    this.pending = null;
    const reply = this.active;
    this.active = null;
    this.messages = this.messages.filter((m) => m !== reply);
    if (p.type === 'retry') {
      this.messages.push(...p.removed);
      return null;
    }
    this.messages = this.messages.filter((m) => m !== p.user);
    // Put the text back; if the user typed something new meanwhile, keep both.
    const typed = this.draft;
    this.draft = typed && p.user.content ? `${p.user.content}\n\n${typed}` : p.user.content || typed;
    this.draftImages = [...new Set([...(p.user.images || []), ...this.draftImages])];
    return { draft: this.draft, images: this.draftImages };
  }

  /** Marks the active turn as stopping; returns its requestId (or null when there is nothing to stop). */
  stop() {
    if (!this.active || this.active.stopping || isTerminal(this.active.status)) return null;
    this.active.stopping = true;
    return this.active.requestId;
  }

  /**
   * Applies one stream event. Returns the reply it changed, or null when the event is stale (other conversation,
   * other request, or after the terminal event).
   * @param {{type: string, requestId: string, conversationId: string, text?: string, metrics?: object,
   *   code?: string, message?: string, detail?: string}} ev
   */
  apply(ev) {
    const r = this.active;
    if (!r || !ev || ev.conversationId !== this.id || ev.requestId !== r.requestId || isTerminal(r.status)) return null;
    const t = this.now();
    const endThinking = () => { if (r.thinkStartedAt != null && r.thinkMs == null) r.thinkMs = t - r.thinkStartedAt; };
    switch (ev.type) {
      case 'thinking':
        if (typeof ev.text !== 'string') return null;
        if (r.thinkStartedAt == null) r.thinkStartedAt = t;
        r.thinking += ev.text;
        r.status = 'thinking';
        return r;
      case 'content':
        if (typeof ev.text !== 'string') return null;
        endThinking();
        r.content += ev.text;
        r.status = 'streaming';
        return r;
      case 'step': {
        // Agent mode: one step (a tool call) appears or changes; the latest copy of it replaces the earlier one.
        const s = ev.step;
        if (!s || typeof s !== 'object' || typeof s.id !== 'string' || typeof s.status !== 'string') return null;
        endThinking();
        if (!r.steps) r.steps = [];
        const i = r.steps.findIndex((x) => x.id === s.id);
        if (i >= 0) r.steps[i] = { ...r.steps[i], ...s }; else r.steps.push({ ...s });
        r.status = 'working';
        return r;
      }
      case 'done':
        endThinking();
        r.metrics = ev.metrics || null;
        return this.end(r, 'done');
      case 'cancelled':
        endThinking();
        return this.end(r, 'stopped');
      case 'error':
        endThinking();
        r.error = { code: String(ev.code || 'error'), message: String(ev.message || 'Something went wrong.'), ...(ev.detail ? { detail: String(ev.detail) } : {}) };
        return this.end(r, 'error');
      default:
        return null;
    }
  }

  /** @param {Reply} r @param {'done' | 'stopped' | 'error'} status */
  end(r, status) {
    r.status = status;
    // A step still running or waiting when the turn ends was cut short.
    for (const s of r.steps || []) if (s.status === 'running' || s.status === 'waiting') { s.status = 'cancelled'; delete s.approval; }
    r.stopping = false;
    this.active = null;
    this.pending = null;
    return r;
  }
}
