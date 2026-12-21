// Turn state machine (src/renderer/turn.js): stale events, stop keeps partial text, retry replaces the reply and
// never the user turn, double-submit guard, refused requests roll back, drafts survive failures.
const test = require('node:test');
const assert = require('node:assert/strict');

/** @type {typeof import('../../src/renderer/turn.js')} */
let turn;
test.before(async () => { turn = await import('../../src/renderer/turn.js'); });

const EV = (conv, requestId) => ({
  think: (text) => ({ type: 'thinking', text, requestId, conversationId: conv.id }),
  text: (text) => ({ type: 'content', text, requestId, conversationId: conv.id }),
  done: (metrics = { tokensPerSecond: 30 }) => ({ type: 'done', metrics, requestId, conversationId: conv.id }),
  cancelled: () => ({ type: 'cancelled', requestId, conversationId: conv.id }),
  error: (code = 'ollama-error', detail) => ({ type: 'error', code, message: 'Ollama reported an error during the reply.', ...(detail ? { detail } : {}), requestId, conversationId: conv.id })
});
const MODE = { modeId: 'everyday', model: 'qwen3.5:4b' };
function make() {
  let t = 1000;
  const conv = new turn.Conversation({ id: 'conv-a', now: () => (t += 100) });
  return conv;
}
const roles = (conv) => conv.messages.map((m) => (m.kind === 'user' ? `u:${m.content}` : `a:${m.status}:${m.content}`));
const userCount = (conv) => conv.messages.filter((m) => m.kind === 'user').length;

test('a turn goes waiting → thinking → streaming → done and its history excludes the reply in flight', () => {
  const conv = make();
  const r = conv.begin({ text: 'What is 17*3?', requestId: 'r1', ...MODE });
  assert.equal(r.ok, true);
  assert.deepEqual(r.messages, [{ role: 'user', content: 'What is 17*3?' }]);
  assert.equal(conv.busy, true);
  assert.equal(r.reply.status, 'waiting');
  conv.accepted('r1');
  const e = EV(conv, 'r1');
  assert.equal(conv.apply(e.think('Let me ')).status, 'thinking');
  conv.apply(e.think('see.'));
  assert.equal(conv.apply(e.text('51')).status, 'streaming');
  assert.equal(r.reply.thinkMs, 200, 'thinking time ends with the first content');
  assert.equal(conv.apply(e.done()).status, 'done');
  assert.equal(conv.busy, false);
  assert.equal(r.reply.thinking, 'Let me see.');
  assert.deepEqual(r.reply.metrics, { tokensPerSecond: 30 });
  assert.deepEqual(conv.history(), [{ role: 'user', content: 'What is 17*3?' }, { role: 'assistant', content: '51' }]);
});

test('double submit: a second begin or retry while a turn is active is refused and changes nothing', () => {
  const conv = make();
  assert.equal(conv.begin({ text: 'one', requestId: 'r1', ...MODE }).ok, true);
  const before = JSON.stringify(conv.messages);
  assert.deepEqual(conv.begin({ text: 'two', requestId: 'r2', ...MODE }), { ok: false, reason: 'busy' });
  assert.deepEqual(conv.retry({ requestId: 'r3', ...MODE }), { ok: false, reason: 'busy' });
  assert.equal(JSON.stringify(conv.messages), before);
  assert.equal(conv.active.requestId, 'r1');
  assert.equal(conv.canRetry, false);
});

test('blank text is refused', () => {
  const conv = make();
  for (const text of ['', '   ', '\n\t', null, undefined, 42]) assert.deepEqual(conv.begin({ text, requestId: 'r1', ...MODE }), { ok: false, reason: 'empty' });
  assert.equal(conv.messages.length, 0);
});

test('stale events are ignored: other conversation, other request, unknown type, and anything after the terminal event', () => {
  const conv = make();
  const r = conv.begin({ text: 'hi', requestId: 'r1', ...MODE }).reply;
  const mine = EV(conv, 'r1');
  const otherConv = EV({ id: 'conv-b' }, 'r1');
  const otherReq = EV(conv, 'r0');
  assert.equal(conv.apply(otherConv.text('from another chat')), null);
  assert.equal(conv.apply(otherReq.text('from an old request')), null);
  assert.equal(conv.apply(otherReq.done()), null);
  assert.equal(conv.apply({ type: 'mystery', requestId: 'r1', conversationId: 'conv-a' }), null);
  assert.equal(conv.apply({ type: 'content', text: 7, requestId: 'r1', conversationId: 'conv-a' }), null);
  assert.equal(conv.apply(null), null);
  assert.equal(conv.busy, true, 'a stale done does not end the live turn');
  conv.apply(mine.text('Hello'));
  conv.apply(mine.done());
  assert.equal(conv.apply(mine.text(' late')), null);
  assert.equal(conv.apply(mine.error()), null);
  assert.equal(conv.apply(mine.cancelled()), null);
  assert.equal(r.content, 'Hello');
  assert.equal(r.status, 'done');
});

test('events of a stopped request cannot leak into the retry that replaced it', () => {
  const conv = make();
  conv.begin({ text: 'tell me a story', requestId: 'r1', ...MODE });
  const old = EV(conv, 'r1');
  conv.apply(old.text('Once upon'));
  conv.stop();
  conv.apply(old.cancelled());
  const { reply } = conv.retry({ requestId: 'r2', ...MODE });
  conv.apply(old.text(' a time (late chunk from r1)'));
  conv.apply(old.done());
  assert.equal(reply.content, '');
  assert.equal(reply.status, 'waiting');
  conv.apply(EV(conv, 'r2').text('A new story'));
  assert.equal(reply.content, 'A new story');
});

test('Stop marks the turn stopping once; cancelled keeps the partial content and thinking', () => {
  const conv = make();
  const { reply } = conv.begin({ text: 'slow please', requestId: 'r1', ...MODE });
  const e = EV(conv, 'r1');
  conv.apply(e.think('hmm'));
  conv.apply(e.text('This is a long answer that'));
  assert.equal(conv.stop(), 'r1');
  assert.equal(reply.stopping, true);
  assert.equal(conv.stop(), null, 'a second Stop does nothing');
  conv.apply(e.text(' keeps'));
  conv.apply(e.cancelled());
  assert.equal(reply.status, 'stopped');
  assert.equal(reply.stopping, false);
  assert.equal(reply.content, 'This is a long answer that keeps');
  assert.equal(reply.thinking, 'hmm');
  assert.equal(conv.busy, false);
  assert.equal(conv.stop(), null, 'nothing to stop afterwards');
  assert.deepEqual(conv.history().at(-1), { role: 'assistant', content: 'This is a long answer that keeps' }, 'the partial reply stays in the history');
});

test('an error keeps the partial reply; a stopped or failed reply with no text is left out of the history', () => {
  const conv = make();
  const a = conv.begin({ text: 'first', requestId: 'r1', ...MODE }).reply;
  conv.apply(EV(conv, 'r1').text('Partial '));
  conv.apply(EV(conv, 'r1').error('ollama-error', 'model runner has unexpectedly stopped'));
  assert.equal(a.status, 'error');
  assert.equal(a.content, 'Partial ');
  assert.deepEqual(a.error, { code: 'ollama-error', message: 'Ollama reported an error during the reply.', detail: 'model runner has unexpectedly stopped' });
  conv.begin({ text: 'second', requestId: 'r2', ...MODE });
  conv.apply(EV(conv, 'r2').error('unreachable'));
  const third = conv.begin({ text: 'third', requestId: 'r3', ...MODE });
  assert.deepEqual(third.messages.map((m) => `${m.role}:${m.content}`), ['user:first', 'assistant:Partial ', 'user:second', 'user:third']);
});

test('retry replaces the assistant reply and never duplicates the user turn', () => {
  const conv = make();
  conv.begin({ text: 'hello', requestId: 'r1', ...MODE });
  conv.apply(EV(conv, 'r1').text('Hi!'));
  conv.apply(EV(conv, 'r1').done());
  conv.begin({ text: 'this will fail', requestId: 'r2', ...MODE });
  conv.apply(EV(conv, 'r2').text('Partial '));
  conv.apply(EV(conv, 'r2').error());
  assert.equal(conv.canRetry, true);

  const r = conv.retry({ requestId: 'r3', modeId: 'instant', model: 'qwen3.5:2b' });
  assert.equal(r.ok, true);
  assert.equal(r.replaced.content, 'Partial ');
  assert.deepEqual(r.messages, [{ role: 'user', content: 'hello' }, { role: 'assistant', content: 'Hi!' }, { role: 'user', content: 'this will fail' }],
    'the request ends with the same user turn, without the failed reply');
  assert.equal(userCount(conv), 2);
  assert.deepEqual(roles(conv), ['u:hello', 'a:done:Hi!', 'u:this will fail', 'a:waiting:']);
  assert.equal(r.reply.modeId, 'instant', 'retry may use another mode');
  conv.apply(EV(conv, 'r3').text('Fixed'));
  conv.apply(EV(conv, 'r3').done());
  // Retry twice more: still one reply per user turn.
  for (const id of ['r4', 'r5']) { conv.retry({ requestId: id, ...MODE }); conv.apply(EV(conv, id).text(id)); conv.apply(EV(conv, id).done()); }
  assert.deepEqual(roles(conv), ['u:hello', 'a:done:Hi!', 'u:this will fail', 'a:done:r5']);
  assert.deepEqual(conv.history().map((m) => m.role), ['user', 'assistant', 'user', 'assistant']);
});

test('retry works after a stopped reply and after a reply that never arrived', () => {
  const conv = make();
  conv.begin({ text: 'q', requestId: 'r1', ...MODE });
  conv.stop();
  conv.apply(EV(conv, 'r1').cancelled());
  assert.equal(conv.lastReply.status, 'stopped');
  assert.equal(conv.retry({ requestId: 'r2', ...MODE }).ok, true);
  assert.deepEqual(roles(conv), ['u:q', 'a:waiting:']);
  assert.equal(new turn.Conversation({ id: 'empty' }).retry({ requestId: 'r9', ...MODE }).reason, 'nothing');
});

test('a refused begin removes the turn and puts the text back in the draft', () => {
  const conv = make();
  conv.begin({ text: 'hello', requestId: 'r1', ...MODE });
  conv.apply(EV(conv, 'r1').done());
  conv.draft = 'my question';
  const r = conv.begin({ text: conv.draft, requestId: 'r2', ...MODE });
  assert.equal(conv.draft, '', 'the composer clears on send');
  assert.deepEqual(conv.refused('r2'), { draft: 'my question', images: [] });
  assert.deepEqual(roles(conv), ['u:hello', 'a:done:']);
  assert.equal(conv.busy, false);
  assert.equal(r.reply.status, 'waiting');
  assert.equal(conv.refused('r2'), null, 'refusing twice does nothing');
});

test('a refused begin keeps anything typed meanwhile', () => {
  const conv = make();
  conv.begin({ text: 'first draft', requestId: 'r1', ...MODE });
  conv.draft = 'typed while waiting';
  assert.deepEqual(conv.refused('r1'), { draft: 'first draft\n\ntyped while waiting', images: [] });
  assert.equal(conv.messages.length, 0);
});

test('a refused retry puts the old reply back', () => {
  const conv = make();
  conv.begin({ text: 'q', requestId: 'r1', ...MODE });
  conv.apply(EV(conv, 'r1').text('old answer'));
  conv.apply(EV(conv, 'r1').error());
  conv.retry({ requestId: 'r2', ...MODE });
  assert.equal(conv.refused('r2'), null);
  assert.deepEqual(roles(conv), ['u:q', 'a:error:old answer']);
  assert.equal(conv.busy, false);
  assert.equal(conv.canRetry, true);
});

test('refused() after the request was accepted, or for another id, changes nothing', () => {
  const conv = make();
  conv.begin({ text: 'q', requestId: 'r1', ...MODE });
  assert.equal(conv.refused('r0'), null);
  conv.accepted('r1');
  assert.equal(conv.refused('r1'), null);
  assert.equal(conv.busy, true);
  assert.equal(userCount(conv), 1);
});

test('a failure after the request started never touches the draft', () => {
  const conv = make();
  conv.begin({ text: 'q', requestId: 'r1', ...MODE });
  conv.accepted('r1');
  conv.draft = 'next question, half written';
  conv.apply(EV(conv, 'r1').error('interrupted'));
  assert.equal(conv.draft, 'next question, half written');
  assert.deepEqual(roles(conv), ['u:q', 'a:error:'], 'the user turn stays so it can be retried');
  assert.equal(conv.canRetry, true);
});

test('each conversation only takes its own events (one active turn each)', () => {
  const a = new turn.Conversation({ id: 'conv-a' });
  const b = new turn.Conversation({ id: 'conv-b' });
  a.begin({ text: 'in a', requestId: 'ra', ...MODE });
  b.begin({ text: 'in b', requestId: 'rb', ...MODE });
  const evs = [EV(a, 'ra').text('A'), EV(b, 'rb').text('B'), EV(a, 'rb').text('x'), EV(b, 'ra').text('y'), EV(a, 'ra').done(), EV(b, 'rb').done()];
  for (const ev of evs) { a.apply(ev); b.apply(ev); }
  assert.deepEqual([roles(a), roles(b)], [['u:in a', 'a:done:A'], ['u:in b', 'a:done:B']]);
});

test('shortfall: a reply cut off at the context limit or with no answer text is not a normal reply', () => {
  const conv = make();
  const finish = (id, events, metrics) => { conv.begin({ text: id, requestId: id, ...MODE }); for (const e of events(EV(conv, id))) conv.apply(e); conv.apply(EV(conv, id).done(metrics)); return conv.lastReply; };
  assert.equal(turn.shortfall(finish('r1', (e) => [e.text('A full answer.')], { doneReason: 'stop' })), null);
  assert.equal(turn.shortfall(finish('r2', (e) => [e.think('so much thinking')], { doneReason: 'length' })), 'cut-off', 'all thinking, no answer');
  assert.equal(turn.shortfall(finish('r3', (e) => [e.text('Half an ans')], { doneReason: 'length' })), 'cut-off');
  assert.equal(turn.shortfall(finish('r4', (e) => [e.text('  \n')], { doneReason: 'stop' })), 'empty');
  conv.begin({ text: 'q', requestId: 'r5', ...MODE });
  assert.equal(turn.shortfall(conv.active), null, 'not finished yet');
  conv.stop(); conv.apply(EV(conv, 'r5').cancelled());
  assert.equal(turn.shortfall(conv.lastReply), null, 'stopped replies are their own state');
  assert.equal(conv.canRetry, true);
});
