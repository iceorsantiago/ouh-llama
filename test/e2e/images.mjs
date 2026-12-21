// Images e2e (Day 13): attach from the file picker (paths outside the data folder, as the person would pick them),
// paste and drop; previews with Remove; PNG/JPEG/WebP only; size and count caps; large images scaled to
// 1024×768 before storing; stored once by hash; sent to Ollama as base64; a text-only model gives an actionable
// message; attachments survive a restart as part of the draft and in sent messages.
//   LC_E2E_HEADLESS=1 node test/e2e/images.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { createReport, tempHome, baseEnv, launch, cdp, waitFor, sleep, removeHome, ROOT } from './harness.mjs';
import { startMockOllama, IMAGE_REPLY } from './mock-ollama.mjs';

const require = createRequire(import.meta.url);
const { circlePng } = require('../fixtures/png.cjs');
const { imageSize, sniffType } = require('../../src/main/images.cjs');
const HOME = tempHome();
const SHOTS = process.env.LC_E2E_SHOTS;
const { check, finish } = createReport();
// Instant's model is text-only in this mock.
const mock = await startMockOllama({ caps: { 'qwen3.5:2b': ['completion'] } });

// Files the person picks live outside the app's data folder.
const PICKS = fs.mkdtempSync(path.join(os.tmpdir(), 'local-chat-e2e-picks-'));
const red = path.join(PICKS, 'red circle.png');
fs.writeFileSync(red, circlePng({ width: 320, height: 240 }));
const bigWebp = path.join(PICKS, 'green.webp');
fs.copyFileSync(path.join(ROOT, 'test/fixtures/green-1600x1200.webp'), bigWebp);
const jpg = path.join(PICKS, 'blue.jpg');
fs.copyFileSync(path.join(ROOT, 'test/fixtures/blue-640x480.jpg'), jpg);
const notImage = path.join(PICKS, 'notes.png');
fs.writeFileSync(notImage, 'plain text pretending to be a PNG');
const huge = path.join(PICKS, 'huge.png');
fs.writeFileSync(huge, Buffer.concat([circlePng(), Buffer.alloc(10 * 1024 * 1024)]));
const locked = path.join(PICKS, 'locked.png');
fs.writeFileSync(locked, circlePng());
fs.chmodSync(locked, 0o000);
const imagesDir = path.join(HOME, '.local/share/local-chat/images');

let app;
const start = async (pick) => {
  app = launch({ ...baseEnv(HOME, mock.url), LC_E2E_PICK: pick.join(path.delimiter) });
  const page = await cdp(await app.ws);
  await page.viewport(1100, 760);
  return page;
};
try {
  // ---- Session 1: picker with good and bad files
  let page = await start([red, bigWebp, notImage, huge, locked, path.join(PICKS, 'gone.png')]);
  let q = (expr) => page.evaluate(`return ${expr}`);
  const shot = async (name) => { if (SHOTS) { fs.mkdirSync(SHOTS, { recursive: true }); await page.screenshot(path.join(SHOTS, name)); } };
  check('app is ready', await waitFor(() => q("document.documentElement.dataset.ready === 'true'")));
  check('composer has a labelled Attach images button', (await q("document.getElementById('attach').getAttribute('aria-label')")) === 'Attach images');
  await page.evaluate("document.getElementById('attach').click(); return true");
  check('two good images attach with previews', await waitFor(() => q("document.querySelectorAll('#attachments .attachment img[src^=\"blob:\"]').length === 2"), 8000));
  const notice = await q("document.getElementById('notice-text').textContent");
  check('each refused file gets an actionable reason', ["notes.png isn't a PNG, JPEG or WebP image.", 'huge.png is larger than 10 MB.', "isn't allowed to read locked.png (permission denied). Check the file's permissions", 'gone.png is no longer there.'].every((t) => notice.includes(t)), notice);
  const stored = fs.readdirSync(imagesDir).sort();
  check('stored once each as images/<sha256>.<ext>, 0600', stored.length === 2 && stored.every((f) => /^[a-f0-9]{64}\.png$/.test(f) && (fs.statSync(path.join(imagesDir, f)).mode & 0o777) === 0o600), stored.join(','));
  const sizes = stored.map((f) => { const b = fs.readFileSync(path.join(imagesDir, f)); return { hashOk: crypto.createHash('sha256').update(b).digest('hex') === f.slice(0, 64), ...imageSize(b, sniffType(b)) }; });
  check('the 1600×1200 WebP was scaled to 1024×768 (PNG), the 320×240 PNG kept as is', sizes.every((s) => s.hashOk) && JSON.stringify(sizes.map((s) => `${s.width}x${s.height}`).sort()) === JSON.stringify(['1024x768', '320x240']), JSON.stringify(sizes));
  check('the original picked files are unchanged', fs.readFileSync(red).equals(circlePng({ width: 320, height: 240 })));
  check('preview titles say when an image was scaled down', await q("[...document.querySelectorAll('#attachments .attachment')].some((li) => /green\\.webp · 1024×768 \\(scaled down for the model\\)/.test(li.title))"));
  check('remove buttons are labelled and 44 px', await q("[...document.querySelectorAll('.attachment-remove')].every((b) => /^Remove image \\d/.test(b.getAttribute('aria-label')) && b.getBoundingClientRect().width >= 44)"));
  await shot('attached.png');

  // Remove one, then the count cap: add the JPEG twice more (third fits, fourth refused).
  await page.evaluate("document.querySelectorAll('.attachment-remove')[1].click(); return true");
  check('Remove takes the image off the draft', await waitFor(() => q("document.querySelectorAll('#attachments .attachment').length === 1"), 2000));
  // Paste: a real ClipboardEvent with an image File.
  const pasteImage = (b64, type, name) => page.evaluate(`const bin = atob('${b64}'); const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
    const dt = new DataTransfer(); dt.items.add(new File([u], '${name}', { type: '${type}' }));
    document.getElementById('input').dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })); return true`);
  await pasteImage(fs.readFileSync(jpg).toString('base64'), 'image/jpeg', 'image.jpg');
  check('paste attaches an image', await waitFor(() => q("document.querySelectorAll('#attachments .attachment').length === 2"), 4000), await q("document.getElementById('notice').hidden ? '' : document.getElementById('notice-text').textContent"));
  await pasteImage(Buffer.from('GIF89a\x01\x00\x01\x00\x80\x00\x00\x00\x00\x00\xff\xff\xff,\x00\x00\x00\x00\x01\x00\x01\x00\x00\x02\x02D\x01\x00;', 'latin1').toString('base64'), 'image/gif', 'anim.gif');
  check('a pasted GIF is refused with the reason', await waitFor(() => q("document.getElementById('notice-text').textContent.includes(\"anim.gif isn't a PNG, JPEG or WebP image.\")"), 3000));
  // Drop: a DragEvent with a File.
  await page.evaluate(`const dt = new DataTransfer(); dt.items.add(new File([new Uint8Array([${[...circlePng({ width: 40, height: 40, color: [0, 120, 0] })].join(',')}])], 'dropped.png', { type: 'image/png' }));
    document.getElementById('composer').dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true })); return true`);
  check('drop attaches an image (3 of 3)', await waitFor(() => q("document.querySelectorAll('#attachments .attachment').length === 3"), 4000));
  check('Attach is disabled at 3 images', await q("document.getElementById('attach').disabled"));
  await pasteImage(fs.readFileSync(red).toString('base64'), 'image/png', 'fourth.png');
  check('a fourth image is refused: up to 3 per message', await waitFor(() => q("document.getElementById('notice-text').textContent.includes('Up to 3 images per message. Remove one to add another.')"), 3000) && (await q("document.querySelectorAll('#attachments .attachment').length")) === 3);

  // ---- Text-only model: actionable message, nothing sent, draft kept.
  await page.evaluate("document.getElementById('mode-btn').click(); document.querySelector('[data-mode=instant]').click(); return true");
  await page.evaluate("document.getElementById('input').focus(); return true");
  await page.type('What is in these pictures?');
  await page.key('Enter', { text: '\r' });
  check('a text-only model gives an actionable message', await waitFor(() => q("document.getElementById('notice-text').textContent === \"Instant (qwen3.5:2b) can't read images. Choose a mode that can, or remove the images to send only the text.\""), 3000));
  check('…with Choose another mode and Remove images', (await q("[document.getElementById('notice-action').textContent, document.getElementById('notice-action-2').textContent].join('|')")) === 'Choose another mode|Remove images');
  check('…and nothing was sent; text and images stay in the draft', mock.chats.length === 0 && (await q("document.getElementById('input').value")) === 'What is in these pictures?' && (await q("document.querySelectorAll('#attachments .attachment').length")) === 3);
  await shot('no-vision.png');
  await page.evaluate("document.getElementById('notice-action').click(); return true");
  await waitFor(() => q("!document.getElementById('mode-menu').hidden"), 2000);
  await page.evaluate("document.querySelector('[data-mode=everyday]').click(); return true");
  check('choosing Everyday clears the message', await q("document.getElementById('notice').hidden && document.getElementById('mode-label').textContent === 'Everyday'"));

  // ---- Everyday reads the images.
  await page.evaluate("document.getElementById('input').focus(); return true");
  await page.key('Enter', { text: '\r' });
  check('the reply comes back', await waitFor(() => q(`document.querySelector('.msg.assistant:last-of-type .body')?.textContent === ${JSON.stringify(IMAGE_REPLY)} && document.getElementById('send').getAttribute('aria-label') === 'Send'`), 8000));
  const req = mock.chats.at(-1);
  const sentImgs = req.messages.at(-1).images || [];
  const storedNow = Object.fromEntries(fs.readdirSync(imagesDir).map((f) => [f.slice(0, 64), fs.readFileSync(path.join(imagesDir, f))]));
  check('Ollama got the 3 images as base64 of the stored bytes, with the text', req.model === 'qwen3.5:4b' && sentImgs.length === 3 && sentImgs.every((b) => Object.values(storedNow).some((buf) => buf.toString('base64') === b)) && req.messages.at(-1).content === 'What is in these pictures?');
  check('the sent message shows its images in the transcript', await q("document.querySelectorAll('.msg.user .user-images img[src^=\"blob:\"]').length === 3"));
  check('the composer is cleared of attachments after sending', await q("document.getElementById('attachments').hidden"));
  await shot('sent-with-images.png');
  // A follow-up keeps the earlier images in the history.
  await page.type('and now?');
  await page.key('Enter', { text: '\r' });
  await waitFor(() => q("document.getElementById('send').getAttribute('aria-label') === 'Send' && document.querySelectorAll('.msg.assistant').length === 2"), 8000);
  check('a follow-up resends the earlier turn with its images', mock.chats.at(-1).messages[0].images?.length === 3 && !mock.chats.at(-1).messages.at(-1).images);

  // Leave a draft with an image for the restart.
  await page.evaluate("document.getElementById('attach').click(); return true");
  await waitFor(() => q("document.querySelectorAll('#attachments .attachment').length >= 1"), 6000);
  await sleep(800);
  check('no uncaught page errors (session 1)', page.problems.length === 0, page.problems.slice(0, 2).join(' | '));
  page.close();
  await app.exited;

  // ---- Session 2: restart restores sent images and the draft's attachment.
  page = await start([jpg]);
  q = (expr) => page.evaluate(`return ${expr}`);
  check('after a restart the sent images show again', await waitFor(() => q("document.querySelectorAll('.msg.user .user-images img[src^=\"blob:\"]').length === 3"), 8000));
  check('…and the draft keeps its attachments', await waitFor(() => q("document.querySelectorAll('#attachments .attachment img[src^=\"blob:\"]').length >= 1"), 4000));
  check('a sent image is stored once even when sent twice', fs.readdirSync(imagesDir).length <= 5);
  check('no uncaught page errors (session 2)', page.problems.length === 0, page.problems.slice(0, 2).join(' | '));
  page.close();
  await app.exited;
  const logText = fs.readFileSync(path.join(HOME, '.local/state/local-chat/logs/main.log'), 'utf8');
  check('the log has image counts and codes but no file names or paths', /"msg":"images picked"/.test(logText) && !/red circle|green\.webp|notes\.png|local-chat-e2e-picks/.test(logText));
} catch (error) {
  check('e2e run completed', false, error.stack || error.message);
  app?.killTree();
} finally {
  await mock.close();
  fs.chmodSync(locked, 0o600);
  fs.rmSync(PICKS, { recursive: true, force: true });
  if (!process.env.LC_E2E_KEEP) await removeHome(HOME);
  process.exit(finish());
}
