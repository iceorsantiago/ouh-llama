// Live Agent-mode check of everyday folder work with the real qwen3.5:4b (Everyday): create a folder, read a path
// the user types (outside the working folder), find a file and answer with its path, set up a Node project
// (Node from fnm, as in the user's terminal), and use an extra folder given to the chat. A visible window, a
// throwaway HOME, the real Ollama at 127.0.0.1:11434; every approval card is answered "Allow once".
//   node test/live/agent-paths-live.mjs [screenshot-dir]
import fs from 'node:fs';
import path from 'node:path';
import { createReport, tempHome, baseEnv, launch, cdp, waitFor, sleep, removeHome } from '../e2e/harness.mjs';

const OUT = process.argv[2];
const HOME = tempHome();
const PROJECT = path.join(HOME, 'projects', 'demo');
const EXTRA = path.join(HOME, 'Shared', 'class-notes');
for (const d of [PROJECT, EXTRA, path.join(HOME, 'Data'), path.join(HOME, 'Archive', '2025', 'taxes')]) fs.mkdirSync(d, { recursive: true });
fs.writeFileSync(path.join(HOME, 'Data', 'measurements.csv'), 'time,value\n1,10.0\n2,17.5\n3,23.0\n4,42.5\n');
fs.writeFileSync(path.join(HOME, 'Archive', '2025', 'taxes', 'receipt-0423.pdf'), '%PDF-1.4 test');
fs.writeFileSync(path.join(EXTRA, 'networks-week3.md'), '# Subnetting\n');
fs.writeFileSync(path.join(EXTRA, 'os-scheduling.md'), '# Round robin\n');
const { check, finish } = createReport();

// The folder picker answers, in turn: the project (three times), then the extra folder.
const app = launch({ ...baseEnv(HOME, 'http://127.0.0.1:11434'), PATH: process.env.PATH, LC_E2E_PICK_DIR: [PROJECT, PROJECT, PROJECT, EXTRA].join(':') }, { headless: false });
try {
  const page = await cdp(await app.ws);
  const q = (expr) => page.evaluate(`return ${expr}`);
  await waitFor(() => q("document.documentElement.dataset.ready === 'true' && document.documentElement.dataset.status === 'running'"), 30000);

  const newChat = async ({ project = false, extra = false } = {}) => {
    await page.evaluate("document.getElementById('new-chat').click(); return true");
    await sleep(300);
    await page.evaluate("document.getElementById('agent-chip').click(); return true");
    if (project || extra) {
      await page.evaluate("document.getElementById('folder-chip').click(); return true");
      if (project) { await page.evaluate("document.querySelector('#folders-list li button').click(); return true"); await waitFor(() => q("document.getElementById('folder-label').textContent.startsWith('~/projects/demo')"), 5000); }
      if (extra) { await page.evaluate("document.getElementById('folders-add').click(); return true"); await waitFor(() => q("document.getElementById('folder-label').textContent.endsWith('+1')"), 5000); }
      await page.evaluate("document.getElementById('folders-done').click(); return true");
    }
  };
  /** Sends a task, answers every approval with Allow once, returns the finished reply. */
  const task = async (label, text) => {
    const t0 = Date.now();
    await page.evaluate(`const i = document.getElementById('input'); i.value = ${JSON.stringify(text)}; i.dispatchEvent(new Event('input')); document.getElementById('send').click(); return true`);
    const approved = [];
    const end = Date.now() + 300000;
    while (Date.now() < end) {
      const st = await q("(() => { const m = [...document.querySelectorAll('.msg.assistant')].at(-1); if (!m) return null; const w = m.querySelector('.step[data-status=waiting]'); return { status: m.dataset.status, waiting: w ? (w.querySelector('textarea')?.value || w.querySelector('.step-title').textContent) : null }; })()");
      if (st?.waiting) { approved.push(st.waiting); await page.evaluate("document.querySelector('.step[data-status=waiting] [data-decision=once]').click(); return true"); await sleep(400); continue; }
      if (st && ['done', 'stopped', 'error'].includes(st.status)) break;
      await sleep(300);
    }
    const r = await q("(() => { const m = [...document.querySelectorAll('.msg.assistant')].at(-1); return { status: m.dataset.status, body: m.querySelector('.body').innerText, error: m.querySelector('.error').hidden ? '' : m.querySelector('.error').innerText, steps: [...m.querySelectorAll('.step')].map((s) => `${s.dataset.status}: ${s.querySelector('.step-title').textContent}${s.querySelector('.step-cmd') ? ' | ' + s.querySelector('.step-cmd').textContent : ''}`) }; })()");
    console.log(`  [${label}] ${Math.round((Date.now() - t0) / 1000)} s · ${r.status}\n    steps: ${r.steps.join(' ;; ') || 'none'}\n    approved: ${approved.join(' ;; ') || 'none'}\n    reply: ${r.body.replace(/\n+/g, ' ').slice(0, 300)}${r.error ? `\n    error: ${r.error}` : ''}`);
    if (OUT) { fs.mkdirSync(OUT, { recursive: true }); await page.screenshot(path.join(OUT, `agent-paths-${label}.png`)); }
    return { ...r, approved };
  };

  await newChat({ project: true });
  let r = await task('create-folder', 'Create a folder called reports inside the working folder.');
  check('create a folder: it exists (made without asking, per the default "change files without asking")', r.status === 'done' && fs.statSync(path.join(PROJECT, 'reports'), { throwIfNoEntry: false })?.isDirectory() && r.approved.length === 0, r.steps.join(' ;; '));

  await newChat();
  r = await task('give-path', 'What is the value in the last row of ~/Data/measurements.csv?');
  check('a path I type (outside the working folder) is read without asking, and the answer is right', r.status === 'done' && /42\.5/.test(r.body) && r.approved.length === 0, r.body.slice(0, 200));

  await newChat();
  r = await task('find-path', 'Where is the file receipt-0423.pdf? Search my home folder and give me its full path.');
  check('"where is…": it finds the file and answers with its path', r.status === 'done' && /Archive\/2025\/taxes\/receipt-0423\.pdf/.test(r.body), r.body.slice(0, 300));

  await newChat({ project: true });
  r = await task('node-env', 'Set up a Node.js project in the working folder with npm init -y, then run node -v and tell me the Node version.');
  const pkg = path.join(PROJECT, 'package.json');
  check('a Node environment: package.json is created (after approval) and the reply names Node 24 (fnm), not Debian\'s Node 20', r.status === 'done' && fs.existsSync(pkg) && /v?24\.\d+/.test(r.body) && r.approved.length >= 1, r.body.slice(0, 200));

  await newChat({ project: true, extra: true });
  r = await task('extra-folder', 'List the files in the other folder I gave you (not the working folder).');
  check('a folder given to the chat: it lists what is in it', r.status === 'done' && /networks-week3\.md/.test(r.body) && /os-scheduling\.md/.test(r.body), r.body.slice(0, 300));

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
