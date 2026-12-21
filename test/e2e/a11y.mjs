// Accessibility e2e (Day 15, Gate 3): axe-core (WCAG 2.0/2.1/2.2 A and AA + best practices) reports 0 violations
// in every state and both themes; the whole app works from the keyboard with a visible focus; shortcuts and the
// shortcuts sheet; the live region hears status changes and finished replies only; 600 px and 200 % zoom work.
//   LC_E2E_HEADLESS=1 node test/e2e/a11y.mjs     (LC_E2E_SHOTS=<dir> saves screenshots)
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { createReport, tempHome, baseEnv, launch, cdp, waitFor, sleep, removeHome } from './harness.mjs';
import { startMockOllama } from './mock-ollama.mjs';

const require = createRequire(import.meta.url);
const AXE = fs.readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8');
const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'];
const HOME = tempHome();
const SHOTS = process.env.LC_E2E_SHOTS;
const { check, finish } = createReport();
const mock = await startMockOllama({ caps: { 'qwen3.5:2b': ['completion'] } });
const scans = [];

let app;
const start = async (url = mock.url, home = HOME) => {
  app = launch(baseEnv(home, url));
  const page = await cdp(await app.ws);
  await page.viewport(1280, 800);
  return page;
};

/** Runs axe on the current page; records and checks 0 violations. */
async function axe(page, label) {
  if (!(await page.evaluate('return typeof window.axe'))?.includes('object')) await page.send('Runtime.evaluate', { expression: AXE });
  const r = await page.evaluate(`const r = await axe.run(document, { runOnly: { type: 'tag', values: ${JSON.stringify(TAGS)} }, resultTypes: ['violations'] });
    return { violations: r.violations.map((v) => ({ id: v.id, impact: v.impact, nodes: v.nodes.slice(0, 3).map((n) => n.target.join(' ') + ' :: ' + (n.failureSummary || '').split('\\n')[1]) })), passes: r.passes.length }`);
  scans.push({ label, violations: r.violations.length });
  check(`axe: 0 violations · ${label}`, r.violations.length === 0, r.violations.map((v) => `${v.id} (${v.impact}): ${v.nodes.join(' | ')}`).join(' ;; ').slice(0, 1500));
}

try {
  let page = await start();
  let q = (expr) => page.evaluate(`return ${expr}`);
  const shot = async (name) => { if (SHOTS) { fs.mkdirSync(SHOTS, { recursive: true }); await page.screenshot(path.join(SHOTS, name)); } };
  const active = () => q("(() => { const a = document.activeElement; return a ? (a.id || a.getAttribute('aria-label') || a.dataset.choice || a.textContent.trim().slice(0, 30) || a.tagName) : '' })()");
  const theme = async (t) => { await page.evaluate(`document.getElementById('export-btn').click(); document.querySelector('[data-theme-choice=${t}]').click(); return true`); await sleep(100); };
  check('app is ready', await waitFor(() => q("document.documentElement.dataset.ready === 'true'")));
  check('focus starts in the message box', (await active()) === 'input');

  // ---- axe in the main states, light and dark
  for (const t of ['light', 'dark']) {
    await theme(t);
    await axe(page, `empty state · ${t}`);
    await page.evaluate("document.getElementById('mode-btn').click(); return true");
    await axe(page, `mode menu open · ${t}`);
    await page.key('Escape');
    await page.evaluate("document.getElementById('export-btn').click(); return true");
    await axe(page, `options menu open · ${t}`);
    await page.key('Escape');
  }
  await theme('light');

  // ---- Keyboard: send, live region, Stop with Escape
  const said = [];
  await page.evaluate("window.__said = []; new MutationObserver(() => { const t = document.getElementById('live').textContent; if (t) window.__said.push(t); }).observe(document.getElementById('live'), { childList: true, characterData: true, subtree: true }); return true");
  await page.evaluate("document.getElementById('input').focus(); return true");
  await page.type('a sample answer please');
  await page.key('Enter', { text: '\r' });
  await waitFor(() => q("document.getElementById('send').getAttribute('aria-label') === 'Send' && document.querySelectorAll('.msg.assistant').length === 1"), 8000);
  await sleep(200);
  said.push(...(await q('window.__said')));
  check('live region: the status change and the finished reply only, never streamed text', JSON.stringify(said) === JSON.stringify(['Responding · qwen3.5:4b', 'Reply finished']), JSON.stringify(said));
  for (const t of ['light', 'dark']) { await theme(t); await axe(page, `chat with Markdown, code, table, link · ${t}`); }
  await theme('light');

  await page.type('please be slow');
  await page.key('Enter', { text: '\r' });
  await waitFor(() => q("document.getElementById('send').getAttribute('aria-label') === 'Stop'"), 3000);
  await sleep(400);
  await axe(page, 'reply streaming');
  await page.key('Escape');
  check('Escape stops the reply', await waitFor(() => q("document.querySelector('.msg.assistant:last-of-type').dataset.status === 'stopped'"), 3000));
  check('focus returns to the message box after a reply ends', await waitFor(async () => (await active()) === 'input', 2000));

  // ---- Shortcuts
  await page.key('k', { ctrl: true });
  check('Ctrl+K focuses search', (await active()) === 'search');
  await page.type('sample');
  check('search finds the chat', await waitFor(() => q("document.querySelectorAll('#chat-items .chat-open.hit').length === 1"), 3000));
  await axe(page, 'search results');
  await page.key('Escape');
  await page.key('b', { ctrl: true });
  check('Ctrl+B hides the sidebar (and focus leaves it)', (await q("document.getElementById('toggle-sidebar').getAttribute('aria-expanded')")) === 'false' && (await active()) === 'input');
  await page.key('b', { ctrl: true });
  check('Ctrl+B shows it again', (await q("document.getElementById('toggle-sidebar').getAttribute('aria-expanded')")) === 'true');
  await page.key('/', { ctrl: true });
  check('Ctrl+/ opens the shortcuts sheet with focus on Close', (await q("document.getElementById('shortcuts').open")) && (await active()) === 'shortcuts-close');
  check('the sheet lists Ctrl+N, Ctrl+K, Ctrl+B and Esc', await q("['New chat', 'Search chats', 'Show or hide the sidebar', 'Stop the reply'].every((t) => document.getElementById('shortcuts').textContent.includes(t))"));
  await axe(page, 'shortcuts sheet');
  await shot('shortcuts.png');
  await page.key('Escape');
  check('Escape closes the sheet; focus back in the message box', !(await q("document.getElementById('shortcuts').open")) && (await active()) === 'input');
  await page.key('m', { ctrl: true });
  check('Ctrl+M opens the mode menu with focus on it', (await active()) === 'mode-menu');
  await page.key('ArrowUp'); await page.key('Enter');
  check('arrows + Enter choose a mode', await waitFor(async () => (await q("document.getElementById('mode-label').textContent")) === 'Instant', 2000), await q("document.getElementById('mode-label').textContent + ' menu hidden: ' + document.getElementById('mode-menu').hidden + ' active: ' + document.activeElement.id"));
  await page.key('n', { ctrl: true });
  check('Ctrl+N starts a new chat', (await q("document.getElementById('chat-title').textContent")) === 'New chat' && (await active()) === 'input');

  // ---- Tab through everything: every stop has a name and a visible focus indicator.
  await page.evaluate("document.body.focus(); document.activeElement.blur(); return true");
  const stops = [];
  for (let i = 0; i < 40; i++) {
    await page.key('Tab');
    const s = await q(`(() => { const a = document.activeElement; if (!a || a === document.body) return null;
      const cs = getComputedStyle(a); const box = a.closest('.composer, .search');
      const ring = (cs.outlineStyle !== 'none' && parseFloat(cs.outlineWidth) >= 2) || (box && getComputedStyle(box).borderColor === getComputedStyle(document.getElementById('send')).backgroundColor);
      const name = a.getAttribute('aria-label') || (a.labels && a.labels[0]?.textContent) || a.textContent.trim();
      return { id: a.id || a.className || a.tagName, name: (name || '').trim().slice(0, 40), ring }; })()`);
    if (!s) continue;
    if (stops.length && s.id === stops[0].id && s.name === stops[0].name) break;
    stops.push(s);
  }
  const ids = stops.map((s) => s.id);
  check('Tab reaches skip link, sidebar, toolbar, transcript and composer', ['skip-link', 'new-chat', 'search', 'toggle-sidebar', 'mode-btn', 'export-btn', 'transcript', 'attach', 'input'].every((id) => ids.includes(id)) && ids.some((id) => /chat-open/.test(id)), ids.join(' > '));
  check('every Tab stop has an accessible name', stops.every((s) => s.name), JSON.stringify(stops.filter((s) => !s.name)));
  check('every Tab stop shows a visible focus indicator', stops.every((s) => s.ring), JSON.stringify(stops.filter((s) => !s.ring)));

  // Options menu by keyboard: theme Dark.
  await page.evaluate("document.getElementById('export-btn').focus(); return true");
  await page.key('Enter', { text: '\r' });
  check('Enter opens the options menu with focus inside it', await q("!document.getElementById('export-menu').hidden && document.getElementById('export-menu').contains(document.activeElement)"));
  for (let i = 0; i < 10 && (await q("document.activeElement.dataset.themeChoice")) !== 'dark'; i++) await page.key('ArrowDown');
  await page.key('Enter', { text: '\r' });
  check('arrows + Enter pick the dark theme; focus back on the button', (await q("document.documentElement.dataset.theme")) === 'dark' && (await active()) === 'export-btn');
  await theme('light');

  // Rename and delete by keyboard, with axe on the dialog.
  await page.evaluate("document.querySelector('.chat-rename').focus(); return true");
  await page.key('Enter', { text: '\r' });
  check('rename opens a labelled field with focus', (await q("document.activeElement.getAttribute('aria-label')")) === 'Chat name');
  await axe(page, 'rename field');
  await page.key('Escape');
  await page.evaluate("document.querySelector('.chat-delete').focus(); return true");
  await page.key('Enter', { text: '\r' });
  check('delete asks first, with focus on Cancel', (await q("document.getElementById('confirm-delete').open")) && (await active()) === 'confirm-cancel');
  await axe(page, 'delete confirmation');
  await page.key('Escape');
  check('Escape cancels and returns focus to the delete button', !(await q("document.getElementById('confirm-delete').open")) && /^Delete /.test(await active()));

  // Link confirmation and a notice with actions.
  await page.evaluate("document.querySelector('.chat-open').click(); return true");
  await waitFor(() => q("!!document.querySelector('.msg.assistant .body a') && document.activeElement.id === 'input'"), 3000);
  await page.evaluate("document.querySelector('.msg.assistant .body a').focus(); return true");
  await page.key('Enter', { text: '\r' });
  check('a link opens its confirmation from the keyboard', await waitFor(() => q("document.getElementById('confirm-link').open"), 2000));
  await axe(page, 'link confirmation');
  await page.key('Escape');
  await page.evaluate("document.getElementById('new-chat').click(); return true");
  await page.evaluate(`const dt = new DataTransfer(); dt.items.add(new File([new Uint8Array([${[...require('../fixtures/png.cjs').circlePng({ width: 32, height: 32 })].join(',')}])], 'dot.png', { type: 'image/png' }));
    document.getElementById('input').dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })); return true`);
  await waitFor(() => q("document.querySelectorAll('#attachments img[src^=\"blob:\"]').length === 1"), 3000);
  await page.evaluate("document.getElementById('input').focus(); return true");
  await page.key('Enter', { text: '\r' });
  await waitFor(() => q("!document.getElementById('notice').hidden"), 3000);
  for (const t of ['light', 'dark']) { await theme(t); await axe(page, `attachment + "can't read images" notice · ${t}`); }
  await theme('light');

  // ---- 600 px with the sidebar overlay, and 200 % zoom (a 1280×800 window at 2× is 640×400 CSS pixels)
  await page.viewport(600, 800);
  await sleep(400);
  check('600 px: no horizontal scroll', await q('document.documentElement.scrollWidth <= 600'));
  await axe(page, '600 px');
  await page.evaluate("document.getElementById('toggle-sidebar').click(); return true");
  await sleep(300);
  await axe(page, '600 px with the sidebar open');
  await page.key('Escape');
  check('Escape closes the narrow sidebar overlay', (await q("document.getElementById('toggle-sidebar').getAttribute('aria-expanded')")) === 'false');
  await page.send('Emulation.setDeviceMetricsOverride', { width: 640, height: 400, deviceScaleFactor: 2, mobile: false });
  await sleep(400);
  const zoom = await q(`(() => { const c = document.getElementById('composer').getBoundingClientRect(); const s = document.getElementById('send').getBoundingClientRect();
    return { scrollW: document.documentElement.scrollWidth, composerVisible: c.bottom <= innerHeight + 1 && c.top >= 0, sendW: s.width, toolbar: document.querySelector('.toolbar').getBoundingClientRect().height }; })()`);
  check('200 % zoom: no horizontal scroll, composer fully visible, 44 px Send, 52 px toolbar', zoom.scrollW <= 640 && zoom.composerVisible && zoom.sendW >= 44 && zoom.toolbar === 52, JSON.stringify(zoom));
  await shot('zoom-200.png');
  await axe(page, '200 % zoom');
  await page.evaluate("document.getElementById('mode-btn').click(); return true");
  check('200 % zoom: the mode menu fits on screen', await q("(() => { const r = document.getElementById('mode-menu').getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth; })()"));
  await page.key('Escape');
  await page.evaluate("document.getElementById('notice-close').click(); document.querySelector('.attachment-remove').click(); document.getElementById('mode-btn').click(); document.querySelector('[data-mode=everyday]').click(); document.getElementById('input').focus(); return true");
  await page.type('hello at 200 percent');
  await page.key('Enter', { text: '\r' });
  check('200 % zoom: a message can be sent and read', await waitFor(() => q("document.querySelector('.msg.assistant:last-of-type')?.dataset.status === 'done'"), 6000));
  await page.evaluate('window.__stillHere = 1; return true');
  await page.key('r', { ctrl: true });
  await sleep(800);
  check('Ctrl+R does not reload the page (Electron\'s default menu is replaced)', (await q('window.__stillHere')) === 1);
  check('no uncaught page errors', page.problems.length === 0, page.problems.slice(0, 2).join(' | '));
  page.close();
  await app.exited;

  // ---- Offline and recovery screens
  page = await start('http://127.0.0.1:9');
  q = (expr) => page.evaluate(`return ${expr}`);
  await waitFor(() => q("document.documentElement.dataset.ready === 'true' && !document.getElementById('notice').hidden"));
  await axe(page, 'Ollama offline');
  page.close();
  await app.exited;
  const RHOME = tempHome();
  const data = path.join(RHOME, '.local/share/local-chat');
  fs.mkdirSync(data, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(data, 'index.json'), '{ damaged');
  fs.writeFileSync(path.join(data, 'index.json.bak'), 'also damaged');
  page = await start(mock.url, RHOME);
  q = (expr) => page.evaluate(`return ${expr}`);
  await waitFor(() => q("document.documentElement.dataset.store === 'recovery'"));
  check('recovery screen: focus on the first choice', (await q("document.activeElement.dataset.choice")) === 'start-empty');
  await axe(page, 'recovery screen');
  page.close();
  await app.exited;
  await removeHome(RHOME);
  console.log(`\naxe scans: ${scans.length}, total violations: ${scans.reduce((n, s) => n + s.violations, 0)}`);
} catch (error) {
  check('e2e run completed', false, error.stack || error.message);
  app?.killTree();
} finally {
  await mock.close();
  if (!process.env.LC_E2E_KEEP) await removeHome(HOME);
  process.exit(finish());
}
