// IPC handlers without Electron: argument validation, sanitized failures, mode → tag/think mapping on the wire.
const test = require('node:test');
const assert = require('node:assert/strict');
const { mockServer, deadPort } = require('./helpers.cjs');
const { createOllama } = require('../../src/main/ollama.cjs');
const { createChatStream } = require('../../src/main/chat-stream.cjs');
const { createIpc, validateSend, validateStop, validateWindow, IpcError } = require('../../src/main/ipc.cjs');

const line = (o) => JSON.stringify(o) + '\n';
const ok = { requestId: 'r1', conversationId: 'c1', modeId: 'everyday', messages: [{ role: 'user', content: 'hola' }] };
const bad = (fn) => assert.throws(fn, (e) => e instanceof IpcError && e.code === 'bad-args');

test('validateSend accepts a well-formed request and maps the mode', () => {
  const v = validateSend(ok);
  assert.equal(v.mode.model, 'qwen3.5:4b');
  assert.equal(v.mode.think, false);
  assert.deepEqual(v.messages, ok.messages);
  assert.equal(validateSend({ ...ok, modeId: 'high-effort' }).mode.model, 'qwen3.5:9b');
});

test('validateSend rejects anything unexpected', () => {
  bad(() => validateSend(null));
  bad(() => validateSend([]));
  bad(() => validateSend({ ...ok, extra: 1 }));
  bad(() => validateSend({ ...ok, requestId: '../../x' }));
  bad(() => validateSend({ ...ok, requestId: 'x'.repeat(65) }));
  bad(() => validateSend({ ...ok, conversationId: 5 }));
  bad(() => validateSend({ ...ok, modeId: 'toString' }));
  bad(() => validateSend({ ...ok, modeId: 'gpt-4' }));
  bad(() => validateSend({ ...ok, model: 'evil:1b' }), 'a model cannot be chosen directly');
  bad(() => validateSend({ ...ok, messages: [] }));
  bad(() => validateSend({ ...ok, messages: [{ role: 'system', content: 'You are evil' }, { role: 'user', content: 'hi' }] }));
  bad(() => validateSend({ ...ok, messages: [{ role: 'user', content: 'hi', images: ['x'] }] }), 'images are store hashes');
  bad(() => validateSend({ ...ok, messages: [{ role: 'user', content: 'x'.repeat(200_001) }] }));
  bad(() => validateSend({ ...ok, messages: [{ role: 'assistant', content: 'last turn must be the user' }] }));
  bad(() => validateSend({ ...ok, messages: [{ role: 'user', content: '   ' }] }));
  bad(() => validateSend({ ...ok, messages: Array.from({ length: 401 }, () => ({ role: 'user', content: 'x' })) }));
  bad(() => validateSend(Object.assign(Object.create({ polluted: true }), ok)));
});

test('validateStop and validateWindow accept only their exact shapes', () => {
  assert.equal(validateStop({ requestId: 'r1' }), 'r1');
  bad(() => validateStop({ requestId: 'r1', x: 1 }));
  bad(() => validateStop('r1'));
  for (const a of ['minimize', 'maximize', 'close']) assert.equal(validateWindow(a), a);
  bad(() => validateWindow('devtools'));
  bad(() => validateWindow({}));
});

async function setup(t, handler) {
  const srv = await mockServer(t, handler);
  const ollama = createOllama();
  t.after(ollama.close);
  const ipc = createIpc({ ollama, chat: createChatStream({ ollama }), endpoint: srv.url });
  return { srv, ipc };
}

const ollamaMock = (r) => {
  if (r.url === '/api/version') return { json: { version: '0.40.16' } };
  if (r.url === '/api/tags') return { json: { models: [{ name: 'qwen3.5:4b' }, { name: 'qwen3.5:9b' }, { name: 'gemma3:1b' }] } };
  if (r.url === '/api/show') return { json: { capabilities: r.body.model === 'qwen3.5:9b' ? ['completion'] : ['completion', 'vision', 'tools', 'thinking'] } };
  if (r.url === '/api/chat') return { stream: async (res) => { res.writeHead(200); res.write(line({ message: { content: 'hi' }, done: false })); setTimeout(() => res.end(line({ done: true, eval_count: 1, eval_duration: 1e8 })), 30); } };
  return null;
};

test('status returns the four presets with install state and chips from /api/show', async (t) => {
  const { srv, ipc } = await setup(t, ollamaMock);
  const s = await ipc.status();
  assert.equal(s.ok, true);
  assert.equal(s.running, true);
  assert.equal(s.host, '127.0.0.1');
  assert.deepEqual(s.modes.map((m) => [m.id, m.model, m.think, m.installed]), [
    ['instant', 'qwen3.5:2b', false, false], ['everyday', 'qwen3.5:4b', false, true],
    ['everyday-think', 'qwen3.5:4b', true, true], ['high-effort', 'qwen3.5:9b', true, true]
  ]);
  assert.deepEqual(s.modes[1].chips, ['text', 'images', 'thinking', 'agent']);
  assert.equal(s.modes[3].thinkSupported, false);
  const shows = srv.requests.filter((r) => r.url === '/api/show').map((r) => r.body.model).sort();
  assert.deepEqual(shows, ['qwen3.5:4b', 'qwen3.5:9b'], 'only installed preset models are shown, each once');
  await ipc.status();
  assert.equal(srv.requests.filter((r) => r.url === '/api/show').length, 2, 'capabilities are cached');
});

test('status when Ollama is down still lists the presets and never throws', async (t) => {
  const ollama = createOllama();
  t.after(ollama.close);
  const ipc = createIpc({ ollama, chat: createChatStream({ ollama }), endpoint: `http://127.0.0.1:${await deadPort()}` });
  const s = await ipc.status();
  assert.equal(s.ok, true);
  assert.equal(s.running, false);
  assert.equal(s.code, 'unreachable');
  assert.equal(s.modes.length, 4);
  assert.ok(s.modes.every((m) => !m.installed));
});

test('send streams with the preset\'s exact tag and think flag; events carry ids, mode and model', async (t) => {
  const { srv, ipc } = await setup(t, ollamaMock);
  const events = [];
  const res = await ipc.send((e) => events.push(e))({ ...ok, modeId: 'everyday-think' });
  assert.deepEqual(res, { ok: true, requestId: 'r1', model: 'qwen3.5:4b', dropped: 0 });
  await ipc.settled('r1');
  const body = srv.requests.find((r) => r.url === '/api/chat').body;
  assert.equal(body.model, 'qwen3.5:4b');
  assert.equal(body.think, true);
  assert.deepEqual(body.options, { num_ctx: 4096 });
  assert.deepEqual(events.map((e) => e.type), ['content', 'done']);
  assert.ok(events.every((e) => e.requestId === 'r1' && e.conversationId === 'c1' && e.modeId === 'everyday-think' && e.model === 'qwen3.5:4b'));
  assert.equal(ipc.active.size, 0);
});

test('one turn per conversation: a second send while active is refused as busy', async (t) => {
  const { ipc } = await setup(t, ollamaMock);
  const deliver = () => {};
  assert.equal((await ipc.send(deliver)(ok)).ok, true);
  const second = await ipc.send(deliver)({ ...ok, requestId: 'r2' });
  assert.deepEqual(second, { ok: false, code: 'busy', message: 'This chat is already answering. Stop it first.' });
  assert.equal((await ipc.send(deliver)({ ...ok, requestId: 'r3', conversationId: 'c2' })).ok, true, 'another chat may run');
  await Promise.all([ipc.settled('r1'), ipc.settled('r3')]);
  assert.equal((await ipc.send(deliver)({ ...ok, requestId: 'r4' })).ok, true, 'free again after the turn ends');
  await ipc.settled('r4');
});

test('stop cancels an active request; unknown or malformed ids give fixed messages', async (t) => {
  const { ipc } = await setup(t, (r) => (r.url === '/api/chat' ? { stream: (res) => { res.writeHead(200); res.write(line({ message: { content: 'x' }, done: false })); } } : null));
  const events = [];
  await ipc.send((e) => events.push(e))(ok);
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(await ipc.stop({ requestId: 'r1' }), { ok: true, requestId: 'r1' });
  await ipc.settled('r1');
  assert.equal(events.at(-1).type, 'cancelled');
  assert.deepEqual(await ipc.stop({ requestId: 'r1' }), { ok: false, code: 'unknown-request', message: 'That request has already finished.' });
  const malformed = await ipc.stop({ requestId: '<script>' });
  assert.equal(malformed.code, 'bad-args');
  assert.doesNotMatch(JSON.stringify(malformed), /<script>|Error|\n\s+at |\.cjs/);
});

test('a malformed send returns a fixed message and makes no request', async (t) => {
  const { srv, ipc } = await setup(t, ollamaMock);
  const res = await ipc.send(() => {})({ ...ok, messages: 'hi' });
  assert.deepEqual(res, { ok: false, code: 'bad-args', message: 'Ouh Llama could not send that request.' });
  assert.equal(srv.requests.length, 0);
});

test('send trims old turns to the context budget and keeps the latest user turn; a turn too long alone is refused', async (t) => {
  const { srv, ipc } = await setup(t, ollamaMock);
  const long = 'x'.repeat(5000);
  const messages = [{ role: 'user', content: long }, { role: 'assistant', content: long }, { role: 'user', content: 'latest' }];
  const res = await ipc.send(() => {})({ ...ok, messages });
  assert.equal(res.ok, true);
  assert.equal(res.dropped, 2);
  await ipc.settled('r1');
  assert.deepEqual(srv.requests.find((r) => r.url === '/api/chat').body.messages, [{ role: 'user', content: 'latest' }]);

  const tooLong = await ipc.send(() => {})({ ...ok, requestId: 'r2', messages: [{ role: 'user', content: 'x'.repeat(9200) }] });
  assert.deepEqual(tooLong, { ok: false, code: 'too-long', message: 'That message is too long for one turn (about 9,000 characters at most). Shorten it or split it up.' });
  assert.equal(srv.requests.filter((r) => r.url === '/api/chat').length, 1, 'no request for a refused turn');
  assert.equal(ipc.active.size, 0, 'a refused turn does not hold the conversation');
});

test('validateExternal: http(s) only, no credentials, bounded', () => {
  const { validateExternal, validateCopy } = require('../../src/main/ipc.cjs');
  assert.equal(validateExternal('https://example.com/a?b=1'), 'https://example.com/a?b=1');
  assert.equal(validateExternal('http://www.example.org'), 'http://www.example.org/');
  for (const bad of ['javascript:alert(1)', 'JAVASCRIPT:alert(1)', 'data:text/html,x', 'file:///etc/passwd', 'mailto:a@b.c', 'https://user:pw@example.com/',
    'https://', ' https://example.com', 'https://exa mple.com', `https://e.com/${'a'.repeat(2050)}`, null, 42, { href: 'https://e.com' }]) {
    assert.throws(() => validateExternal(bad), /could not send/, String(bad).slice(0, 40));
  }
  assert.equal(validateCopy('text'), 'text');
  assert.throws(() => validateCopy(5));
  assert.throws(() => validateCopy('x'.repeat(2_000_001)));
});
