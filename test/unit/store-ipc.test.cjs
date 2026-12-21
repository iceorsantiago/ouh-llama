// Store IPC (src/main/store-ipc.cjs): open never throws, recovery offers explicit choices, arguments are checked.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tempDir } = require('./helpers.cjs');
const { resolvePaths } = require('../../src/main/paths.cjs');
const { createStore } = require('../../src/main/store.cjs');
const { createStoreIpc } = require('../../src/main/store-ipc.cjs');

function setup(t) {
  const paths = resolvePaths({ env: {}, home: tempDir(t) });
  let day = '2026-11-18';
  const seedStore = createStore({ paths, today: () => day });
  seedStore.open();
  seedStore.save({ id: 'c1', title: 'One', messages: [{ id: 'u', role: 'user', content: 'hi' }] });
  seedStore.save({ id: 'c2', title: 'Two', messages: [] });
  day = '2026-11-19';
  seedStore.saveSettings({ modeId: 'instant' });
  const make = () => createStoreIpc({ store: createStore({ paths, today: () => '2026-11-20' }), dataDir: paths.data });
  return { paths, make };
}

test('open returns ready with the list and settings', (t) => {
  const { make } = setup(t);
  const r = make().open();
  assert.equal(r.status, 'ready');
  assert.deepEqual(r.conversations.map((c) => c.id).sort(), ['c1', 'c2']);
  assert.equal(r.settings.modeId, 'instant');
  assert.deepEqual(r.notices, []);
});

test('a damaged index gives the recovery state with snapshots and fixed wording, and changes nothing', (t) => {
  const { paths, make } = setup(t);
  fs.writeFileSync(paths.index, 'x'); fs.writeFileSync(`${paths.index}.bak`, 'y');
  const r = make().open();
  assert.equal(r.status, 'recovery');
  assert.equal(r.kind, 'damaged');
  assert.equal(r.untouched, 'Nothing has been changed or deleted.');
  assert.deepEqual(r.snapshots.map((s) => [s.day, s.readable, s.conversations]), [['2026-11-19', true, 2], ['2026-11-18', true, 1]]);
  assert.equal(fs.readFileSync(paths.index, 'utf8'), 'x');
  assert.doesNotMatch(JSON.stringify(r), /SyntaxError|\n\s+at |\.cjs/);
});

test('recover validates its arguments and applies only an explicit choice', (t) => {
  const { paths, make } = setup(t);
  fs.writeFileSync(paths.index, 'x'); fs.writeFileSync(`${paths.index}.bak`, 'y');
  const ipc = make();
  ipc.open();
  for (const bad of [null, {}, { scope: 'index' }, { scope: 'index', action: 'delete-all' }, { scope: '../x', action: 'start-empty' }, { scope: 'index', action: 'restore', day: '../../etc' }, { scope: 'index', action: 'start-empty', extra: 1 }]) {
    const r = ipc.recover(bad);
    assert.equal(r.ok, false, JSON.stringify(bad));
    assert.equal(r.code, 'bad-args');
  }
  assert.equal(fs.readFileSync(paths.index, 'utf8'), 'x', 'nothing changed by bad calls');
  const missing = ipc.recover({ scope: 'index', action: 'restore', day: '2020-01-01' });
  assert.equal(missing.status, 'recovery');
  assert.equal(missing.error, 'That copy is no longer there.');
  const r = ipc.recover({ scope: 'index', action: 'restore', day: '2026-11-18' });
  assert.equal(r.status, 'ready');
  assert.deepEqual(r.conversations.map((c) => c.id).sort(), ['c1', 'c2'], 'c2 comes back from its own file');
  assert.ok(fs.readdirSync(paths.data).some((n) => n.startsWith('index.json.set-aside-')));
  assert.equal(ipc.recover({ scope: 'index', action: 'start-empty' }).status, 'ready', 'a second click just reopens');
});

test('a good .bak is used automatically and reported as a notice', (t) => {
  const { paths, make } = setup(t);
  fs.writeFileSync(paths.index, '{"schema":1,');
  const r = make().open();
  assert.equal(r.status, 'ready');
  assert.equal(r.notices[0].kind, 'recovered-from-backup');
  assert.match(r.notices[0].text, /^Your chat list was damaged and has been restored from its backup\. The damaged file was kept as index\.json\.corrupt-/);
});

test('settings: theme and mascot are validated; anything else is refused', (t) => {
  const { createStoreIpc } = require('../../src/main/store-ipc.cjs');
  const { createStore } = require('../../src/main/store.cjs');
  const { resolvePaths } = require('../../src/main/paths.cjs');
  const { tempDir } = require('./helpers.cjs');
  const paths = resolvePaths({ env: {}, home: tempDir(t) });
  const ipc = createStoreIpc({ store: createStore({ paths }), dataDir: paths.data });
  ipc.open();
  assert.deepEqual(ipc.saveSettings({ theme: 'dark', mascot: false }).settings, { lastConversationId: null, modeId: null, theme: 'dark', mascot: false, agentFiles: true, location: null });
  for (const bad of [{ theme: 'blue' }, { mascot: 'no' }, { theme: null }, { fontSize: 20 }, { __proto__: { theme: 'dark' } }, []]) assert.equal(ipc.saveSettings(bad).ok, false, JSON.stringify(bad));
});

test('settings: the sunrise/sunset theme and its location are validated and survive a reopen', (t) => {
  const { createStoreIpc } = require('../../src/main/store-ipc.cjs');
  const { createStore } = require('../../src/main/store.cjs');
  const { resolvePaths } = require('../../src/main/paths.cjs');
  const { tempDir } = require('./helpers.cjs');
  const paths = resolvePaths({ env: {}, home: tempDir(t) });
  const ipc = createStoreIpc({ store: createStore({ paths }), dataDir: paths.data });
  ipc.open();
  const saved = ipc.saveSettings({ theme: 'auto', location: { lat: -0.123456, lon: -78.5, label: 'Quito' } });
  assert.equal(saved.ok, true);
  assert.deepEqual(saved.settings.location, { lat: -0.1235, lon: -78.5, label: 'Quito' });
  const again = createStoreIpc({ store: createStore({ paths }), dataDir: paths.data }).open();
  assert.equal(again.settings.theme, 'auto');
  assert.deepEqual(again.settings.location, { lat: -0.1235, lon: -78.5, label: 'Quito' });
  assert.equal(ipc.saveSettings({ location: null }).settings.location, null);
  assert.equal(ipc.saveSettings({ theme: 'hours' }).settings.theme, 'hours');
  for (const bad of [{ lat: 91, lon: 0 }, { lat: 0, lon: 181 }, { lat: '1', lon: 2 }, { lat: 1 }, { lat: 1, lon: 2, extra: 1 }, { lat: 1, lon: 2, label: 'x'.repeat(61) }, { lat: NaN, lon: 2 }, 'here', [1, 2]]) {
    assert.equal(ipc.saveSettings({ location: bad }).ok, false, JSON.stringify(bad));
  }
});

test('settings: a damaged location in the file is dropped on load, the rest kept', (t) => {
  const fs = require('node:fs');
  const { createStore } = require('../../src/main/store.cjs');
  const { resolvePaths } = require('../../src/main/paths.cjs');
  const { tempDir } = require('./helpers.cjs');
  const paths = resolvePaths({ env: {}, home: tempDir(t) });
  const store = createStore({ paths });
  store.open();
  store.saveSettings({ theme: 'auto', location: { lat: 1, lon: 2, label: null } });
  const index = JSON.parse(fs.readFileSync(paths.index, 'utf8'));
  index.settings.location = { lat: 'north', lon: 2 };
  fs.writeFileSync(paths.index, JSON.stringify(index));
  const reopened = createStore({ paths }).open();
  assert.equal(reopened.settings.theme, 'auto');
  assert.equal(reopened.settings.location, null);
});

test('the earlier app-007: unexpected storage failures return fixed messages, never stacks, paths or raw errors', () => {
  // A store whose every method throws the kind of error the OS gives (with a path in its message).
  const boom = () => { throw Object.assign(new Error("EACCES: permission denied, open '/home/u/.local/share/local-chat/conversations/c1.json'"), { code: 'EACCES', syscall: 'open', path: '/home/u/.local/share/local-chat/conversations/c1.json' }); };
  const store = new Proxy({}, { get: () => boom });
  const logged = [];
  const log = { warn: (msg, f) => logged.push([msg, f]), error: (msg, f) => logged.push([msg, f]), info: () => {} };
  const ipc = createStoreIpc({ store, dataDir: '/home/u/.local/share/local-chat', log });
  const results = {
    save: ipc.save({ id: 'c1', title: 'One', messages: [] }),
    remove: ipc.remove('c1'),
    search: ipc.search('hello'),
    load: ipc.load('c1'),
    settings: ipc.saveSettings({ theme: 'dark' })
  };
  for (const [name, r] of Object.entries(results)) {
    assert.equal(r.ok, false, name);
    assert.equal(typeof r.code, 'string', name);
    assert.match(r.message, /^Ouh Llama could not /, `${name}: ${r.message}`);
    assert.doesNotMatch(JSON.stringify(r), /EACCES|permission denied|\/home\/u|\.json|\n\s+at |\.cjs|Error/, name);
  }
  assert.equal(results.save.code, 'not-saved');
  assert.equal(results.remove.code, 'not-saved');
  // Logged by code only.
  assert.doesNotMatch(JSON.stringify(logged), /\/home\/u|permission denied/);
});
