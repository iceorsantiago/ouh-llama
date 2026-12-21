// Live Day 13 exit check: Everyday (qwen3.5:4b) reads attached images in a visible window against the real Ollama.
// Two picked files outside the data folder: a 640×480 red circle, and a 2000×1500 blue circle that is scaled to
// 1024×768 before it is stored and sent. Throwaway HOME; never starts, stops or pulls anything.
//   node test/live/images-live.mjs [screenshot-dir]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { createReport, tempHome, baseEnv, launch, cdp, waitFor, removeHome } from '../e2e/harness.mjs';

const require = createRequire(import.meta.url);
const { circlePng } = require('../fixtures/png.cjs');
const HOME = tempHome();
const OUT = process.argv[2];
const { check, finish } = createReport();
const PICKS = fs.mkdtempSync(path.join(os.tmpdir(), 'local-chat-live-picks-'));
const red = path.join(PICKS, 'red.png');
const blue = path.join(PICKS, 'blue-big.png');
fs.writeFileSync(red, circlePng({ width: 640, height: 480, color: [220, 30, 30] }));
fs.writeFileSync(blue, circlePng({ width: 2000, height: 1500, color: [30, 60, 220] }));

let app;
try {
  for (const [file, colour, re] of [[red, 'red', /\bred\b/i], [blue, 'blue', /\bblue\b/i]]) {
    app = launch({ ...baseEnv(HOME, 'http://127.0.0.1:11434'), LC_E2E_PICK: file }, { headless: false });
    const page = await cdp(await app.ws);
    const q = (expr) => page.evaluate(`return ${expr}`);
    const last = `document.querySelector('.msg.assistant:last-of-type')`;
    check(`[${colour}] app is ready with the real Ollama`, await waitFor(() => q("document.documentElement.dataset.ready === 'true' && document.getElementById('conn-text').textContent === 'Ollama running · 127.0.0.1'")));
    await page.evaluate("document.getElementById('new-chat').click(); return true");
    await page.evaluate("document.getElementById('mode-btn').click(); document.querySelector('[data-mode=everyday]').click(); return true");
    await page.evaluate("document.getElementById('attach').click(); return true");
    check(`[${colour}] image attached`, await waitFor(() => q("document.querySelectorAll('#attachments .attachment img[src^=\"blob:\"]').length === 1"), 8000));
    await page.evaluate("document.getElementById('input').focus(); return true");
    await page.type('What colour is the circle in this image? Answer with one word.');
    const t0 = Date.now();
    await page.key('Enter', { text: '\r' });
    const done = await waitFor(() => q(`${last}?.dataset.status === 'done'`), 180000);
    const answer = await q(`${last}.querySelector('.body').textContent`);
    const meta = await q(`${last}.querySelector('.meta').textContent`);
    check(`[${colour}] Everyday reads the image: "${answer.trim()}" in ${((Date.now() - t0) / 1000).toFixed(1)} s`, done && re.test(answer), meta);
    if (OUT) { fs.mkdirSync(OUT, { recursive: true }); await page.screenshot(path.join(OUT, `everyday-image-${colour}.png`)); }
    check(`[${colour}] no uncaught page errors`, page.problems.length === 0, page.problems.slice(0, 2).join(' | '));
    page.close();
    await app.exited;
  }
  const imgs = fs.readdirSync(path.join(HOME, '.local/share/local-chat/images'));
  check('both images stored by hash in the data folder', imgs.length === 2 && imgs.every((f) => /^[a-f0-9]{64}\.png$/.test(f)), imgs.join(', '));
} catch (error) {
  check('live run completed', false, error.stack || error.message);
  app?.killTree();
} finally {
  fs.rmSync(PICKS, { recursive: true, force: true });
  await removeHome(HOME);
  process.exit(finish());
}
