// Design system e2e (Day 14): tokens and themes (system, light and dark override, persisted), system UI and mono
// fonts, translucent toolbar with an opaque fallback, reduced motion, collapsible sidebar, the llama in all eight
// states driven by real app state, and screenshots light/dark at 1280 and 600 px.
//   LC_E2E_HEADLESS=1 node test/e2e/design.mjs     (LC_E2E_SHOTS=<dir> saves screenshots)
import fs from 'node:fs';
import path from 'node:path';
import { createReport, tempHome, baseEnv, launch, cdp, waitFor, sleep, removeHome } from './harness.mjs';
import { startMockOllama } from './mock-ollama.mjs';

const HOME = tempHome();
const SHOTS = process.env.LC_E2E_SHOTS;
const { check, finish } = createReport();
const mock = await startMockOllama();
const SLEEP_MS = 2500;

let app;
const start = async (url = mock.url) => {
  app = launch({ ...baseEnv(HOME, url), LC_E2E_SLEEP_MS: String(SLEEP_MS) });
  const page = await cdp(await app.ws);
  await page.viewport(1280, 800);
  await sleep(400);
  return page;
};
try {
  let page = await start();
  let q = (expr) => page.evaluate(`return ${expr}`);
  const shot = async (name, clip) => { if (SHOTS) { fs.mkdirSync(SHOTS, { recursive: true }); await page.screenshot(path.join(SHOTS, name), clip); } };
  const bg = (sel = 'body') => q(`getComputedStyle(document.querySelector('${sel}')).backgroundColor`);
  const mascot = () => q("document.querySelector('.toolbar-mascot .mascot').dataset.state");
  const mascotShot = async (state) => shot(`mascot-${state}.png`, { x: 256, y: 0, width: 420, height: 52 });
  const menu = async (sel) => { await page.evaluate(`document.getElementById('export-btn').click(); document.querySelector('${sel}').click(); return true`); };
  check('app is ready', await waitFor(() => q("document.documentElement.dataset.ready === 'true'")));

  // ---- Fonts, icons, tokens
  check('Inter is the text font, with the system UI font as fallback', /^"?Inter"?, system-ui/.test(await q('getComputedStyle(document.body).fontFamily')));
  const inter = await page.evaluate(`await document.fonts.ready; await document.fonts.load('15px Inter', 'Hola, ¿qué tal? ñ'); await document.fonts.load('italic 15px Inter', 'a');
    return { regular: document.fonts.check('15px Inter', 'ñ'), italic: document.fonts.check('italic 15px Inter', 'a'),
      loaded: [...document.fonts].filter((f) => f.family.replace(/"/g, '') === 'Inter' && f.status === 'loaded').length }`);
  check('bundled Inter loads under the CSP (regular and italic, Spanish letters)', inter.regular && inter.italic && inter.loaded >= 2, JSON.stringify(inter));
  check('monospace font for tags and code', /monospace/.test(await q("getComputedStyle(document.getElementById('mode-tag')).fontFamily")));
  check('all icons are inline SVG (no icon fonts, no image files)', await q("[...document.querySelectorAll('svg')].length > 10 && !document.querySelector('img[src$=\".svg\"], use[href^=\"http\"], link[rel=icon]')"));
  // The light accent is expected, so don't depend on the machine's colour scheme.
  await page.media({ 'prefers-color-scheme': 'light' });
  check('one accent: Send uses --accent', (await q("getComputedStyle(document.getElementById('send')).backgroundColor")) === 'rgb(59, 111, 104)');

  // ---- System theme follows prefers-color-scheme; the override wins.
  await page.media({ 'prefers-color-scheme': 'light' });
  check('system theme, light: white background', (await bg()) === 'rgb(255, 255, 255)');
  await page.media({ 'prefers-color-scheme': 'dark' });
  check('system theme, dark: dark background', (await bg()) === 'rgb(30, 30, 32)');
  await menu('[data-theme-choice=light]');
  check('override Light wins over a dark system', (await bg()) === 'rgb(255, 255, 255)' && (await q("document.documentElement.dataset.theme")) === 'light');
  await menu('[data-theme-choice=dark]');
  check('override Dark', (await bg()) === 'rgb(30, 30, 32)' && (await q("getComputedStyle(document.documentElement).colorScheme")) === 'dark');
  await page.media({ 'prefers-color-scheme': 'light' });
  check('override Dark holds on a light system', (await bg()) === 'rgb(30, 30, 32)');
  await page.evaluate("document.getElementById('export-btn').click(); return true");
  check('the menu marks the chosen theme', (await q("document.querySelector('[data-theme-choice=dark]').getAttribute('aria-checked')")) === 'true' && (await q("document.querySelectorAll('[data-theme-choice][aria-checked=true]').length")) === 1);
  await page.key('Escape');

  // ---- Translucent toolbar with an opaque fallback
  const blur = await q("getComputedStyle(document.querySelector('.toolbar')).backdropFilter");
  const tbBg = await q("getComputedStyle(document.querySelector('.toolbar')).backgroundColor");
  check('toolbar is translucent with a blur where supported', /blur\(20px\)/.test(blur) && /rgba\(30, 30, 32, 0\.72\)/.test(tbBg), `${blur} ${tbBg}`);
  await page.media({ 'prefers-reduced-transparency': 'reduce' });
  const opaque = await q("[getComputedStyle(document.querySelector('.toolbar')).backdropFilter, getComputedStyle(document.querySelector('.toolbar')).backgroundColor]");
  check('reduced transparency: opaque toolbar, no blur', opaque[0] === 'none' && opaque[1] === 'rgb(30, 30, 32)', opaque.join(' '));
  await page.media({ 'prefers-contrast': 'more' });
  check('more contrast: opaque toolbar', (await q("getComputedStyle(document.querySelector('.toolbar')).backdropFilter")) === 'none');
  await page.media({});
  check('the full-width sidebar is opaque', (await bg('.sidebar')) === 'rgb(40, 40, 43)');
  check('the transcript scrolls under the toolbar', (await q("parseFloat(getComputedStyle(document.getElementById('transcript')).paddingTop)")) >= 52 && (await q("getComputedStyle(document.querySelector('.toolbar')).position")) === 'absolute');

  // ---- Empty state, light/dark × 1280/600
  check('empty state: mascot, heading and four suggestions', await q("!!document.querySelector('#empty .mascot') && document.querySelectorAll('.suggestion').length === 4"));
  await shot('empty-dark-1280.png');
  await page.viewport(600, 800);
  await sleep(200);
  check('600 px: sidebar collapses, no horizontal scroll', await q("document.documentElement.scrollWidth <= 600 && document.getElementById('toggle-sidebar').getAttribute('aria-expanded') === 'false'"));
  await shot('empty-dark-600.png');
  await menu('[data-theme-choice=light]');
  await shot('empty-light-600.png');
  await page.viewport(1280, 800);
  await sleep(400);
  await shot('empty-light-1280.png');

  // Suggestions fill the box (and pick a mode) without sending.
  await page.evaluate("document.querySelector('.suggestion[data-mode=everyday-think]').click(); return true");
  check('a suggestion fills the box, picks its mode, and sends nothing', (await q("document.getElementById('input').value")) === 'Work through this step by step: ' && (await q("document.getElementById('mode-label').textContent")) === 'Everyday · Think' && mock.chats.length === 0);
  await page.evaluate("document.getElementById('input').value = ''; document.getElementById('input').dispatchEvent(new Event('input')); document.getElementById('mode-btn').click(); document.querySelector('[data-mode=everyday]').click(); return true");

  // ---- Mascot states, each from a real scenario
  check('mascot: ready (Ollama up, idle)', (await mascot()) === 'ready');
  await mascotShot('ready');
  await page.evaluate("document.getElementById('input').focus(); return true");
  await page.type('warmup please');
  await page.key('Enter', { text: '\r' });
  check('mascot: eating (model loading, before the first token)', await waitFor(async () => (await mascot()) === 'eating', 1200));
  await mascotShot('eating');
  check('mascot: talking (answer streaming)', await waitFor(async () => (await mascot()) === 'talking', 4000));
  await mascotShot('talking');
  await waitFor(() => q("document.getElementById('send').getAttribute('aria-label') === 'Send'"), 8000);
  check('…back to ready when the reply is done', await waitFor(async () => (await mascot()) === 'ready', 2000));
  // Transcript screenshots with Markdown and code.
  await page.type('a sample answer please');
  await page.key('Enter', { text: '\r' });
  await waitFor(() => q("document.getElementById('send').getAttribute('aria-label') === 'Send' && document.querySelectorAll('.msg.assistant').length === 2"), 8000);
  await shot('chat-light-1280.png');
  await page.viewport(600, 800);
  await sleep(400);
  await shot('chat-light-600.png');
  await menu('[data-theme-choice=dark]');
  await shot('chat-dark-600.png');
  await page.viewport(1280, 800);
  await sleep(400);
  await shot('chat-dark-1280.png');
  await menu('[data-theme-choice=light]');

  await page.evaluate("document.getElementById('mode-btn').click(); document.querySelector('[data-mode=everyday-think]').click(); return true");
  await page.type('think about it');
  await page.key('Enter', { text: '\r' });
  check('mascot: thinking (thinking tokens arriving)', await waitFor(async () => (await mascot()) === 'thinking', 3000));
  await mascotShot('thinking');
  await waitFor(() => q("document.getElementById('send').getAttribute('aria-label') === 'Send'"), 10000);
  await page.evaluate("document.getElementById('mode-btn').click(); document.querySelector('[data-mode=everyday]').click(); return true");

  mock.psPartial = true;
  const psBefore = mock.requests.filter((r) => r.url === '/api/ps').length;
  await page.type('slow and heavy');
  await page.key('Enter', { text: '\r' });
  check('mascot: sweating (/api/ps: model partly on the CPU)', await waitFor(async () => (await mascot()) === 'sweating', 4000));
  await sleep(1500);
  check('/api/ps is asked once per turn, not polled', mock.requests.filter((r) => r.url === '/api/ps').length - psBefore === 1);
  await mascotShot('sweating');
  mock.psPartial = false;
  await page.key('Escape');
  check('mascot: stopped (Escape stopped the reply)', await waitFor(async () => (await mascot()) === 'stopped', 3000) && (await q(`document.querySelector('.msg.assistant:last-of-type').dataset.status`)) === 'stopped');
  await mascotShot('stopped');

  check('mascot: sleeping after the idle time with no input (one timeout)', await waitFor(async () => (await mascot()) === 'sleeping', SLEEP_MS + 3000));
  await mascotShot('sleeping');
  await page.key('Shift');
  check('…any input wakes it', await waitFor(async () => (await mascot()) !== 'sleeping', 1000));

  // Paused while the window is hidden; static under reduced motion.
  await page.evaluate("Object.defineProperty(document, 'hidden', { configurable: true, get: () => true }); document.dispatchEvent(new Event('visibilitychange')); return true");
  check('animations pause while the window is hidden', (await q("getComputedStyle(document.querySelector('.toolbar-mascot .mascot')).animationPlayState")) === 'paused' && (await q("document.documentElement.classList.contains('window-hidden')")));
  await page.evaluate("Object.defineProperty(document, 'hidden', { configurable: true, get: () => false }); document.dispatchEvent(new Event('visibilitychange')); return true");
  await page.evaluate("document.querySelector('.toolbar-mascot .mascot').dataset.state = 'talking'; return true");
  const animNow = await q("getComputedStyle(document.querySelector('.toolbar-mascot .mascot .mouth-open')).animationName");
  await page.media({ 'prefers-reduced-motion': 'reduce' });
  const animReduced = await q("getComputedStyle(document.querySelector('.toolbar-mascot .mascot .mouth-open')).animationName");
  check('reduced motion: the llama is static (it animates otherwise)', animNow === 'talk' && animReduced === 'none', `${animNow} → ${animReduced}`);
  await page.media({ 'prefers-reduced-motion': 'no-preference' });
  await page.evaluate("document.getElementById('new-chat').click(); return true");
  await waitFor(async () => (await mascot()) === 'ready', 2000);
  await sleep(300);
  const running = await q("document.getAnimations().filter((a) => a.playState === 'running' && a.effect?.getComputedTiming().iterations === Infinity).length");
  check('idle (ready): no endless animation is running, so the window draws no frames while idle', running === 0, `${running} running`);
  await page.evaluate("window.__blinks = 0; new MutationObserver(() => { if (document.querySelector('.toolbar-mascot .mascot').classList.contains('blink')) window.__blinks++; }).observe(document.querySelector('.toolbar-mascot .mascot'), { attributes: true, attributeFilter: ['class'] }); return true");
  // This suite's sleep timeout is 2.5 s (a sleeping llama does not blink): keep it awake while waiting.
  check('…and it still blinks now and then', await waitFor(async () => { await page.key('Shift'); return q('window.__blinks > 0'); }, 12000));

  // Sidebar collapse
  await page.evaluate("document.getElementById('toggle-sidebar').click(); return true");
  await sleep(300);
  check('the sidebar collapses with its button', (await q("document.querySelector('.main').getBoundingClientRect().x")) < 1 && (await q("getComputedStyle(document.querySelector('.sidebar')).visibility")) === 'hidden' && (await q("document.getElementById('toggle-sidebar').getAttribute('aria-expanded')")) === 'false');
  await shot('sidebar-collapsed-light-1280.png');
  await page.evaluate("document.getElementById('toggle-sidebar').click(); return true");

  // Mascot off (a setting), kept after restart with the theme.
  await menu('#mascot-toggle');
  check('the llama can be turned off', (await q("getComputedStyle(document.querySelector('.toolbar-mascot')).display")) === 'none' && (await q("document.getElementById('mascot-toggle').getAttribute('aria-checked')")) === 'false');
  await menu('[data-theme-choice=dark]');
  await sleep(500);
  check('no uncaught page errors', page.problems.length === 0, page.problems.slice(0, 2).join(' | '));
  page.close();
  await app.exited;

  // ---- Restart: theme and mascot setting persist. Then Ollama offline: confused.
  page = await start('http://127.0.0.1:9');
  q = (expr) => page.evaluate(`return ${expr}`);
  await waitFor(() => q("document.documentElement.dataset.ready === 'true'"));
  check('after a restart the theme (dark) and the llama setting (off) are kept', (await q("document.documentElement.dataset.theme")) === 'dark' && (await q("document.documentElement.dataset.mascot")) === 'off');
  await page.evaluate("document.getElementById('export-btn').click(); document.getElementById('mascot-toggle').click(); return true");
  check('mascot: confused (Ollama not running)', await waitFor(async () => (await mascot()) === 'confused', 3000));
  await mascotShot('confused');
  page.close();
  await app.exited;
} catch (error) {
  check('e2e run completed', false, error.stack || error.message);
  app?.killTree();
} finally {
  await mock.close();
  if (!process.env.LC_E2E_KEEP) await removeHome(HOME);
  process.exit(finish());
}
