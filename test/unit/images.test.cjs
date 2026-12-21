// Image attachments (Day 13): type by content, header sizes, the size/count policy, reading picked files with
// actionable errors, storing once by hash, and how images reach Ollama (base64, context cost, vision check).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tempDir, mockServer } = require('./helpers.cjs');
const { circlePng } = require('../fixtures/png.cjs');
const { POLICY, sniffType, imageSize, fitsPolicy, imageTokens, readImageFile, checkForStore, createImageIpc } = require('../../src/main/images.cjs');
const { createStore } = require('../../src/main/store.cjs');
const { resolvePaths } = require('../../src/main/paths.cjs');
const { createOllama } = require('../../src/main/ollama.cjs');
const { createChatStream } = require('../../src/main/chat-stream.cjs');
const { createIpc } = require('../../src/main/ipc.cjs');
const { fitContext } = require('../../src/main/context.cjs');

const FIX = path.join(__dirname, '..', 'fixtures');
const fixture = (name) => fs.readFileSync(path.join(FIX, name));

test('policy: PNG, JPEG, WebP; 10 MB; 3 per message; 1024×768', () => {
  assert.deepEqual(POLICY.types, ['image/png', 'image/jpeg', 'image/webp']);
  assert.equal(POLICY.maxFileBytes, 10 * 1024 * 1024);
  assert.equal(POLICY.maxPerMessage, 3);
  assert.ok(fitsPolicy({ width: 1024, height: 768 }) && fitsPolicy({ width: 768, height: 1024 }) && fitsPolicy({ width: 1024, height: 100 }));
  assert.ok(!fitsPolicy({ width: 1025, height: 10 }) && !fitsPolicy({ width: 1000, height: 1000 }));
  assert.equal(imageTokens({ width: 1024, height: 768 }), 803); // measured 791 prompt tokens with a short question
});

test('type is sniffed from the bytes and sizes come from the headers', () => {
  const png = circlePng({ width: 33, height: 17 });
  assert.equal(sniffType(png), 'image/png');
  assert.deepEqual(imageSize(png, 'image/png'), { width: 33, height: 17 });
  assert.deepEqual(imageSize(fixture('blue-640x480.jpg'), sniffType(fixture('blue-640x480.jpg'))), { width: 640, height: 480 });
  assert.deepEqual(imageSize(fixture('green-1600x1200.webp'), 'image/webp'), { width: 1600, height: 1200 }); // VP8
  assert.deepEqual(imageSize(fixture('red-320x240-alpha.webp'), 'image/webp'), { width: 320, height: 240 }); // VP8X
  assert.deepEqual(imageSize(fixture('yellow-300x200-lossless.webp'), 'image/webp'), { width: 300, height: 200 }); // VP8L
  assert.equal(sniffType(Buffer.from('GIF89a........')), null, 'GIF is not attachable');
  assert.equal(sniffType(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')), null);
  assert.equal(sniffType(Buffer.from('%PDF-1.7 ......')), null);
  assert.equal(imageSize(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 2, 0, 0, 0, 0, 0, 0]), 'image/jpeg'), null, 'a JPEG without a frame header');
});

test('readImageFile: any readable path; actionable errors for missing, denied, wrong type, too big, folder', async (t) => {
  const dir = tempDir(t);
  const ok = path.join(dir, 'photo.jpg');
  fs.writeFileSync(ok, fixture('blue-640x480.jpg'));
  const r = await readImageFile(ok);
  assert.equal(r.name, 'photo.jpg');
  assert.equal(r.mime, 'image/jpeg');
  assert.ok(r.bytes.equals(fixture('blue-640x480.jpg')));
  // The extension is not trusted: PNG bytes named .jpg are PNG.
  const disguised = path.join(dir, 'really-png.jpg');
  fs.writeFileSync(disguised, circlePng());
  assert.equal((await readImageFile(disguised)).mime, 'image/png');

  const expect = async (file, code, re) => assert.rejects(readImageFile(file), (e) => e.code === code && re.test(e.message), code);
  await expect(path.join(dir, 'nope.png'), 'not-found', /^nope\.png is no longer there/);
  const text = path.join(dir, 'notes.png');
  fs.writeFileSync(text, 'just some text, not an image');
  await expect(text, 'type', /^notes\.png isn't a PNG, JPEG or WebP image\.$/);
  const big = path.join(dir, 'huge.png');
  fs.writeFileSync(big, Buffer.concat([circlePng(), Buffer.alloc(POLICY.maxFileBytes)]));
  await expect(big, 'too-big', /larger than 10 MB/);
  await expect(dir, 'not-file', /is not a file/);
  const locked = path.join(dir, 'locked.png');
  fs.writeFileSync(locked, circlePng());
  fs.chmodSync(locked, 0o000);
  if (process.getuid() !== 0) await expect(locked, 'denied', /isn't allowed to read locked\.png \(permission denied\)\. Check the file's permissions/);
  const broken = path.join(dir, 'broken.png');
  fs.writeFileSync(broken, Buffer.concat([circlePng().subarray(0, 8), Buffer.from('garbage-not-ihdr')]));
  await expect(broken, 'unreadable', /couldn't be read as an image/);
});

test('checkForStore refuses images above 1024×768 (the renderer scales them first) and non-images', () => {
  assert.deepEqual(checkForStore(new Uint8Array(circlePng({ width: 1024, height: 768 }))), { mime: 'image/png', width: 1024, height: 768 });
  assert.throws(() => checkForStore(new Uint8Array(fixture('green-1600x1200.webp'))), (e) => e.code === 'too-large-pixels');
  assert.throws(() => checkForStore(new Uint8Array(Buffer.from('hello world!!'))), (e) => e.code === 'type');
  assert.throws(() => checkForStore('not bytes'), (e) => e.code === 'unreadable');
});

test('image IPC: pick reads files outside the data folder, add stores once by hash (0600), get checks integrity', async (t) => {
  const home = tempDir(t);
  const paths = resolvePaths({ env: {}, home });
  const store = createStore({ paths });
  store.open();
  const outside = tempDir(t, 'local-chat-outside-');
  const a = path.join(outside, 'a.png');
  fs.writeFileSync(a, circlePng());
  const ipc = createImageIpc({ store, choose: async () => [a, path.join(outside, 'gone.webp')] });
  const picked = await ipc.pick();
  assert.equal(picked.ok, true);
  assert.deepEqual(picked.files.map((f) => [f.name, f.mime]), [['a.png', 'image/png']]);
  assert.deepEqual(picked.problems.map((p) => p.code), ['not-found']);
  assert.equal(fs.existsSync(paths.images), false, 'picking stores nothing yet');

  const added = ipc.add({ bytes: picked.files[0].bytes });
  assert.equal(added.ok, true);
  assert.match(added.hash, /^[a-f0-9]{64}$/);
  assert.equal(ipc.add({ bytes: picked.files[0].bytes }).hash, added.hash);
  assert.deepEqual(fs.readdirSync(paths.images), [`${added.hash}.png`]);
  assert.equal(fs.statSync(path.join(paths.images, `${added.hash}.png`)).mode & 0o777, 0o600);
  const got = ipc.get(added.hash);
  assert.equal(got.mime, 'image/png');
  assert.ok(Buffer.from(got.bytes).equals(circlePng()));
  fs.writeFileSync(path.join(paths.images, `${added.hash}.png`), circlePng({ width: 9, height: 9 }));
  assert.equal(ipc.get(added.hash).code, 'image-missing', 'changed bytes fail the hash check');
  assert.equal(ipc.add({ bytes: new Uint8Array(fixture('green-1600x1200.webp')) }).code, 'too-large-pixels');
  assert.equal(ipc.add({ bytes: new Uint8Array(4), extra: 1 }).code, 'bad-args');
  assert.equal((await createImageIpc({ store, choose: async () => null }).pick()).code, 'cancelled');
});

test('context: image tokens count toward num_ctx, so older image turns are dropped first', () => {
  const msgs = [
    { role: 'user', content: 'first', imageTokens: 1600 }, { role: 'assistant', content: 'ok' },
    { role: 'user', content: 'second', imageTokens: 1600 }
  ];
  const fit = fitContext(msgs);
  assert.equal(fit.ok, true);
  assert.equal(fit.dropped, 2);
  assert.equal(fitContext([{ role: 'user', content: 'x', imageTokens: 3100 }]).ok, false);
});

test('send: hashes become base64 images for Ollama; text-only models get an actionable refusal', async (t) => {
  const srv = await mockServer(t, (r) => {
    if (r.url === '/api/version') return { json: { version: 'x' } };
    if (r.url === '/api/tags') return { json: { models: [{ name: 'qwen3.5:4b' }, { name: 'qwen3.5:9b' }] } };
    if (r.url === '/api/show') return { json: { capabilities: r.body.model === 'qwen3.5:9b' ? ['completion', 'thinking'] : ['completion', 'vision'] } };
    if (r.url === '/api/chat') return { stream: async (res) => { res.writeHead(200); res.end(JSON.stringify({ message: { content: 'red' }, done: true }) + '\n'); } };
    return null;
  });
  const home = tempDir(t);
  const store = createStore({ paths: resolvePaths({ env: {}, home }) });
  store.open();
  const png = circlePng({ width: 64, height: 64 });
  const hash = store.putImage(png, 'image/png');
  const ollama = createOllama();
  t.after(ollama.close);
  const ipc = createIpc({ ollama, chat: createChatStream({ ollama }), images: store, endpoint: srv.url });
  await ipc.status(); // loads capabilities
  const send = (args) => ipc.send(() => {})({ requestId: 'r1', conversationId: 'c1', modeId: 'everyday', ...args });

  const r = await send({ messages: [{ role: 'user', content: '', images: [hash] }] });
  assert.equal(r.ok, true, 'an image alone can be sent');
  await ipc.settled('r1');
  const body = srv.requests.find((x) => x.url === '/api/chat').body;
  assert.deepEqual(body.messages, [{ role: 'user', content: '', images: [png.toString('base64')] }]);

  const nv = await send({ requestId: 'r2', modeId: 'high-effort', messages: [{ role: 'user', content: 'what is it?', images: [hash] }] });
  assert.deepEqual([nv.ok, nv.code], [false, 'no-vision']);
  assert.match(nv.message, /can't read images\. Choose a mode that can, or remove the images\./);
  // Older image turns still go to a text-only model, as text.
  const older = await send({ requestId: 'r3', modeId: 'high-effort', messages: [{ role: 'user', content: 'look', images: [hash] }, { role: 'assistant', content: 'red' }, { role: 'user', content: 'thanks' }] });
  assert.equal(older.ok, true);
  await ipc.settled('r3');
  const sent = srv.requests.filter((x) => x.url === '/api/chat').at(-1).body.messages;
  assert.ok(sent.every((m) => !m.images), 'no images reach a model without vision');

  const missing = await send({ requestId: 'r4', messages: [{ role: 'user', content: 'x', images: ['f'.repeat(64)] }] });
  assert.deepEqual([missing.ok, missing.code], [false, 'image-missing']);
  const tooMany = await send({ requestId: 'r5', messages: [{ role: 'user', content: 'x', images: [hash, hash, hash, hash] }] });
  assert.deepEqual([tooMany.ok, tooMany.code], [false, 'bad-args']);
  const onAssistant = await send({ requestId: 'r6', messages: [{ role: 'assistant', content: 'x', images: [hash] }, { role: 'user', content: 'y' }] });
  assert.equal(onAssistant.ok, false);
});
