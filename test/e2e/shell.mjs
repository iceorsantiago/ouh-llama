// Window shell and turn states e2e (Days 4–5): the real app in a throwaway HOME against an in-process mock Ollama that streams
// NDJSON slowly. Checks the mode menu, connection pill, composer keys, Send → Stop, streaming, thinking, stop,
// errors and the offline state. Never reaches the real Ollama.
//   LC_E2E_HEADLESS=1 node test/e2e/shell.mjs
//   LC_E2E_SHOTS=<dir>  also save screenshots there
import fs from 'node:fs';
import path from 'node:path';
import { createReport, tempHome, baseEnv, launch, cdp, waitFor, sleep, removeHome } from './harness.mjs';
import { startMockOllama } from './mock-ollama.mjs';

const HOME = tempHome();
const SHOTS = process.env.LC_E2E_SHOTS;
const { check, finish } = createReport();

// ---- Mock Ollama (test/e2e/mock-ollama.mjs)
const mock = await startMockOllama();
const { chats } = mock;
const PORT = mock.port;

let app;
try {
  app = launch(baseEnv(HOME, `http://127.0.0.1:${PORT}`));
  const page = await cdp(await app.ws);
  const q = (expr) => page.evaluate(`return ${expr}`);
  const shot = async (name) => { if (SHOTS) { fs.mkdirSync(SHOTS, { recursive: true }); await page.screenshot(path.join(SHOTS, name)); } };
  const lastAssistant = `document.querySelector('.msg.assistant:last-of-type')`;

  check('app is ready', await waitFor(() => q("document.documentElement.dataset.ready === 'true'")));
  check('connection pill says Ollama is running on 127.0.0.1', await waitFor(() => q("document.getElementById('conn-text').textContent === 'Ollama running · 127.0.0.1'")));
  check('toolbar shows the default mode with its exact tag', (await q("document.getElementById('mode-label').textContent + ' ' + document.getElementById('mode-tag').textContent")) === 'Everyday qwen3.5:4b');
  check('window is frameless with our own labelled window controls', (await q("[...document.querySelectorAll('[data-window]')].map((b) => b.getAttribute('aria-label')).join(',')")) === 'Minimize,Maximize,Close');
  await shot('empty.png');

  // Mode menu
  await page.evaluate("document.getElementById('mode-btn').click(); return true");
  const menu = await q("[...document.querySelectorAll('#mode-menu [role=option]')].map((li) => [li.querySelector('.mode-name').textContent, li.querySelector('.mode-tag').textContent, [...li.querySelectorAll('.chip')].map((c) => c.textContent).join('/')])");
  check('mode menu lists the 4 presets with exact tags', JSON.stringify(menu.map((m) => m.slice(0, 2))) === JSON.stringify([['Instant', 'qwen3.5:2b'], ['Everyday', 'qwen3.5:4b'], ['Everyday · Think', 'qwen3.5:4b'], ['High Effort', 'qwen3.5:9b']]), JSON.stringify(menu));
  check('capability chips come from /api/show (text/images/thinking/agent)', menu.every((m) => m[2] === 'text/images/thinking/agent'));
  check('menu has focus and marks the current mode', (await q("document.activeElement.id")) === 'mode-menu' && (await q("document.querySelector('[aria-selected=true]').dataset.mode")) === 'everyday');
  await shot('mode-menu.png');
  await page.key('ArrowDown'); await page.key('Enter');
  check('keyboard: ArrowDown + Enter picks Everyday · Think and closes the menu', (await q("document.getElementById('mode-label').textContent")) === 'Everyday · Think' && (await q("document.getElementById('mode-menu').hidden")) && (await q("document.activeElement.id")) === 'mode-btn');
  await page.evaluate("document.getElementById('mode-btn').click(); return true");
  await page.key('Escape');
  check('Escape closes the menu without changing the mode', (await q("document.getElementById('mode-menu').hidden")) && (await q("document.getElementById('mode-label').textContent")) === 'Everyday · Think');

  // Composer keys
  await page.evaluate("document.getElementById('input').focus(); return true");
  await page.type('first line');
  await page.key('Enter', { shift: true, text: '\r' });
  await page.type('second line');
  check('Shift+Enter adds a new line and does not send', (await q("document.getElementById('input').value")) === 'first line\nsecond line' && chats.length === 0);
  await page.evaluate(`const i = document.getElementById('input');
    i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true }));
    i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 229, bubbles: true, cancelable: true })); return true`);
  await sleep(200);
  check('Enter during IME composition does not send', chats.length === 0 && (await q("document.querySelectorAll('.msg').length")) === 0);
  await page.evaluate("document.getElementById('input').value = ''; document.getElementById('input').dispatchEvent(new Event('input')); return true");
  check('Send is disabled for an empty message', await q("document.getElementById('send').disabled"));

  // Thinking turn
  await page.type('What is 17*3?');
  await page.key('Enter', { text: '\r' });
  check('Enter sends and Send becomes Stop', await waitFor(() => q("document.getElementById('send').getAttribute('aria-label') === 'Stop'"), 3000));
  check('status line says Thinking with the model', await waitFor(() => q("document.getElementById('turn-status-text').textContent === 'Thinking · qwen3.5:4b'"), 3000));
  check('request used the exact tag and think flag', chats[0]?.model === 'qwen3.5:4b' && chats[0]?.think === true && chats[0]?.options?.num_ctx === 4096 && chats[0]?.stream === true);
  check('thinking block is collapsed while it streams', await q(`${lastAssistant}.querySelector('details.thinking').open === false && !${lastAssistant}.querySelector('details.thinking').hidden`));
  const samples = [];
  await waitFor(async () => { samples.push(await q(`${lastAssistant}.querySelector('.body').textContent.length`)); return q("document.getElementById('send').getAttribute('aria-label') === 'Send'"); }, 10000);
  const growing = samples.filter((n, i) => i && n > samples[i - 1]).length;
  check('reply streams into the window (text grew in several steps)', growing >= 3, `samples ${samples.join(',')}`);
  check('final reply text is exact, emoji included', (await q(`${lastAssistant}.querySelector('.body').textContent`)) === 'Hola 😀, this reply streams in small pieces.');
  check('thinking label becomes "Thought for N s"', /^Thought for \d+ s$/.test(await q(`${lastAssistant}.querySelector('details.thinking summary').textContent`)));
  check('meta line shows model · mode · thinking · tok/s', /^qwen3\.5:4b · Everyday · Think · \d+ s thinking · 30 tok\/s$/.test(await q(`${lastAssistant}.querySelector('.meta').textContent`)), await q(`${lastAssistant}.querySelector('.meta').textContent`));
  check('Stop becomes Send again and the status line clears', (await q("document.getElementById('turn-status').hidden")) && (await q("document.activeElement.id")) === 'input');
  await shot('reply.png');

  // Stop mid-stream (Everyday, no thinking)
  await page.evaluate("document.getElementById('mode-btn').click(); document.querySelector('[data-mode=everyday]').click(); return true");
  await page.type('please be slow');
  await page.key('Enter', { text: '\r' });
  check('second turn sends the whole history', await waitFor(() => chats.length === 2) && chats[1].messages.map((m) => m.role).join(',') === 'user,assistant,user' && chats[1].think === false);
  await waitFor(() => q(`${lastAssistant}.querySelector('.body').textContent.length > 40`), 5000);
  await shot('streaming.png');
  await page.evaluate("document.getElementById('send').click(); return true");
  check('Stop ends the turn as Stopped', await waitFor(() => q(`${lastAssistant}.querySelector('.meta').textContent.endsWith('Stopped')`), 5000));
  const partial = await q(`${lastAssistant}.querySelector('.body').textContent`);
  check('stopped reply keeps its partial text', partial.length > 40 && partial.length < 400, `${partial.length} chars`);
  check('mock saw the connection close (generation stopped)', await waitFor(() => mock.closedEarly === 1, 3000));
  await sleep(400);
  check('no text arrives after Stop', (await q(`${lastAssistant}.querySelector('.body').textContent`)) === partial);

  // Error mid-stream
  await page.type('this will fail');
  await page.key('Enter', { text: '\r' });
  check('an Ollama error mid-stream is shown with the partial reply kept', await waitFor(() => q(`!${lastAssistant}.querySelector('.error').hidden`), 5000)
    && (await q(`${lastAssistant}.querySelector('.error').textContent`)) === 'Ollama reported an error during the reply. (model runner has unexpectedly stopped)'
    && (await q(`${lastAssistant}.querySelector('.body').textContent`)) === 'Partial ');

  check('a failed reply offers Copy (its partial text) and Retry', await q(`[...${lastAssistant}.querySelectorAll('.reply-actions button')].map((b) => b.textContent).join(',') === 'Copy,Retry'`));
  check('only the last reply has Retry', (await q("document.querySelectorAll('.reply-actions .retry').length")) === 1);

  // Retry replaces the failed reply and re-sends the same user turn once
  const usersBefore = await q("document.querySelectorAll('.msg.user').length");
  const sentBefore = chats.length;
  await page.evaluate(`${lastAssistant}.querySelector('button.retry').click(); return true`);
  check('Retry streams a new reply in place of the failed one', await waitFor(() => q(`${lastAssistant}.dataset.status === 'done'`), 5000)
    && (await q(`${lastAssistant}.querySelector('.body').textContent`)) === 'Recovered on retry.' && (await q(`${lastAssistant}.querySelector('.error').hidden`)));
  check('Retry does not duplicate the user turn', (await q("document.querySelectorAll('.msg.user').length")) === usersBefore && (await q("document.querySelectorAll('.msg').length")) === usersBefore * 2);
  const retried = chats[sentBefore];
  check('the retry request ends with that user turn and leaves out the failed partial', chats.length === sentBefore + 1 && retried.messages.at(-1).content === 'this will fail'
    && retried.messages.filter((m) => m.content === 'this will fail').length === 1 && !retried.messages.some((m) => m.content === 'Partial '), JSON.stringify(retried?.messages.map((m) => m.role)));

  // Thinking that uses the whole context: no answer, so the reply says why instead of looking finished
  await page.evaluate("document.getElementById('mode-btn').click(); document.querySelector('[data-mode=everyday-think]').click(); document.getElementById('input').focus(); return true");
  await page.type('please overthink this');
  await page.key('Enter', { text: '\r' });
  check('a reply cut off at the context limit with no answer explains itself and offers Retry', await waitFor(() => q(`${lastAssistant}.dataset.status === 'done'`), 5000)
    && (await q(`${lastAssistant}.querySelector('.error').textContent`)) === 'qwen3.5:4b used the whole context thinking and wrote no answer. Retry, ask a narrower question, or use a mode without thinking.'
    && (await q(`${lastAssistant}.querySelector('.meta').textContent`)).endsWith('Cut off at the context limit') && (await q(`!!${lastAssistant}.querySelector('button.retry')`)),
    await q(`${lastAssistant}.querySelector('.meta').textContent`));
  await shot('cut-off.png');
  await page.evaluate("document.getElementById('mode-btn').click(); document.querySelector('[data-mode=everyday]').click(); document.getElementById('input').focus(); return true");

  // Double submit: two Enters in a row start one turn; New chat is disabled meanwhile
  const sent2 = chats.length;
  await page.type('two enters');
  await page.key('Enter', { text: '\r' });
  await page.key('Enter', { text: '\r' });
  await page.evaluate("document.getElementById('send').click(); return true"); // this one is Stop
  await waitFor(() => q("document.getElementById('send').getAttribute('aria-label') === 'Send'"), 5000);
  check('double Enter sends one request and adds one user turn', chats.length === sent2 + 1 && (await q("[...document.querySelectorAll('.msg.user')].filter((m) => m.textContent === 'two enters').length")) === 1);
  await page.type('slow again');
  await page.key('Enter', { text: '\r' });
  // Day 8: chats are independent, so New chat stays available during a reply (switching mid-stream: chat.mjs).
  check('New chat stays available while a reply streams', await waitFor(() => q("document.getElementById('send').getAttribute('aria-label') === 'Stop'"), 3000) && !(await q("document.getElementById('new-chat').disabled")));
  await page.evaluate("document.getElementById('send').click(); return true");
  await waitFor(() => q("document.getElementById('send').getAttribute('aria-label') === 'Send'"), 5000);

  // A turn main refuses (too long for the context) is rolled back and the text goes back to the draft
  const msgCount = await q("document.querySelectorAll('.msg').length");
  const sent3 = chats.length;
  const huge = 'word '.repeat(2000);
  await page.evaluate(`const i = document.getElementById('input'); i.value = ${JSON.stringify(huge)}; i.dispatchEvent(new Event('input')); return true`);
  await page.key('Enter', { text: '\r' });
  check('a refused turn shows why, keeps the draft and adds nothing', await waitFor(() => q("!document.getElementById('notice').hidden && document.getElementById('notice-text').textContent.startsWith('That message is too long')"), 3000)
    && (await q("document.getElementById('input').value")) === huge && (await q("document.querySelectorAll('.msg').length")) === msgCount && chats.length === sent3);
  await page.evaluate("document.getElementById('notice-close').click(); const i = document.getElementById('input'); i.value = ''; i.dispatchEvent(new Event('input')); return true");

  // Missing model: blocked before sending, with the action that fixes it
  mock.installed = ['qwen3.5:2b', 'qwen3.5:4b'];
  await page.evaluate("window.dispatchEvent(new Event('focus')); return true");
  await waitFor(() => q("document.querySelector('[data-mode=high-effort] .chip.warn')?.textContent === 'not installed'"), 5000);
  await page.evaluate("document.getElementById('mode-btn').click(); document.querySelector('[data-mode=high-effort]').click(); return true");
  await page.type('needs the big model');
  await page.key('Enter', { text: '\r' });
  check('missing model: notice names the tag and offers Install or another mode; draft kept; nothing sent', await waitFor(() => q("document.getElementById('notice-text').textContent.startsWith(\"High Effort needs qwen3.5:9b, which isn't installed\")"), 3000)
    && (await q("document.getElementById('notice-action').textContent")) === 'Install qwen3.5:9b' && (await q("document.getElementById('notice-action-2').textContent")) === 'Choose another mode' && (await q("document.getElementById('input').value")) === 'needs the big model' && chats.length === sent3);
  await shot('missing-model.png');
  await page.evaluate("document.getElementById('notice-action-2').click(); return true");
  check('the action opens the mode menu', !(await q("document.getElementById('mode-menu').hidden")));
  await page.evaluate("document.querySelector('[data-mode=everyday]').click(); return true");
  check('choosing an installed mode clears the notice', await q("document.getElementById('notice').hidden"));

  // Ollama goes away without the app noticing: the turn fails with Check again + Retry
  await mock.close();
  await page.evaluate("document.getElementById('input').focus(); return true");
  await page.key('Enter', { text: '\r' });
  check('a turn to a stopped Ollama fails with "not running", Check again and Retry', await waitFor(() => q(`${lastAssistant}.querySelector('.error')?.textContent === 'Ollama is not running on this computer.'`), 5000)
    && (await q(`[...${lastAssistant}.querySelectorAll('.reply-actions button')].map((b) => b.textContent).join(',')`)) === 'Check again,Retry');
  check('the pill and the notice name the state and the next step', await waitFor(() => q("document.getElementById('conn-text').textContent === \"Ollama isn't running · Start it with: systemctl start ollama\""), 8000)
    && await waitFor(() => q("document.getElementById('notice-text').textContent === \"Ollama isn't running. Start it with: systemctl start ollama\""), 3000));
  await page.type('anyone there?');
  await page.key('Enter', { text: '\r' });
  await sleep(500);
  check('sending while offline is blocked, keeps the draft and re-enables Send', (await q("document.getElementById('input').value")) === 'anyone there?'
    && !(await q("[...document.querySelectorAll('.msg.user')].some((m) => m.textContent === 'anyone there?')")) && (await q("document.getElementById('send').getAttribute('aria-label') === 'Send' && !document.getElementById('send').disabled")));
  await shot('offline.png');

  check('no uncaught page errors', page.problems.length === 0, page.problems.slice(0, 2).join(' | '));
  page.close();
  await app.exited;
  const logText = fs.readFileSync(path.join(HOME, '.local', 'state', 'local-chat', 'logs', 'main.log'), 'utf8');
  check('log has chat end entries but no prompt or reply text', /"msg":"chat end"/.test(logText) && !/17\*3|Hola|slow|fail|anyone/.test(logText));
} catch (error) {
  check('e2e run completed', false, error.stack || error.message);
  app?.killTree();
} finally {
  try { await mock.close(); } catch {}
  if (!process.env.LC_E2E_KEEP) await removeHome(HOME);
  process.exit(finish());
}
