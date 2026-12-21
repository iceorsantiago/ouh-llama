// Front-end spec e2e (after Day 19): the sunrise/sunset theme with its location dialog, the interactive llama and
// the Think chip, in the real app against the mock Ollama, in a throwaway HOME.
//   LC_E2E_HEADLESS=1 node test/e2e/frontend.mjs     (LC_E2E_SHOTS=<dir> saves screenshots)
import fs from 'node:fs';
import path from 'node:path';
import { createReport, tempHome, baseEnv, launch, cdp, waitFor, sleep, removeHome } from './harness.mjs';
import { startMockOllama } from './mock-ollama.mjs';
import { sunTheme } from '../../src/renderer/sun.js';
import { hoursTheme } from '../../src/renderer/hours.js';
import { createRequire } from 'node:module';

const AXE = fs.readFileSync(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8');
const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'];

const HOME = tempHome();
const SHOTS = process.env.LC_E2E_SHOTS;
const { check, finish } = createReport();
const mock = await startMockOllama();
// A fixed time zone, so the suggested location is known (America/Guayaquil: -2.1667, -79.8333 in zone1970.tab).
const TZ = 'America/Guayaquil';

// Two places on the equator, half a world apart: the sun is up at one and down at the other right now.
const norm = (lon) => ((((lon + 180) % 360) + 360) % 360) - 180;
const utcHours = (Date.now() % 86400000) / 3600000;
const DAY = { lat: 0, lon: Math.round(norm((12 - utcHours) * 15) * 100) / 100 };
const NIGHT = { lat: 0, lon: Math.round(norm(DAY.lon + 180) * 100) / 100 };

let app;
const start = async (extra = {}) => {
  app = launch({ ...baseEnv(HOME, mock.url), TZ, ...extra });
  const page = await cdp(await app.ws);
  await page.viewport(1280, 800);
  await waitFor(() => page.evaluate("return document.documentElement.dataset.status === 'running'"));
  return page;
};
try {
  let page = await start();
  const q = (expr) => page.evaluate(`return ${expr}`);
  const shot = async (name) => { if (SHOTS) { fs.mkdirSync(SHOTS, { recursive: true }); await page.screenshot(path.join(SHOTS, name)); } };
  const bg = () => q("getComputedStyle(document.body).backgroundColor");
  const openMenu = () => page.evaluate("document.getElementById('export-btn').click(); return true");
  const dialogOpen = () => q("document.getElementById('sun-dialog').open");
  const fill = (lat, lon) => page.evaluate(`const a = document.getElementById('sun-lat'), b = document.getElementById('sun-lon');
    a.value = ${JSON.stringify(String(lat))}; a.dispatchEvent(new InputEvent('input', { inputType: 'insertText' }));
    b.value = ${JSON.stringify(String(lon))}; b.dispatchEvent(new InputEvent('input', { inputType: 'insertText' })); return true`);
  const submit = () => page.evaluate("document.getElementById('sun-save').click(); return true");
  const axe = async (label) => {
    if (!(await page.evaluate('return typeof window.axe'))?.includes('object')) await page.send('Runtime.evaluate', { expression: AXE });
    const r = await page.evaluate(`const r = await axe.run(document, { runOnly: { type: 'tag', values: ${JSON.stringify(TAGS)} }, resultTypes: ['violations'] });
      return r.violations.map((v) => v.id + ' (' + v.impact + '): ' + v.nodes.slice(0, 2).map((n) => n.target.join(' ')).join(' | '))`);
    check(`axe: 0 violations · ${label}`, r.length === 0, r.join(' ;; ').slice(0, 1200));
  };

  // ---- Sunrise and sunset theme
  check('the theme menu offers Sunrise and sunset; the location item is hidden until it is chosen',
    (await q("!!document.querySelector('[data-theme-choice=auto]') && document.getElementById('sun-location').hidden")));
  await openMenu();
  await page.evaluate("document.querySelector('[data-theme-choice=auto]').click(); return true");
  check('choosing it without a location opens the location dialog first', await waitFor(dialogOpen, 3000));
  const pre = await q("({ lat: document.getElementById('sun-lat').value, lon: document.getElementById('sun-lon').value, preview: document.getElementById('sun-preview').textContent, focus: document.activeElement.id })");
  check('the dialog suggests the time zone\'s city and shows today\'s times', pre.lat === '-2.1667' && pre.lon === '-79.8333' && /Guayaquil/.test(pre.preview) && /sunrise \d/.test(pre.preview) && pre.focus === 'sun-lat', JSON.stringify(pre));
  check('nothing is saved or switched while the dialog is open', (await q("document.documentElement.dataset.themeMode")) === 'system');
  await shot('sun-dialog-light.png');
  await axe('location dialog, light');
  const fits = async () => q("(() => { const d = document.getElementById('sun-dialog'); const ins = [...d.querySelectorAll('input')].map((i) => i.getBoundingClientRect()); const r = d.getBoundingClientRect(); return { overflow: d.scrollWidth - d.clientWidth, inside: ins.every((i) => i.left >= r.left && i.right <= r.right) }; })()");
  let fit = await fits();
  check('the dialog fits at 1280 px: no horizontal scroll, both boxes inside', fit.overflow <= 0 && fit.inside, JSON.stringify(fit));
  await page.viewport(600, 800);
  await sleep(200);
  fit = await fits();
  check('…and at 600 px', fit.overflow <= 0 && fit.inside, JSON.stringify(fit));
  await shot('sun-dialog-600.png');
  await page.viewport(1280, 800);

  await page.evaluate(`const a = document.getElementById('sun-lat'); a.value = '51.5°N, 0.13°W'; a.dispatchEvent(new InputEvent('input', { inputType: 'insertFromPaste' })); return true`);
  check('pasting "latitude, longitude" fills both boxes', (await q("document.getElementById('sun-lat').value + '|' + document.getElementById('sun-lon').value")) === '51.5|-0.13');
  await page.evaluate(`const a = document.getElementById('sun-lat'); a.value = '0,5'; a.dispatchEvent(new InputEvent('input', { inputType: 'insertText' })); return true`);
  check('typing a decimal comma is not split into two numbers', (await q("document.getElementById('sun-lat').value")) === '0,5');

  await fill('95', '10');
  await submit();
  const bad = await q("({ open: document.getElementById('sun-dialog').open, error: document.getElementById('sun-error').hidden ? '' : document.getElementById('sun-error').textContent, invalid: document.getElementById('sun-lat').getAttribute('aria-invalid'), focus: document.activeElement.id, mode: document.documentElement.dataset.themeMode })");
  check('an out-of-range latitude is refused with a message that says how to fix it', bad.open && /from −90 to 90/.test(bad.error) && /try again/i.test(bad.error) && bad.invalid === 'true' && bad.focus === 'sun-lat' && bad.mode === 'system', JSON.stringify(bad));

  await page.evaluate("document.getElementById('sun-cancel').click(); return true");
  const cancelled = await waitFor(async () => !(await dialogOpen()) && (await q("document.activeElement.id")) === 'export-btn', 3000);
  check('Cancel closes the dialog, keeps the previous theme and returns focus to the menu button', cancelled && (await q("document.documentElement.dataset.themeMode")) === 'system', await q("document.activeElement.id"));

  const expectDay = sunTheme(DAY).theme, expectNight = sunTheme(NIGHT).theme;
  check('test places: one in daylight, one at night (from sun.js)', expectDay === 'light' && expectNight === 'dark', `${JSON.stringify(DAY)} ${expectDay} · ${JSON.stringify(NIGHT)} ${expectNight}`);
  await openMenu();
  await page.evaluate("document.querySelector('[data-theme-choice=auto]').click(); return true");
  await waitFor(dialogOpen, 3000);
  await fill(DAY.lat, DAY.lon);
  await submit();
  await sleep(200);
  check('a place where the sun is up gives the light theme', !(await dialogOpen()) && (await q("document.documentElement.dataset.theme")) === 'light' && (await bg()) === 'rgb(255, 255, 255)' && (await q("document.documentElement.dataset.themeMode")) === 'auto');
  check('the change is announced with when it next changes', /sunrise and sunset\. Light now, dark from \d/i.test(await q("document.getElementById('live').textContent")), await q("document.getElementById('live').textContent"));
  await openMenu();
  check('the menu marks Sunrise and sunset and shows the location item', (await q("document.querySelector('[data-theme-choice=auto]').getAttribute('aria-checked')")) === 'true' && !(await q("document.getElementById('sun-location').hidden")));
  await page.evaluate("document.getElementById('sun-location').click(); return true");
  await waitFor(dialogOpen, 3000);
  check('the location item reopens the dialog with the saved place', (await q("document.getElementById('sun-lon').value")) === String(DAY.lon));
  await fill('95', '10');
  await submit();
  await axe('location dialog with an error, light');
  await fill(NIGHT.lat, NIGHT.lon);
  await submit();
  await sleep(200);
  check('a place where the sun is down gives the dark theme', (await q("document.documentElement.dataset.theme")) === 'dark' && (await bg()) === 'rgb(30, 30, 32)');
  await shot('sun-dark.png');
  const idx = JSON.parse(fs.readFileSync(path.join(HOME, '.local', 'share', 'local-chat', 'index.json'), 'utf8'));
  check('theme and location are saved with the settings', idx.settings?.theme === 'auto' && idx.settings?.location?.lon === NIGHT.lon, JSON.stringify(idx.settings));

  // ---- Day and night hours: light 07:00–19:00, dark otherwise, Ecuador time
  await openMenu();
  await page.evaluate("document.querySelector('[data-theme-choice=hours]').click(); return true");
  await sleep(200);
  const expectHours = hoursTheme().theme;
  const hrs = await q("({ mode: document.documentElement.dataset.themeMode, theme: document.documentElement.dataset.theme, bg: getComputedStyle(document.body).backgroundColor, dialog: document.getElementById('sun-dialog').open })");
  check(`Day and night hours applies the Ecuador schedule right away (${expectHours} now), no dialog`, hrs.mode === 'hours' && hrs.theme === expectHours && hrs.bg === (expectHours === 'light' ? 'rgb(255, 255, 255)' : 'rgb(30, 30, 32)') && !hrs.dialog, JSON.stringify(hrs));
  check('…announced with the next change', await waitFor(async () => /day and night hours\. (Light now, dark|Dark now, light) from \d/i.test(await q("document.getElementById('live').textContent")), 1000), await q("document.getElementById('live').textContent"));
  await openMenu();
  check('…and marked in the menu', (await q("document.querySelector('[data-theme-choice=hours]').getAttribute('aria-checked')")) === 'true');
  await page.key('Escape');
  await openMenu();
  await page.evaluate("document.querySelector('[data-theme-choice=auto]').click(); return true");
  await sleep(200);

  // ---- Think chip
  const chip = () => q("({ pressed: thinkChip().getAttribute('aria-pressed'), disabled: thinkChip().getAttribute('aria-disabled'), why: document.getElementById('think-why').textContent, label: document.getElementById('mode-label').textContent, tag: document.getElementById('mode-tag').textContent, focus: document.activeElement.id, menu: document.getElementById('mode-menu').hidden })");
  await page.evaluate("window.thinkChip = () => document.getElementById('think-chip'); return true");
  const pickMode = (id) => page.evaluate(`document.getElementById('mode-btn').click(); document.querySelector('[data-mode="${id}"]').click(); return true`);
  let c = await chip();
  check('Think chip in Everyday: off and available, described', c.pressed === 'false' && c.disabled === 'false' && c.label === 'Everyday' && /switches to Everyday · Think/.test(c.why), JSON.stringify(c));
  await page.evaluate("thinkChip().focus(); thinkChip().click(); return true");
  c = await chip();
  check('pressing it switches to Everyday · Think (same tag), keeps focus on the chip, menu stays closed', c.pressed === 'true' && c.label === 'Everyday · Think' && c.tag === 'qwen3.5:4b' && c.focus === 'think-chip' && c.menu, JSON.stringify(c));
  await page.evaluate("const i = document.getElementById('input'); i.value = 'Is 51 prime?'; i.dispatchEvent(new Event('input')); document.getElementById('send').click(); return true");
  await waitFor(() => mock.chats.length > 0, 5000);
  await waitFor(() => page.evaluate("return !document.querySelector('.msg.assistant[data-status=streaming], .msg.assistant[data-status=thinking], .msg.assistant[data-status=waiting]')"), 15000);
  check('a message sent with the chip on asks qwen3.5:4b to think', mock.chats.at(-1)?.model === 'qwen3.5:4b' && mock.chats.at(-1)?.think === true, JSON.stringify({ model: mock.chats.at(-1)?.model, think: mock.chats.at(-1)?.think }));
  await page.evaluate("thinkChip().click(); return true");
  c = await chip();
  check('pressing it again goes back to Everyday', c.pressed === 'false' && c.label === 'Everyday');
  await pickMode('instant');
  await page.evaluate("thinkChip().click(); return true");
  c = await chip();
  const told = await waitFor(async () => /Instant never thinks/.test(await q("document.getElementById('live').textContent")), 1000);
  check('Instant: the chip is unavailable, says why (also read out), and pressing it changes nothing', told && c.disabled === 'true' && c.pressed === 'false' && c.label === 'Instant' && /Instant never thinks\. Choose Everyday/.test(c.why), JSON.stringify(c));
  await axe('Think chip unavailable (Instant), dark');
  await pickMode('high-effort');
  c = await chip();
  check('High Effort: the chip shows thinking on and unavailable ("always thinks")', c.disabled === 'true' && c.pressed === 'true' && /always thinks/.test(c.why), JSON.stringify(c));
  await pickMode('everyday');

  // ---- The llama
  const bubbleInfo = () => q("(() => { const b = document.getElementById('llama-bubble'), r = b.getBoundingClientRect(); return { hidden: b.hidden, text: b.textContent, top: r.top, bottom: r.bottom, left: r.left, right: r.right, live: document.getElementById('live').textContent, ariaHidden: b.getAttribute('aria-hidden') }; })()");
  const label = await q("document.getElementById('side-mascot').getAttribute('aria-label')");
  // Beside the chat, on the right: its own column, never over the messages or the message box.
  const layout = () => q(`(() => { const r = (el) => el.getBoundingClientRect(), vis = (id) => getComputedStyle(document.getElementById(id)).display !== 'none';
    const side = r(document.getElementById('side-mascot')), comp = r(document.getElementById('composer'));
    const msgs = [...document.querySelectorAll('#messages > li')].map(r);
    const clear = (a) => a.right <= side.left || a.left >= side.right || a.bottom <= side.top || a.top >= side.bottom;
    return { side: vis('side-mascot'), toolbar: vis('toolbar-mascot'), right: side.right, sideLeft: side.left, compRight: comp.right, beside: side.left >= comp.right && side.bottom >= comp.top && side.top <= comp.bottom, clear: msgs.every(clear) && clear(comp) }; })()`);
  let lay = await layout();
  check('in a chat the llama stands beside the chat on the right (next to the message box), the toolbar llama is hidden', lay.side && !lay.toolbar && lay.beside && lay.right <= 1280, JSON.stringify(lay));
  check('…and it covers neither the messages nor the message box', lay.clear, JSON.stringify(lay));
  await shot('llama-beside-chat-1280.png');
  await page.viewport(600, 800);
  await sleep(250);
  lay = await layout();
  check('at 600 px there is no room beside the chat: the toolbar llama shows instead', !lay.side && lay.toolbar, JSON.stringify(lay));
  await page.viewport(1280, 800);
  await sleep(250);
  check('the llama beside the chat is a button named after its state', (await q("document.getElementById('side-mascot').tagName")) === 'BUTTON' && /^Llama: ready\. Show what it is doing$/.test(label), label);
  await page.evaluate("document.getElementById('side-mascot').click(); return true");
  await sleep(100);
  let b = await bubbleInfo();
  check('clicking it shows a bubble naming the state and the selected mode, also read out', !b.hidden && /^Ready\. Everyday \(qwen3\.5:4b\) is selected\. Ask me anything\.$/.test(b.text) && (await waitFor(async () => (await bubbleInfo()).live === b.text, 1000)) && b.ariaHidden === 'true', JSON.stringify(b));
  const sideTop = await q("document.getElementById('side-mascot').getBoundingClientRect().top");
  check('the bubble opens above the llama, inside the window', !b.hidden && b.top >= 52 && b.left >= 16 && b.right <= 1280 - 16 && b.bottom <= sideTop, JSON.stringify({ ...b, sideTop }));
  check('the llama reacts (hop, wiggle or nod)', await q("['hop','wiggle','nod'].some((m) => document.querySelector('#side-mascot .mascot').classList.contains(m))"));
  await shot('llama-bubble-dark.png');
  await axe('llama bubble shown, dark');
  await page.key('Escape');
  check('Esc closes the bubble', (await bubbleInfo()).hidden);
  await page.evaluate("document.getElementById('side-mascot').focus(); return true");
  await page.key('Enter', { text: '\r' });
  await sleep(100);
  check('the keyboard works too (Enter on the focused llama)', !(await bubbleInfo()).hidden);
  await page.key('Escape');
  await page.media({ 'prefers-reduced-motion': 'reduce' });
  await sleep(800);
  await page.evaluate("document.getElementById('side-mascot').click(); return true");
  await sleep(100);
  check('with reduced motion: the bubble still shows, the llama does not move', !(await bubbleInfo()).hidden && (await q("!['hop','wiggle','nod'].some((m) => document.querySelector('#side-mascot .mascot').classList.contains(m))")));
  await page.media({});
  await page.key('Escape');

  // Real state: a model partly on the CPU while a reply streams.
  mock.psPartial = true;
  await page.evaluate("const i = document.getElementById('input'); i.value = 'slow please'; i.dispatchEvent(new Event('input')); document.getElementById('send').click(); return true");
  const sweating = await waitFor(() => page.evaluate("return document.documentElement.dataset.mascotState === 'sweating'"), 8000);
  await page.evaluate("document.getElementById('side-mascot').click(); return true");
  await sleep(100);
  b = await bubbleInfo();
  check('during a reply with the model partly on the CPU, the llama sweats and says why, with a faster option', sweating && /qwen3\.5:4b doesn't fit on the GPU.*Instant or Everyday/.test(b.text) && /working hard/.test(await q("document.getElementById('side-mascot').getAttribute('aria-label')")), JSON.stringify(b));
  await page.key('Escape');
  await page.key('Escape'); // stops the reply
  mock.psPartial = false;
  await waitFor(() => page.evaluate("return document.documentElement.dataset.mascotState === 'stopped'"), 5000);
  await page.evaluate("document.getElementById('side-mascot').click(); return true");
  await sleep(100);
  check('after Stop it says the partial reply is kept and offers Retry', /^Stopped\. The partial reply is kept; press Retry/.test((await bubbleInfo()).text));
  await page.key('Escape');
  await openMenu();
  await page.evaluate("document.getElementById('mascot-toggle').click(); return true");
  check('turning the llama off hides the buttons and the bubble', (await q("['side-mascot','toolbar-mascot'].every((id) => getComputedStyle(document.getElementById(id)).display === 'none')")) && (await bubbleInfo()).hidden);
  await openMenu();
  await page.evaluate("document.getElementById('mascot-toggle').click(); return true");
  await page.evaluate("document.getElementById('new-chat').click(); return true");
  await sleep(250);
  lay = await layout();
  const fresh = await q(`(() => { const r = (id) => document.getElementById(id).getBoundingClientRect(), vis = (id) => getComputedStyle(document.getElementById(id)).display !== 'none';
    const h = document.querySelector('#empty h2').getBoundingClientRect(), comp = r('composer'), sug = r('suggestions');
    return { side: vis('side-mascot'), center: vis('empty-mascot'), suggestions: vis('suggestions'), order: h.bottom <= comp.top && comp.bottom <= sug.top, gap: Math.round(comp.top - h.bottom), compMid: Math.round(comp.top + comp.height / 2), height: innerHeight }; })()`);
  check('a new chat (Ollama-app layout): the message box sits right under the heading, the suggestions under it', fresh.order && fresh.suggestions && fresh.gap < 80 && fresh.compMid < fresh.height * 0.7, JSON.stringify(fresh));
  check('…and the live llama stays on the side (no second llama in the middle)', fresh.side && !fresh.center, JSON.stringify(fresh));
  await shot('new-chat-1280.png');
  await page.viewport(600, 800);
  await sleep(250);
  const narrowFresh = await q("({ side: getComputedStyle(document.getElementById('side-mascot')).display !== 'none', center: getComputedStyle(document.getElementById('empty-mascot')).display !== 'none' })");
  check('at 600 px the llama moves into the middle of the new chat', !narrowFresh.side && narrowFresh.center, JSON.stringify(narrowFresh));
  await page.viewport(1280, 800);
  await sleep(250);

  page.close();
  await app.exited;
  page = await start({ LC_E2E_SLEEP_MS: '2500' });
  check('after a restart the sunrise/sunset theme comes back and still shows dark', (await waitFor(() => page.evaluate("return document.documentElement.dataset.themeMode === 'auto' && document.documentElement.dataset.theme === 'dark'"), 5000)));
  // Asleep after the idle time; a press wakes it and it says so.
  const slept = await waitFor(() => page.evaluate("return document.documentElement.dataset.mascotState === 'sleeping'"), 8000);
  await page.evaluate("[...document.querySelectorAll('.mascot-btn')].find((b) => b.getClientRects().length).focus(); return true");
  await page.key('Enter', { text: '\r' });
  await sleep(150);
  const woke = await page.evaluate("return { text: document.getElementById('llama-bubble').textContent, state: document.documentElement.dataset.mascotState }");
  check('a sleeping llama wakes when pressed and says so', slept && woke.text === "I'm awake. Ready when you are." && woke.state === 'ready', JSON.stringify(woke));
  check('no uncaught page errors', page.problems.length === 0, page.problems.slice(0, 2).join(' | '));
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
