// Ported from an earlier Electron app test/unit/core.test.cjs (logger case) plus Ouh Llama's field allowlist.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { tempDir } = require('./helpers.cjs');
const { createLogger, redact, sanitize } = require('../../src/main/log.cjs');

const read = (file) => fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);

test('logger writes private JSON lines, honours level, rotates at 1 MB', (t) => {
  const dir = tempDir(t);
  const log = createLogger({ dir, level: 'info' });
  log.debug('hidden');
  log.info('start', { version: '0.1.0' });
  const lines = read(log.file);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].msg, 'start');
  assert.equal(lines[0].version, '0.1.0');
  assert.equal(fs.statSync(log.file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  fs.writeFileSync(log.file, 'x'.repeat(1024 * 1024 + 1));
  log.error('after rotate', { error: new Error('boom') });
  assert.ok(fs.existsSync(log.file + '.1'));
  assert.equal(read(log.file)[0].msg, 'after rotate');
});

test('only allowlisted metadata reaches the log: prompts, replies and paths are dropped', (t) => {
  const dir = tempDir(t);
  const log = createLogger({ dir });
  const secretPrompt = 'my private prompt about my health';
  log.info('turn done', { model: 'qwen3.5:4b', durationMs: 1200, prompt: secretPrompt, content: 'reply text', path: '/home/u/secret.md', messages: [{ content: secretPrompt }] });
  const [line] = read(log.file);
  assert.equal(line.model, 'qwen3.5:4b');
  assert.equal(line.durationMs, 1200);
  assert.equal(line.dropped, 4);
  const text = fs.readFileSync(log.file, 'utf8');
  assert.doesNotMatch(text, /private prompt|reply text|secret\.md/);
});

test('error messages are reduced to name and code; interpolated messages are refused', (t) => {
  const dir = tempDir(t);
  const log = createLogger({ dir });
  const err = Object.assign(new Error("ENOENT: no such file '/home/u/diary.txt'"), { code: 'ENOENT' });
  log.warn('open failed', { error: err });
  log.warn(`user said ${'hello'.repeat(30)}`);
  const lines = read(log.file);
  assert.equal(lines[0].error, 'Error:ENOENT');
  assert.equal(lines[1].msg, 'invalid-message');
  assert.doesNotMatch(fs.readFileSync(log.file, 'utf8'), /diary|hello/);
});

test('allowed strings are truncated and redacted; non-scalars are dropped', () => {
  const out = sanitize({ model: 'm'.repeat(300), reason: 'key sk-ant-api03-abcdefghijklmnop', count: Infinity, status: { nested: 1 } });
  assert.equal(out.model.length, 121);
  assert.doesNotMatch(out.reason, /abcdefghijklmnop/);
  assert.equal(out.count, null);
  assert.equal(out.dropped, 1);
  assert.equal(redact('token AQ.Ab12cdefgh'), 'token AQ.Ab12…[redacted]');
});
