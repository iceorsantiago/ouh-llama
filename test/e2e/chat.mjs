// Chat e2e (Day 9): send, stream, stop, switch chats mid-stream, search, export, reopen. The real app in one
// throwaway HOME (restarted once) against the shared streaming mock Ollama; exports go to LC_E2E_EXPORT_DIR.
//   LC_E2E_HEADLESS=1 node test/e2e/chat.mjs     LC_E2E_SHOTS=<dir> saves screenshots
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createReport, tempHome, baseEnv, launch, cdp, waitFor, sleep, removeHome } from './harness.mjs';
import { startMockOllama, DEFAULT_REPLY, SLOW_REPLY } from './mock-ollama.mjs';

const HOME = tempHome();
const EXPORTS = fs.mkdtempSync(path.join(os.tmpdir(), 'local-chat-e2e-exports-'));
const SHOTS = process.env.LC_E2E_SHOTS;
const { check, finish } = createReport();
const mock = await startMockOllama();

async function session(fn) {
  const app = launch({ ...baseEnv(HOME, mock.url), LC_E2E_EXPORT_DIR: EXPORTS });
  try {
    const page = await cdp(await app.ws);
    const q = (expr) => page.evaluate(`return ${expr}`);
    await page.viewport(1100, 760);
    await waitFor(() => q("document.documentElement.dataset.ready === 'true'"), 20000);
    const h = {
      page, q,
      shot: async (name) => { if (SHOTS) { fs.mkdirSync(SHOTS, { recursive: true }); await page.screenshot(path.join(SHOTS, name)); } },
      type: async (text) => { await page.evaluate("document.getElementById('input').focus(); return true"); await page.type(text); await page.key('Enter', { text: '\r' }); },
      body: () => q("document.querySelector('.msg.assistant:last-of-type')?.querySelector('.body').textContent ?? null"),
      status: () => q("document.querySelector('.msg.assistant:last-of-type')?.dataset.status ?? null"),
      open: (title) => page.evaluate(`[...document.querySelectorAll('#chat-items .chat-item')].find((li) => li.querySelector('.chat-title').textContent === ${JSON.stringify(title)}).querySelector('.chat-open').click(); return true`),
      onScreen: (title) => waitFor(() => q(`document.getElementById('chat-title').textContent === ${JSON.stringify(title)}`), 3000),
      live: () => q("[...document.querySelectorAll('#chat-items .chat-item')].filter((li) => li.querySelector('.chat-live')).map((li) => li.querySelector('.chat-title').textContent)"),
      users: () => q("[...document.querySelectorAll('.msg.user')].map((m) => m.textContent)")
    };
    await fn(h);
    check('no uncaught page errors', page.problems.length === 0, page.problems.slice(0, 2).join(' | '));
    page.close();
    await Promise.race([app.exited, sleep(10000)]);
  } finally {
    app.killTree();
  }
}
const isPrefix = (text, full) => text.length > 0 && full.startsWith(text);
let stoppedA = '';

try {
  await session(async ({ page, q, shot, type, body, status, open, onScreen, live, users }) => {
    // A: a long reply starts streaming
    await type('please be slow A');
    check('A streams', await waitFor(async () => ((await body()) || '').length > 40, 5000));
    // B: a new chat while A is still answering
    await page.evaluate("document.getElementById('new-chat').click(); return true");
    await onScreen('New chat');
    check('A keeps streaming in the background (marked in the list)', JSON.stringify(await live()) === '["please be slow A"]');
    await type('hello there');
    check('B answers while A is still streaming', await waitFor(async () => (await status()) === 'done', 8000) && (await body()) === DEFAULT_REPLY && mock.closedEarly === 0 && (await live()).includes('please be slow A'));
    check('B shows only its own turn', JSON.stringify(await users()) === '["hello there"]');
    await shot('two-chats-streaming.png');

    // Back to A mid-stream
    const before = mock.chats.length;
    await open('please be slow A');
    await onScreen('please be slow A');
    const a1 = await body();
    await sleep(600);
    const a2 = await body();
    check('switching back to A mid-stream shows its reply still growing', a2.length > a1.length && isPrefix(a2, SLOW_REPLY), `${a1.length} → ${a2.length} chars`);
    check('A shows Stop and its status line, and only its own turn', (await q("document.getElementById('send').getAttribute('aria-label')")) === 'Stop'
      && (await q("document.getElementById('turn-status-text').textContent")) === 'Responding · qwen3.5:4b' && JSON.stringify(await users()) === '["please be slow A"]');
    check('switching sent nothing new', mock.chats.length === before);
    await page.evaluate("document.getElementById('send').click(); return true");
    check('Stop ends A as Stopped with its partial text', await waitFor(async () => (await status()) === 'stopped', 5000) && await waitFor(() => mock.closedEarly === 1, 3000));
    stoppedA = await body();
    check('A\'s partial text is A\'s alone', isPrefix(stoppedA, SLOW_REPLY) && stoppedA.length < SLOW_REPLY.length);

    // C: finishes in the background while B is on screen
    await page.evaluate("document.getElementById('new-chat').click(); return true");
    await onScreen('New chat');
    await type('slow C');
    await waitFor(async () => ((await body()) || '').length > 20, 5000);
    await open('hello there');
    await onScreen('hello there');
    check('B is intact while C streams', (await body()) === DEFAULT_REPLY && (await status()) === 'done');
    check('C finishes in the background', await waitFor(async () => (await live()).length === 0, 20000));
    check('B still intact after C finished', (await body()) === DEFAULT_REPLY && JSON.stringify(await users()) === '["hello there"]');
    await open('slow C');
    await onScreen('slow C');
    check('C shows its whole reply, done', (await body()) === SLOW_REPLY && (await status()) === 'done');

    // Search
    const searchFor = async (text) => {
      await page.evaluate(`const s = document.getElementById('search'); s.focus(); s.value = ${JSON.stringify(text)}; s.dispatchEvent(new Event('input')); return true`);
      await sleep(400);
      return q("[...document.querySelectorAll('#chat-items .chat-title')].map((t) => t.textContent)");
    };
    check('search finds text in replies (A partial and C)', JSON.stringify(await searchFor('LONG answer')) === '["slow C","please be slow A"]', JSON.stringify(await searchFor('LONG answer')));
    check('search shows a snippet and a count', (await q("document.querySelector('.chat-snippet').textContent")).startsWith('This is a long answer') && (await q("document.getElementById('search-empty').textContent")) === '2 chats match');
    await shot('search.png');
    check('search finds an emoji reply by its words', JSON.stringify(await searchFor('hola')) === '["hello there"]');
    check('no match says so', JSON.stringify(await searchFor('zebra')) === '[]' && (await q("document.getElementById('search-empty').textContent")) === 'No chats match');
    await page.key('Escape');
    check('Escape clears the search and the full list returns', await waitFor(() => q("document.querySelectorAll('#chat-items .chat-item').length === 3 && document.getElementById('search').value === ''"), 2000));

    // Export B
    await open('hello there');
    await onScreen('hello there');
    for (const format of ['md', 'json']) {
      await page.evaluate("document.getElementById('export-btn').click(); return true");
      if (format === 'md') check('export menu opens with focus on its first item', (await q("document.activeElement.dataset.format")) === 'md');
      await page.evaluate(`document.querySelector('[data-format=${format}]').click(); return true`);
      check(`export ${format} reports the file name`, await waitFor(() => q(`document.getElementById('notice-text').textContent === 'Exported as hello there.${format}'`), 3000));
    }
  });

  const md = fs.readFileSync(path.join(EXPORTS, 'hello there.md'), 'utf8');
  check('Markdown export opens cleanly: title, both turns', md.startsWith('# hello there\n') && md.includes('## You\n\nhello there\n') && md.includes(`## qwen3.5:4b · everyday\n\n${DEFAULT_REPLY}\n`), md.slice(0, 200));
  let json = null;
  try { json = JSON.parse(fs.readFileSync(path.join(EXPORTS, 'hello there.json'), 'utf8')); } catch {}
  check('JSON export parses and holds the whole chat', json?.format === 'local-chat-export' && json.conversation.title === 'hello there'
    && json.conversation.messages.map((m) => `${m.role}:${m.content}`).join('|') === `user:hello there|assistant:${DEFAULT_REPLY}` && json.conversation.messages[1].status === 'done');

  // Reopen
  await session(async ({ q, body, status, open, onScreen }) => {
    check('reopen: three chats listed', await waitFor(() => q("document.querySelectorAll('#chat-items .chat-item').length === 3"), 5000));
    await open('please be slow A');
    await onScreen('please be slow A');
    check('reopen: A keeps its stopped partial reply', (await body()) === stoppedA && (await status()) === 'stopped' && (await q("document.querySelector('.msg.assistant .meta').textContent")).endsWith('Stopped'));
    await open('slow C');
    await onScreen('slow C');
    check('reopen: C, finished in the background, was saved whole', (await body()) === SLOW_REPLY && (await status()) === 'done');
    await open('hello there');
    await onScreen('hello there');
    check('reopen: B intact', (await body()) === DEFAULT_REPLY);
  });
} catch (error) {
  check('e2e run completed', false, error.stack || error.message);
} finally {
  await mock.close();
  if (!process.env.LC_E2E_KEEP) for (const d of [HOME, EXPORTS]) await removeHome(d);
  process.exit(finish());
}
