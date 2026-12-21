// Conversations e2e (Day 8): the real app in one throwaway HOME, restarted. Sidebar list, new / open / rename /
// confirmed delete, titles from the first message, per-chat drafts and modes, the last open chat on start, and a
// damaged chat file opening its own recovery panel. Uses the shared streaming mock Ollama.
//   LC_E2E_HEADLESS=1 node test/e2e/conversations.mjs     LC_E2E_SHOTS=<dir> saves screenshots
import fs from 'node:fs';
import path from 'node:path';
import { createReport, tempHome, baseEnv, launch, cdp, waitFor, sleep, removeHome } from './harness.mjs';
import { startMockOllama, DEFAULT_REPLY } from './mock-ollama.mjs';

const HOME = tempHome();
const DATA = path.join(HOME, '.local', 'share', 'local-chat');
const SHOTS = process.env.LC_E2E_SHOTS;
const { check, finish } = createReport();
const mock = await startMockOllama();

async function session(fn) {
  const app = launch(baseEnv(HOME, mock.url));
  try {
    const page = await cdp(await app.ws);
    const q = (expr) => page.evaluate(`return ${expr}`);
    await page.viewport(1100, 760); // the app's default window size: sidebar visible
    await waitFor(() => q("document.documentElement.dataset.ready === 'true'"), 20000);
    const shot = async (name) => { if (SHOTS) { fs.mkdirSync(SHOTS, { recursive: true }); await page.screenshot(path.join(SHOTS, name)); } };
    const send = async (text) => {
      await page.evaluate("document.getElementById('input').focus(); return true");
      await page.type(text);
      await page.key('Enter', { text: '\r' });
      return waitFor(() => q("document.querySelector('.msg.assistant:last-of-type')?.dataset.status === 'done'"), 8000);
    };
    const pickMode = (id) => page.evaluate(`document.getElementById('mode-btn').click(); document.querySelector('[data-mode=${id}]').click(); return true`);
    const list = () => q("[...document.querySelectorAll('#chat-items .chat-item')].map((li) => li.querySelector('.chat-title').textContent + (li.querySelector('[aria-current=true]') ? ' *' : ''))");
    const item = (title) => `[...document.querySelectorAll('#chat-items .chat-item')].find((li) => li.querySelector('.chat-title').textContent === ${JSON.stringify(title)})`;
    await fn({ page, q, shot, send, pickMode, list, item });
    check('no uncaught page errors', page.problems.length === 0, page.problems.slice(0, 2).join(' | '));
    page.close();
    await Promise.race([app.exited, sleep(10000)]);
  } finally {
    app.killTree();
  }
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

try {
  // ---- First session
  await session(async ({ page, q, shot, send, pickMode, list, item }) => {
    check('first start: empty list says so, a new chat is open', (await q("!document.getElementById('history-note').hidden")) && (await q("document.getElementById('chat-title').textContent")) === 'New chat');
    check('first chat: reply streams and the chat is titled from the first message', await send('What is a lighthouse for?')
      && same(await list(), ['What is a lighthouse for? *']) && (await q("document.getElementById('chat-title').textContent")) === 'What is a lighthouse for?', JSON.stringify(await list()));

    await page.evaluate("document.getElementById('new-chat').click(); return true");
    await waitFor(() => q("document.getElementById('chat-title').textContent === 'New chat'"), 3000);
    check('New chat leaves the first chat in the list, unselected', same(await list(), ['What is a lighthouse for?']) && (await q("document.querySelectorAll('.msg').length")) === 0);
    await pickMode('instant');
    check('second chat in Instant mode', await send('pasta recipe for two') && (await q("document.querySelector('.msg.assistant .meta').textContent")).startsWith('qwen3.5:2b · Instant'));
    check('newest chat first, current one marked', same(await list(), ['pasta recipe for two *', 'What is a lighthouse for?']), JSON.stringify(await list()));

    // Rename
    await page.evaluate(`${item('pasta recipe for two')}.querySelector('.chat-rename').click(); return true`);
    check('rename opens a field with the old name selected', (await q("document.activeElement.className")) === 'chat-rename-input' && (await q('document.activeElement.value')) === 'pasta recipe for two');
    await page.evaluate("document.activeElement.select(); return true");
    await page.type('Dinner ideas');
    await page.key('Enter', { text: '\r' });
    check('rename updates the list and the header', await waitFor(() => q("document.getElementById('chat-title').textContent === 'Dinner ideas'"), 3000) && same(await list(), ['Dinner ideas *', 'What is a lighthouse for?']));
    check('focus returns to the rename button', (await q("document.activeElement.classList.contains('chat-rename')")));
    await page.evaluate(`${item('Dinner ideas')}.querySelector('.chat-rename').click(); return true`);
    await page.type('Not this');
    await page.key('Escape');
    check('Escape cancels a rename', await waitFor(async () => same(await list(), ['Dinner ideas *', 'What is a lighthouse for?']), 2000));

    // Open the first chat: its own mode comes back
    await page.evaluate(`${item('What is a lighthouse for?')}.querySelector('.chat-open').click(); return true`);
    check('opening a chat shows its messages and its own mode', await waitFor(() => q("document.getElementById('chat-title').textContent === 'What is a lighthouse for?'"), 3000)
      && (await q("document.querySelector('.msg.assistant .body').textContent")) === DEFAULT_REPLY && (await q("document.getElementById('mode-label').textContent")) === 'Everyday');

    // A third chat, then delete it (cancel once first)
    await page.evaluate("document.getElementById('new-chat').click(); return true");
    await send('temporary question');
    check('three chats', (await list()).length === 3);
    await page.evaluate(`${item('temporary question')}.querySelector('.chat-delete').click(); return true`);
    check('delete asks first, with Cancel focused', (await q("document.getElementById('confirm-delete').open")) && (await q('document.activeElement.id')) === 'confirm-cancel'
      && (await q("document.getElementById('confirm-text').textContent")).startsWith('“temporary question” will be deleted'));
    await shot('delete-confirm.png');
    await page.key('Escape');
    check('Escape cancels the delete', await waitFor(() => q("!document.getElementById('confirm-delete').open"), 2000) && (await list()).length === 3);
    await page.evaluate(`${item('temporary question')}.querySelector('.chat-delete').click(); document.getElementById('confirm-ok').click(); return true`);
    check('confirmed delete removes it and opens a new chat', await waitFor(async () => (await list()).length === 2, 3000) && (await q("document.getElementById('chat-title').textContent")) === 'New chat');

    // Per-chat drafts: one in Dinner ideas, one in the lighthouse chat (left open)
    await page.evaluate(`${item('Dinner ideas')}.querySelector('.chat-open').click(); return true`);
    await waitFor(() => q("document.getElementById('chat-title').textContent === 'Dinner ideas'"), 3000);
    await page.evaluate("document.getElementById('input').focus(); return true");
    await page.type('and a dessert?');
    await page.evaluate(`${item('What is a lighthouse for?')}.querySelector('.chat-open').click(); return true`);
    await waitFor(() => q("document.getElementById('chat-title').textContent === 'What is a lighthouse for?'"), 3000);
    check('switching chats swaps the draft', (await q("document.getElementById('input').value")) === '');
    await page.evaluate("document.getElementById('input').focus(); return true");
    await page.type('half-written follow-up');
    await pickMode('everyday-think');
    await sleep(800); // past the draft save delay
    await shot('conversations-list.png');
  });

  const files = fs.readdirSync(path.join(DATA, 'conversations')).filter((n) => n.endsWith('.json'));
  check('two conversation files on disk, 0600; the deleted one is gone', files.length === 2 && files.every((n) => (fs.statSync(path.join(DATA, 'conversations', n)).mode & 0o777) === 0o600), files.join(','));
  const onDisk = files.map((n) => JSON.parse(fs.readFileSync(path.join(DATA, 'conversations', n), 'utf8')));
  check('nothing of the deleted chat is in the live files', !onDisk.some((c) => c.title === 'temporary question'));

  // ---- Restart
  await session(async ({ page, q, shot, list, item }) => {
    check('restart restores the list (most recent first) with the last open chat selected', await waitFor(async () => same(await list(), ['What is a lighthouse for? *', 'Dinner ideas']), 5000), JSON.stringify(await list()));
    check('restart reopens the last chat with its messages', (await q("document.getElementById('chat-title').textContent")) === 'What is a lighthouse for?'
      && (await q("[...document.querySelectorAll('.msg')].map((m) => m.className).join(',')")) === 'msg user,msg assistant' && (await q("document.querySelector('.msg.assistant .body').textContent")) === DEFAULT_REPLY);
    check('restart restores its draft', (await q("document.getElementById('input').value")) === 'half-written follow-up');
    check('restart restores its mode', (await q("document.getElementById('mode-label').textContent")) === 'Everyday · Think');
    check('the reply keeps its meta line after a restart', (await q("document.querySelector('.msg.assistant .meta').textContent")).startsWith('qwen3.5:4b · Everyday'));
    await shot('restart-restored.png');
    await page.evaluate(`${item('Dinner ideas')}.querySelector('.chat-open').click(); return true`);
    check('the other chat keeps its own draft and mode', await waitFor(() => q("document.getElementById('chat-title').textContent === 'Dinner ideas'"), 3000)
      && (await q("document.getElementById('input').value")) === 'and a dessert?' && (await q("document.getElementById('mode-label').textContent")) === 'Instant');
  });

  // ---- A damaged chat file opens its own recovery panel; the other chats keep working
  const dinner = files.find((n) => JSON.parse(fs.readFileSync(path.join(DATA, 'conversations', n), 'utf8')).title === 'Dinner ideas');
  const dinnerPath = path.join(DATA, 'conversations', dinner);
  fs.writeFileSync(dinnerPath, '{"schema":1,"messages":[');
  fs.writeFileSync(`${dinnerPath}.bak`, 'nope');
  const damaged = [fs.readFileSync(dinnerPath), fs.readFileSync(`${dinnerPath}.bak`)];
  await session(async ({ page, q, shot, list, item }) => {
    await waitFor(async () => (await list()).length === 2, 5000);
    await page.evaluate(`${item('Dinner ideas')}.querySelector('.chat-open').click(); return true`);
    check('a damaged chat shows its recovery panel instead of messages', await waitFor(() => q("!document.getElementById('conv-recovery').hidden"), 3000)
      && (await q("document.getElementById('conv-recovery-problem').textContent")) === "This chat's file and its backup could not be read. Nothing has been changed or deleted.");
    check('the composer is disabled there', await q("document.getElementById('input').disabled"));
    check('its choices are explicit', (await q("[...document.querySelectorAll('#conv-recovery-choices button')].map((b) => b.dataset.choice).join(',')")).endsWith('set-aside'));
    await shot('conversation-recovery.png');
    check('nothing changed before a choice', fs.readFileSync(dinnerPath).equals(damaged[0]) && fs.readFileSync(`${dinnerPath}.bak`).equals(damaged[1]));
    await page.evaluate(`${item('What is a lighthouse for?')}.querySelector('.chat-open').click(); return true`);
    check('the other chat still opens', await waitFor(() => q("document.getElementById('chat-title').textContent === 'What is a lighthouse for?' && document.getElementById('conv-recovery').hidden"), 3000));
    await page.evaluate(`${item('Dinner ideas')}.querySelector('.chat-open').click(); return true`);
    await waitFor(() => q("!document.getElementById('conv-recovery').hidden"), 3000);
    await page.evaluate("document.querySelector('[data-choice=\"set-aside\"]').click(); return true");
    check('"Remove it from the list" removes it and opens a new chat', await waitFor(async () => same(await list(), ['What is a lighthouse for?']), 3000) && (await q("document.getElementById('chat-title').textContent")) === 'New chat');
  });
  const kept = fs.readdirSync(path.join(DATA, 'conversations')).filter((n) => n.startsWith(`${dinner}.set-aside-`) || n.startsWith(`${dinner}.bak.set-aside-`));
  check('its damaged files are kept, renamed, byte-identical', kept.length === 2 && kept.map((n) => fs.readFileSync(path.join(DATA, 'conversations', n))).every((b) => damaged.some((d) => d.equals(b))));
} catch (error) {
  check('e2e run completed', false, error.stack || error.message);
} finally {
  await mock.close();
  if (!process.env.LC_E2E_KEEP) await removeHome(HOME);
  process.exit(finish());
}
