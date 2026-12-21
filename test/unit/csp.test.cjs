// Static checks on the renderer page. test/e2e/csp.mjs proves the same policy is enforced at runtime.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const html = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'renderer', 'index.html'), 'utf8');

function policy() {
  const metas = html.match(/<meta[^>]+http-equiv="Content-Security-Policy"[^>]*>/gi) || [];
  assert.equal(metas.length, 1, 'exactly one CSP meta tag');
  const content = metas[0].match(/content="([^"]+)"/)[1];
  return Object.fromEntries(content.split(';').map((d) => d.trim()).filter(Boolean).map((d) => {
    const [name, ...values] = d.split(/\s+/);
    return [name, values];
  }));
}

test('CSP is strict: nothing by default, scripts and styles from the app only', () => {
  const csp = policy();
  assert.deepEqual(csp['default-src'], ["'none'"]);
  assert.deepEqual(csp['script-src'], ["'self'"]);
  assert.deepEqual(csp['style-src'], ["'self'"]);
  assert.deepEqual(csp['connect-src'], ["'none'"], 'the renderer never talks to the network; main owns Ollama traffic');
  for (const directive of ['object-src', 'frame-src', 'base-uri', 'form-action']) assert.deepEqual(csp[directive], ["'none'"], directive);
  assert.doesNotMatch(html, /unsafe-inline|unsafe-eval|unsafe-hashes|wasm-unsafe-eval/);
});

test('the CSP meta tag comes before any script or stylesheet', () => {
  const at = html.indexOf('Content-Security-Policy');
  assert.ok(at > 0 && at < html.indexOf('<script') && at < html.indexOf('<link'));
});

test('page has no inline scripts, inline handlers or inline styles', () => {
  for (const tag of html.match(/<script\b[^>]*>/gi) || []) assert.match(tag, /\ssrc="/, `inline script: ${tag}`);
  assert.doesNotMatch(html, /\son[a-z]+\s*=/i);
  assert.doesNotMatch(html, /\sstyle\s*=|<style\b/i);
});
