// Offline and missing-model states e2e (Day 10): the real app in a throwaway HOME.
//   1. Ollama unavailable (a closed port): the app opens, saved chats still open, sending is blocked with the draft
//      kept; when Ollama comes up on that port, Check again recovers and a message sends.
//   2. A preset's tag is missing: Install or Choose another mode; install shows progress and can be cancelled; a
//      failed install offers Try again; after a successful install nothing is sent or switched automatically.
//   3. A model removed behind the app's back: the reply fails with Install / Choose another mode / Retry.
//   LC_E2E_HEADLESS=1 node test/e2e/states.mjs     LC_E2E_SHOTS=<dir> saves screenshots
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createReport, tempHome, baseEnv, launch, cdp, waitFor, sleep, removeHome } from './harness.mjs';
import { startMockOllama, DEFAULT_REPLY } from './mock-ollama.mjs';

const HOME = tempHome();
const SHOTS = process.env.LC_E2E_SHOTS;
const { check, finish } = createReport();
const line = (o) => JSON.stringify(o) + '\n';

// A port nothing listens on yet (Ollama "stopped"); the mock starts on it later.
const PORT = await new Promise((r) => { const s = http.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const URL_ = `http://127.0.0.1:${PORT}`;
let mock = null;
const pullCtl = { mode: 'ok', closed: 0, requests: 0 };
async function pulls(body, res) {
  pullCtl.requests++;
  res.writeHead(200, { 'content-type': 'application/x-ndjson' });
  let gone = false;
  res.on('close', () => { if (!res.writableEnded) { gone = true; pullCtl.closed++; } });
  const write = async (o, gap) => { if (gone) return false; res.write(line(o)); await sleep(gap); return !gone; };
  if (!(await write({ status: 'pulling manifest' }, 150))) return;
  const total = 6_600_000_000;
  for (let i = 0; i <= 10; i++) {
    if (pullCtl.mode === 'fail' && i === 3) { res.end(line({ error: 'max retries exceeded: connection reset' })); return; }
    if (!(await write({ status: 'pulling 9d1a3b2c4e5f', digest: 'sha256:9d1a', total, completed: Math.round((total * i) / 10) }, pullCtl.mode === 'slow' ? 400 : 120))) return;
  }
  for (const status of ['verifying sha256 digest', 'writing manifest']) if (!(await write({ status }, 80))) return;
  mock.installed.push(body.model);
  res.end(line({ status: 'success' }));
}

async function session(fn) {
  const app = launch(baseEnv(HOME, URL_));
  try {
    const page = await cdp(await app.ws);
    const q = (expr) => page.evaluate(`return ${expr}`);
    await page.viewport(1100, 760);
    await waitFor(() => q("document.documentElement.dataset.ready === 'true'"), 20000);
    const h = {
      page, q,
      shot: async (name) => { if (SHOTS) { fs.mkdirSync(SHOTS, { recursive: true }); await page.screenshot(path.join(SHOTS, name)); } },
      typeSend: async (text) => { await page.evaluate("document.getElementById('input').focus(); return true"); if (text) await page.type(text); await page.key('Enter', { text: '\r' }); },
      notice: () => q("document.getElementById('notice').hidden ? null : document.getElementById('notice-text').textContent"),
      actions: () => q("[...document.querySelectorAll('#notice .action-btn')].filter((b) => !b.hidden).map((b) => b.textContent)"),
      modeLabel: () => q("document.getElementById('mode-label').textContent"),
      pickMode: (id) => page.evaluate(`document.getElementById('mode-btn').click(); document.querySelector('[data-mode=${id}]').click(); return true`)
    };
    await fn(h);
    check('no uncaught page errors', page.problems.length === 0, page.problems.slice(0, 2).join(' | '));
    page.close();
    await Promise.race([app.exited, sleep(10000)]);
  } finally {
    app.killTree();
  }
}

try {
  // A saved chat to open while Ollama is down: write one with the mock on another port first.
  {
    const seedMock = await startMockOllama();
    const app = launch(baseEnv(HOME, seedMock.url));
    const page = await cdp(await app.ws);
    const q = (expr) => page.evaluate(`return ${expr}`);
    await waitFor(() => q("document.documentElement.dataset.ready === 'true'"), 20000);
    await page.evaluate("document.getElementById('input').focus(); return true");
    await page.type('saved before going offline');
    await page.key('Enter', { text: '\r' });
    await waitFor(() => q("document.querySelector('.msg.assistant')?.dataset.status === 'done'"), 8000);
    await sleep(300);
    page.close();
    await Promise.race([app.exited, sleep(10000)]);
    await seedMock.close();
  }

  // ---- 1. Ollama unavailable (closed port)
  await session(async ({ page, q, shot, typeSend, notice, actions }) => {
    check('opens with Ollama unavailable: the pill and the notice say how to start it', (await q("document.getElementById('conn-text').textContent")) === "Ollama isn't running · Start it with: systemctl start ollama"
      && (await notice()) === "Ollama isn't running. Start it with: systemctl start ollama" && JSON.stringify(await actions()) === '["Check again"]');
    check('saved chats still open offline (history is local)', (await q("document.getElementById('chat-title').textContent")) === 'saved before going offline' && (await q("document.querySelector('.msg.assistant .body').textContent")) === DEFAULT_REPLY);
    await typeSend('are you there?');
    await sleep(400);
    check('sending offline is blocked; the draft stays; nothing is added', (await q("document.getElementById('input').value")) === 'are you there?' && (await q("document.querySelectorAll('.msg').length")) === 2);
    await page.evaluate("document.querySelector('.msg.assistant button.retry').click(); return true");
    await sleep(400);
    check('Retry offline is blocked too and keeps the reply', (await q("document.querySelectorAll('.msg').length")) === 2 && (await q("document.querySelector('.msg.assistant .body').textContent")) === DEFAULT_REPLY);
    await shot('states-offline.png');
    // Ollama comes up on that port
    mock = await startMockOllama({ port: PORT, installed: ['qwen3.5:2b', 'qwen3.5:4b'], pulls });
    await page.evaluate("document.getElementById('notice-action').click(); return true");
    check('Check again finds Ollama and clears the notice', await waitFor(() => q("document.getElementById('conn-text').textContent === 'Ollama running · 127.0.0.1'"), 5000) && (await notice()) === null);
    await typeSend('');
    check('the kept draft now sends', await waitFor(() => q("document.querySelectorAll('.msg.assistant')[1]?.dataset.status === 'done'"), 8000) && mock.chats.at(-1).messages.at(-1).content === 'are you there?');
  });

  // ---- 2. Missing tag: install or choose; never auto-swap
  await session(async ({ page, q, shot, typeSend, notice, actions, modeLabel, pickMode }) => {
    await page.evaluate("document.getElementById('new-chat').click(); return true");
    await pickMode('high-effort');
    check('the menu marks qwen3.5:9b as not installed', (await q("document.querySelector('[data-mode=high-effort] .chip.warn')?.textContent")) === 'not installed');
    const sent = mock.chats.length;
    await typeSend('a hard question');
    check('missing tag: the notice offers Install or Choose another mode', await waitFor(async () => (await notice()) === "High Effort needs qwen3.5:9b, which isn't installed. Install it, or choose another mode.", 3000)
      && JSON.stringify(await actions()) === '["Install qwen3.5:9b","Choose another mode"]');
    check('nothing is sent, the mode is not swapped, the draft stays', mock.chats.length === sent && (await modeLabel()) === 'High Effort' && (await q("document.getElementById('input').value")) === 'a hard question');
    await shot('states-missing.png');

    // Install, then cancel
    pullCtl.mode = 'slow';
    await page.evaluate("document.getElementById('notice-action').click(); return true");
    check('Install shows progress with Cancel, and no Dismiss', await waitFor(async () => /^Installing qwen3\.5:9b · [1-9]\d?% \(\d+\.\d of 6\.6 GB\)$/.test(await notice() || ''), 5000)
      && JSON.stringify(await actions()) === '["Cancel install"]' && (await q("document.getElementById('notice-close').hidden")) && (await q("!document.getElementById('notice-progress').hidden && document.getElementById('notice-progress').value > 0")), await notice());
    check('the mode menu shows the install', /^installing \d+%$/.test(await q("document.querySelector('[data-mode=high-effort] .mode-head .chip').textContent")));
    await shot('states-installing.png');
    await page.evaluate("document.getElementById('notice-action').click(); return true");
    check('Cancel stops the download (the mock sees the connection close)', await waitFor(async () => (await notice() || '').startsWith('Install of qwen3.5:9b cancelled.'), 5000) && pullCtl.closed === 1
      && JSON.stringify(await actions()) === '["Install qwen3.5:9b","Choose another mode"]');
    check('after Cancel: still High Effort, still not installed, draft kept', (await modeLabel()) === 'High Effort' && !mock.installed.includes('qwen3.5:9b') && (await q("document.getElementById('input').value")) === 'a hard question');

    // A failed install
    pullCtl.mode = 'fail';
    await page.evaluate("document.getElementById('notice-action').click(); return true");
    check('a failed install says why and offers Try again', await waitFor(async () => (await notice()) === 'qwen3.5:9b could not be installed: Ollama reported an error during the reply. (max retries exceeded: connection reset)', 5000)
      && JSON.stringify(await actions()) === '["Try again","Choose another mode"]', await notice());

    // Try again → success
    pullCtl.mode = 'ok';
    await page.evaluate("document.getElementById('notice-action').click(); return true");
    check('a successful install says so; the message waits for Enter', await waitFor(async () => (await notice()) === 'qwen3.5:9b is installed. Your message is still in the box: press Enter to send it.', 8000), await notice());
    check('nothing was sent or switched automatically', mock.chats.length === sent && (await modeLabel()) === 'High Effort' && (await q("document.querySelectorAll('.msg').length")) === 0);
    check('the menu no longer marks it', await waitFor(() => q("!document.querySelector('[data-mode=high-effort] .chip.warn')"), 3000));
    await shot('states-installed.png');
    await typeSend('');
    check('Enter now sends to qwen3.5:9b with thinking', await waitFor(() => q("document.querySelector('.msg.assistant')?.dataset.status === 'done'"), 10000) && mock.chats.at(-1).model === 'qwen3.5:9b' && mock.chats.at(-1).think === true);
    check('installs requested: 3 (cancelled, failed, done)', pullCtl.requests === 3);
  });

  // ---- 3. A model removed behind the app's back
  await session(async ({ page, q, typeSend, pickMode }) => {
    await page.evaluate("document.getElementById('new-chat').click(); return true");
    await pickMode('instant');
    mock.gone = ['qwen3.5:2b']; // still listed, but deleted by the time the request arrives
    await typeSend('quick one');
    const last = "document.querySelector('.msg.assistant:last-of-type')";
    check('the reply fails with "That model is not installed." and Ollama\'s words', await waitFor(() => q(`${last}?.dataset.status === 'error'`), 5000)
      && (await q(`${last}.querySelector('.error').textContent`)) === "That model is not installed. (model 'qwen3.5:2b' not found)");
    check('it offers Install, Choose another mode and Retry', (await q(`[...${last}.querySelectorAll('.reply-actions button')].map((b) => b.textContent).join(',')`)) === 'Install qwen3.5:2b,Choose another mode,Retry');
    check('the mode was not swapped', (await q("document.getElementById('mode-label').textContent")) === 'Instant');
  });
} catch (error) {
  check('e2e run completed', false, error.stack || error.message);
} finally {
  await mock?.close();
  if (!process.env.LC_E2E_KEEP) await removeHome(HOME);
  process.exit(finish());
}
