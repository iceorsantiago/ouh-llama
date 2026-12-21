// Store (src/main/store.cjs): index + one file per conversation, atomic writes, .bak, 7 daily snapshots, schema 1,
// per-file write lock after a failed read, recovery that never deletes. Ported from the earlier app's test/unit/store.test.cjs
// (the earlier app-003/004/005 regressions) and extended for the split layout. Everything runs in a temp directory.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { tempDir } = require('./helpers.cjs');
const { resolvePaths } = require('../../src/main/paths.cjs');
const { createStore, StoreError, SCHEMA } = require('../../src/main/store.cjs');

const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const mode = (f) => fs.statSync(f).mode & 0o777;
const msg = (id, role, content, extra = {}) => ({ id, role, content, createdAt: '2026-11-19T10:00:00.000Z', ...extra });

function setup(t, opts = {}) {
  const home = tempDir(t);
  const paths = resolvePaths({ env: {}, home });
  let day = opts.day || '2026-11-19';
  const make = (extra = {}) => createStore({ paths, today: () => day, ...extra });
  const store = make();
  store.open();
  return { paths, store, make, setDay: (d) => { day = d; } };
}

const conv = (id, n = 1, extra = {}) => ({
  id, title: `Chat ${id}`, modeId: 'everyday', draft: '',
  messages: Array.from({ length: n }, (_, i) => (i % 2 ? msg(`a${i}`, 'assistant', `reply ${i}`, { status: 'done', model: 'qwen3.5:4b', modeId: 'everyday', thinking: 'hmm', timings: { tokensPerSecond: 30 } }) : msg(`u${i}`, 'user', `question ${i}`))),
  ...extra
});

test('first run: nothing on disk, an empty list, default settings', (t) => {
  const { store, paths } = setup(t);
  assert.deepEqual(store.list(), []);
  assert.deepEqual(store.settings(), { lastConversationId: null, modeId: null, theme: 'system', mascot: true, agentFiles: true, location: null });
  assert.equal(fs.existsSync(paths.index), false, 'opening writes nothing');
  assert.equal(mode(paths.data), 0o700);
});

test('save writes the conversation file and its summary; a fresh store reads both back', (t) => {
  const { store, paths, make } = setup(t);
  const s = store.save(conv('c1', 3, { draft: 'half a thought', modeId: 'high-effort' }));
  assert.equal(s.messageCount, 3);
  assert.equal(s.preview, 'question 2');
  store.saveSettings({ lastConversationId: 'c1', modeId: 'instant', theme: 'dark', mascot: false });
  const fresh = make();
  const opened = fresh.open();
  assert.deepEqual(opened.settings, { lastConversationId: 'c1', modeId: 'instant', theme: 'dark', mascot: false, agentFiles: true, location: null });
  assert.deepEqual(opened.conversations.map((c) => [c.id, c.title, c.messageCount, c.modeId, c.missing]), [['c1', 'Chat c1', 3, 'high-effort', false]]);
  const c = fresh.load('c1');
  assert.equal(c.draft, 'half a thought');
  assert.equal(c.modeId, 'high-effort');
  assert.deepEqual(c.messages[1], { id: 'a1', role: 'assistant', content: 'reply 1', createdAt: '2026-11-19T10:00:00.000Z', thinking: 'hmm', model: 'qwen3.5:4b', modeId: 'everyday', status: 'done', error: null, timings: { totalMs: null, loadMs: null, promptTokens: null, promptMs: null, outputTokens: null, evalMs: null, tokensPerSecond: 30, thinkMs: null }, doneReason: '', dropped: 0 });
  assert.equal(c.schema, SCHEMA);
  for (const f of [paths.index, path.join(paths.conversations, 'c1.json')]) assert.equal(mode(f), 0o600, f);
  assert.equal(mode(paths.conversations), 0o700);
});

test('the list is sorted by last update and a stopped or failed reply keeps its partial text', (t) => {
  const { store } = setup(t);
  store.save(conv('old'));
  store.save(conv('new', 2, { messages: [msg('u', 'user', 'q'), msg('a', 'assistant', 'Partial ', { status: 'error', error: { code: 'ollama-error', message: 'Ollama reported an error.' } })] }));
  assert.deepEqual(store.list().map((c) => c.id), ['new', 'old']);
  assert.equal(store.load('new').messages[1].content, 'Partial ');
  assert.equal(store.load('new').messages[1].status, 'error');
});

test('writes are atomic: a .bak holds the previous version and no temp files are left', (t) => {
  const { store, paths } = setup(t);
  store.save(conv('c1', 1));
  store.save(conv('c1', 3));
  const file = path.join(paths.conversations, 'c1.json');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).messages.length, 3);
  assert.equal(JSON.parse(fs.readFileSync(`${file}.bak`, 'utf8')).messages.length, 1);
  assert.equal(mode(`${file}.bak`), 0o600);
  assert.deepEqual(fs.readdirSync(paths.conversations).filter((n) => n.includes('.tmp')), []);
});

test('invalid ids can never become paths', (t) => {
  const { store } = setup(t);
  for (const id of ['../escape', '..', 'a/b', '', 'x'.repeat(65), null, 5]) {
    assert.throws(() => store.save({ ...conv('ok'), id }), (e) => e instanceof StoreError && e.kind === 'bad-id', String(id));
    assert.throws(() => store.load(id), (e) => e.kind === 'bad-id');
  }
});

test('bad records are dropped on load and the file as it was is kept first', (t) => {
  const { store, paths, make } = setup(t);
  store.save(conv('c1', 2));
  const file = path.join(paths.conversations, 'c1.json');
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  raw.messages.push({ role: 'system', content: 'injected' }, 'junk', { id: '../x', role: 'user', content: 'bad id' });
  fs.writeFileSync(file, JSON.stringify(raw));
  const before = fs.readFileSync(file);
  const fresh = make(); fresh.open();
  assert.equal(fresh.load('c1').messages.length, 2);
  const r = fresh.conversation('c1').lastRepairs();
  assert.equal(r.problems.length, 3);
  assert.deepEqual(fs.readFileSync(path.join(paths.conversations, r.kept)), before, 'the original bytes are kept');
});

test('daily snapshots: one per day before its first write, holding the previous data; the last 7 are kept', (t) => {
  const { store, paths, setDay } = setup(t, { day: '2026-11-01' });
  store.save(conv('c1', 1)); // nothing to snapshot yet (first write ever)
  assert.deepEqual(store.snapshotDays(), []);
  store.save(conv('c1', 2));
  assert.deepEqual(store.snapshotDays(), ['2026-11-01'], 'taken before the second write of the day');
  assert.equal(JSON.parse(fs.readFileSync(path.join(paths.snapshots, '2026-11-01', 'conversations', 'c1.json'), 'utf8')).messages.length, 1);
  store.save(conv('c1', 3));
  assert.equal(JSON.parse(fs.readFileSync(path.join(paths.snapshots, '2026-11-01', 'conversations', 'c1.json'), 'utf8')).messages.length, 1, 'one snapshot per day, not overwritten');
  for (let d = 2; d <= 10; d++) { setDay(`2026-11-${String(d).padStart(2, '0')}`); store.save(conv('c1', d + 2)); }
  const days = store.snapshotDays();
  assert.equal(days.length, 7);
  assert.deepEqual(days, ['2026-11-04', '2026-11-05', '2026-11-06', '2026-11-07', '2026-11-08', '2026-11-09', '2026-11-10']);
  assert.equal(mode(path.join(paths.snapshots, '2026-11-10')), 0o700);
  assert.equal(mode(path.join(paths.snapshots, '2026-11-10', 'index.json')), 0o600);
  assert.deepEqual(fs.readdirSync(paths.snapshots).filter((n) => n.includes('.tmp')), []);
});

test('the earlier app-003: a conversation from a newer version is not read and cannot be overwritten; the others still work', (t) => {
  const { store, paths, make } = setup(t);
  store.save(conv('c1', 2)); store.save(conv('c1', 2)); store.save(conv('c2', 1));
  const file = path.join(paths.conversations, 'c1.json');
  const raw = JSON.parse(fs.readFileSync(file, 'utf8')); raw.schema = SCHEMA + 1;
  fs.writeFileSync(file, JSON.stringify(raw));
  const before = [sha(file), sha(`${file}.bak`)];
  const fresh = make(); fresh.open();
  assert.throws(() => fresh.load('c1'), (e) => e.kind === 'newer-schema' && /newer version of Ouh Llama/.test(e.message));
  assert.equal(fresh.conversation('c1').isLocked(), true);
  assert.throws(() => fresh.save(conv('c1', 5)), (e) => e.kind === 'locked');
  assert.deepEqual([sha(file), sha(`${file}.bak`)], before, 'file and .bak unchanged');
  assert.equal(fresh.load('c2').messages.length, 1, 'other conversations are not affected');
  fresh.save(conv('c2', 3));
  assert.equal(fs.readdirSync(paths.conversations).filter((n) => n.includes('.corrupt-')).length, 0, 'not treated as damaged');
});

test('the earlier app-003: an index from a newer version or with an unknown format locks the store; nothing is saved', (t) => {
  for (const bad of [SCHEMA + 1, undefined, null, 'one', 0, 1.5]) {
    const { store, paths, make } = setup(t);
    store.save(conv('c1', 1)); store.saveSettings({ modeId: 'instant' });
    const raw = JSON.parse(fs.readFileSync(paths.index, 'utf8')); raw.schema = bad; if (bad === undefined) delete raw.schema;
    fs.writeFileSync(paths.index, JSON.stringify(raw));
    const before = [sha(paths.index), sha(path.join(paths.conversations, 'c1.json'))];
    const fresh = make();
    assert.throws(() => fresh.open(), (e) => e.kind === (bad === SCHEMA + 1 ? 'newer-schema' : 'unknown-schema'), String(bad));
    assert.equal(fresh.index.isLocked(), true);
    assert.throws(() => fresh.index.write({ schema: SCHEMA, settings: {}, conversations: [] }), (e) => e.kind === 'locked');
    assert.deepEqual([sha(paths.index), sha(path.join(paths.conversations, 'c1.json'))], before);
  }
});

test('the earlier app-003: the store never writes a payload in another format', (t) => {
  const { store } = setup(t);
  assert.throws(() => store.index.write({ schema: 2 }), /format 2 is not 1/);
  assert.throws(() => store.conversation('c1').write({ messages: [] }), /format null/);
});

test('older data is upgraded through the migration chain after a copy is kept', (t) => {
  const home = tempDir(t);
  const paths = resolvePaths({ env: {}, home });
  fs.mkdirSync(paths.conversations, { recursive: true });
  fs.writeFileSync(paths.index, JSON.stringify({ schema: 1, settings: {}, conversations: [{ id: 'c1', title: 'Old', updatedAt: '2026-01-01' }] }));
  fs.writeFileSync(path.join(paths.conversations, 'c1.json'), JSON.stringify({ schema: 1, id: 'c1', title: 'Old', messages: [{ id: 'u', role: 'user', text: 'old field name' }] }));
  const migrations = { index: { 1: (d) => d }, conversation: { 1: (d) => ({ ...d, messages: d.messages.map((m) => ({ id: m.id, role: m.role, content: m.text })) }) } };
  const store = createStore({ paths, schema: 2, migrations });
  store.open();
  assert.equal(store.load('c1').messages[0].content, 'old field name');
  assert.equal(fs.readdirSync(paths.conversations).filter((n) => n.startsWith('c1.json.before-schema2-')).length, 1);
  assert.equal(JSON.parse(fs.readFileSync(path.join(paths.conversations, 'c1.json'), 'utf8')).schema, 1, 'disk unchanged until the next save');
  // A gap in the chain is refused rather than half-upgraded.
  assert.throws(() => createStore({ paths, schema: 3, migrations }).open(), (e) => e.kind === 'unknown-schema');
});

test('the earlier app-005: a damaged conversation with a good .bak is recovered from it; the damaged bytes are kept', (t) => {
  const { store, paths, make } = setup(t);
  store.save(conv('c1', 1)); store.save(conv('c1', 2));
  const file = path.join(paths.conversations, 'c1.json');
  fs.writeFileSync(file, '{"schema":1, "messages": [trunc');
  const damaged = fs.readFileSync(file);
  const fresh = make(); fresh.open();
  assert.equal(fresh.load('c1').messages.length, 1, 'the .bak holds the previous version');
  const kept = fs.readdirSync(paths.conversations).filter((n) => n.startsWith('c1.json.corrupt-'));
  assert.equal(kept.length, 1);
  assert.deepEqual(fs.readFileSync(path.join(paths.conversations, kept[0])), damaged);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).messages.length, 1, 'the good copy is back in place');
  fresh.save(conv('c1', 4));
  assert.equal(JSON.parse(fs.readFileSync(`${file}.bak`, 'utf8')).messages.length, 1, 'the next save backs up good data, not the damaged file');
});

test('the earlier app-004: a damaged conversation and .bak lock that conversation only; nothing is overwritten', (t) => {
  const { store, paths, make } = setup(t);
  store.save(conv('c1', 1)); store.save(conv('c1', 2)); store.save(conv('c2', 1));
  const file = path.join(paths.conversations, 'c1.json');
  fs.writeFileSync(file, 'garbage'); fs.writeFileSync(`${file}.bak`, 'garbage too');
  const before = [sha(file), sha(`${file}.bak`)];
  const fresh = make(); fresh.open();
  assert.throws(() => fresh.load('c1'), (e) => e.kind === 'damaged' && /Nothing has been overwritten/.test(e.message));
  assert.throws(() => fresh.save(conv('c1', 9)), (e) => e.kind === 'locked');
  assert.deepEqual([sha(file), sha(`${file}.bak`)], before);
  fresh.save(conv('c2', 2));
  assert.equal(fresh.load('c2').messages.length, 2);
});

test('the earlier app-004: recovery lists snapshots newest first and restores one, keeping the damaged files', (t) => {
  const { store, paths, make, setDay } = setup(t, { day: '2026-11-01' });
  for (const [d, n] of [['2026-11-01', 1], ['2026-11-02', 2], ['2026-11-03', 3], ['2026-11-04', 4]]) { setDay(d); store.save(conv('c1', n)); }
  const file = path.join(paths.conversations, 'c1.json');
  fs.writeFileSync(file, 'damaged'); fs.writeFileSync(`${file}.bak`, 'damaged too');
  const fresh = make({ today: () => '2026-11-05' }); fresh.open();
  assert.throws(() => fresh.load('c1'));
  const o = fresh.conversation('c1').recoveryOptions();
  assert.deepEqual(o.snapshots.map((s) => [s.day, s.messages]), [['2026-11-04', 3], ['2026-11-03', 2], ['2026-11-02', 1]]);
  assert.equal(o.backup.readable, false);
  assert.equal(o.kept.length, 1);
  assert.throws(() => fresh.conversation('c1').restoreSnapshot('../../etc'), /not found/);
  fresh.conversation('c1').restoreSnapshot('2026-11-04');
  assert.equal(fresh.conversation('c1').isLocked(), false);
  assert.equal(fresh.load('c1').messages.length, 3);
  const names = fs.readdirSync(paths.conversations);
  assert.ok(names.some((n) => n.startsWith('c1.json.set-aside-')), 'damaged main file kept');
  assert.ok(names.some((n) => n.startsWith('c1.json.bak.set-aside-')), 'damaged .bak kept');
  assert.ok(names.some((n) => n.startsWith('c1.json.corrupt-')));
});

test('the earlier app-004: start empty renames the damaged index so a first run can begin; conversation files are re-listed', (t) => {
  const { store, paths, make } = setup(t);
  store.save(conv('c1', 2)); store.save(conv('c2', 1));
  fs.writeFileSync(paths.index, 'x'); fs.writeFileSync(`${paths.index}.bak`, 'y');
  const a = make();
  assert.throws(() => a.open(), (e) => e.kind === 'damaged');
  a.index.startEmpty();
  const opened = a.open();
  assert.deepEqual(opened.conversations.map((c) => c.id).sort(), ['c1', 'c2'], 'unlisted conversation files are added back');
  assert.equal(opened.orphans, 2);
  assert.equal(fs.readdirSync(paths.data).filter((n) => n.includes('.set-aside-')).length, 2);
});

test('a crash between the conversation write and the index write loses nothing', (t) => {
  const { store, paths, make } = setup(t);
  store.save(conv('c1', 1));
  const indexBefore = fs.readFileSync(paths.index);
  store.save(conv('c2', 3));
  fs.writeFileSync(paths.index, indexBefore); // as if the process died before the index rename
  const fresh = make();
  const opened = fresh.open();
  assert.deepEqual(opened.conversations.map((c) => c.id).sort(), ['c1', 'c2']);
  assert.equal(fresh.load('c2').messages.length, 3);
});

test('a crash that leaves only the .bak still opens it', (t) => {
  const { store, paths, make } = setup(t);
  store.save(conv('c1', 1)); store.save(conv('c1', 2));
  const file = path.join(paths.conversations, 'c1.json');
  fs.rmSync(file);
  const fresh = make(); fresh.open();
  assert.equal(fresh.load('c1').messages.length, 1);
});

test('remove deletes a conversation the person chose to delete, clears it as last open, and keeps snapshots', (t) => {
  const { store, paths, setDay } = setup(t, { day: '2026-11-01' });
  store.save(conv('c1', 2)); store.saveSettings({ lastConversationId: 'c1' });
  setDay('2026-11-02');
  store.remove('c1');
  assert.deepEqual(store.list(), []);
  assert.equal(store.settings().lastConversationId, null);
  assert.equal(fs.existsSync(path.join(paths.conversations, 'c1.json')), false);
  assert.equal(fs.existsSync(path.join(paths.snapshots, '2026-11-02', 'conversations', 'c1.json')), true, 'still in the day\'s snapshot');
});

test('a missing conversation file is flagged in the list, not dropped', (t) => {
  const { store, paths, make } = setup(t);
  store.save(conv('c1', 1));
  fs.rmSync(path.join(paths.conversations, 'c1.json')); fs.rmSync(path.join(paths.conversations, 'c1.json.bak'), { force: true });
  const fresh = make();
  assert.deepEqual(fresh.open().conversations.map((c) => [c.id, c.missing]), [['c1', true]]);
  assert.throws(() => fresh.load('c1'), (e) => e.kind === 'not-found');
});

test('images are content-addressed, stored once, 0600, and checked on read', (t) => {
  const { store, paths } = setup(t);
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
  const hash = store.putImage(png, 'image/png');
  assert.equal(hash, crypto.createHash('sha256').update(png).digest('hex'));
  assert.equal(store.putImage(png, 'image/png'), hash);
  assert.deepEqual(fs.readdirSync(paths.images), [`${hash}.png`]);
  assert.equal(mode(path.join(paths.images, `${hash}.png`)), 0o600);
  assert.deepEqual(store.getImage(hash), { bytes: png, mime: 'image/png' });
  assert.throws(() => store.putImage(png, 'image/svg+xml'), (e) => e.kind === 'bad-image');
  assert.throws(() => store.putImage(Buffer.alloc(0), 'image/png'), (e) => e.kind === 'bad-image');
  assert.equal(store.getImage('../etc/passwd'), null);
  fs.writeFileSync(path.join(paths.images, `${hash}.png`), 'tampered');
  assert.equal(store.getImage(hash), null, 'bytes that no longer match their hash are refused');
});

test('a corrupt file with no .bak at all is locked (not treated as a first run) and kept unchanged', (t) => {
  for (const which of ['index', 'conversation']) {
    const { store, paths, make } = setup(t);
    store.save(conv('c1', 1)); store.save(conv('c1', 2));
    const file = which === 'index' ? paths.index : path.join(paths.conversations, 'c1.json');
    fs.writeFileSync(file, '{"schema":1,');
    fs.rmSync(`${file}.bak`);
    const before = sha(file);
    const fresh = make();
    if (which === 'index') {
      assert.throws(() => fresh.open(), (e) => e.kind === 'damaged' && /Nothing has been overwritten/.test(e.message));
      assert.throws(() => fresh.index.write({ schema: SCHEMA, settings: {}, conversations: [] }), (e) => e.kind === 'locked');
    } else {
      fresh.open();
      assert.throws(() => fresh.load('c1'), (e) => e.kind === 'damaged');
      assert.throws(() => fresh.save(conv('c1', 5)), (e) => e.kind === 'locked');
    }
    assert.equal(sha(file), before, `${which}: unchanged`);
    assert.equal(fs.existsSync(`${file}.bak`), false, `${which}: no backup invented`);
  }
});

test('atomicWrite into a folder the person chose never creates or chmods it; a denied folder throws EACCES', (t) => {
  const { atomicWrite } = require('../../src/main/store.cjs');
  const dir = tempDir(t);
  const mine = path.join(dir, 'Documents');
  fs.mkdirSync(mine, { mode: 0o755 });
  fs.chmodSync(mine, 0o755);
  atomicWrite(path.join(mine, 'a.md'), 'one', { backup: false, ownDir: false, mode: 0o666 });
  atomicWrite(path.join(mine, 'a.md'), 'two', { backup: false, ownDir: false, mode: 0o666 });
  assert.equal(fs.readFileSync(path.join(mine, 'a.md'), 'utf8'), 'two');
  assert.equal(fs.statSync(mine).mode & 0o777, 0o755, 'folder permissions untouched');
  assert.deepEqual(fs.readdirSync(mine), ['a.md'], 'no temp or backup left');
  assert.throws(() => atomicWrite(path.join(dir, 'missing', 'b.md'), 'x', { backup: false, ownDir: false }), { code: 'ENOENT' });
  const ro = path.join(dir, 'ro');
  fs.mkdirSync(ro);
  fs.chmodSync(ro, 0o500);
  t.after(() => { try { fs.chmodSync(ro, 0o700); } catch {} });
  if (process.getuid() !== 0) assert.throws(() => atomicWrite(path.join(ro, 'c.md'), 'x', { backup: false, ownDir: false }), { code: 'EACCES' });
  assert.equal(fs.statSync(ro).mode & 0o777, 0o500);
  fs.chmodSync(ro, 0o700);
});
