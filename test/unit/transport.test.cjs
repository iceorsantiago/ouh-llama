// Loopback transport to Ollama, against local mock servers only. Ported cases from an earlier Electron app
// test/unit/llm.test.cjs ("only loopback endpoints", status, cancel), plus the Day 2 tightening.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { mockServer, deadPort } = require('./helpers.cjs');
const { createOllama, baseUrl, resolveEndpoint, TransportError } = require('../../src/main/ollama.cjs');

const code = (c) => (e) => e instanceof TransportError && e.code === c;

test('endpoint: loopback http with a numeric port is accepted and normalised', () => {
  assert.equal(baseUrl('http://127.0.0.1:11434'), 'http://127.0.0.1:11434');
  assert.equal(baseUrl('http://127.0.0.1:11434/'), 'http://127.0.0.1:11434');
  assert.equal(baseUrl('http://localhost:11434'), 'http://127.0.0.1:11434', 'localhost never goes through DNS');
  assert.equal(baseUrl('http://[::1]:11434'), 'http://[::1]:11434');
  assert.equal(baseUrl('http://127.0.0.1:1'), 'http://127.0.0.1:1');
  assert.equal(baseUrl('http://127.0.0.1:65535'), 'http://127.0.0.1:65535');
});

test('endpoint: https, LAN, lookalike hosts and other tricks are rejected', () => {
  for (const bad of [
    'https://127.0.0.1:11434', 'https://localhost:11434',             // https
    'http://192.168.1.5:11434', 'http://10.0.0.2:11434', 'http://172.16.0.1:11434', 'http://0.0.0.0:11434',
    'http://[fe80::1]:11434', 'http://example.com:11434',               // LAN / other hosts
    'http://localhost.evil.com:11434', 'http://127.0.0.1.nip.io:11434', 'http://evil.com#@127.0.0.1:11434',
    'http://user:pw@127.0.0.1:11434', 'http://127.0.0.1@evil.com:11434', // userinfo
    'http://2130706433:11434', 'http://0x7f.0.0.1:11434', 'http://127.1:11434', 'http://127.0.0.2:11434',
    'http://127.0.0.1', 'http://127.0.0.1:', 'http://127.0.0.1:abc', 'http://127.0.0.1:0', 'http://127.0.0.1:65536',
    'http://127.0.0.1:011434', 'http://127.0.0.1:11434/api', 'http://127.0.0.1:11434?x=1', 'HTTP://127.0.0.1:11434',
    ' http://127.0.0.1:11434', 'http://127.0.0.1:11434\n', 'file:///etc/passwd', 'ws://127.0.0.1:11434',
    '', 'nonsense', null, undefined, 11434
  ]) assert.throws(() => baseUrl(bad), code('invalid-endpoint'), String(bad));
});

test('endpoint: LC_OLLAMA_URL overrides the default and is validated too', () => {
  assert.equal(resolveEndpoint({}), 'http://127.0.0.1:11434');
  assert.equal(resolveEndpoint({ LC_OLLAMA_URL: 'http://127.0.0.1:5555' }), 'http://127.0.0.1:5555');
  assert.throws(() => resolveEndpoint({ LC_OLLAMA_URL: 'https://ollama.example.com' }), code('invalid-endpoint'));
});

test('a rejected endpoint never opens a connection', async (t) => {
  const srv = await mockServer(t, () => ({ json: {} }));
  const ollama = createOllama();
  t.after(ollama.close);
  await assert.rejects(ollama.json(`https://127.0.0.1:${srv.port}`, { route: '/api/version' }), code('invalid-endpoint'));
  await assert.rejects(ollama.show(`http://localhost.evil.com:${srv.port}`, 'm'), code('invalid-endpoint'));
  assert.equal((await ollama.status(`http://192.168.1.5:${srv.port}`)).code, 'invalid-endpoint');
  assert.equal(srv.requests.length, 0);
});

test('redirects are refused, never followed', async (t) => {
  const target = await mockServer(t, () => ({ json: { version: 'evil' } }));
  for (const status of [301, 302, 303, 307, 308]) {
    const srv = await mockServer(t, () => ({ status, json: {}, headers: { location: `${target.url}/api/version` } }));
    const ollama = createOllama();
    t.after(ollama.close);
    await assert.rejects(ollama.json(srv.url, { route: '/api/version' }), (e) => code('redirect')(e) && e.status === status, String(status));
    const s = await ollama.status(srv.url);
    assert.equal(s.running, false);
    assert.equal(s.code, 'redirect');
    await assert.rejects(ollama.show(srv.url, 'qwen3.5:9b'), code('redirect'));
  }
  assert.equal(target.requests.length, 0, 'the redirect target was never contacted');
});

/** A proxy stub that records forward requests and CONNECT tunnels, then refuses them. */
async function proxyStub(t) {
  const seen = [];
  const server = http.createServer((req, res) => { seen.push(`${req.method} ${req.url}`); res.writeHead(502).end(); });
  server.on('connect', (req, socket) => { seen.push(`CONNECT ${req.url}`); socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  return { url: `http://127.0.0.1:${server.address().port}`, seen };
}

/** Runs a Node snippet in a child (async, so this process's mock servers keep answering). */
function runNode(code, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', code], { env, stdio: ['ignore', 'pipe', 'inherit'] });
    const timer = setTimeout(() => child.kill(), 5000);
    let text = '';
    child.stdout.on('data', (d) => { text += d; });
    child.on('error', reject);
    child.on('close', () => { clearTimeout(timer); resolve(text.trim()); });
  });
}

test('proxy variables are ignored, even with NODE_USE_ENV_PROXY', { timeout: 15000 }, async (t) => {
  const proxy = await proxyStub(t);
  const ollama = await mockServer(t, (r) => (r.url === '/api/version' ? { json: { version: '0.40.16' } } : { json: { models: [] } }));
  const env = { ...process.env, NODE_USE_ENV_PROXY: '1', HTTP_PROXY: proxy.url, http_proxy: proxy.url, HTTPS_PROXY: proxy.url, https_proxy: proxy.url, ALL_PROXY: proxy.url, NO_PROXY: '', no_proxy: '' };
  const out = await runNode(`const { createOllama } = require(${JSON.stringify(path.join(__dirname, '../../src/main/ollama.cjs'))});
    const o = createOllama(); o.status(${JSON.stringify(ollama.url)}).then((s) => { console.log(JSON.stringify(s)); o.close(); });`, env);
  assert.equal(JSON.parse(out).version, '0.40.16');
  assert.deepEqual(proxy.seen, [], 'the proxy saw nothing');
  assert.equal(ollama.requests.length, 2);
  // Negative control: in the same environment Node's global fetch does go to the proxy.
  await runNode(`fetch(${JSON.stringify(ollama.url + '/api/version')}).then(() => console.log('ok'), () => console.log('error'))`, env);
  assert.ok(proxy.seen.length > 0, 'negative control: global fetch used the proxy');
  assert.equal(ollama.requests.length, 2, 'and never reached Ollama directly');
});

test('status reports version and installed models, never throws', async (t) => {
  const srv = await mockServer(t, (r) => (r.url === '/api/version' ? { json: { version: '0.40.16' } } : r.url === '/api/tags' ? { json: { models: [{ name: 'qwen3.5:9b' }, { model: 'gemma3:1b' }, { size: 1 }] } } : null));
  const ollama = createOllama();
  t.after(ollama.close);
  assert.deepEqual(await ollama.status(srv.url), { running: true, version: '0.40.16', models: ['qwen3.5:9b', 'gemma3:1b'] });
  assert.ok(srv.requests.every((r) => r.method === 'GET'), 'status only reads');
  const down = await ollama.status(`http://127.0.0.1:${await deadPort()}`);
  assert.deepEqual(down, { running: false, code: 'unreachable', error: 'Ollama is not running on this computer.', models: [] });
});

test('status: server errors, bad JSON and hangs map to fixed codes', async (t) => {
  const ollama = createOllama();
  t.after(ollama.close);
  const err = await mockServer(t, () => ({ status: 500, json: { error: 'boom /home/secret/path' } }));
  assert.equal((await ollama.status(err.url)).code, 'http');
  const junk = await mockServer(t, () => ({ raw: 'not json' }));
  assert.equal((await ollama.status(junk.url)).code, 'bad-response');
  const huge = await mockServer(t, () => ({ raw: Buffer.alloc(9 * 1024 * 1024, 0x20) }));
  assert.equal((await ollama.status(huge.url)).code, 'bad-response');
  for (const s of [await ollama.status(err.url), await ollama.status(junk.url)]) assert.doesNotMatch(JSON.stringify(s), /secret|127\.0\.0\.1/);
});

test('status: a hanging server times out', { timeout: 10000 }, async (t) => {
  const srv = await mockServer(t, () => ({ hang: true }));
  const ollama = createOllama();
  t.after(ollama.close);
  const started = Date.now();
  assert.equal((await ollama.status(srv.url)).code, 'timeout');
  assert.ok(Date.now() - started < 6000);
});

test('show returns capabilities from /api/show', async (t) => {
  const srv = await mockServer(t, (r) => r.url === '/api/show' && (r.body.model === 'qwen3.5:9b'
    ? { json: { capabilities: ['completion', 'vision', 'tools', 'thinking'], details: { family: 'qwen35', parameter_size: '9.7B' }, modelfile: 'x'.repeat(5000) } }
    : { status: 404, json: { error: `model '${r.body.model}' not found` } }));
  const ollama = createOllama();
  t.after(ollama.close);
  assert.deepEqual(await ollama.show(srv.url, 'qwen3.5:9b'), { model: 'qwen3.5:9b', capabilities: ['completion', 'vision', 'tools', 'thinking'], family: 'qwen35', parameterSize: '9.7B' });
  assert.equal(srv.requests[0].method, 'POST');
  assert.deepEqual(srv.requests[0].body, { model: 'qwen3.5:9b' });
  await assert.rejects(ollama.show(srv.url, 'nope:1b'), (e) => code('model-missing')(e) && e.status === 404 && e.detail === "model 'nope:1b' not found");
  await assert.rejects(ollama.show(srv.url, 'bad name; rm -rf'), code('invalid-model'));
  await assert.rejects(ollama.show(srv.url, '../../etc'), code('invalid-model'));
  assert.equal(srv.requests.length, 2, 'invalid names are rejected before any request');
});

test('show: a model without capabilities reports an empty list', async (t) => {
  const srv = await mockServer(t, () => ({ json: { details: {} } }));
  const ollama = createOllama();
  t.after(ollama.close);
  assert.deepEqual((await ollama.show(srv.url, 'old:1b')).capabilities, []);
});

test('a tracked request can be cancelled, and cancel reports unknown ids', async (t) => {
  const srv = await mockServer(t, () => ({ hang: true }));
  const ollama = createOllama();
  t.after(ollama.close);
  const { controller, release } = ollama.track('r1');
  const pending = ollama.json(srv.url, { method: 'POST', route: '/api/chat', body: {}, signal: controller.signal }).finally(release);
  setTimeout(() => assert.equal(ollama.cancel('r1'), true), 50);
  await assert.rejects(pending, code('cancelled'));
  assert.equal(ollama.cancel('r1'), false);
  assert.equal(ollama.cancel('never'), false);
});

test('errors carry fixed messages without URLs or paths', () => {
  for (const c of ['invalid-endpoint', 'unreachable', 'timeout', 'redirect', 'model-missing', 'http', 'bad-response', 'cancelled', 'invalid-model']) {
    const e = new TransportError(c);
    assert.equal(e.code, c);
    assert.doesNotMatch(e.message, /\/home|11434|127\.0\.0\.1:\d/);
  }
});
