// NDJSON streaming from /api/chat against a local mock that writes split chunks by hand. Never reaches real Ollama.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { mockServer, deadPort, tempDir } = require('./helpers.cjs');
const { createOllama } = require('../../src/main/ollama.cjs');
const { createChatStream, metricsFrom } = require('../../src/main/chat-stream.cjs');
const { createLogger } = require('../../src/main/log.cjs');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const line = (o) => JSON.stringify(o) + '\n';
const delta = (content, extra = {}) => line({ model: 'm', message: { role: 'assistant', content, ...extra }, done: false });
const FINAL = { model: 'm', message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop', total_duration: 2_500_000_000, load_duration: 500_000_000, prompt_eval_count: 12, prompt_eval_duration: 100_000_000, eval_count: 40, eval_duration: 2_000_000_000 };
const final = (extra = {}) => line({ ...FINAL, ...extra });
const USER = [{ role: 'user', content: 'hola' }];

/** Writes each chunk (string or Buffer) with a short pause; `end: false` leaves the body open. */
const chunked = (chunks, { status = 200, gap = 5, end = true, after, onClose } = {}) => ({
  stream: async (res) => {
    if (onClose) res.on('close', onClose);
    res.writeHead(status, { 'content-type': 'application/x-ndjson' });
    for (const c of chunks) { if (res.destroyed) return; res.write(c); await sleep(gap); }
    if (after) return after(res);
    if (end) res.end();
  }
});

/** Mock + transport + stream; returns helpers and the collected events. */
async function setup(t, handler, opts = {}) {
  const srv = await mockServer(t, handler);
  const ollama = createOllama();
  t.after(ollama.close);
  const chat = createChatStream({ ollama, ...opts });
  const events = [];
  const run = (extra = {}) => chat.stream({ endpoint: srv.url, requestId: 'req-1', conversationId: 'conv-1', model: 'qwen3.5:9b', messages: USER, onEvent: (e) => events.push(e), ...extra });
  return { srv, ollama, chat, events, run };
}

const types = (events) => events.map((e) => e.type);
const text = (events, type = 'content') => events.filter((e) => e.type === type).map((e) => e.text).join('');

test('a reply streams in order, every event is tagged, and the final line gives metrics', async (t) => {
  const { srv, events, run } = await setup(t, () => chunked([delta('Hola'), delta(', '), delta('mundo'), final()]));
  const result = await run({ think: false });
  assert.equal(result.status, 'done');
  assert.equal(result.content, 'Hola, mundo');
  assert.deepEqual(types(events), ['content', 'content', 'content', 'done']);
  assert.ok(events.every((e) => e.requestId === 'req-1' && e.conversationId === 'conv-1'));
  assert.deepEqual(result.metrics, { totalMs: 2500, loadMs: 500, promptTokens: 12, promptMs: 100, outputTokens: 40, evalMs: 2000, tokensPerSecond: 20, doneReason: 'stop' });
  assert.deepEqual(events.at(-1).metrics, result.metrics);
  const body = srv.requests[0].body;
  assert.equal(srv.requests[0].url, '/api/chat');
  assert.equal(body.stream, true);
  assert.equal(body.think, false);
  assert.deepEqual(body.options, { num_ctx: 4096 });
  assert.deepEqual(body.messages, USER);
});

test('exit check: an emoji split across chunks arrives intact', async (t) => {
  const reply = 'ok 😀 ñandú 漢字 👩🏽‍💻!';
  const bytes = Buffer.from(delta(reply) + final());
  // One byte per chunk splits every multi-byte character, including the 4-byte emoji and the ZWJ sequence.
  const { events, run } = await setup(t, () => chunked([...bytes].map((b) => Buffer.from([b])), { gap: 0 }));
  const result = await run();
  assert.equal(result.status, 'done');
  assert.equal(result.content, reply);
  assert.equal(text(events), reply);
  assert.doesNotMatch(result.content, /�/);
});

test('exit check: a JSON line split across chunks parses once whole; several lines per chunk also work', async (t) => {
  const all = delta('uno ') + delta('dos ') + delta('tres') + final();
  const cuts = [3, 17, 18, 40, 95, 96, all.length - 2]; // mid-key, mid-string, at and around newlines
  const pieces = cuts.map((c, i) => all.slice(i ? cuts[i - 1] : 0, c)).concat(all.slice(cuts.at(-1)));
  const { events, run } = await setup(t, () => chunked(pieces));
  const result = await run();
  assert.equal(result.status, 'done');
  assert.equal(result.content, 'uno dos tres');
  assert.deepEqual(types(events), ['content', 'content', 'content', 'done']);
});

test('the final line may arrive without a trailing newline', async (t) => {
  const { run } = await setup(t, () => chunked([delta('fin'), final().trimEnd()]));
  const result = await run();
  assert.equal(result.status, 'done');
  assert.equal(result.metrics.outputTokens, 40);
});

test('exit check: an error line mid-stream ends the turn and keeps the partial reply', async (t) => {
  const { events, run } = await setup(t, () => chunked([delta('Parte '), delta('uno'), line({ error: 'model runner has unexpectedly stopped' }), delta('never'), final()]));
  const result = await run();
  assert.equal(result.status, 'error');
  assert.equal(result.content, 'Parte uno');
  assert.deepEqual(result.error, { code: 'ollama-error', message: 'Ollama reported an error during the reply.', detail: 'model runner has unexpectedly stopped' });
  assert.deepEqual(types(events), ['content', 'content', 'error']);
  assert.equal(events.at(-1).code, 'ollama-error');
});

test('non-200 responses end as errors with Ollama\'s message, JSON or not', async (t) => {
  const cases = [
    [{ status: 404, json: { error: "model 'qwen3.5:9b' not found" } }, 'model-missing', "model 'qwen3.5:9b' not found"],
    [{ status: 500, json: { error: 'out of memory' } }, 'http', 'out of memory'],
    [{ status: 400, json: { error: 'invalid think value' } }, 'http', 'invalid think value'],
    [{ status: 502, raw: '<html>Bad gateway</html>' }, 'http', undefined],
    [{ status: 503, raw: '' }, 'http', undefined]
  ];
  for (const [reply, code, detail] of cases) {
    const { events, run } = await setup(t, () => reply);
    const result = await run();
    assert.equal(result.status, 'error', code);
    assert.equal(result.error.code, code);
    assert.equal(result.error.detail, detail);
    assert.equal(result.content, '');
    assert.deepEqual(types(events), ['error']);
  }
});

test('exit check: abort during the body read keeps partial text and ends as cancelled', async (t) => {
  let closed;
  const serverSawClose = new Promise((r) => { closed = r; });
  const { ollama, events, run } = await setup(t, () => chunked([delta('Escribiendo '), delta('algo')], { end: false, onClose: () => closed() }));
  const pending = run({ onEvent: (e) => {
    events.push(e);
    // Cancel only once the body is being read, i.e. after headers and two content lines.
    if (e.type === 'content' && e.text === 'algo') setImmediate(() => assert.equal(ollama.cancel('req-1'), true, 'abort still registered during the body'));
  } });
  const result = await pending;
  assert.equal(result.status, 'cancelled');
  assert.equal(result.content, 'Escribiendo algo');
  assert.equal(result.error, null);
  assert.deepEqual(types(events), ['content', 'content', 'cancelled']);
  await serverSawClose; // the socket was really closed, so Ollama stops generating
  assert.equal(ollama.cancel('req-1'), false, 'released once the body ended');
});

test('cancel before the headers arrive also ends as cancelled', async (t) => {
  const { ollama, events, run } = await setup(t, () => ({ hang: true }));
  const pending = run();
  await sleep(50);
  assert.equal(ollama.cancel('req-1'), true);
  assert.equal((await pending).status, 'cancelled');
  assert.deepEqual(types(events), ['cancelled']);
});

test('no event is emitted after the terminal one, even if more lines follow', async (t) => {
  const { events, run } = await setup(t, () => chunked([delta('a'), final(), delta('late'), line({ error: 'late' })]));
  const result = await run();
  assert.equal(result.status, 'done');
  assert.equal(result.content, 'a');
  assert.deepEqual(types(events), ['content', 'done']);
});

test('premature EOF (no done line) is a failure that keeps the partial reply', async (t) => {
  const { events, run } = await setup(t, () => chunked([delta('casi '), delta('termin')]));
  const result = await run();
  assert.equal(result.status, 'error');
  assert.equal(result.error.code, 'incomplete');
  assert.equal(result.content, 'casi termin');
  assert.equal(events.at(-1).type, 'error');
});

test('a dropped connection mid-body is a failure that keeps the partial reply', async (t) => {
  const { run } = await setup(t, () => chunked([delta('se corta')], { after: (res) => res.socket.destroy() }));
  const result = await run();
  assert.equal(result.status, 'error');
  assert.ok(['interrupted', 'incomplete'].includes(result.error.code), result.error.code);
  assert.equal(result.content, 'se corta');
});

test('a malformed line or a line without an end is rejected, keeping what came before', async (t) => {
  const bad = await setup(t, () => chunked([delta('ok'), '{"message": nope}\n', final()]));
  const r1 = await bad.run();
  assert.equal(r1.error.code, 'bad-response');
  assert.equal(r1.content, 'ok');
  const scalar = await setup(t, () => chunked(['42\n', final()]));
  assert.equal((await scalar.run()).error.code, 'bad-response');
});

test('thinking streams separately from the answer', async (t) => {
  const { srv, events, run } = await setup(t, () => chunked([delta('', { thinking: 'Pienso' }), delta('', { thinking: '…' }), delta('Respuesta'), final()]));
  const result = await run({ think: true });
  assert.equal(srv.requests[0].body.think, true);
  assert.equal(result.thinking, 'Pienso…');
  assert.equal(result.content, 'Respuesta');
  assert.deepEqual(types(events), ['thinking', 'thinking', 'content', 'done']);
});

test('a stalled body times out and keeps the partial reply', async (t) => {
  const { run } = await setup(t, () => chunked([delta('lento')], { end: false }), { idleTimeoutMs: 150 });
  const started = Date.now();
  const result = await run();
  assert.equal(result.status, 'error');
  assert.equal(result.error.code, 'timeout');
  assert.equal(result.content, 'lento');
  assert.ok(Date.now() - started < 2000);
});

test('Ollama not running ends as an error event, not a throw', async (t) => {
  const ollama = createOllama();
  t.after(ollama.close);
  const events = [];
  const result = await createChatStream({ ollama }).stream({ endpoint: `http://127.0.0.1:${await deadPort()}`, requestId: 'r', conversationId: 'c', model: 'm', messages: USER, onEvent: (e) => events.push(e) });
  assert.equal(result.error.code, 'unreachable');
  assert.deepEqual(types(events), ['error']);
});

test('invalid arguments throw before any request is made', async (t) => {
  const { srv, run } = await setup(t, () => chunked([final()]));
  await assert.rejects(run({ requestId: '../x' }), TypeError);
  await assert.rejects(run({ conversationId: '' }), TypeError);
  await assert.rejects(run({ model: 'bad name; rm' }), (e) => e.code === 'invalid-model');
  await assert.rejects(run({ messages: [] }), TypeError);
  await assert.rejects(run({ messages: [{ role: 'tool', content: 'x' }] }), TypeError);
  await assert.rejects(run({ messages: [{ role: 'user', content: 1 }] }), TypeError);
  await assert.rejects(run({ messages: [{ role: 'user', content: 'x', images: [1] }] }), TypeError);
  await assert.rejects(run({ think: 'max' }), TypeError);
  await assert.rejects(run({ endpoint: 'https://127.0.0.1:11434' }), (e) => e.code === 'invalid-endpoint');
  assert.equal(srv.requests.length, 0);
});

test('two concurrent streams are routed by their own ids', async (t) => {
  const { srv, chat } = await setup(t, (r) => chunked([delta(r.body.messages[0].content.toUpperCase()), final()], { gap: 10 }));
  const events = [];
  const go = (id, conv, content) => chat.stream({ endpoint: srv.url, requestId: id, conversationId: conv, model: 'm', messages: [{ role: 'user', content }], onEvent: (e) => events.push(e) });
  const [a, b] = await Promise.all([go('r-a', 'c-a', 'aaa'), go('r-b', 'c-b', 'bbb')]);
  assert.equal(a.content, 'AAA');
  assert.equal(b.content, 'BBB');
  assert.deepEqual(events.filter((e) => e.conversationId === 'c-a').map((e) => e.text || e.type), ['AAA', 'done']);
  assert.ok(events.every((e) => (e.conversationId === 'c-a') === (e.requestId === 'r-a')));
});

test('the log records metadata only: no prompt, reply or thinking text', async (t) => {
  const dir = tempDir(t);
  const log = createLogger({ dir });
  const { run } = await setup(t, () => chunked([delta('', { thinking: 'SECRET-THOUGHT' }), delta('SECRET-REPLY'), final()]), { log });
  await run({ messages: [{ role: 'user', content: 'SECRET-PROMPT' }] });
  const written = fs.readFileSync(path.join(dir, 'main.log'), 'utf8');
  assert.match(written, /"msg":"chat end"/);
  assert.match(written, /"status":"done"/);
  assert.doesNotMatch(written, /SECRET/);
});

test('metrics tolerate missing or odd fields', () => {
  assert.deepEqual(metricsFrom({ done: true }), { totalMs: 0, loadMs: 0, promptTokens: 0, promptMs: 0, outputTokens: 0, evalMs: 0, tokensPerSecond: null, doneReason: '' });
  assert.equal(metricsFrom({ eval_count: -1, eval_duration: 'x', done_reason: 5 }).outputTokens, 0);
});
