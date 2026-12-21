// Shared test helpers. Ported from an earlier Electron app test/unit/helpers.cjs: temp folders, a mock HTTP server
// that records requests, and a port nothing listens on. Tests never reach the real Ollama.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

function tempDir(t, prefix = 'local-chat-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * handler(entry) -> { status, json, raw, headers, hang } | null (404) | Promise<...>.
 * `raw` sends a string/Buffer as-is instead of JSON; `stream(res, req)` writes the response by hand.
 * Returns { url, port, requests }.
 */
async function mockServer(t, handler, { host = '127.0.0.1' } = {}) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const entry = { method: req.method, url: req.url, headers: req.headers, body: body ? safeJson(body) : null };
    requests.push(entry);
    const out = (await handler(entry)) || { status: 404, json: { error: 'not found' } };
    if (out.hang) return; // never answer
    if (out.stream) return out.stream(res, req); // the test writes the response itself
    const raw = out.raw !== undefined;
    res.writeHead(out.status || 200, { 'content-type': raw ? 'application/octet-stream' : 'application/json', ...(out.headers || {}) });
    res.end(raw ? out.raw : JSON.stringify(out.json ?? {}));
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, host, resolve); });
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const { port } = server.address();
  return { url: host.includes(':') ? `http://[${host}]:${port}` : `http://${host}:${port}`, port, requests };
}

const safeJson = (text) => { try { return JSON.parse(text); } catch { return text; } };

/** A port nothing listens on. */
async function deadPort() {
  const server = http.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

module.exports = { tempDir, mockServer, deadPort };
