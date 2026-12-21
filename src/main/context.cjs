// Context budget (Day 5). Ollama silently truncates a prompt longer than num_ctx from the front, which can cut the
// newest user turn. Main trims first: the latest user turn always stays, older turns are dropped oldest-first,
// and a latest turn that cannot fit on its own is refused before any request is made.
//
// Token counts are estimated, not measured: UTF-8 bytes / 3 overestimates English (about 4 bytes per token) and
// roughly matches CJK and emoji (3–4 bytes, about one token), so the estimate errs on the side of fitting.
const { DEFAULT_NUM_CTX } = require('./chat-stream.cjs');

const REPLY_RESERVE = 1024; // tokens kept free for the reply (and thinking)
const PER_MESSAGE = 8; // chat template overhead per message
const TEMPLATE = 32; // fixed overhead per request

/** @param {string} text */
const estimateTokens = (text) => Math.ceil(Buffer.byteLength(text, 'utf8') / 3) + PER_MESSAGE;

/**
 * @param {{role: string, content: string, imageTokens?: number}[]} messages oldest first; the last one is the latest user turn
 * @param {{numCtx?: number, reserve?: number}} [opts]
 * @returns {{ok: true, messages: {role: string, content: string}[], dropped: number, estimate: number, budget: number}
 *   | {ok: false, estimate: number, budget: number}}
 */
function fitContext(messages, { numCtx = DEFAULT_NUM_CTX, reserve = REPLY_RESERVE } = {}) {
  const budget = numCtx - reserve - TEMPLATE;
  // Images add their own estimate (src/main/images.cjs imageTokens), passed in as m.imageTokens.
  const cost = messages.map((m) => estimateTokens(m.content) + (m.imageTokens || 0));
  const last = cost.at(-1);
  if (last > budget) return { ok: false, estimate: last, budget };
  let used = last, start = messages.length - 1;
  // Walk back from the newest older message while it fits.
  while (start > 0 && used + cost[start - 1] <= budget) used += cost[--start];
  // Never start on an assistant reply: drop it too so the history begins with a user turn.
  while (start < messages.length - 1 && messages[start].role !== 'user') used -= cost[start++];
  return { ok: true, messages: messages.slice(start), dropped: start, estimate: used, budget };
}

module.exports = { fitContext, estimateTokens, REPLY_RESERVE };
