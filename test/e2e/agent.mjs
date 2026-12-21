// Agent mode e2e: the real app, a throwaway HOME, the mock Ollama scripting tool calls, and real files and commands
// in a project folder outside the app's XDG folders. Approvals are clicked like a person would.
//   LC_E2E_HEADLESS=1 node test/e2e/agent.mjs     (LC_E2E_SHOTS=<dir> saves screenshots)
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { createReport, tempHome, baseEnv, launch, cdp, waitFor, sleep, removeHome } from './harness.mjs';
import { startMockOllama } from './mock-ollama.mjs';

const AXE = fs.readFileSync(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8');
const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'];
const HOME = tempHome();
const SHOTS = process.env.LC_E2E_SHOTS;
const { check, finish } = createReport();
// Instant's model "can't use tools" here, to check the chip says so.
const mock = await startMockOllama({ caps: { 'qwen3.5:2b': ['completion', 'vision'] } });
const PROJECT = path.join(HOME, 'projects', 'demo');
const EXTRA = path.join(HOME, 'Data', 'shared');
const DROPPED = path.join(HOME, 'Pictures', 'trip');
fs.mkdirSync(PROJECT, { recursive: true });
fs.mkdirSync(EXTRA, { recursive: true });
fs.mkdirSync(DROPPED, { recursive: true });
fs.writeFileSync(path.join(HOME, 'Data', 'my report.csv'), 'a,b\n1,2\n');
fs.writeFileSync(path.join(PROJECT, 'existing.txt'), 'line one\nline two\n');

let app;
const start = async () => {
  app = launch({ ...baseEnv(HOME, mock.url), LC_E2E_PICK_DIR: [PROJECT, EXTRA, PROJECT].join(':') });
  const page = await cdp(await app.ws);
  await page.viewport(1280, 900);
  await waitFor(() => page.evaluate("return document.documentElement.dataset.status === 'running'"));
  return page;
};
try {
  let page = await start();
  const q = (expr) => page.evaluate(`return ${expr}`);
  const shot = async (name) => { if (SHOTS) { fs.mkdirSync(SHOTS, { recursive: true }); await page.screenshot(path.join(SHOTS, name)); } };
  const axe = async (label) => {
    if (!(await page.evaluate('return typeof window.axe'))?.includes('object')) await page.send('Runtime.evaluate', { expression: AXE });
    const r = await page.evaluate(`const r = await axe.run(document, { runOnly: { type: 'tag', values: ${JSON.stringify(TAGS)} }, resultTypes: ['violations'] });
      return r.violations.map((v) => v.id + ' (' + v.impact + '): ' + v.nodes.slice(0, 2).map((n) => n.target.join(' ')).join(' | '))`);
    check(`axe: 0 violations · ${label}`, r.length === 0, r.join(' ;; ').slice(0, 1200));
  };
  const send = (text) => page.evaluate(`const i = document.getElementById('input'); i.value = ${JSON.stringify(text)}; i.dispatchEvent(new Event('input')); document.getElementById('send').click(); return true`);
  const card = () => q("(() => { const c = document.querySelector('.step[data-status=waiting] .approval'); return c ? { text: c.innerText, cmd: c.querySelector('textarea')?.value ?? null, buttons: [...c.querySelectorAll('button')].map((b) => b.textContent) } : null; })()");
  const waitCard = () => waitFor(async () => !!(await card()), 8000);
  const decide = (decision) => page.evaluate(`document.querySelector('.step[data-status=waiting] [data-decision=${decision}]').click(); return true`);
  const idle = () => waitFor(() => page.evaluate("return !document.querySelector('.msg.assistant[data-status=working], .msg.assistant[data-status=streaming], .msg.assistant[data-status=waiting], .msg.assistant[data-status=thinking]')"), 20000);
  const lastReply = () => q("(() => { const m = [...document.querySelectorAll('.msg.assistant')].at(-1); return { status: m.dataset.status, body: m.querySelector('.body').innerText, meta: m.querySelector('.meta').innerText, steps: [...m.querySelectorAll('.step')].map((s) => ({ status: s.dataset.status, title: s.querySelector('.step-title').textContent, text: s.textContent, output: s.querySelector('.step-output pre')?.textContent || '' })) }; })()");
  const newChat = () => page.evaluate("document.getElementById('new-chat').click(); return true");

  // ---- The setting: by default Agent changes files without asking (the user's choice); switch it off to test cards.
  check('the ⋯ menu has "Agent: change files without asking", on by default', (await q("document.getElementById('agent-files-toggle').getAttribute('aria-checked')")) === 'true');
  await page.evaluate("document.getElementById('export-btn').click(); document.getElementById('agent-files-toggle').click(); return true");
  check('…and it can be switched off', (await q("document.getElementById('agent-files-toggle').getAttribute('aria-checked')")) === 'false');

  // ---- The chips
  const chip = () => q("({ pressed: document.getElementById('agent-chip').getAttribute('aria-pressed'), disabled: document.getElementById('agent-chip').getAttribute('aria-disabled'), why: document.getElementById('agent-why').textContent, folder: document.getElementById('folder-chip').hidden ? null : document.getElementById('folder-label').textContent })");
  let c = await chip();
  check('Agent is off by default and available in Everyday', c.pressed === 'false' && c.disabled === 'false' && c.folder === null, JSON.stringify(c));
  await page.evaluate("document.getElementById('mode-btn').click(); document.querySelector('[data-mode=instant]').click(); return true");
  await page.evaluate("document.getElementById('agent-chip').click(); return true");
  c = await chip();
  check('a model without tools: the chip is unavailable and says why; pressing it does nothing', c.disabled === 'true' && c.pressed === 'false' && /can't use tools/.test(c.why), JSON.stringify(c));
  await page.evaluate("document.getElementById('mode-btn').click(); document.querySelector('[data-mode=everyday]').click(); return true");
  await page.evaluate("document.getElementById('agent-chip').click(); return true");
  c = await chip();
  check('turning Agent on shows the working folder (home by default)', c.pressed === 'true' && c.folder === '~', JSON.stringify(c));
  await page.evaluate("document.getElementById('folder-chip').click(); return true");
  const panel = await q("({ open: !document.getElementById('folders-pop').hidden, expanded: document.getElementById('folder-chip').getAttribute('aria-expanded'), rows: [...document.querySelectorAll('#folders-list li')].map((l) => l.innerText.replace(/\\s+/g, ' ')), focus: document.activeElement.id })");
  check('the folder chip opens the "Folders for this chat" panel with the working folder', panel.open && panel.expanded === 'true' && panel.rows.length === 1 && /Working folder ~/.test(panel.rows[0]) && panel.focus === 'folders-add', JSON.stringify(panel));
  await axe('folders panel, light');
  await page.evaluate("document.querySelector('#folders-list li button').click(); return true");
  await waitFor(async () => (await chip()).folder === '~/projects/demo', 3000);
  check('Change… picks another working folder', (await chip()).folder === '~/projects/demo');
  await page.evaluate("document.getElementById('folders-add').click(); return true");
  await waitFor(async () => (await chip()).folder === '~/projects/demo +1', 3000);
  const rows = await q("[...document.querySelectorAll('#folders-list li')].map((l) => l.innerText.replace(/\\s+/g, ' '))");
  check('Add folder… gives the chat one more folder (the chip says +1)', rows.length === 2 && /Also available ~\/Data\/shared Remove/.test(rows[1]), JSON.stringify(rows));
  await shot('agent-folders-panel.png');
  await page.key('Escape');
  check('Esc closes the panel and returns focus to the chip', (await q("document.getElementById('folders-pop').hidden && document.activeElement.id === 'folder-chip'")));

  // Drag and drop from the file manager (a real drop through DevTools): a folder is added, a file's path is typed.
  const drop = async (files) => {
    for (const type of ['dragEnter', 'dragOver', 'drop']) await page.send('Input.dispatchDragEvent', { type, x: 700, y: 820, data: { items: [], files, dragOperationsMask: 1 } });
    await sleep(400);
  };
  await drop([DROPPED]);
  check('dropping a folder onto the window adds it (+2)', (await chip()).folder === '~/projects/demo +2', (await chip()).folder);
  await drop([path.join(HOME, 'Data', 'my report.csv')]);
  check('dropping a file puts its full path (quoted, it has a space) into the message', (await q("document.getElementById('input').value")).includes(`"${path.join(HOME, 'Data', 'my report.csv')}"`), await q("document.getElementById('input').value"));
  await page.evaluate("const i = document.getElementById('input'); i.value = ''; i.dispatchEvent(new Event('input')); return true");

  // ---- Reading needs no approval
  await send('agent-read what is in existing.txt?');
  await idle();
  const sys = mock.chats.at(-1).messages[0];
  check('the model is told the working folder and the other folders it was given', sys.role === 'system' && sys.content.includes(`Working folder: ${PROJECT}`) && sys.content.includes(EXTRA) && sys.content.includes(DROPPED), sys.content.slice(0, 300));
  let r = await lastReply();
  check('listing and reading run without asking, and the answer uses what was read', r.status === 'done' && r.steps.length === 2 && r.steps.every((s) => s.status === 'done') && /line two/.test(r.body) && /existing\.txt/.test(r.body), JSON.stringify(r).slice(0, 400));
  check('the meta line counts the steps', /Agent · 2 steps/.test(r.meta), r.meta);
  check('paths with ~ in a reply are not struck through (only ~~double~~ tildes strike text)', /~\/projects\/demo/.test(r.body) && (await q("[...document.querySelectorAll('.msg.assistant')].at(-1).querySelectorAll('.body del, .body s').length")) === 0);

  // ---- A write waits for approval; Allow once
  await send('agent-write a note');
  check('a write shows an approval card first', await waitCard());
  let k = await card();
  check('the card names the file, shows the content and offers the three choices', /create ~\/projects\/demo\/notes\/hello\.txt/i.test(k.text) && /Hola desde Ouh Llama/.test(k.text) && JSON.stringify(k.buttons) === '["Allow once","Allow file changes for this chat","Deny"]', JSON.stringify(k));
  check('nothing is written before the approval', !fs.existsSync(path.join(PROJECT, 'notes', 'hello.txt')));
  await sleep(300);
  const inView = await q("(() => { const c = document.querySelector('.step[data-status=waiting] .approval-row').getBoundingClientRect(), t = document.getElementById('transcript').getBoundingClientRect(); return c.top >= t.top && c.bottom <= t.bottom; })()");
  check('the approval buttons are scrolled into view by themselves', inView);
  check('the status line says it is waiting for you', /^Waiting for your approval · Create /.test(await q("document.getElementById('turn-status-text').textContent")));
  await shot('agent-approval-write.png');
  await axe('approval card for a file, light');
  await decide('once');
  await idle();
  check('Allow once: the file is created with exactly that content, outside the app folders', fs.readFileSync(path.join(PROJECT, 'notes', 'hello.txt'), 'utf8') === 'Hola desde Ouh Llama\n');
  r = await lastReply();
  check('…the step shows Done and the reply finishes', r.status === 'done' && r.steps[0].status === 'done' && /Created · 21 bytes/.test(r.steps[0].text), JSON.stringify(r.steps));

  // ---- A real environment: python venv through a command
  await send('agent-venv make me an environment');
  check('a command shows an approval card with the command in an editable box', await waitCard());
  k = await card();
  check('…with the command and the folder it runs in', k.cmd?.startsWith('python3 -m venv .venv') && /in ~\/projects\/demo/i.test(k.text) && k.buttons.includes('Allow commands for this chat'), JSON.stringify(k));
  await shot('agent-approval-command.png');
  await axe('approval card for a command, light');
  await decide('once');
  await idle();
  r = await lastReply();
  check('Allow once: the venv is really created in the project folder', fs.existsSync(path.join(PROJECT, '.venv', 'bin', 'python')) && fs.existsSync(path.join(PROJECT, '.venv', 'pyvenv.cfg')));
  check('…the step shows the output and exit code 0', r.steps[0].status === 'done' && /projects\/demo\/\.venv/.test(r.steps[0].text) && /Exit code 0/.test(r.steps[0].text), r.steps[0]?.text.slice(0, 300));
  await shot('agent-venv-done.png');

  // ---- Deny
  await send('agent-deny clean up');
  await waitCard();
  await decide('deny');
  await idle();
  r = await lastReply();
  check('Deny: the step is marked denied, nothing runs, and the model is told', r.steps[0].status === 'denied' && /denied/i.test(r.body), JSON.stringify(r).slice(0, 300));

  // ---- Allow for this chat; edited command
  await newChat();
  await sleep(200);
  check('a new chat starts with Agent off', (await chip()).pressed === 'false');
  await page.evaluate("document.getElementById('agent-chip').click(); document.getElementById('folder-chip').click(); document.querySelector('#folders-list li button').click(); return true");
  await waitFor(async () => (await chip()).folder === '~/projects/demo', 3000);
  await page.evaluate("document.getElementById('folders-done').click(); return true");
  await waitFor(async () => (await chip()).folder === '~/projects/demo', 3000);
  await send('agent-twice please');
  await waitCard();
  await page.evaluate("const t = document.querySelector('.step[data-status=waiting] textarea'); t.value = 'echo edited-by-me'; return true");
  await decide('chat');
  await idle();
  r = await lastReply();
  check('"Allow commands for this chat": only the first command asked; the second ran by itself', r.steps.length === 2 && r.steps.every((s) => s.status === 'done') && /echo two/.test(r.steps[1].text), JSON.stringify(r.steps).slice(0, 400));
  check('an edited command runs as edited, and says so', /\$ echo edited-by-me {3}\(edited by you\)/.test(r.steps[0].text) && /edited-by-me/.test(r.steps[0].output) && !/one/.test(r.steps[0].output), r.steps[0].text);

  // ---- Stop kills a running command
  await newChat();
  await sleep(200);
  await page.evaluate("document.getElementById('agent-chip').click(); return true");
  await send('agent-sleep wait');
  await waitCard();
  await decide('once');
  const running = await waitFor(() => page.evaluate("return [...document.querySelectorAll('.step[data-status=running] .step-output pre')].some((p) => /started/.test(p.textContent))"), 8000);
  check('a running command streams its output live', running);
  const t0 = Date.now();
  await page.key('Escape');
  await idle();
  r = await lastReply();
  check('Esc stops it: the command is killed within seconds and the reply is stopped', Date.now() - t0 < 6000 && r.status === 'stopped' && r.steps[0].status === 'cancelled' && /started/.test(r.steps[0].output) && !/never/.test(r.steps[0].output), JSON.stringify({ ms: Date.now() - t0, r }).slice(0, 400));

  // ---- sudo is never used
  await newChat();
  await sleep(200);
  await page.evaluate("document.getElementById('agent-chip').click(); return true");
  await send('agent-sudo install htop');
  await idle();
  r = await lastReply();
  check('a sudo command is refused: no approval card, nothing runs, and the step says to run it yourself', r.steps.length === 1 && r.steps[0].status === 'error' && /does not use sudo or your password/.test(r.steps[0].text) && /sudo apt install htop/.test(r.steps[0].text), JSON.stringify(r.steps).slice(0, 400));

  // ---- With the setting on (the default), file changes need no card; commands still ask
  await page.evaluate("document.getElementById('export-btn').click(); document.getElementById('agent-files-toggle').click(); return true");
  await send('agent-autowrite please');
  await idle();
  r = await lastReply();
  check('with "change files without asking" on, a write happens with no card and the step says so', fs.readFileSync(path.join(HOME, 'auto', 'made-by-agent.txt'), 'utf8') === 'no card needed\n' && r.steps[0].status === 'done' && /Done without asking/.test(r.steps[0].text), JSON.stringify(r.steps).slice(0, 300));
  await send('agent-venv again');
  check('…but a command still shows its approval card', await waitCard());
  await decide('deny');
  await idle();

  // ---- Renderer cannot approve something that is not waiting
  const forged = await page.evaluate("return window.localChat.agent.approve({ requestId: 'r-forged', stepId: 's1', decision: 'once' })");
  check('approving a step that is not waiting is refused', forged.ok === false && forged.code === 'unknown-request', JSON.stringify(forged));

  // ---- After a restart: steps, Agent and folder come back
  page.close();
  await app.exited;
  page = await start();
  await page.evaluate("[...document.querySelectorAll('.chat-open')].find((b) => /agent-read/.test(b.textContent))?.click(); return true");
  await sleep(500);
  const back = await page.evaluate("return { steps: [...document.querySelectorAll('.step')].map((s) => s.dataset.status), chip: document.getElementById('agent-chip').getAttribute('aria-pressed'), folder: document.getElementById('folder-label').textContent }");
  check('after a restart the chat shows its saved steps, Agent stays on and its folders are kept', back.steps.length >= 5 && back.steps.includes('denied') && back.chip === 'true' && back.folder === '~/projects/demo +2', JSON.stringify(back));
  await shot('agent-restored.png');
  check('no uncaught page errors', page.problems.length === 0, page.problems.slice(0, 2).join(' | '));
  page.close();
  await app.exited;

  const logText = fs.readFileSync(path.join(HOME, '.local', 'state', 'local-chat', 'logs', 'main.log'), 'utf8');
  check('the log records agent steps by kind and status only: no paths, commands or output', /"msg":"agent step"/.test(logText) && !/projects\/demo|venv|Hola|edited-by-me|sleep 30/.test(logText));
} catch (error) {
  check('e2e run completed', false, error.stack || error.message);
  app?.killTree();
} finally {
  await mock.close();
  if (!process.env.LC_E2E_KEEP) await removeHome(HOME);
  process.exit(finish());
}
