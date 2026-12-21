// The chat list's pure helpers (Day 8): titles, and turning a Conversation (turn.js) into the store's record
// format (src/main/store.cjs) and back. No DOM, no IPC; tested in test/unit/library.test.cjs.
import { Conversation, TERMINAL } from './turn.js';

export const NEW_TITLE = 'New chat';
const TITLE_MAX = 60;

/**
 * A deterministic title from the first user message: the first non-empty line, whitespace collapsed, cut at a word
 * boundary to at most 60 characters with an ellipsis. Empty text gives "New chat".
 * @param {string} text
 */
export function titleFrom(text) {
  const first = String(text || '').split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).find(Boolean) || '';
  if (!first) return NEW_TITLE;
  const chars = [...first]; // code points, so an emoji is never cut in half
  if (chars.length <= TITLE_MAX) return first;
  const cut = chars.slice(0, TITLE_MAX - 1).join('');
  const space = cut.lastIndexOf(' ');
  return `${(space >= TITLE_MAX / 2 ? cut.slice(0, space) : cut).replace(/[\s.,;:!?-]+$/, '')}…`;
}

/** A title the person typed: trimmed, one line, at most 120 characters; empty means "keep the old one". */
export function cleanTitle(text) {
  return [...String(text || '').replace(/\s+/g, ' ').trim()].slice(0, 120).join('');
}

const metricsKeys = ['totalMs', 'loadMs', 'promptTokens', 'promptMs', 'outputTokens', 'evalMs', 'tokensPerSecond'];

/**
 * The store record for a conversation. The reply in flight is left out (it is saved when it ends); finished,
 * stopped and failed replies are kept with their partial text.
 * @param {Conversation} conv
 */
export function toRecord(conv) {
  const messages = conv.messages.filter((m) => m.kind === 'user' || (m !== conv.active && TERMINAL.includes(m.status))).map((m) => (m.kind === 'user'
    ? { id: m.id, role: 'user', content: m.content, createdAt: m.createdAt || '', images: [...(m.images || [])] }
    : {
        id: m.id, role: 'assistant', content: m.content, thinking: m.thinking, model: m.model, modeId: m.modeId, status: m.status,
        error: m.error, createdAt: m.createdAt || '', doneReason: m.metrics?.doneReason || '', dropped: m.dropped || 0,
        timings: { ...Object.fromEntries(metricsKeys.map((k) => [k, m.metrics?.[k] ?? null])), thinkMs: m.thinkMs ?? null },
        ...(m.steps?.length ? { steps: m.steps.map(({ approval: _a, preview: _p, ...s }) => s) } : {})
      }));
  return { id: conv.id, title: conv.title || NEW_TITLE, createdAt: conv.createdAt, modeId: conv.modeId, draft: conv.draft, draftImages: [...(conv.draftImages || [])], messages, agent: !!conv.agent, workDir: conv.workDir || null, folders: [...(conv.folders || [])] };
}

/**
 * Rebuilds a Conversation from a store record.
 * @param {ReturnType<typeof toRecord> & {updatedAt?: string}} rec
 * @param {{now?: () => number, newId?: (kind: 'u' | 'a') => string}} [opts]
 */
export function fromRecord(rec, opts = {}) {
  const conv = new Conversation({ id: rec.id, ...opts });
  conv.title = rec.title || NEW_TITLE;
  conv.createdAt = rec.createdAt || '';
  conv.modeId = rec.modeId || null;
  conv.draft = rec.draft || '';
  conv.draftImages = Array.isArray(rec.draftImages) ? [...rec.draftImages] : [];
  conv.agent = rec.agent === true;
  conv.workDir = typeof rec.workDir === 'string' ? rec.workDir : null;
  conv.folders = Array.isArray(rec.folders) ? [...rec.folders] : [];
  conv.messages = (rec.messages || []).map((m) => (m.role === 'user'
    ? { kind: 'user', id: m.id, content: m.content, createdAt: m.createdAt, images: Array.isArray(m.images) ? [...m.images] : [] }
    : {
        kind: 'assistant', id: m.id, requestId: '', modeId: m.modeId, model: m.model, status: m.status, content: m.content,
        thinking: m.thinking || '', stopping: false, error: m.error || null, createdAt: m.createdAt, dropped: m.dropped || 0,
        metrics: { ...Object.fromEntries(metricsKeys.map((k) => [k, m.timings?.[k] ?? null])), doneReason: m.doneReason || '' },
        startedAt: 0, thinkStartedAt: null, thinkMs: m.timings?.thinkMs ?? null,
        steps: Array.isArray(m.steps) ? m.steps.map((s) => ({ ...s })) : []
      }));
  return conv;
}

/** True when a conversation has nothing worth keeping (no messages, no draft). */
export const isBlank = (conv) => conv.messages.length === 0 && !conv.draft.trim() && !(conv.draftImages || []).length;
