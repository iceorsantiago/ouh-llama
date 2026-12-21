// Model install (src/main/pull.cjs and ipc.pull): progress, success only on "success", errors, cancel, presets only.
const test = require('node:test');
const assert = require('node:assert/strict');
const { mockServer, deadPort } = require('./helpers.cjs');
const { createOllama, TransportError } = require('../../src/main/ollama.cjs');
const { createPuller } = require('../../src/main/pull.cjs');
const { createChatStream } = require('../../src/main/chat-stream.cjs');
const { createIpc } = require('../../src/main/ipc.cjs');

const line = (o) => JSON.stringify(o) + '\n';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const GOOD = [{ status: 'pulling manifest' }, { status: 'pulling abc123def456', digest: 'sha256:abc', total: 1000, completed: 0 }, { status: 'pulling abc123def456', total: 1000, completed: 500 }, { status: 'pulling abc123def456', total: 1000, completed: 1000 }, { status: 'verifying sha256 digest' }, { status: 'writing manifest' }, { status: 'success' }];

async function setup(t, stream) {
  const srv = await mockServer(t, (r) => (r.url === '/api/pull' ? { stream: (res) => stream(res, r) } : null));
  const ollama = createOllama();
  t.after(ollama.close);
  return { srv, ollama, puller: createPuller({ ollama }) };
}

test('a pull streams progress (lines split across chunks) and ends done only after "success"', async (t) => {
  const { srv, puller } = await setup(t, async (res) => {
    res.writeHead(200);
    const all = GOOD.map(line).join('');
    for (let i = 0; i < all.length; i += 17) { res.write(all.slice(i, i + 17)); await wait(1); }
    res.end();
  });
  const events = [];
  const r = await puller.pull({ endpoint: srv.url, model: 'qwen3.5:9b', requestId: 'p1', onEvent: (e) => events.push(e) });
  assert.equal(r.status, 'done');
  assert.deepEqual(srv.requests[0].body, { model: 'qwen3.5:9b', stream: true });
  assert.equal(events.at(-1).type, 'done');
  const statuses = events.filter((e) => e.type === 'progress').map((e) => e.status);
  assert.deepEqual([...new Set(statuses)], ['pulling manifest', 'pulling abc123def456', 'verifying sha256 digest', 'writing manifest', 'success'], 'every new status is reported');
  assert.ok(events.every((e) => e.model === 'qwen3.5:9b' && e.requestId === 'p1'));
});

test('an {error} line, an EOF without success, a malformed line and a 404 each end as an error', async (t) => {
  const cases = [
    [(res) => { res.writeHead(200); res.write(line(GOOD[0])); res.end(line({ error: 'pull model manifest: file does not exist' })); }, 'ollama-error', 'pull model manifest: file does not exist'],
    [(res) => { res.writeHead(200); res.end(GOOD.slice(0, 3).map(line).join('')); }, 'incomplete'],
    [(res) => { res.writeHead(200); res.end(line(GOOD[0]) + '{not json\n'); }, 'bad-response'],
    [(res) => { res.writeHead(404, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: 'model not found' })); }, 'model-missing']
  ];
  for (const [stream, code, detail] of cases) {
    const { srv, puller } = await setup(t, stream);
    const events = [];
    const r = await puller.pull({ endpoint: srv.url, model: 'qwen3.5:9b', requestId: 'p1', onEvent: (e) => events.push(e) });
    assert.equal(r.status, 'error', code);
    assert.equal(r.error.code, code);
    if (detail) assert.equal(r.error.detail, detail);
    assert.equal(events.filter((e) => ['done', 'error', 'cancelled'].includes(e.type)).length, 1, 'exactly one terminal event');
  }
});

test('cancel during the download stops it, closes the connection and ends as cancelled', async (t) => {
  let closed = false;
  const { srv, ollama, puller } = await setup(t, (res) => { res.writeHead(200); res.write(line(GOOD[1])); res.on('close', () => { closed = !res.writableEnded; }); });
  const events = [];
  const pending = puller.pull({ endpoint: srv.url, model: 'qwen3.5:9b', requestId: 'p1', onEvent: (e) => events.push(e) });
  await wait(50);
  assert.equal(ollama.cancel('p1'), true);
  const r = await pending;
  assert.equal(r.status, 'cancelled');
  assert.equal(events.at(-1).type, 'cancelled');
  await wait(20);
  assert.equal(closed, true);
  assert.equal(ollama.cancel('p1'), false, 'released afterwards');
});

test('Ollama down → unreachable; invalid model names throw before any request', async (t) => {
  const ollama = createOllama();
  t.after(ollama.close);
  const puller = createPuller({ ollama });
  const r = await puller.pull({ endpoint: `http://127.0.0.1:${await deadPort()}`, model: 'qwen3.5:9b', requestId: 'p1' });
  assert.equal(r.error.code, 'unreachable');
  await assert.rejects(puller.pull({ endpoint: 'http://127.0.0.1:11434', model: '../evil', requestId: 'p2' }), (e) => e instanceof TransportError && e.code === 'invalid-model');
});

test('IPC: only the presets\' tags can be installed, one at a time per model; cancel needs an install in flight', async (t) => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const srv = await mockServer(t, (r) => (r.url === '/api/pull' ? { stream: async (res) => { res.writeHead(200); res.write(line(GOOD[0])); await gate; res.end(line({ status: 'success' })); } } : null));
  const ollama = createOllama();
  t.after(ollama.close);
  const ipc = createIpc({ ollama, chat: createChatStream({ ollama }), puller: createPuller({ ollama }), endpoint: srv.url });
  const events = [];
  for (const bad of [{ model: 'llama3:70b' }, { model: 'qwen3.5:9b', extra: 1 }, { model: 5 }, null, 'qwen3.5:9b']) {
    assert.equal((await ipc.pull(() => {})(bad)).code, 'bad-args', JSON.stringify(bad));
  }
  assert.equal((await ipc.cancelPull({ model: 'qwen3.5:9b' })).code, 'unknown-request');
  const r = await ipc.pull((e) => events.push(e))({ model: 'qwen3.5:9b' });
  assert.equal(r.ok, true);
  assert.deepEqual(await ipc.pull(() => {})({ model: 'qwen3.5:9b' }), { ok: false, code: 'busy-pull', message: 'That model is already being installed.' });
  release();
  await ipc.settled(r.requestId);
  assert.equal(events.at(-1).type, 'done');
  assert.equal(srv.requests.filter((x) => x.url === '/api/pull').length, 1, 'the refused calls made no request');
  assert.equal(ipc.pulls.size, 0);
});
