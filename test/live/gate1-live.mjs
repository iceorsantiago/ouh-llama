// Live Gate 1 check (Day 5): in a visible window with a throwaway HOME,
//   1. the app opens while Ollama is unavailable (an endpoint nothing listens on: the real service is never
//      stopped, per the build contract) and says what to do;
//   2. against the real Ollama at 127.0.0.1:11434, each of the four presets streams and then stops, keeping the
//      partial reply, with the exact tag and think flag; one stopped reply is retried to completion.
// Never starts, stops or pulls anything.
//   node test/live/gate1-live.mjs [screenshot-dir]
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createReport, tempHome, baseEnv, launch, cdp, waitFor, sleep, removeHome } from '../e2e/harness.mjs';

const OUT = process.argv[2];
const { check, finish } = createReport();
const shoot = async (page, name) => { if (OUT) { fs.mkdirSync(OUT, { recursive: true }); await page.screenshot(path.join(OUT, name)); } };

async function run(ollamaUrl, body) {
  const HOME = tempHome();
  const app = launch(baseEnv(HOME, ollamaUrl), { headless: false });
  try {
    const page = await cdp(await app.ws);
    const q = (expr) => page.evaluate(`return ${expr}`);
    await body(page, q, app);
    check(`no uncaught page errors (${ollamaUrl})`, page.problems.length === 0, page.problems.slice(0, 2).join(' | '));
    page.close();
    await app.exited;
  } finally {
    app.killTree();
    await removeHome(HOME);
  }
}

try {
  // 1. Ollama unavailable
  await run('http://127.0.0.1:9', async (page, q) => {
    const t0 = Date.now();
    check('window opens and is ready with Ollama unavailable', await waitFor(() => q("document.documentElement.dataset.ready === 'true'"), 20000), `${Date.now() - t0} ms`);
    check('pill says how to start Ollama', (await q("document.getElementById('conn-text').textContent")) === "Ollama isn't running · Start it with: systemctl start ollama");
    check('notice offers Check again', (await q("!document.getElementById('notice').hidden && document.getElementById('notice-action').textContent")) === 'Check again');
    check('mode menu still lists the four presets', (await q("document.querySelectorAll('#mode-menu [role=option]').length")) === 4);
    await page.evaluate("document.getElementById('input').focus(); return true");
    await page.type('hello?');
    await page.key('Enter', { text: '\r' });
    await sleep(800);
    const draft = await q("document.getElementById('input').value"), msgs = await q("document.querySelectorAll('.msg').length");
    check('sending is blocked and the draft is kept', draft === 'hello?' && msgs === 0, `draft ${JSON.stringify(draft)}, ${msgs} messages, focus #${await q('document.activeElement.id')}`);
    await shoot(page, 'gate1-offline.png');
  });

  // 2. Real Ollama: each preset streams, then Stop
  await run('http://127.0.0.1:11434', async (page, q, app) => {
    // Native Wayland, not XWayland: Electron passes its chosen Ozone platform to its child processes, and niri
    // reports our app_id with DISPLAY also set in the environment.
    const env = `WAYLAND_DISPLAY=${process.env.WAYLAND_DISPLAY || ''} DISPLAY=${process.env.DISPLAY || ''}`;
    let ozone = '';
    try {
      const below = (pid) => { let k = []; try { k = execFileSync('pgrep', ['-P', String(pid)], { encoding: 'utf8' }).trim().split('\n').filter(Boolean); } catch {} return k.flatMap((c) => [c, ...below(c)]); };
      const kids = below(app.child.pid);
      ozone = [...new Set(kids.map((k) => { try { return (fs.readFileSync(`/proc/${k}/cmdline`, 'utf8').split(/[\0 ]/).find((a) => a.startsWith('--ozone-platform=')) || ''); } catch { return ''; } }).filter(Boolean))].join(',');
    } catch {}
    let win = null;
    await waitFor(() => { try { win = JSON.parse(execFileSync('niri', ['msg', '--json', 'windows'], { encoding: 'utf8' })).find((w) => w.pid === app.child.pid) || null; } catch {} return !!win; }, 10000);
    check('native Wayland window (not XWayland) with app_id local-chat', !!process.env.DISPLAY && ozone === '--ozone-platform=wayland' && win?.app_id === 'local-chat', `${env} · children ${ozone || 'none'} · niri app_id ${win?.app_id}`);
    check('app ready against the real Ollama', await waitFor(() => q("document.getElementById('conn-text').textContent === 'Ollama running · 127.0.0.1'"), 20000));
    const last = "document.querySelector('.msg.assistant:last-of-type')";
    const presets = [['instant', 'qwen3.5:2b', false], ['everyday', 'qwen3.5:4b', false], ['everyday-think', 'qwen3.5:4b', true], ['high-effort', 'qwen3.5:9b', true]];
    for (const [id, tag, think] of presets) {
      await page.evaluate("document.getElementById('new-chat').click(); return true");
      await page.evaluate(`document.getElementById('mode-btn').click(); document.querySelector('[data-mode=${id}]').click(); return true`);
      const label = await q("document.getElementById('mode-label').textContent");
      check(`${label}: toolbar shows ${tag}`, (await q("document.getElementById('mode-tag').textContent")) === tag);
      await page.evaluate("document.getElementById('input').focus(); return true");
      // A bounded question: an open-ended story can make the thinking presets spend all of num_ctx thinking.
      await page.type('In about 150 words, explain why the sky is blue.');
      await page.key('Enter', { text: '\r' });
      const t0 = Date.now();
      // Streaming = visible text growing: the answer, or for a thinking preset its (collapsed) thinking. High Effort
      // runs partly on the CPU (~3 tok/s) and can think for minutes before answering, so a thinking preset is
      // stopped once 60 answer characters or 1500 thinking characters have arrived.
      const seen = () => q(`(${last}?.querySelector('.body').textContent.length || 0) + ',' + (${last}?.querySelector('.think-body').textContent.length || 0)`).then((v) => v.split(',').map(Number));
      const samples = [];
      const streamed = await waitFor(async () => {
        const [c, th] = await seen();
        samples.push(c + th);
        return c >= 60 || (think && th >= 1500);
      }, 300000);
      const [content, thinking] = await seen();
      const steps = samples.filter((n, i) => i && n > samples[i - 1]).length;
      // ≥2 visible growth steps while the reply is not finished yet (qwen3.5:2b can reach 60 chars between two 100 ms samples)
      check(`${label}: reply streams`, streamed && steps >= 2 && !(await q(`${last}.dataset.status === 'done'`)), `${steps} growth steps in ${((Date.now() - t0) / 1000).toFixed(1)} s · answer ${content} chars · thinking ${thinking} chars`);
      check(`${label}: thinking ${think ? 'streamed and collapsed' : 'absent'}`, think ? thinking > 0 && (await q(`${last}.querySelector('details.thinking').open === false`)) : thinking === 0);
      if (id === 'everyday-think') await shoot(page, 'gate1-think-streaming.png');
      await page.evaluate("document.getElementById('send').click(); return true");
      const stopped = await waitFor(() => q(`${last}.dataset.status === 'stopped'`), 10000);
      const kept = await seen();
      await sleep(1500);
      const after = await seen();
      const meta = await q(`${last}.querySelector('.meta').textContent`);
      check(`${label}: Stop ends the turn and keeps the partial text`, stopped && kept[0] + kept[1] >= Math.min(content + thinking, 60) && after.join() === kept.join() && meta.startsWith(`${tag} · ${label}`) && meta.endsWith('Stopped'), `kept answer ${kept[0]} · thinking ${kept[1]} chars · ${meta}`);
      check(`${label}: Send is back and Retry is offered`, (await q("document.getElementById('send').getAttribute('aria-label')")) === 'Send' && (await q(`!!${last}.querySelector('button.retry')`)));
      if (id === 'high-effort') await shoot(page, 'gate1-stopped.png');
    }

    // Retry the last stopped reply (High Effort) in Instant mode and let it finish.
    await page.evaluate("document.getElementById('mode-btn').click(); document.querySelector('[data-mode=instant]').click(); return true");
    await page.evaluate(`${last}.querySelector('button.retry').click(); return true`);
    const done = await waitFor(() => q(`${last}.dataset.status === 'done'`), 240000);
    const meta = await q(`${last}.querySelector('.meta').textContent`);
    check('Retry replaces the stopped reply with a finished one, one user turn', done && (await q("document.querySelectorAll('.msg.user').length")) === 1 && (await q("document.querySelectorAll('.msg.assistant').length")) === 1 && /^qwen3\.5:2b · Instant · \d+ tok\/s$/.test(meta), meta);
    await shoot(page, 'gate1-retry-done.png');

    // Everyday · Think answers a short question end to end (answer text, not only thinking).
    await page.evaluate("document.getElementById('new-chat').click(); document.getElementById('mode-btn').click(); document.querySelector('[data-mode=everyday-think]').click(); document.getElementById('input').focus(); return true");
    await page.type('What is 12 plus 30? Reply with the number only.');
    await page.key('Enter', { text: '\r' });
    const t2 = Date.now();
    const thinkDone = await waitFor(() => q(`${last}.dataset.status === 'done'`), 300000);
    const thinkAnswer = await q(`${last}.querySelector('.body').textContent`);
    const thinkMeta = await q(`${last}.querySelector('.meta').textContent`);
    check('Everyday · Think (qwen3.5:4b, thinking) answers a short question end to end', thinkDone && /\b42\b/.test(thinkAnswer) && thinkMeta.startsWith('qwen3.5:4b · Everyday · Think · ') && /s thinking/.test(thinkMeta), `${((Date.now() - t2) / 1000).toFixed(0)} s · answer ${JSON.stringify(thinkAnswer.trim().slice(0, 40))} · ${thinkMeta}`);

    // High Effort answers a short question end to end.
    await page.evaluate("document.getElementById('new-chat').click(); document.getElementById('mode-btn').click(); document.querySelector('[data-mode=high-effort]').click(); document.getElementById('input').focus(); return true");
    await page.type('What is 17 times 3? Reply with the number only.');
    await page.key('Enter', { text: '\r' });
    const t1 = Date.now();
    const answered = await waitFor(() => q(`${last}.dataset.status === 'done'`), 600000);
    const answer = await q(`${last}.querySelector('.body').textContent`);
    const heMeta = await q(`${last}.querySelector('.meta').textContent`);
    check('High Effort (qwen3.5:9b, thinking) answers a short question end to end', answered && /\b51\b/.test(answer) && heMeta.startsWith('qwen3.5:9b · High Effort · '), `${((Date.now() - t1) / 1000).toFixed(0)} s · answer ${JSON.stringify(answer.trim().slice(0, 40))} · ${heMeta}`);
    await shoot(page, 'gate1-high-effort-done.png');
  });
} catch (error) {
  check('live run completed', false, error.stack || error.message);
}
process.exit(finish());
