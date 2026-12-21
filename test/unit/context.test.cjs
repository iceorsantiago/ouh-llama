// Context budget (src/main/context.cjs) and its use in chat.send: the latest user turn always stays inside num_ctx.
const test = require('node:test');
const assert = require('node:assert/strict');
const { fitContext, estimateTokens } = require('../../src/main/context.cjs');

const u = (content) => ({ role: 'user', content });
const a = (content) => ({ role: 'assistant', content });
const big = (n) => 'x'.repeat(n); // ~n/3 tokens

test('a short history is sent whole', () => {
  const msgs = [u('hi'), a('hello'), u('how are you?')];
  const r = fitContext(msgs);
  assert.equal(r.ok, true);
  assert.deepEqual(r.messages, msgs);
  assert.equal(r.dropped, 0);
  assert.ok(r.budget === 4096 - 1024 - 32);
});

test('older turns are dropped oldest-first and the latest user turn is always kept', () => {
  const msgs = [u(big(3000)), a(big(3000)), u(big(3000)), a(big(3000)), u('latest question')];
  const r = fitContext(msgs);
  assert.equal(r.ok, true);
  assert.deepEqual(r.messages.at(-1), u('latest question'));
  assert.ok(r.dropped > 0);
  assert.ok(r.estimate <= r.budget);
  assert.equal(r.messages[0].role, 'user', 'the history never starts with an assistant reply');
  assert.deepEqual(r.messages, msgs.slice(r.dropped));
});

test('a latest turn that fills most of the budget leaves no room for history', () => {
  const r = fitContext([u('old'), a('reply'), u(big(9050))]); // the reply alone would fit, but history never starts on a reply
  assert.equal(r.ok, true);
  assert.equal(r.messages.length, 1);
  assert.equal(r.dropped, 2);
});

test('a latest turn larger than the budget is refused', () => {
  const r = fitContext([u(big(9200))]);
  assert.equal(r.ok, false);
  assert.ok(r.estimate > r.budget);
});

test('the estimate errs high for multi-byte text', () => {
  assert.ok(estimateTokens('漢字'.repeat(100)) >= 200, 'CJK: about one token per character');
  assert.ok(estimateTokens('hello world '.repeat(100)) >= 1200 / 4, 'English: at least bytes / 4');
});

test('a larger num_ctx keeps more history', () => {
  const msgs = [u(big(6000)), a(big(6000)), u('q')];
  assert.equal(fitContext(msgs).dropped, 2);
  assert.equal(fitContext(msgs, { numCtx: 16384 }).dropped, 0);
});
