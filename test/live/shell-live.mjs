// Live Day 4 exit check: a real Everyday reply streams into a visible window. Uses the real Ollama at
// 127.0.0.1:11434 (probe + one short chat; never starts, stops or pulls anything) and a throwaway HOME.
//   node test/live/shell-live.mjs [screenshot-dir]
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createReport, tempHome, baseEnv, launch, cdp, waitFor, sleep, removeHome } from '../e2e/harness.mjs';

const HOME = tempHome();
const OUT = process.argv[2];
const { check, finish } = createReport();
let app;
try {
  app = launch(baseEnv(HOME, 'http://127.0.0.1:11434'), { headless: false });
  const page = await cdp(await app.ws);
  const q = (expr) => page.evaluate(`return ${expr}`);
  const last = `document.querySelector('.msg.assistant:last-of-type')`;
  check('app is ready', await waitFor(() => q("document.documentElement.dataset.ready === 'true'")));
  check('pill: Ollama running', await waitFor(() => q("document.getElementById('conn-text').textContent === 'Ollama running · 127.0.0.1'")), await q("document.getElementById('conn-text').textContent"));
  const chips = await q("JSON.stringify([...document.querySelectorAll('#mode-menu [role=option]')].map((li) => li.querySelector('.mode-name').textContent + ' ' + li.querySelector('.mode-tag').textContent + ' [' + [...li.querySelectorAll('.chip')].map((c) => c.textContent).join(', ') + ']'))");
  check('mode menu built from the real /api/show', /Everyday qwen3\.5:4b \[text, images, thinking\]/.test(chips), chips);

  // The window maps a moment after the page is ready: poll niri for up to 10 s.
  let ours, seen = [];
  await waitFor(() => {
    seen = JSON.parse(execFileSync('niri', ['msg', '--json', 'windows'], { encoding: 'utf8' }));
    ours = seen.find((w) => w.title === 'Ouh Llama' && w.pid === app.child.pid) || seen.find((w) => w.app_id === 'local-chat');
    return !!ours;
  }, 10000);
  check('niri sees app_id local-chat (matches desktopName local-chat.desktop)', ours?.app_id === 'local-chat' && ours?.title === 'Ouh Llama', ours ? `app_id ${ours.app_id}, title ${ours.title}` : `not found among ${seen.map((w) => w.app_id).join(', ')}`);

  check('default mode is Everyday · qwen3.5:4b', (await q("document.getElementById('mode-label').textContent + ' ' + document.getElementById('mode-tag').textContent")) === 'Everyday qwen3.5:4b');
  await page.evaluate("document.getElementById('input').focus(); return true");
  await page.type('In two short sentences, what is a lighthouse for?');
  await page.key('Enter', { text: '\r' });
  const t0 = Date.now();
  const samples = [];
  let shotTaken = false;
  await waitFor(async () => {
    const n = await q(`${last}?.querySelector('.body').textContent.length || 0`);
    samples.push(n);
    if (OUT && !shotTaken && n > 30) { shotTaken = true; fs.mkdirSync(OUT, { recursive: true }); await page.screenshot(path.join(OUT, 'live-everyday-streaming.png')); }
    return q("document.getElementById('send').getAttribute('aria-label') === 'Send'");
  }, 120000);
  const steps = samples.filter((n, i) => i && n > samples[i - 1]).length;
  const reply = await q(`${last}.querySelector('.body').textContent`);
  const meta = await q(`${last}.querySelector('.meta').textContent`);
  check('a real Everyday reply streamed into the window', steps >= 3 && reply.length > 20, `${steps} growth steps, ${reply.length} chars, ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  check('meta line from real metrics', /^qwen3\.5:4b · Everyday · \d+ tok\/s$/.test(meta), meta);
  check('no error shown', await q(`${last}.querySelector('.error').hidden`));
  console.log(`reply: ${reply.replace(/\s+/g, ' ').slice(0, 200)}`);
  if (OUT) await page.screenshot(path.join(OUT, 'live-everyday-done.png'));
  check('no uncaught page errors', page.problems.length === 0, page.problems.slice(0, 2).join(' | '));
  await sleep(300);
  page.close();
  await app.exited;
} catch (error) {
  check('live run completed', false, error.stack || error.message);
  app?.killTree();
} finally {
  await removeHome(HOME);
  process.exit(finish());
}
