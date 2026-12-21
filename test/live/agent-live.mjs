// Live Agent-mode check: a visible window, a throwaway HOME and project folder, the real Ollama at 127.0.0.1:11434
// with Everyday (qwen3.5:4b). The model is asked to set up a Python environment, write a script and run it; every
// approval card is answered "Allow once", as a person would. Checks the files on disk, not only the reply.
// Never starts, stops or pulls models.
//   node test/live/agent-live.mjs [screenshot-dir]
import fs from 'node:fs';
import path from 'node:path';
import { createReport, tempHome, baseEnv, launch, cdp, waitFor, sleep, removeHome } from '../e2e/harness.mjs';

const OUT = process.argv[2];
const HOME = tempHome();
const PROJECT = path.join(HOME, 'projects', 'hola');
fs.mkdirSync(PROJECT, { recursive: true });
const { check, finish } = createReport();
const TASK = 'Create a Python virtual environment called .venv in the working folder. Then create hello.py that prints exactly "hola desde la llama". Then run hello.py with the python inside .venv and tell me what it printed.';

const app = launch({ ...baseEnv(HOME, 'http://127.0.0.1:11434'), LC_E2E_PICK_DIR: PROJECT }, { headless: false });
try {
  const page = await cdp(await app.ws);
  const q = (expr) => page.evaluate(`return ${expr}`);
  await waitFor(() => q("document.documentElement.dataset.ready === 'true' && document.documentElement.dataset.status === 'running'"), 30000);
  await page.evaluate("document.getElementById('agent-chip').click(); document.getElementById('folder-chip').click(); document.querySelector('#folders-list li button').click(); return true");
  await waitFor(() => q("document.getElementById('folder-label').textContent === '~/projects/hola'"), 5000);
  await page.evaluate("document.getElementById('folders-done').click(); return true");
  check('Agent on, working folder ~/projects/hola, mode Everyday (qwen3.5:4b)', (await q("document.getElementById('mode-tag').textContent")) === 'qwen3.5:4b');
  const t0 = Date.now();
  await page.evaluate(`const i = document.getElementById('input'); i.value = ${JSON.stringify(TASK)}; i.dispatchEvent(new Event('input')); document.getElementById('send').click(); return true`);

  // Answer every approval card with "Allow once" until the reply ends (at most 6 minutes).
  const approved = [];
  const end = Date.now() + 360000;
  while (Date.now() < end) {
    const state = await q("(() => { const m = [...document.querySelectorAll('.msg.assistant')].at(-1); if (!m) return null; const w = m.querySelector('.step[data-status=waiting]'); return { status: m.dataset.status, waiting: w ? (w.querySelector('textarea')?.value || w.querySelector('.step-title').textContent) : null }; })()");
    if (state?.waiting) {
      approved.push(state.waiting);
      if (OUT && approved.length === 1) { fs.mkdirSync(OUT, { recursive: true }); await page.screenshot(path.join(OUT, 'agent-live-approval.png')); }
      await page.evaluate("document.querySelector('.step[data-status=waiting] [data-decision=once]').click(); return true");
      await sleep(500);
      continue;
    }
    if (state && ['done', 'stopped', 'error'].includes(state.status)) break;
    await sleep(300);
  }
  const r = await q("(() => { const m = [...document.querySelectorAll('.msg.assistant')].at(-1); return { status: m.dataset.status, body: m.querySelector('.body').innerText, meta: m.querySelector('.meta').innerText, error: m.querySelector('.error').hidden ? '' : m.querySelector('.error').innerText, steps: [...m.querySelectorAll('.step')].map((s) => `${s.dataset.status}: ${s.querySelector('.step-title').textContent}${s.querySelector('.step-cmd') ? ' | ' + s.querySelector('.step-cmd').textContent : ''}`) }; })()");
  const secs = Math.round((Date.now() - t0) / 1000);
  console.log(`  steps (${secs} s):\n    ${r.steps.join('\n    ')}\n  approved:\n    ${approved.join('\n    ')}\n  reply: ${r.body.slice(0, 400).replace(/\n/g, ' ')}\n  meta: ${r.meta}${r.error ? `\n  error: ${r.error}` : ''}`);
  check('the turn finished', r.status === 'done', `${r.status} after ${secs} s`);
  check('the commands waited for approval (the venv and the run; the file is written without asking, per the default setting)', approved.length >= 2 && approved.every((a) => !/^Create /.test(a)), `${approved.length} approvals`);
  check('the venv exists in the project folder', fs.existsSync(path.join(PROJECT, '.venv', 'bin', 'python')));
  const hello = path.join(PROJECT, 'hello.py');
  check('hello.py exists and prints the text', fs.existsSync(hello) && /hola desde la llama/.test(fs.readFileSync(hello, 'utf8')), fs.existsSync(hello) ? fs.readFileSync(hello, 'utf8').slice(0, 200) : 'missing');
  check('a step ran it and the reply reports the output', r.steps.some((s) => /done: Run a command/.test(s) && /hello\.py/.test(s)) && /hola desde la llama/i.test(r.body), r.body.slice(0, 200));
  if (OUT) await page.screenshot(path.join(OUT, 'agent-live-done.png'));
  check('no uncaught page errors', page.problems.length === 0, page.problems.slice(0, 2).join(' | '));
  page.close();
  await Promise.race([app.exited, sleep(10000)]);
} catch (error) {
  check('live run completed', false, error.stack || error.message);
} finally {
  app.killTree();
  if (!process.env.LC_E2E_KEEP) await removeHome(HOME);
  process.exit(finish());
}
