// Live Gate 2 check (Day 10): history survives a restart with real replies. A visible window, a throwaway HOME,
// the real Ollama at 127.0.0.1:11434 (two short Instant replies; never starts, stops or pulls anything).
// The recovery cases and the missing-tag flow need data or models the real setup must not lose, so they are
// covered against fixtures and the mock (recovery.mjs, states.mjs).
//   node test/live/gate2-live.mjs [screenshot-dir]
import fs from 'node:fs';
import path from 'node:path';
import { createReport, tempHome, baseEnv, launch, cdp, waitFor, sleep, removeHome } from '../e2e/harness.mjs';

const OUT = process.argv[2];
const HOME = tempHome();
const { check, finish } = createReport();

async function session(fn) {
  const app = launch(baseEnv(HOME, 'http://127.0.0.1:11434'), { headless: false });
  try {
    const page = await cdp(await app.ws);
    const q = (expr) => page.evaluate(`return ${expr}`);
    await waitFor(() => q("document.documentElement.dataset.ready === 'true' && document.documentElement.dataset.store === 'ready'"), 20000);
    await fn(page, q);
    check('no uncaught page errors', page.problems.length === 0, page.problems.slice(0, 2).join(' | '));
    page.close();
    await Promise.race([app.exited, sleep(10000)]);
  } finally {
    app.killTree();
  }
}

let first = '', second = '';
try {
  await session(async (page, q) => {
    check('real Ollama reachable', await waitFor(() => q("document.getElementById('conn-text').textContent === 'Ollama running · 127.0.0.1'"), 10000));
    const ask = async (text) => {
      await page.evaluate("document.getElementById('input').focus(); return true");
      await page.type(text);
      await page.key('Enter', { text: '\r' });
      await waitFor(() => q("document.querySelector('.msg.assistant:last-of-type')?.dataset.status === 'done'"), 180000);
      return q("document.querySelector('.msg.assistant:last-of-type .body').textContent");
    };
    await page.evaluate("document.getElementById('mode-btn').click(); document.querySelector('[data-mode=instant]').click(); return true");
    first = await ask('In one sentence: what does a lighthouse do?');
    await page.evaluate("document.getElementById('new-chat').click(); return true");
    second = await ask('Name one color of the sky, in one word.');
    check('two real Instant replies', first.length > 10 && second.length > 1, `${first.length} + ${second.length} chars`);
    await page.evaluate("[...document.querySelectorAll('#chat-items .chat-open')].find((b) => b.textContent.startsWith('In one sentence')).click(); return true");
    await waitFor(() => q("document.getElementById('chat-title').textContent.startsWith('In one sentence')"), 3000);
    await page.evaluate("document.getElementById('mode-btn').click(); document.querySelector('[data-mode=everyday]').click(); document.getElementById('input').focus(); return true");
    await page.type('a follow-up I have not sent');
    await sleep(800);
  });
  await session(async (page, q) => {
    check('restart: both chats listed, the last open one selected', await waitFor(() => q("[...document.querySelectorAll('#chat-items .chat-item')].length === 2"), 5000)
      && (await q("document.querySelector('#chat-items [aria-current=true] .chat-title').textContent")).startsWith('In one sentence'));
    check('restart: the real reply is back word for word', (await q("document.querySelector('.msg.assistant .body').textContent")) === first);
    check('restart: draft and mode are back', (await q("document.getElementById('input').value")) === 'a follow-up I have not sent' && (await q("document.getElementById('mode-label').textContent")) === 'Everyday');
    check('restart: the reply keeps its real meta line', /^qwen3\.5:2b · Instant · \d+ tok\/s$/.test(await q("document.querySelector('.msg.assistant .meta').textContent")), await q("document.querySelector('.msg.assistant .meta').textContent"));
    if (OUT) { fs.mkdirSync(OUT, { recursive: true }); await page.screenshot(path.join(OUT, 'gate2-restart-live.png')); }
    await page.evaluate("[...document.querySelectorAll('#chat-items .chat-open')].find((b) => b.textContent.startsWith('Name one color')).click(); return true");
    check('restart: the other chat is back too', await waitFor(async () => (await q("document.querySelector('.msg.assistant .body')?.textContent")) === second, 3000));
  });
  const data = path.join(HOME, '.local', 'share', 'local-chat');
  const modes = [data, path.join(data, 'conversations')].map((d) => (fs.statSync(d).mode & 0o777).toString(8));
  const files = [path.join(data, 'index.json'), ...fs.readdirSync(path.join(data, 'conversations')).filter((n) => /^[\w-]+\.json(\.bak)?$/.test(n)).map((n) => path.join(data, 'conversations', n))];
  const fileModes = [...new Set(files.map((f) => (fs.statSync(f).mode & 0o777).toString(8)))];
  check('data folder 0700 with an index and one file per chat', modes.join() === '700,700' && fs.existsSync(path.join(data, 'index.json')) && files.filter((f) => f.endsWith('.json') && f.includes('conversations')).length === 2, modes.join());
  check('index, conversation files and their .bak are 0600', fileModes.join() === '600', `${files.length} files: ${fileModes.join(',')}`);
} catch (error) {
  check('live run completed', false, error.stack || error.message);
} finally {
  await removeHome(HOME);
  process.exit(finish());
}
