// Ported from an earlier Electron app test/unit/core.test.cjs (paths cases), adapted to Ouh Llama's layout.
const test = require('node:test');
const assert = require('node:assert/strict');
const { APP_ID, resolvePaths } = require('../../src/main/paths.cjs');

test('app id is local-chat', () => assert.equal(APP_ID, 'local-chat'));

test('paths follow XDG defaults', () => {
  const p = resolvePaths({ env: {}, home: '/home/u' });
  assert.equal(p.config, '/home/u/.config/local-chat');
  assert.equal(p.data, '/home/u/.local/share/local-chat');
  assert.equal(p.index, '/home/u/.local/share/local-chat/index.json');
  assert.equal(p.conversations, '/home/u/.local/share/local-chat/conversations');
  assert.equal(p.images, '/home/u/.local/share/local-chat/images');
  assert.equal(p.snapshots, '/home/u/.local/share/local-chat/snapshots');
  assert.equal(p.logs, '/home/u/.local/state/local-chat/logs');
  assert.equal(p.cache, '/home/u/.cache/local-chat');
});

test('paths honour XDG variables and ignore relative XDG values', () => {
  const p = resolvePaths({ env: { XDG_DATA_HOME: '/x/data', XDG_STATE_HOME: 'relative', XDG_CONFIG_HOME: '/x/cfg', XDG_CACHE_HOME: '/x/cache' }, home: '/h' });
  assert.equal(p.index, '/x/data/local-chat/index.json');
  assert.equal(p.logs, '/h/.local/state/local-chat/logs');
  assert.equal(p.config, '/x/cfg/local-chat');
  assert.equal(p.cache, '/x/cache/local-chat');
});

test('LC_DATA_DIR overrides the data folder only when absolute', () => {
  assert.equal(resolvePaths({ env: { LC_DATA_DIR: '/d' }, home: '/h' }).index, '/d/index.json');
  assert.equal(resolvePaths({ env: { LC_DATA_DIR: 'rel' }, home: '/h' }).data, '/h/.local/share/local-chat');
});
