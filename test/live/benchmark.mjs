// Live QA benchmark (Day 18). Drives the app (the installed build by default) in a visible window against the real
// Ollama and measures, per task, a cold run (model unloaded first) and a warm run:
//   time to first answer token (and first thinking token), total time, output tokens and tokens/s (Ollama's own
//   eval counts, from the saved chat), the CPU/GPU split from /api/ps, and the answer's correctness.
// Then the app's idle memory (all its processes) and a scan of its log for any prompt or reply text.
// "Cold" unloads the model with POST /api/generate {keep_alive: 0}: that changes which model sits in memory, never
// the Ollama service itself (it is not started, stopped or restarted).
//   node test/live/benchmark.mjs [--app <absolute path>] [--out <dir>]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { createReport, tempHome, baseEnv, cdp, waitFor, sleep, removeHome } from '../e2e/harness.mjs';
import { spawn } from 'node:child_process';

const require = createRequire(import.meta.url);
const { circlePng } = require('../fixtures/png.cjs');
const argv = process.argv.slice(2);
const opt = (n, d) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : d; };
const APP = opt('--app', path.join(os.homedir(), '.local/lib/local-chat/local-chat'));
const OUT = opt('--out', null);
const OLLAMA = 'http://127.0.0.1:11434';
const HOME = tempHome();
const { check, finish } = createReport();
const PICKS = fs.mkdtempSync(path.join(os.tmpdir(), 'local-chat-bench-'));
const IMAGE = path.join(PICKS, 'circle.png');
fs.writeFileSync(IMAGE, circlePng({ width: 640, height: 480, color: [220, 30, 30] }));

const TASKS = [
  { id: 'instant-en-es', mode: 'instant', prompt: 'Translate into Spanish: The library opens at nine in the morning.', expect: /biblioteca/i },
  { id: 'instant-es-en', mode: 'instant', prompt: 'Traduce al inglés: El tren sale a las ocho de la noche.', expect: /train/i },
  { id: 'everyday-image', mode: 'everyday', prompt: 'What colour is the circle in this image? Answer with one word.', image: true, expect: /\bred\b/i },
  { id: 'think-4b', mode: 'everyday-think', prompt: 'What is 17 × 3? Answer with the number only.', expect: /\b51\b/ },
  { id: 'think-9b', mode: 'high-effort', prompt: 'What is 17 × 3? Answer with the number only.', expect: /\b51\b/ }
];
const MODEL = { instant: 'qwen3.5:2b', everyday: 'qwen3.5:4b', 'everyday-think': 'qwen3.5:4b', 'high-effort': 'qwen3.5:9b' };

const api = async (route, body) => {
  const r = await fetch(`${OLLAMA}${route}`, body ? { method: 'POST', body: JSON.stringify(body) } : {});
  return r.json();
};
const unloadAll = async () => {
  const ps = await api('/api/ps');
  for (const m of ps.models || []) await api('/api/generate', { model: m.name, keep_alive: 0 });
  await waitFor(async () => ((await api('/api/ps')).models || []).length === 0, 30000);
};
const placement = async (model) => {
  const m = ((await api('/api/ps')).models || []).find((x) => x.name === model);
  if (!m) return null;
  const gpu = m.size ? m.size_vram / m.size : 0;
  return { gpuPct: Math.round(gpu * 100), cpuPct: Math.round((1 - gpu) * 100), sizeGB: +(m.size / 1e9).toFixed(1) };
};

let child, killTree;
const results = [];
try {
  const env = { ...baseEnv(HOME, OLLAMA), LC_E2E_PICK: IMAGE };
  child = spawn(APP, ['--remote-debugging-port=0'], { env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  killTree = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} };
  let stderr = '';
  const ws = await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('no DevTools url')), 30000);
    child.stderr.on('data', (d) => { stderr += d; const m = stderr.match(/DevTools listening on (ws:\/\/\S+)/); if (m) { clearTimeout(t); resolve(m[1]); } });
  });
  const page = await cdp(ws);
  const q = (expr) => page.evaluate(`return ${expr}`);
  check('installed app is ready with the real Ollama', await waitFor(() => q("document.documentElement.dataset.ready === 'true' && document.getElementById('conn-text').textContent === 'Ollama running · 127.0.0.1'")), APP);
  const version = (await api('/api/version')).version;

  for (const task of TASKS) {
    for (const temp of ['cold', 'warm']) {
      if (temp === 'cold') await unloadAll();
      await page.evaluate(`document.getElementById('new-chat').click(); document.getElementById('mode-btn').click(); document.querySelector('[data-mode=${task.mode}]').click(); return true`);
      if (task.image) {
        await page.evaluate("document.getElementById('attach').click(); return true");
        await waitFor(() => q("document.querySelectorAll('#attachments .attachment').length === 1"), 8000);
      }
      await page.evaluate("document.getElementById('input').focus(); return true");
      await page.type(task.prompt);
      const t0 = Date.now();
      await page.key('Enter', { text: '\r' });
      let firstThink = null, firstAnswer = null;
      const last = "document.querySelector('.msg.assistant:last-of-type')";
      const done = await waitFor(async () => {
        const s = await q(`[${last}?.dataset.status || '', (${last}?.querySelector('.think-body')?.textContent.length || 0), (${last}?.querySelector('.body')?.textContent.length || 0)]`);
        if (firstThink == null && s[1] > 0) firstThink = Date.now() - t0;
        if (firstAnswer == null && s[2] > 0) firstAnswer = Date.now() - t0;
        return ['done', 'stopped', 'error'].includes(s[0]);
      }, 600000);
      const total = Date.now() - t0;
      const where = await placement(MODEL[task.mode]);
      const status = await q(`${last}.dataset.status`);
      const answer = (await q(`${last}.querySelector('.body').textContent`)).trim();
      await sleep(600); // the finished reply is saved
      const convDir = path.join(HOME, '.local/share/local-chat/conversations');
      const rec = fs.readdirSync(convDir).map((f) => JSON.parse(fs.readFileSync(path.join(convDir, f), 'utf8'))).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
      const t = rec.messages.at(-1).timings || {};
      const row = { task: task.id, mode: task.mode, model: MODEL[task.mode], run: temp, status, correct: task.expect.test(answer), answer: answer.slice(0, 80),
        firstThinkMs: firstThink, firstAnswerMs: firstAnswer, totalMs: total, loadMs: t.loadMs, thinkMs: t.thinkMs, promptTokens: t.promptTokens, outputTokens: t.outputTokens, tokensPerSecond: t.tokensPerSecond, ...where };
      results.push(row);
      check(`${task.id} · ${temp}: "${row.answer.slice(0, 40)}" first answer ${(firstAnswer / 1000).toFixed(1)} s, total ${(total / 1000).toFixed(1)} s, ${t.tokensPerSecond ?? '?'} tok/s, GPU ${where?.gpuPct ?? '?'} %`, done && status === 'done' && row.correct, JSON.stringify(row));
    }
  }

  // Idle memory: all of the app's processes (its own process group), after 20 s idle with no chat streaming.
  await unloadAll();
  await page.evaluate("document.getElementById('new-chat').click(); return true");
  await sleep(20000);
  const pids = execFileSync('ps', ['-o', 'pid=', '-g', String(child.pid)], { encoding: 'utf8' }).split('\n').map(Number).filter(Boolean);
  const kb = (pid, field) => { try { return Number(new RegExp(`^${field}:\\s+(\\d+)`, 'm').exec(fs.readFileSync(`/proc/${pid}/${field === 'Pss' ? 'smaps_rollup' : 'status'}`, 'utf8'))?.[1] || 0); } catch { return 0; } };
  const ticks = () => pids.reduce((n, pid) => { try { const f = fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1].split(' '); return n + Number(f[11]) + Number(f[12]); } catch { return n; } }, 0);
  const c0 = ticks(); await sleep(10000); const c1 = ticks();
  const hz = Number(execFileSync('getconf', ['CLK_TCK'], { encoding: 'utf8' }));
  const idle = { processes: pids.length, pssMB: Math.round(pids.reduce((n, p) => n + kb(p, 'Pss'), 0) / 1024), rssMB: Math.round(pids.reduce((n, p) => n + kb(p, 'VmRSS'), 0) / 1024), cpuPct10s: +(((c1 - c0) / hz / 10) * 100).toFixed(2) };
  check(`idle: ${idle.pssMB} MB PSS (${idle.rssMB} MB RSS) across ${idle.processes} processes; CPU ${idle.cpuPct10s} % over 10 s`, idle.pssMB > 0 && idle.cpuPct10s < 5, JSON.stringify(idle));
  results.push({ task: 'idle', ...idle });
  page.close();
  await new Promise((r) => { child.on('exit', r); setTimeout(r, 5000); });

  const log = fs.readFileSync(path.join(HOME, '.local/state/local-chat/logs/main.log'), 'utf8');
  const leaks = TASKS.flatMap((t) => [t.prompt, t.prompt.slice(0, 20)]).concat(results.filter((r) => r.answer).map((r) => r.answer)).filter((s) => s && s.length > 3 && log.includes(s));
  check('the log contains no prompt or reply text', leaks.length === 0, leaks.join(' | '));
  const errorClasses = [...new Set([...log.matchAll(/"code":"([a-z-]+)"/g)].map((m) => m[1]))];
  results.push({ task: 'log', lines: log.split('\n').length - 1, errorCodes: errorClasses, ollama: version });

  if (OUT) {
    fs.mkdirSync(OUT, { recursive: true });
    fs.writeFileSync(path.join(OUT, 'benchmark.json'), JSON.stringify({ at: new Date().toISOString(), app: APP, ollama: version, results }, null, 2));
    fs.writeFileSync(path.join(OUT, 'main.log'), log);
  }
  console.log(JSON.stringify(results, null, 1));
} catch (error) {
  check('benchmark completed', false, error.stack || error.message);
} finally {
  killTree?.();
  fs.rmSync(PICKS, { recursive: true, force: true });
  await removeHome(HOME);
  process.exit(finish());
}
