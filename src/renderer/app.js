// Renderer entry (ESM, sandboxed). Talks to main only through window.localChat (src/preload/preload.cjs).
// User text and thinking are inserted with textContent; replies go through markdown.js (vendored parser +
// DOMPurify allowlist) and are rendered at most once per frame while they stream.
import { Conversation, TERMINAL, shortfall } from './turn.js';
import { renderMarkdown, isSafeLink } from './markdown.js';
import { NEW_TITLE, titleFrom, cleanTitle, toRecord, fromRecord, isBlank } from './library.js';
import { sunTheme, waitFor, parseCoords, parseDegree, validLocation } from './sun.js';
import { hoursTheme } from './hours.js';

const api = window.localChat;
const $ = (id) => document.getElementById(id);

const els = {
  shell: $('shell'), toggle: $('toggle-sidebar'), modeBtn: $('mode-btn'), modeMenu: $('mode-menu'),
  modeLabel: $('mode-label'), modeTag: $('mode-tag'), connDot: $('conn-dot'), connText: $('conn-text'),
  empty: $('empty'), messages: $('messages'), transcript: $('transcript'), form: $('composer'), input: $('input'),
  send: $('send'), turnStatus: $('turn-status'), turnStatusText: $('turn-status-text'), live: $('live'),
  title: $('chat-title'), subtitle: $('chat-subtitle'), notice: $('notice'), noticeText: $('notice-text'),
  noticeAction: $('notice-action'), noticeAction2: $('notice-action-2'), noticeProgress: $('notice-progress'),
  noticeClose: $('notice-close'), recovery: $('recovery'),
  recoveryProblem: $('recovery-problem'), recoveryUntouched: $('recovery-untouched'), recoveryError: $('recovery-error'),
  recoveryChoices: $('recovery-choices'), recoveryDir: $('recovery-dir'), chatItems: $('chat-items'), historyNote: $('history-note'),
  confirmDialog: $('confirm-delete'), confirmText: $('confirm-text'), confirmCancel: $('confirm-cancel'), confirmDelete: $('confirm-ok'),
  convRecovery: $('conv-recovery'), convRecoveryProblem: $('conv-recovery-problem'), convRecoveryError: $('conv-recovery-error'),
  convRecoveryChoices: $('conv-recovery-choices'), search: $('search'), searchEmpty: $('search-empty'),
  exportBtn: $('export-btn'), exportMenu: $('export-menu'), jump: $('jump-latest'),
  attach: $('attach'), attachments: $('attachments'), mascotToggle: $('mascot-toggle'), shortcuts: $('shortcuts'),
  shortcutsOpen: $('shortcuts-open'), shortcutsClose: $('shortcuts-close'),
  linkDialog: $('confirm-link'), linkUrl: $('link-url'), linkCancel: $('link-cancel'), linkOpen: $('link-open')
};

const state = {
  modes: [],
  modeId: 'everyday',
  /** true / false once checked, null before the first check */
  running: null,
  /** Mode for new chats (the last one chosen), saved in settings */
  defaultModeId: 'everyday',
  /** true once the chat list is open and chats can be saved */
  storeReady: false,
  theme: 'system',
  /** {lat, lon, label} for the sunrise/sunset theme, or null */
  location: null,
  mascotOn: true,
  /** Agent may change files without asking (commands always ask); saved in settings */
  agentFiles: true,
  sleepAfterMs: 600000,
  /** the user's home folder (from main): Agent mode's default working folder */
  home: ''
};

const mode = () => state.modes.find((m) => m.id === state.modeId);
const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };
const announce = (text) => { els.live.textContent = ''; setTimeout(() => { els.live.textContent = text; }, 30); };

// ---- Connection pill
async function refreshStatus() {
  let s;
  try { s = await api.status(); } catch { s = { ok: false }; }
  if (!s?.ok) { setConn(false, 'Ouh Llama could not check Ollama'); return; }
  state.modes = s.modes;
  state.running = s.running;
  if (typeof s.home === 'string') state.home = s.home;
  document.querySelector('[data-window="minimize"]').hidden = s.canMinimize === false;
  if (Number.isInteger(s.sleepAfterMs) && s.sleepAfterMs !== state.sleepAfterMs) { state.sleepAfterMs = s.sleepAfterMs; wake(); }
  updateMascot();
  if (conv?.modeId && s.modes.some((m) => m.id === conv.modeId)) state.modeId = conv.modeId;
  if (conv && !conv.busy) renderAll(); // meta lines name the mode, which is known only now
  setConn(s.running, s.running ? `Ollama running · ${s.host}` : 'Ollama isn\'t running · Start it with: systemctl start ollama');
  renderMode();
  renderMenu();
  document.documentElement.dataset.status = s.running ? 'running' : 'down';
  // The offline notice follows the real state; a missing-model notice clears once the mode is installed.
  if (!s.running) showNotice(OFFLINE, checkAgain, { kind: 'offline' });
  else if (!els.notice.hidden && (noticeKind === 'offline' || (noticeKind === 'missing' && mode()?.installed))) hideNotice();
}

// ---- Theme and the mascot (Day 14). "Sunrise and sunset": light while the sun is up where the person said they are.
const THEME_NAMES = { system: 'match the system', light: 'light', dark: 'dark', auto: 'sunrise and sunset', hours: 'day and night hours' };
let sunTimer = null, sentTheme = null;
const clock = (ms) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
/** Shows the theme the setting asks for now; for sunrise/sunset, one timer waits for the next change (no polling). */
function applyTheme() {
  clearTimeout(sunTimer);
  sunTimer = null;
  let shown = state.theme, sun = null;
  if (state.theme === 'hours') {
    // Light 07:00–19:00, dark 19:00–07:00, Ecuador time; one timer to the next change.
    sun = hoursTheme();
    shown = sun.theme;
    sunTimer = setTimeout(applyTheme, waitFor(sun.next));
  } else if (state.theme === 'auto') {
    if (validLocation(state.location)) {
      sun = sunTheme(state.location);
      shown = sun.theme;
      sunTimer = setTimeout(applyTheme, waitFor(sun.next));
    } else shown = 'system';
  }
  document.documentElement.dataset.themeMode = state.theme;
  if (shown === 'system') delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = shown;
  if (shown !== sentTheme) { sentTheme = shown; api.setTheme(shown).catch(() => null); }
  return sun;
}
// After a suspend or a long time hidden, the timer may be late: check again when the window comes back.
const timedTheme = () => state.theme === 'auto' || state.theme === 'hours';
document.addEventListener('visibilitychange', () => { if (!document.hidden && timedTheme()) applyTheme(); });
window.addEventListener('focus', () => { if (timedTheme()) applyTheme(); });
function setTheme(theme, save = false) {
  state.theme = ['light', 'dark', 'auto', 'hours'].includes(theme) ? theme : 'system';
  const sun = applyTheme();
  syncMenuChecks();
  if (save) {
    saveSettings({ theme: state.theme });
    announce(sun ? `Theme: ${THEME_NAMES[state.theme]}. ${sunSummary(sun)}` : `Theme: ${THEME_NAMES[state.theme]}`);
  }
}
function sunSummary(sun) {
  if (sun.polar) return sun.polar === 'day' ? 'The sun does not set there today, so it stays light.' : 'The sun does not rise there today, so it stays dark.';
  return `${sun.theme === 'light' ? 'Light' : 'Dark'} now, ${sun.theme === 'light' ? 'dark' : 'light'} from ${clock(sun.next)}.`;
}

// The location dialog. The time zone suggests a starting point; nothing is saved until "Use this location".
const sunUi = { dialog: $('sun-dialog'), form: $('sun-form'), lat: $('sun-lat'), lon: $('sun-lon'), preview: $('sun-preview'), error: $('sun-error'), cancel: $('sun-cancel'), menuItem: $('sun-location') };
let sunSuggested = null, sunLabel = null;
async function openSunDialog() {
  sunUi.error.hidden = true;
  for (const i of [sunUi.lat, sunUi.lon]) i.removeAttribute('aria-invalid');
  let loc = validLocation(state.location) ? state.location : null;
  sunSuggested = null;
  if (!loc) {
    const tz = await api.timeZoneLocation().catch(() => null);
    if (tz?.ok && validLocation(tz)) { loc = { lat: tz.lat, lon: tz.lon, label: tz.label }; sunSuggested = loc; }
  }
  sunUi.lat.value = loc ? String(loc.lat) : '';
  sunUi.lon.value = loc ? String(loc.lon) : '';
  sunLabel = loc?.label ?? null;
  updateSunPreview();
  sunUi.dialog.returnValue = '';
  sunUi.dialog.showModal();
  sunUi.lat.focus();
  sunUi.lat.select();
}
function sunFields() {
  const lat = parseDegree(sunUi.lat.value, 90), lon = parseDegree(sunUi.lon.value, 180);
  return { lat, lon, ok: lat != null && lon != null };
}
function updateSunPreview() {
  const f = sunFields();
  if (!f.ok) { sunUi.preview.textContent = 'Enter a latitude and a longitude to see today\'s times.'; return; }
  const sun = sunTheme(f);
  const from = sunSuggested && sunSuggested.lat === f.lat && sunSuggested.lon === f.lon ? `Suggested from your time zone (${sunSuggested.label}). ` : (sunLabel ? `${sunLabel}. ` : '');
  sunUi.preview.textContent = from + (sun.polar ? sunSummary(sun) : `Today: sunrise ${clock(sun.today.sunrise)}, sunset ${clock(sun.today.sunset)}. ${sunSummary(sun)}`);
}
sunUi.lat.addEventListener('input', (e) => {
  // Pasting "lat, lon" from a map fills both boxes. Only on paste: typing "0,5" is a decimal comma, not two numbers.
  if (e.inputType === 'insertFromPaste') {
    const both = parseCoords(sunUi.lat.value);
    if (both) { sunUi.lat.value = String(both.lat); sunUi.lon.value = String(both.lon); }
  }
  sunLabel = null;
  updateSunPreview();
});
sunUi.lon.addEventListener('input', () => { sunLabel = null; updateSunPreview(); });
sunUi.cancel.addEventListener('click', () => sunUi.dialog.close('cancel'));
sunUi.dialog.addEventListener('close', () => { els.exportBtn.focus(); });
sunUi.form.addEventListener('submit', (e) => {
  e.preventDefault();
  const f = sunFields();
  sunUi.lat.setAttribute('aria-invalid', String(f.lat == null));
  sunUi.lon.setAttribute('aria-invalid', String(f.lon == null));
  if (!f.ok) {
    sunUi.error.textContent = f.lat == null ? 'Latitude must be a number from −90 to 90 (south is negative). Correct it and try again.' : 'Longitude must be a number from −180 to 180 (west is negative). Correct it and try again.';
    sunUi.error.hidden = false;
    (f.lat == null ? sunUi.lat : sunUi.lon).focus();
    return;
  }
  const label = sunSuggested && sunSuggested.lat === f.lat && sunSuggested.lon === f.lon ? sunSuggested.label : sunLabel;
  state.location = { lat: f.lat, lon: f.lon, label: label || null };
  saveSettings({ location: state.location });
  sunUi.dialog.close('save');
  setTheme('auto', true);
});
sunUi.menuItem.addEventListener('click', () => { closeExport(false); openSunDialog(); });
function setMascotOn(on, save = false) {
  state.mascotOn = on;
  document.documentElement.dataset.mascot = on ? 'on' : 'off';
  if (!on) hideBubble();
  syncMenuChecks();
  if (save) { saveSettings({ mascot: on }); announce(on ? 'Llama shown' : 'Llama hidden'); }
}
function syncMenuChecks() {
  for (const b of els.exportMenu.querySelectorAll('[data-theme-choice]')) b.setAttribute('aria-checked', String(b.dataset.themeChoice === state.theme));
  sunUi.menuItem.hidden = state.theme !== 'auto';
  els.mascotToggle.setAttribute('aria-checked', String(state.mascotOn));
  $('agent-files-toggle').setAttribute('aria-checked', String(state.agentFiles));
}

const mascotTemplate = $('mascot-template');
for (const slot of document.querySelectorAll('.mascot-slot')) {
  const svg = mascotTemplate.content.firstElementChild.cloneNode(true);
  if (slot.dataset.state) svg.dataset.state = slot.dataset.state;
  if (slot.dataset.static) svg.dataset.state = 'ready';
  slot.append(svg);
}
const liveMascots = [...document.querySelectorAll('.toolbar-mascot .mascot, #empty .mascot, #side-mascot .mascot')];
/** request ids whose model was found partly outside GPU memory (from /api/ps, checked once per turn) */
const cpuTurns = new Set();
const checkedTurns = new Set();
let asleep = false, sleepTimer = null, wokeAt = 0;
function wake() {
  clearTimeout(sleepTimer);
  const was = asleep;
  asleep = false;
  if (was) wokeAt = Date.now();
  // One timeout, never polling: it only restarts on activity.
  sleepTimer = setTimeout(() => { asleep = true; updateMascot(); }, state.sleepAfterMs);
  if (was) updateMascot();
}
for (const type of ['keydown', 'pointerdown', 'wheel']) window.addEventListener(type, wake, { passive: true, capture: true });

/** The mascot mirrors the app: what the chat on screen is doing, Ollama's state, and the last outcome. */
function mascotState() {
  const r = conv?.active;
  if (r) {
    if (r.stopping) return 'stopped';
    if (cpuTurns.has(r.requestId) && r.status !== 'waiting') return 'sweating';
    return { waiting: 'eating', thinking: 'thinking', streaming: 'talking', working: 'thinking' }[r.status] || 'eating';
  }
  if (state.running === false) return 'confused';
  const last = conv?.lastReply;
  if (last?.status === 'error') return 'confused';
  if (asleep) return 'sleeping';
  if (last?.status === 'stopped' && last.stoppedHere) return 'stopped';
  return 'ready';
}
const MASCOT_NAMES = { ready: 'ready', eating: 'loading the model', thinking: 'thinking', talking: 'writing the reply', sweating: 'working hard, partly on the CPU', sleeping: 'asleep', confused: 'confused', stopped: 'stopped' };
const mascotButtons = [$('toolbar-mascot'), $('empty-mascot'), $('side-mascot')];
function updateMascot() {
  const s = mascotState();
  for (const m of liveMascots) if (m.dataset.state !== s) m.dataset.state = s;
  document.documentElement.dataset.mascotState = s;
  for (const b of mascotButtons) b.setAttribute('aria-label', `Llama: ${MASCOT_NAMES[s]}. Show what it is doing`);
}

// ---- Clicking the llama: a small reaction and one sentence that names the state and, where useful, the next action.
function llamaSays(s) {
  const r = conv?.active, m = mode();
  switch (s) {
    case 'eating': return `Loading ${r?.model || m?.model || 'the model'} into memory. The first words come next.`;
    case 'thinking': {
      const wait = r?.steps?.find((x) => x.status === 'waiting');
      if (wait) return `I need your OK for a step: ${wait.title}. Allow it or deny it in the reply.`;
      if (r?.status === 'working') return `Working on your computer: ${[...(r.steps || [])].reverse().find((x) => x.status === 'running')?.title || 'next step'}. Press Esc to stop.`;
      return 'Thinking it through. The answer comes after this; press Esc to stop.';
    }
    case 'talking': return 'Writing the reply. Press Esc to stop.';
    case 'sweating': return `${r?.model || 'This model'} doesn't fit on the GPU, so part of it runs on the CPU. Instant or Everyday answer faster.`;
    case 'confused': return state.running === false ? 'Ollama isn\'t running. Start it with: systemctl start ollama, then press Check again.' : 'The last reply failed. Press Retry, or choose another mode.';
    case 'stopped': return 'Stopped. The partial reply is kept; press Retry for a full one.';
    case 'sleeping': return 'Zzz…';
    default: return state.running ? `Ready. ${m ? `${m.label} (${m.model}) is selected. ` : ''}Ask me anything.` : 'Checking whether Ollama is running…';
  }
}
const bubble = $('llama-bubble');
let bubbleTimer = null, pokes = 0;
function hideBubble() { clearTimeout(bubbleTimer); bubble.hidden = true; }
function showBubble(anchor, text) {
  bubble.textContent = text;
  bubble.hidden = false;
  const a = anchor.getBoundingClientRect(), w = bubble.offsetWidth, h = bubble.offsetHeight;
  const left = Math.max(16, Math.min(a.left + a.width / 2 - 24, innerWidth - w - 16));
  // Below the llama when there is room (toolbar), otherwise above it (the llama beside the chat sits at the bottom).
  const above = a.bottom + 10 + h > innerHeight - 8;
  bubble.classList.toggle('above', above);
  bubble.style.setProperty('--tail', `${Math.max(12, Math.min(w - 24, a.left + a.width / 2 - left - 6))}px`);
  bubble.style.left = `${left}px`;
  bubble.style.top = `${above ? a.top - h - 10 : a.bottom + 10}px`;
  clearTimeout(bubbleTimer);
  bubbleTimer = setTimeout(hideBubble, 6000);
}
function pokeLlama(button) {
  // A press always wakes the app (wake() runs first, on pointerdown/keydown), so "just woke" means it was asleep.
  const woke = Date.now() - wokeAt < 1500;
  const s = mascotState();
  const text = woke ? 'I\'m awake. Ready when you are.' : llamaSays(s);
  showBubble(button, text);
  announce(text);
  const svg = button.querySelector('.mascot');
  if (svg && !calm.matches) {
    const moves = ['hop', 'wiggle', 'nod'];
    svg.classList.remove(...moves);
    void svg.getBoundingClientRect(); // restart the animation when clicked again quickly
    svg.classList.add(moves[pokes++ % moves.length]);
    setTimeout(() => svg.classList.remove(...moves), 700);
  }
}
for (const b of mascotButtons) b.addEventListener('click', () => pokeLlama(b));
window.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !bubble.hidden) { e.preventDefault(); hideBubble(); } }, true);
window.addEventListener('pointerdown', (e) => { if (!bubble.hidden && !e.target.closest('.mascot-btn')) hideBubble(); }, true);
window.addEventListener('resize', hideBubble);
/** Once per turn, when tokens start arriving: is the model partly on the CPU? */
function checkPlacement(r) {
  if (checkedTurns.has(r.requestId)) return;
  checkedTurns.add(r.requestId);
  api.models.ps(r.model).then((res) => {
    if (res?.ok && res.gpuShare != null && res.gpuShare < 0.99) { cpuTurns.add(r.requestId); updateMascot(); }
  }).catch(() => null);
}
document.addEventListener('visibilitychange', () => document.documentElement.classList.toggle('window-hidden', document.hidden));
// Blink: one timer, a few seconds apart; nothing runs between blinks, so an idle window costs no frames.
const calm = matchMedia('(prefers-reduced-motion: reduce)');
(function blinkLater() {
  setTimeout(() => {
    if (!document.hidden && !calm.matches && state.mascotOn) {
      const ready = liveMascots.filter((m) => m.dataset.state === 'ready');
      for (const m of ready) m.classList.add('blink');
      setTimeout(() => { for (const m of ready) m.classList.remove('blink'); }, 160);
    }
    blinkLater();
  }, 4000 + Math.random() * 4000);
})();

function setConn(ok, text) {
  els.connDot.dataset.state = ok ? 'ok' : 'down';
  els.connText.textContent = text;
}

// ---- Mode menu
function renderMode() {
  const m = mode();
  if (!m) return;
  els.modeLabel.textContent = m.label;
  els.modeTag.textContent = m.model;
  renderThinkChip();
  renderAgent();
}

// ---- Agent mode: Ouh Llama works with files and runs commands, asking before every change (agent.cjs in main).
const agentUi = { chip: $('agent-chip'), why: $('agent-why'), folder: $('folder-chip'), label: $('folder-label'), composer: $('composer') };
/** "~/…" for paths inside the home folder. */
const prettyPath = (p) => (!p || p === state.home ? '~' : state.home && p.startsWith(state.home + '/') ? `~/${p.slice(state.home.length + 1)}` : p);
const workDir = (c) => c?.workDir || state.home;
function renderAgent() {
  const m = mode(), on = !!conv?.agent, can = m?.tools !== false;
  agentUi.chip.setAttribute('aria-pressed', String(on));
  agentUi.chip.setAttribute('aria-disabled', String(!can && !on));
  const dir = prettyPath(workDir(conv));
  const why = !can && !on ? `${m.label} (${m.model}) can't use tools. Choose another mode to use Agent.`
    : on ? `Agent is on. Ouh Llama can read your files${state.agentFiles ? ' and change them without asking (your setting); it asks before running a command' : '; it asks before it changes a file or runs a command'}. It never uses sudo. Working folder: ${dir}. Press to turn Agent off.`
      : 'Press to let Ouh Llama work with your files and run commands. It asks before every change.';
  agentUi.chip.title = why;
  agentUi.why.textContent = why;
  agentUi.folder.hidden = !on;
  const extra = conv?.folders?.length || 0;
  agentUi.label.textContent = extra ? `${dir} +${extra}` : dir;
  agentUi.folder.title = workDir(conv) || '~';
  agentUi.folder.setAttribute('aria-label', `Folders: ${agentUi.label.textContent}. Show or change them`);
  agentUi.composer.classList.toggle('agent-on', on);
  updateSubtitle();
}
/** Toolbar subtitle: the message count, and "Agent · folder" when Agent is on (mockup 3). */
function updateSubtitle() {
  if (!conv) { els.subtitle.textContent = ''; return; }
  const parts = [];
  if (conv.agent) parts.push(`Agent · ${prettyPath(workDir(conv))}${conv.folders?.length ? ` +${conv.folders.length}` : ''}`);
  if (conv.messages.length) parts.push(`${conv.messages.length} messages`);
  els.subtitle.textContent = parts.join(' · ');
}
function setAgent(on) {
  if (!conv) return;
  conv.agent = on;
  if (!isBlank(conv)) scheduleSave(conv, 0);
  renderAgent();
  if (noticeKind === 'no-tools' || noticeKind === 'no-folder') hideNotice();
}
agentUi.chip.addEventListener('click', () => {
  if (agentUi.chip.getAttribute('aria-disabled') === 'true') { announce(agentUi.why.textContent); return; }
  setAgent(!conv?.agent);
  announce(conv?.agent ? `Agent on. Working folder: ${prettyPath(workDir(conv))}` : 'Agent off');
});
async function chooseFolder() {
  if (!conv) return;
  const c = conv;
  const res = await api.agent.pickFolder(workDir(c)).catch(() => null);
  if (!res?.ok || !res.path) return;
  c.workDir = res.path;
  if (!isBlank(c)) scheduleSave(c, 0);
  if (c === conv) { renderAgent(); announce(`Working folder: ${prettyPath(res.path)}`); agentUi.folder.focus(); }
  if (noticeKind === 'no-folder') hideNotice();
}
// The folders panel: the working folder, more folders, add/remove.
const pop = { el: $('folders-pop'), list: $('folders-list'), add: $('folders-add'), done: $('folders-done') };
function renderFolders() {
  if (!conv) return;
  const row = (kind, p, button) => {
    const li = el('li');
    const text = el('span', 'f-text');
    const code = el('code', null, prettyPath(p));
    code.title = p;
    text.append(el('span', 'f-kind', kind), code);
    li.append(text, button);
    return li;
  };
  const change = actionBtn({ label: 'Change…', run: async () => { await chooseFolder(); renderFolders(); pop.el.querySelector('.folders-list button')?.focus(); } });
  change.setAttribute('aria-label', `Change the working folder (${prettyPath(workDir(conv))})`);
  const items = [row('Working folder', workDir(conv), change)];
  for (const p of conv.folders || []) {
    const rm = actionBtn({ label: 'Remove', run: () => { removeFolder(p); pop.add.focus(); } });
    rm.setAttribute('aria-label', `Remove ${prettyPath(p)}`);
    items.push(row('Also available', p, rm));
  }
  pop.list.replaceChildren(...items);
}
function openFolders() { if (!conv) return; renderFolders(); pop.el.hidden = false; agentUi.folder.setAttribute('aria-expanded', 'true'); pop.add.focus(); }
function closeFolders(returnFocus = true) { if (pop.el.hidden) return; pop.el.hidden = true; agentUi.folder.setAttribute('aria-expanded', 'false'); if (returnFocus) agentUi.folder.focus(); }
function addFolder(p) {
  if (!conv || !p) return false;
  if (p === workDir(conv) || conv.folders.includes(p)) { announce(`${prettyPath(p)} is already available`); return false; }
  if (conv.folders.length >= 20) { announce('A chat can have up to 20 folders.'); return false; }
  conv.folders = [...conv.folders, p];
  if (!conv.agent) setAgent(true);
  if (!isBlank(conv)) scheduleSave(conv, 0);
  renderAgent();
  if (!pop.el.hidden) renderFolders();
  announce(`Added ${prettyPath(p)}`);
  return true;
}
function removeFolder(p) {
  conv.folders = conv.folders.filter((x) => x !== p);
  if (!isBlank(conv)) scheduleSave(conv, 0);
  renderAgent();
  renderFolders();
  announce(`Removed ${prettyPath(p)}`);
}
agentUi.folder.addEventListener('click', () => (pop.el.hidden ? openFolders() : closeFolders()));
pop.done.addEventListener('click', () => closeFolders());
pop.add.addEventListener('click', async () => {
  const res = await api.agent.pickFolder(workDir(conv)).catch(() => null);
  if (res?.ok && res.path) addFolder(res.path);
  pop.add.focus();
});
pop.el.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeFolders(); } });
document.addEventListener('pointerdown', (e) => { if (!pop.el.hidden && !e.target.closest('#folders-pop, #folder-chip')) closeFolders(false); });

// Drag and drop from the file manager: a folder becomes available to Agent; a file's path goes into the message.
const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
window.addEventListener('dragover', (e) => { if (!hasFiles(e)) return; e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; agentUi.composer.classList.add('dropping'); });
window.addEventListener('dragleave', (e) => { if (!e.relatedTarget) agentUi.composer.classList.remove('dropping'); });
window.addEventListener('drop', async (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  agentUi.composer.classList.remove('dropping');
  if (!conv) return;
  const paths = [...e.dataTransfer.files].map((f) => api.agent.pathForFile(f)).filter(Boolean);
  const files = [];
  for (const p of paths) {
    const r = await api.agent.checkPath(p).catch(() => null);
    if (r?.ok && r.kind === 'folder') addFolder(p);
    else if (r?.ok) files.push(/\s/.test(p) ? `"${p}"` : p);
  }
  if (files.length) {
    const i = els.input;
    const at = i.selectionStart ?? i.value.length;
    const before = i.value.slice(0, at), after = i.value.slice(at);
    const insert = `${before && !/\s$/.test(before) ? ' ' : ''}${files.join(' ')} `;
    i.value = before + insert + after;
    i.setSelectionRange((before + insert).length, (before + insert).length);
    conv.draft = i.value;
    scheduleSave(conv);
    autosize();
    updateSend();
    i.focus();
    announce(files.length === 1 ? 'Path added to your message' : `${files.length} paths added to your message`);
  }
});

// ---- Think chip: the four presets stay exact; the chip moves between the two Everyday presets.
const thinkChip = $('think-chip'), thinkWhy = $('think-why');
const THINK_PAIR = { everyday: 'everyday-think', 'everyday-think': 'everyday' };
function renderThinkChip() {
  const m = mode();
  if (!m) return;
  const pair = THINK_PAIR[m.id];
  thinkChip.setAttribute('aria-pressed', String(!!m.think));
  thinkChip.setAttribute('aria-disabled', String(!pair));
  const why = pair ? (m.think ? 'Thinking is on (Everyday · Think). Press to answer straight away with Everyday.' : 'Press to think before answering: switches to Everyday · Think.')
    : m.id === 'instant' ? 'Instant never thinks. Choose Everyday to turn thinking on.' : `${m.label} always thinks.`;
  thinkChip.title = why;
  thinkWhy.textContent = why;
}
thinkChip.addEventListener('click', () => {
  const pair = THINK_PAIR[mode()?.id];
  if (pair) chooseMode(pair, { keepFocus: true });
  else announce(thinkWhy.textContent);
});

function renderMenu() {
  els.modeMenu.replaceChildren(...state.modes.map((m) => {
    const li = el('li', 'mode-item');
    li.id = `mode-${m.id}`;
    li.role = 'option';
    li.dataset.mode = m.id;
    li.setAttribute('aria-selected', String(m.id === state.modeId));
    const head = el('div', 'mode-head');
    head.append(el('span', 'mode-name', m.label), el('code', 'mode-tag', m.model));
    if (pulling?.model === m.model) head.append(el('span', 'chip', pulling.total ? `installing ${Math.floor((pulling.completed / pulling.total) * 100)}%` : 'installing'));
    else if (!m.installed && state.running) head.append(el('span', 'chip warn', 'not installed'));
    const chips = el('div', 'chips');
    for (const c of m.chips) chips.append(el('span', 'chip', c));
    if (m.think && m.thinkSupported === false) chips.append(el('span', 'chip warn', 'no thinking'));
    li.append(head, el('div', 'mode-use', m.use), chips);
    return li;
  }));
}

function openMenu() {
  if (!state.modes.length) return;
  els.modeMenu.hidden = false;
  els.modeBtn.setAttribute('aria-expanded', 'true');
  focusOption(state.modeId);
  els.modeMenu.focus();
}
function closeMenu(returnFocus = true) {
  els.modeMenu.hidden = true;
  els.modeBtn.setAttribute('aria-expanded', 'false');
  if (returnFocus) els.modeBtn.focus();
}
function focusOption(id) {
  for (const li of els.modeMenu.children) li.classList.toggle('active', li.dataset.mode === id);
  els.modeMenu.setAttribute('aria-activedescendant', `mode-${id}`);
}
function chooseMode(id, { keepFocus = false } = {}) {
  if (!state.modes.some((m) => m.id === id)) return;
  state.modeId = id;
  state.defaultModeId = id;
  // The mode belongs to the chat on screen, and becomes the default for new chats.
  if (conv && conv.modeId !== id) { conv.modeId = id; if (!isBlank(conv)) scheduleSave(conv, 0); }
  saveSettings({ modeId: id });
  renderMode();
  renderMenu();
  closeMenu(!keepFocus);
  if (noticeKind === 'missing' || noticeKind === 'install-ended' || noticeKind === 'no-vision') hideNotice();
  announce(`Mode ${mode().label}`);
}

els.modeBtn.addEventListener('click', () => (els.modeMenu.hidden ? openMenu() : closeMenu()));
els.modeMenu.addEventListener('click', (e) => { const li = e.target.closest('[data-mode]'); if (li) chooseMode(li.dataset.mode); });
els.modeMenu.addEventListener('keydown', (e) => {
  const ids = state.modes.map((m) => m.id);
  const current = els.modeMenu.getAttribute('aria-activedescendant')?.replace(/^mode-/, '') || state.modeId;
  const i = ids.indexOf(current);
  if (e.key === 'ArrowDown') { e.preventDefault(); focusOption(ids[(i + 1) % ids.length]); }
  else if (e.key === 'ArrowUp') { e.preventDefault(); focusOption(ids[(i - 1 + ids.length) % ids.length]); }
  else if (e.key === 'Home') { e.preventDefault(); focusOption(ids[0]); }
  else if (e.key === 'End') { e.preventDefault(); focusOption(ids.at(-1)); }
  else if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); chooseMode(current); }
  else if (e.key === 'Escape' || e.key === 'Tab') { e.preventDefault(); closeMenu(); }
});
document.addEventListener('pointerdown', (e) => { if (!els.modeMenu.hidden && !e.target.closest('.mode')) closeMenu(false); });

// ---- Sidebar and window controls
const narrow = matchMedia('(max-width: 760px)');
const sidebarShown = () => (narrow.matches ? els.shell.classList.contains('sidebar-open-narrow') : !els.shell.classList.contains('sidebar-hidden'));
function syncToggle() {
  const shown = sidebarShown();
  els.toggle.setAttribute('aria-expanded', String(shown));
  els.toggle.setAttribute('aria-label', shown ? 'Hide sidebar' : 'Show sidebar');
}
narrow.addEventListener('change', syncToggle);
els.toggle.addEventListener('click', () => {
  els.shell.classList.toggle(narrow.matches ? 'sidebar-open-narrow' : 'sidebar-hidden');
  syncToggle();
});
for (const b of document.querySelectorAll('[data-window]')) b.addEventListener('click', () => api.windowControl(b.dataset.window));


// ---- Composer
function autosize() {
  els.input.style.height = 'auto';
  els.input.style.height = `${Math.min(els.input.scrollHeight, 240)}px`;
}
els.input.addEventListener('input', () => { if (conv) { conv.draft = els.input.value; scheduleSave(conv); } autosize(); updateSend(); });
els.input.addEventListener('keydown', (e) => {
  // Enter sends, Shift+Enter is a new line; never send while an IME is composing (e.isComposing / keyCode 229).
  if (e.key !== 'Enter' || e.shiftKey || e.isComposing || e.keyCode === 229) return;
  e.preventDefault();
  if (conv && !conv.busy) startTurn('send');
});
els.input.addEventListener('paste', (e) => {
  const files = [...(e.clipboardData?.items || [])].filter((i) => i.kind === 'file' && i.type.startsWith('image/')).map((i) => i.getAsFile()).filter(Boolean);
  if (!files.length) return;
  e.preventDefault();
  attachFiles(files, 'Pasted image');
});
els.form.addEventListener('dragover', (e) => { if ([...(e.dataTransfer?.types || [])].includes('Files')) { e.preventDefault(); els.form.classList.add('dropping'); } });
els.form.addEventListener('dragleave', () => els.form.classList.remove('dropping'));
els.form.addEventListener('drop', (e) => {
  els.form.classList.remove('dropping');
  const files = [...(e.dataTransfer?.files || [])];
  if (!files.length) return;
  e.preventDefault();
  attachFiles(files);
});
els.form.addEventListener('submit', (e) => { e.preventDefault(); if (conv) (conv.busy ? stop() : startTurn('send')); });

function updateSend() {
  const t = conv?.active;
  els.send.classList.toggle('stop', !!t);
  els.send.setAttribute('aria-label', t ? 'Stop' : 'Send');
  els.send.disabled = !conv || (t ? t.stopping : starting.has(conv.id) || (!els.input.value.trim() && !conv.draftImages.length));
  els.input.disabled = !conv;
  els.attach.disabled = !conv || conv.draftImages.length >= IMG.max;
}

function setTurnStatus(text) {
  els.turnStatus.hidden = !text;
  els.turnStatusText.textContent = text || '';
}

function statusFor(r) {
  if (r.stopping) return 'Stopping…';
  if (r.status === 'waiting') return `Waiting for ${r.model}…`;
  if (r.status === 'thinking') return `Thinking · ${r.model}`;
  if (r.status === 'streaming') return `Responding · ${r.model}`;
  if (r.status === 'working') {
    const wait = r.steps?.find((x) => x.status === 'waiting');
    if (wait) return `Waiting for your approval · ${wait.title}`;
    const run = [...(r.steps || [])].reverse().find((x) => x.status === 'running');
    return run ? `Working · ${run.title}` : `Working · ${r.model}`;
  }
  return '';
}

// ---- Conversations (Day 8). Several can be open at once; events go to the one their conversationId names.
/** id → Conversation for every chat opened or started in this session */
const convs = new Map();
/** The conversation on screen (null while a damaged chat's recovery panel is shown). */
let conv = null;
/** Chats whose send is being prepared (preflight); a second Enter in the same chat is ignored meanwhile. */
const starting = new Set();
/** message id → its <li> and parts (for the conversation on screen) */
const views = new Map();
/** Sidebar entries: store summaries, most recent first. */
let summaries = [];
const saved = new Set(); // ids that exist in the store

const newConversation = () => {
  const c = new Conversation({ id: crypto.randomUUID(), now: () => performance.now(), newId: () => crypto.randomUUID() });
  c.modeId = state.defaultModeId;
  c.title = NEW_TITLE;
  c.createdAt = new Date().toISOString();
  convs.set(c.id, c);
  return c;
};

// ---- Saving. One save in flight per chat; the latest state always wins. Drafts are saved after a short pause.
const saveTimers = new Map();
const saveChains = new Map();
function scheduleSave(c, delay = 400) {
  clearTimeout(saveTimers.get(c.id));
  saveTimers.set(c.id, setTimeout(() => { saveTimers.delete(c.id); persist(c); }, delay));
}
function flushSave(c) {
  if (!c || !saveTimers.has(c.id)) return saveChains.get(c?.id) || Promise.resolve();
  clearTimeout(saveTimers.get(c.id));
  saveTimers.delete(c.id);
  return persist(c);
}
/** Writes the chat to the store, or removes a chat that became blank. Never throws. */
function persist(c) {
  const run = async () => {
    if (!state.storeReady || recoveringIds.has(c.id) || !convs.has(c.id)) return;
    if (isBlank(c)) {
      if (saved.has(c.id)) { await api.store.remove(c.id).catch(() => null); saved.delete(c.id); summaries = summaries.filter((s) => s.id !== c.id); renderList(); }
      return;
    }
    let res;
    try { res = await api.store.save(toRecord(c)); } catch { res = null; }
    if (!res?.ok) { showNotice(res?.message || 'Ouh Llama could not save this chat.'); return; }
    const first = !saved.has(c.id);
    saved.add(c.id);
    summaries = [res.summary, ...summaries.filter((s) => s.id !== c.id)];
    renderList();
    if (first && c === conv) saveSettings({ lastConversationId: c.id });
  };
  const next = (saveChains.get(c.id) || Promise.resolve()).then(run, run);
  saveChains.set(c.id, next);
  return next;
}
function saveSettings(patch) {
  if (!state.storeReady) return;
  api.store.settings(patch).catch(() => null);
}
window.addEventListener('beforeunload', () => { for (const c of convs.values()) if (saveTimers.has(c.id)) flushSave(c); });

// ---- Search (Day 9): titles and message text, in main over the saved files.
let searchTimer = null, searchSeq = 0;
els.search.addEventListener('input', () => { clearTimeout(searchTimer); searchTimer = setTimeout(renderList, 150); });
els.search.addEventListener('keydown', (e) => { if (e.key === 'Escape' && els.search.value) { e.preventDefault(); els.search.value = ''; renderList(); } });
async function runSearch() {
  const query = els.search.value.trim();
  const seq = ++searchSeq;
  if (conv) await flushSave(conv);
  let r;
  try { r = await api.store.search(query); } catch { r = null; }
  if (seq !== searchSeq || els.search.value.trim() !== query) return; // a newer search is on its way
  const hits = r?.ok ? r.hits : [];
  els.chatItems.replaceChildren(...hits.map((h) => {
    const li = el('li', 'chat-item');
    li.dataset.id = h.id;
    const open = el('button', 'chat-open hit');
    open.type = 'button';
    open.setAttribute('aria-current', String(conv?.id === h.id));
    open.append(el('span', 'chat-title', h.title || NEW_TITLE));
    if (h.snippet) open.append(el('span', 'chat-snippet', h.snippet));
    open.addEventListener('click', () => openConversation(h.id));
    li.append(open);
    return li;
  }));
  els.historyNote.hidden = true;
  els.searchEmpty.hidden = false;
  els.searchEmpty.textContent = hits.length ? `${hits.length} ${hits.length === 1 ? 'chat matches' : 'chats match'}` : (r?.ok ? 'No chats match' : r?.message || 'Ouh Llama could not search your chats.');
}

// ---- Export (Day 9): Markdown or JSON through the system save dialog.
function closeExport(returnFocus = true) {
  els.exportMenu.hidden = true;
  els.exportBtn.setAttribute('aria-expanded', 'false');
  if (returnFocus) els.exportBtn.focus();
}
function openExport() {
  const canExport = !!conv && saved.has(conv.id);
  for (const b of els.exportMenu.querySelectorAll('[data-format]')) b.setAttribute('aria-disabled', String(!canExport));
  syncMenuChecks();
  els.exportMenu.hidden = false;
  els.exportBtn.setAttribute('aria-expanded', 'true');
  (canExport ? els.exportMenu.querySelector('button') : els.exportMenu.querySelector('[aria-checked="true"]')).focus();
}
els.exportBtn.addEventListener('click', () => (els.exportMenu.hidden ? openExport() : closeExport()));
els.exportMenu.addEventListener('keydown', (e) => {
  const items = [...els.exportMenu.querySelectorAll('button')].filter((b) => !b.hidden);
  const i = items.indexOf(document.activeElement);
  if (e.key === 'ArrowDown') { e.preventDefault(); items[(i + 1) % items.length].focus(); }
  else if (e.key === 'ArrowUp') { e.preventDefault(); items[(i - 1 + items.length) % items.length].focus(); }
  else if (e.key === 'Home') { e.preventDefault(); items[0].focus(); }
  else if (e.key === 'End') { e.preventDefault(); items.at(-1).focus(); }
  else if (e.key === 'Escape' || e.key === 'Tab') { e.preventDefault(); closeExport(); }
});
els.exportMenu.addEventListener('click', (e) => {
  const t = e.target.closest('[data-theme-choice]');
  if (t) {
    // Sunrise and sunset needs a location first; the dialog sets the theme once one is saved.
    if (t.dataset.themeChoice === 'auto' && !validLocation(state.location)) { closeExport(false); openSunDialog(); return; }
    setTheme(t.dataset.themeChoice, true); closeExport(); return;
  }
  if (e.target.closest('#mascot-toggle')) { setMascotOn(!state.mascotOn, true); closeExport(); return; }
  if (e.target.closest('#agent-files-toggle')) {
    state.agentFiles = !state.agentFiles;
    saveSettings({ agentFiles: state.agentFiles });
    syncMenuChecks();
    renderAgent();
    closeExport();
    announce(state.agentFiles ? 'Agent changes files without asking. Commands still ask.' : 'Agent asks before every file change and command.');
    return;
  }
  if (e.target.closest('#shortcuts-open')) { closeExport(false); openShortcuts(); }
});
document.addEventListener('pointerdown', (e) => { if (!els.exportMenu.hidden && !e.target.closest('.export')) closeExport(false); });
els.exportMenu.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-format]');
  if (!b || !conv) return;
  closeExport();
  if (b.getAttribute('aria-disabled') === 'true') { showNotice('Nothing to export yet: send a message first.'); return; }
  await flushSave(conv);
  let r;
  try { r = await api.chat.export({ id: conv.id, format: b.dataset.format }); } catch { r = null; }
  if (r?.ok) { showNotice(`Exported as ${r.name}`); announce(`Exported as ${r.name}`); }
  else if (r?.code !== 'cancelled') showNotice(r?.message || 'Ouh Llama could not export that chat.');
});

// ---- Sidebar list
/** The sidebar item being renamed: kept as it is when the list re-renders (e.g. a save finishing meanwhile). */
let editing = null;

function renderList() {
  // Re-inserting the item being renamed would take focus from its field: catch up when the rename ends.
  if (editing) { editing.dirty = true; return; }
  if (els.search.value.trim()) { runSearch(); return; } // the list shows search results until the box is cleared
  els.searchEmpty.hidden = true;
  // Grouped by last change, as in the mockups: Today, Previous 7 days, Older.
  const startOfToday = new Date(); startOfToday.setHours(0, 0, 0, 0);
  const groupOf = (s) => { const t = Date.parse(s.updatedAt || s.createdAt || ''); return !Number.isFinite(t) || t >= startOfToday ? 'Today' : t >= startOfToday - 7 * 864e5 ? 'Previous 7 days' : 'Older'; };
  let lastGroup = null;
  const items = summaries.flatMap((s) => {
    const g = groupOf(s);
    const head = g !== lastGroup ? [el('li', 'chat-group', g)] : [];
    lastGroup = g;
    return [...head, chatItem(s)];
  });
  els.chatItems.replaceChildren(...items);
  els.historyNote.hidden = summaries.length > 0;
}

function chatItem(s) {
  const li = el('li', 'chat-item');
  li.dataset.id = s.id;
  const open = el('button', 'chat-open');
  open.type = 'button';
  open.setAttribute('aria-current', String(conv?.id === s.id));
  const title = el('span', 'chat-title', s.title || NEW_TITLE);
  open.append(title);
  const live = convs.get(s.id)?.busy;
  if (live) { const dot = el('span', 'chat-live'); dot.setAttribute('aria-label', 'answering'); dot.role = 'img'; open.append(dot); }
  if (s.missing) open.append(el('span', 'chip warn', 'missing'));
  open.addEventListener('click', () => openConversation(s.id));
  const rename = iconBtn('chat-rename', `Rename ${s.title}`, 'M4 20h4l10-10-4-4L4 16v4ZM13.5 6.5l4 4');
  rename.addEventListener('click', () => startRename(li, s));
  const del = iconBtn('chat-delete', `Delete ${s.title}`, 'M5 7h14M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3');
  del.disabled = !!live;
  del.addEventListener('click', () => confirmDelete(s));
  li.append(open, rename, del);
  return li;
}

function iconBtn(cls, label, d) {
  const b = el('button', `icon-btn small-btn ${cls}`);
  b.type = 'button';
  b.setAttribute('aria-label', label);
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  p.setAttribute('d', d);
  svg.append(p);
  b.append(svg);
  return b;
}

/** Inline rename: Enter or leaving the field saves, Escape cancels. An empty name keeps the old one. */
function startRename(li, s) {
  const input = el('input', 'chat-rename-input');
  input.value = s.title;
  input.setAttribute('aria-label', 'Chat name');
  input.maxLength = 120;
  li.replaceChildren(input);
  editing = { id: s.id, li };
  input.focus();
  input.select();
  let done = false;
  const finish = async (commit) => {
    if (done) return;
    done = true;
    editing = null;
    const name = cleanTitle(input.value);
    if (commit && name && name !== s.title) {
      const c = await ensureLoaded(s.id);
      if (c) {
        c.title = name;
        if (c === conv) els.title.textContent = name;
        await persist(c);
        announce(`Renamed to ${name}`);
      }
    }
    renderList();
    els.chatItems.querySelector(`[data-id="${s.id}"] .chat-rename`)?.focus();
  };
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); finish(true); }
    else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
  });
  input.addEventListener('blur', () => finish(true));
}

/** Deleting asks first; a chat that is answering cannot be deleted until it is stopped. */
function confirmDelete(s) {
  els.confirmText.textContent = `“${s.title}” will be deleted from Ouh Llama. The last 7 daily snapshots in the data folder still hold it.`;
  els.confirmDialog.returnValue = '';
  els.confirmDialog.showModal();
  els.confirmCancel.focus();
  els.confirmDialog.onclose = async () => {
    if (els.confirmDialog.returnValue !== 'delete') { els.chatItems.querySelector(`[data-id="${s.id}"] .chat-delete`)?.focus(); return; }
    if (convs.get(s.id)?.busy) return;
    clearTimeout(saveTimers.get(s.id));
    saveTimers.delete(s.id);
    await (saveChains.get(s.id) || Promise.resolve());
    const res = await api.store.remove(s.id).catch(() => null);
    if (!res?.ok) { showNotice(res?.message || 'Ouh Llama could not delete this chat.'); return; }
    saved.delete(s.id);
    convs.delete(s.id);
    summaries = summaries.filter((x) => x.id !== s.id);
    announce(`Deleted ${s.title}`);
    if (conv?.id === s.id || !conv) showConversation(newConversation());
    else renderList();
    els.input.focus();
  };
}
els.confirmCancel.addEventListener('click', () => els.confirmDialog.close('cancel'));
els.confirmDelete.addEventListener('click', () => els.confirmDialog.close('delete'));

/** The chat as a Conversation, loading it from the store if needed; null if it cannot be opened. */
async function ensureLoaded(id) {
  if (convs.has(id)) return convs.get(id);
  let r;
  try { r = await api.store.load(id); } catch { r = null; }
  if (r?.ok && r.status === 'ready') {
    const c = fromRecord(r.conversation, { now: () => performance.now(), newId: () => crypto.randomUUID() });
    convs.set(id, c);
    saved.add(id);
    return c;
  }
  return r?.ok && r.status === 'recovery' ? { recovery: r } : null;
}

async function openConversation(id) {
  if (conv?.id === id) { els.input.focus(); return; }
  if (conv) await flushSave(conv);
  const c = await ensureLoaded(id);
  if (!c) { showNotice('Ouh Llama could not open this chat.'); return; }
  if (c.recovery) { showConversationRecovery(c.recovery); return; }
  showConversation(c);
  saveSettings({ lastConversationId: id });
  if (narrow.matches) { els.shell.classList.remove('sidebar-open-narrow'); syncToggle(); }
  els.input.focus();
}

/** Puts a conversation on screen: transcript, title, draft, mode and its turn status. */
function showConversation(c) {
  conv = c;
  els.convRecovery.hidden = true;
  els.messages.hidden = false;
  views.clear();
  renderAll();
  els.title.textContent = c.title || NEW_TITLE;
  updateSubtitle();
  els.input.value = c.draft;
  autosize();
  renderAttachments();
  state.modeId = c.modeId || state.defaultModeId;
  renderMode();
  renderMenu();
  setTurnStatus(c.active ? statusFor(c.active) : '');
  updateSend();
  renderList();
  keepScrolled(true);
  updateMascot();
}

$('new-chat').addEventListener('click', async () => {
  if (conv && isBlank(conv) && !saved.has(conv.id)) { els.input.focus(); return; }
  if (conv) await flushSave(conv);
  showConversation(newConversation());
  hideNotice();
  saveSettings({ lastConversationId: null });
  els.input.focus();
});

// ---- A chat whose file cannot be used: its own recovery panel, explicit choices, the rest of the app works.
const recoveringIds = new Set();
function showConversationRecovery(r) {
  conv = null;
  recoveringIds.add(r.id);
  views.clear();
  els.messages.replaceChildren();
  els.messages.hidden = true;
  els.empty.hidden = true;
  els.convRecovery.hidden = false;
  const s = summaries.find((x) => x.id === r.id);
  els.title.textContent = s?.title || 'Chat';
  els.subtitle.textContent = '';
  els.input.value = '';
  setTurnStatus('');
  updateSend();
  renderList();
  els.convRecoveryProblem.textContent = `${r.problem} ${r.untouched}`;
  els.convRecoveryError.hidden = !r.error;
  els.convRecoveryError.textContent = r.error || '';
  const choices = [
    ...r.snapshots.map((x) => ({ id: `restore-${x.day}`, label: `Restore the copy from ${dayLabel(x.day)}`, note: `${x.messages ?? 0} messages then. The current files are kept, renamed.`, run: () => api.store.recover({ scope: 'conversation', id: r.id, action: 'restore', day: x.day }) })),
    { id: 'set-aside', label: 'Remove it from the list', note: r.setAsideNote, run: () => api.store.recover({ scope: 'conversation', id: r.id, action: 'set-aside' }) }
  ];
  els.convRecoveryChoices.replaceChildren(...choices.map((ch) => {
    const li = el('li');
    const b = el('button', 'choice');
    b.type = 'button';
    b.dataset.choice = ch.id;
    b.append(el('span', 'choice-label', ch.label), el('span', 'choice-note', ch.note));
    b.addEventListener('click', async () => {
      for (const x of els.convRecoveryChoices.querySelectorAll('button')) x.disabled = true;
      let res;
      try { res = await ch.run(); } catch { res = null; }
      if (res?.ok && res.status === 'ready') {
        recoveringIds.delete(r.id);
        const c = fromRecord(res.conversation, { now: () => performance.now(), newId: () => crypto.randomUUID() });
        convs.set(r.id, c);
        saved.add(r.id);
        showConversation(c);
        announce('Chat restored');
      } else if (res?.ok && res.status === 'removed') {
        recoveringIds.delete(r.id);
        summaries = summaries.filter((x) => x.id !== r.id);
        showConversation(newConversation());
        announce('Chat removed from the list');
      } else if (res?.ok && res.status === 'recovery') {
        showConversationRecovery(res);
      } else {
        for (const x of els.convRecoveryChoices.querySelectorAll('button')) x.disabled = false;
        els.convRecoveryError.hidden = false;
        els.convRecoveryError.textContent = res?.message || 'Ouh Llama could not do that.';
      }
    });
    li.append(b);
    return li;
  }));
  els.convRecoveryChoices.querySelector('button')?.focus();
}

// ---- Turns (state machine in turn.js)
/** @param {'send' | 'retry'} kind */
async function startTurn(kind) {
  const c = conv;
  if (!c || c.busy || starting.has(c.id)) return;
  if (kind === 'send' && !els.input.value.trim() && !c.draftImages.length) return;
  starting.add(c.id);
  updateSend();
  try {
    if (!(await preflight(mode(), kind === 'send' && c.draftImages.length > 0))) return;
    if (conv !== c) return; // the person switched chats during the check
    const m = mode();
    hideNotice();
    const requestId = crypto.randomUUID();
    c.draft = els.input.value;
    const r = kind === 'retry'
      ? c.retry({ requestId, modeId: m.id, model: m.model })
      : c.begin({ text: c.draft, images: c.draftImages, requestId, modeId: m.id, model: m.model });
    if (!r.ok) return;
    clearTimeout(saveTimers.get(c.id));
    if (kind === 'send') {
      els.input.value = '';
      autosize();
      renderAttachments();
      if (!c.title || c.title === NEW_TITLE) { c.title = r.user.content.trim() ? titleFrom(r.user.content) : 'Image'; els.title.textContent = c.title; }
    }
    renderAll();
    keepScrolled(true);
    starting.delete(c.id);
    updateSend();
    setTurnStatus(statusFor(r.reply));
    updateMascot();
    renderList();
    const res = await api.chat.send({ requestId, conversationId: c.id, modeId: m.id, messages: r.messages, ...(c.agent ? { agent: { workDir: workDir(c), folders: [...(c.folders || [])], allowFiles: state.agentFiles } } : {}) });
    if (!res?.ok) {
      // Nothing started: roll back so no turn is lost or duplicated.
      const back = c.refused(requestId);
      if (c === conv) {
        if (back) { els.input.value = back.draft; autosize(); renderAttachments(); }
        renderAll();
        setTurnStatus('');
        if (res?.code === 'no-vision') showNotice(noVisionText(m), [pickMode], { kind: 'no-vision' });
        else if (res?.code === 'no-folder') showNotice(res.message, [{ label: 'Choose a folder', run: chooseFolder }], { kind: 'no-folder' });
        else if (res?.code === 'no-tools') showNotice(res.message, [pickMode, { label: 'Turn Agent off', run: () => setAgent(false) }], { kind: 'no-tools' });
        else showNotice(res?.message || 'Ouh Llama could not send that request.');
        els.input.focus();
      }
      renderList();
      return;
    }
    c.accepted(requestId);
    r.reply.dropped = res.dropped || 0;
    persist(c); // the user turn is on disk even if the app closes mid-reply
  } finally {
    starting.delete(c.id);
    updateSend();
  }
}

async function stop() {
  const requestId = conv?.stop();
  if (!requestId) return;
  updateSend();
  updateMascot();
  setTurnStatus('Stopping…');
  await api.chat.stop({ requestId });
}

api.chat.onEvent((ev) => {
  const c = convs.get(ev?.conversationId);
  const r = c?.apply(ev); // null for stale events (other request, after the end, unknown chat)
  if (!r) return;
  const ended = c.active !== r;
  if (!ended && (r.status === 'thinking' || r.status === 'streaming')) checkPlacement(r);
  if (ended && r.status === 'stopped') r.stoppedHere = true;
  if (ended) persist(c);
  if (c !== conv) { if (ended) renderList(); return; } // a chat in the background keeps streaming into its own state
  renderReply(r);
  updateMascot();
  if (!ended) {
    setTurnStatus(statusFor(r));
    // The live region hears status changes (Thinking → Responding), never each token.
    if (r.status !== r.announced) { r.announced = r.status; if (r.status === 'thinking' || r.status === 'streaming') announce(statusFor(r)); }
    const wait = r.steps?.find((x) => x.status === 'waiting');
    if (wait && r.announcedWait !== wait.id) {
      r.announcedWait = wait.id;
      announce(`Approval needed: ${wait.title}. Allow or deny it in the reply.`);
      // Bring the card's buttons into view (the reader may be scrolled up, or the card may sit under the fold).
      const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
      views.get(r.id)?.stepViews.get(wait.id)?.li.querySelector('.approval-row')?.scrollIntoView({ block: 'nearest', behavior: reduce ? 'auto' : 'smooth' });
    }
    return;
  }
  turnEnded(r);
});

function turnEnded(r) {
  wake();
  updateMascot();
  setTurnStatus('');
  updateSend();
  renderAll(); // moves Retry to the new last reply
  renderList();
  keepScrolled();
  updateSubtitle();
  if (r.status === 'done') announce(problemText(r) || (shortfall(r) ? 'Reply cut off at the context limit' : 'Reply finished'));
  else if (r.status === 'stopped') announce('Stopped');
  else announce(r.error.message);
  els.input.focus();
  // A failure may mean Ollama went away or a model was removed.
  if (r.status === 'error') refreshStatus();
}

// ---- Notice bar: a problem that blocks sending, with the actions that fix it (say the state, then the action).
/**
 * @param {string} text
 * @param {null | {label: string, run: () => void} | {label: string, run: () => void}[]} [actions]
 * @param {{kind?: string, progress?: number | null, sticky?: boolean}} [opts] kind names the notice for later
 *   checks; progress (0–1, or NaN for "unknown") shows a bar; sticky hides Dismiss (an install in progress).
 */
function showNotice(text, actions = null, { kind = 'info', progress = null, sticky = false } = {}) {
  const list = [actions].flat().filter(Boolean);
  els.noticeText.textContent = text;
  [els.noticeAction, els.noticeAction2].forEach((b, i) => { b.hidden = !list[i]; b.textContent = list[i]?.label || ''; });
  noticeRuns = list.map((a) => a.run);
  noticeKind = kind;
  els.noticeProgress.hidden = progress == null;
  if (progress != null) { if (Number.isFinite(progress)) els.noticeProgress.value = progress; else els.noticeProgress.removeAttribute('value'); }
  els.noticeClose.hidden = sticky;
  els.notice.hidden = false;
}
function hideNotice() { els.notice.hidden = true; noticeRuns = []; noticeKind = null; }
let noticeRuns = [], noticeKind = null;
[els.noticeAction, els.noticeAction2].forEach((b, i) => b.addEventListener('click', () => { const run = noticeRuns[i]; hideNotice(); run?.(); }));
els.noticeClose.addEventListener('click', () => { hideNotice(); els.input.focus(); });

const OFFLINE = 'Ollama isn\'t running. Start it with: systemctl start ollama';
const checkAgain = { label: 'Check again', run: () => checkOllama() };
const pickMode = { label: 'Choose another mode', run: () => openMenu() };
const noVisionText = (m) => `${m.label} (${m.model}) can't read images. Choose a mode that can, or remove the images to send only the text.`;
const missingText = (m) => `${m.label} needs ${m.model}, which isn't installed. Install it, or choose another mode.`;
const install = (model) => ({ label: `Install ${model}`, run: () => startPull(model) });

// ---- Model install (Day 10): only when the person asks, with progress and Cancel. Never switches mode by itself.
/** The install in flight: {model, requestId, status, completed, total} */
let pulling = null;
const gb = (n) => (n / 1e9).toFixed(n >= 1e10 ? 0 : 1);
function pullText(p) {
  const pct = p.total ? Math.floor((p.completed / p.total) * 100) : null;
  const what = p.status && !/^pulling [0-9a-f]{6,}/.test(p.status) ? ` · ${p.status}` : '';
  return `Installing ${p.model}${pct != null ? ` · ${pct}% (${gb(p.completed)} of ${gb(p.total)} GB)` : what}`;
}
const cancelInstall = (model) => ({ label: 'Cancel install', run: () => { api.models.cancel({ model }).catch(() => null); showNotice(`Cancelling the install of ${model}…`, null, { kind: 'install', sticky: true }); } });
async function startPull(model) {
  if (pulling) { showNotice(pullText(pulling), cancelInstall(pulling.model), { kind: 'install', progress: NaN, sticky: true }); return; }
  let r;
  try { r = await api.models.pull({ model }); } catch { r = null; }
  if (!r?.ok) { showNotice(r?.message || 'Ouh Llama could not install that model.', pickMode, { kind: 'install-ended' }); return; }
  pulling = { model, requestId: r.requestId, status: 'starting', completed: 0, total: 0 };
  showNotice(pullText(pulling), cancelInstall(model), { kind: 'install', progress: NaN, sticky: true });
  renderMenu();
  announce(`Installing ${model}`);
}
api.models.onEvent((ev) => {
  if (!pulling || ev?.requestId !== pulling.requestId) return;
  const model = pulling.model;
  if (ev.type === 'progress') {
    Object.assign(pulling, { status: ev.status, completed: ev.completed, total: ev.total });
    if (noticeKind === 'install') showNotice(pullText(pulling), cancelInstall(model), { kind: 'install', progress: pulling.total ? pulling.completed / pulling.total : NaN, sticky: true });
    renderMenu();
    return;
  }
  pulling = null;
  refreshStatus().then(() => {
    // The person's draft and mode are left as they were: nothing is sent or switched automatically.
    if (ev.type === 'done') { showNotice(`${model} is installed.${els.input.value.trim() ? ' Your message is still in the box: press Enter to send it.' : ''}`, null, { kind: 'install-ended' }); announce(`${model} is installed`); }
    else if (ev.type === 'cancelled') showNotice(`Install of ${model} cancelled. Ollama keeps the parts already downloaded.`, [install(model), pickMode], { kind: 'install-ended' });
    else showNotice(`${model} could not be installed: ${ev.message}${ev.detail ? ` (${ev.detail})` : ''}`, [{ label: 'Try again', run: () => startPull(model) }, pickMode], { kind: 'install-ended' });
  });
});

async function checkOllama() {
  await refreshStatus(); // shows or clears the offline notice
  if (state.running) { announce('Ollama is running'); els.input.focus(); }
}

/** Checks what can be checked before sending. Returns false (and shows a notice) when the turn cannot start. */
async function preflight(m, withImages = false) {
  if (state.running !== true) await refreshStatus();
  if (state.running !== true) { showNotice(OFFLINE, checkAgain, { kind: 'offline' }); return false; }
  const fresh = mode();
  if (fresh && !fresh.installed) {
    if (pulling?.model === fresh.model) showNotice(pullText(pulling), cancelInstall(fresh.model), { kind: 'install', progress: NaN, sticky: true });
    else showNotice(missingText(fresh), [install(fresh.model), pickMode], { kind: 'missing' });
    return false;
  }
  if (withImages && fresh?.vision === false) {
    showNotice(noVisionText(fresh), [pickMode, { label: 'Remove images', run: () => removeAllImages() }], { kind: 'no-vision' });
    return false;
  }
  return !!m;
}

// ---- Images (Day 13). Main reads picked files and stores bytes by hash; the renderer decodes and scales.
// Policy (src/main/images.cjs): PNG, JPEG, WebP; ≤ 10 MB; ≤ 3 per message; sent at most 1024×768.
const IMG = { max: 3, types: ['image/png', 'image/jpeg', 'image/webp'], maxBytes: 10 * 1024 * 1024, maxSide: 1024, maxPixels: 1024 * 768 };
/** hash → blob: URL for display (never a file path) */
const imageUrls = new Map();
/** hash → {name, scaled, width, height} for previews in this session */
const imageInfo = new Map();

async function imageUrl(hash) {
  if (imageUrls.has(hash)) return imageUrls.get(hash);
  let r;
  try { r = await api.images.get(hash); } catch { r = null; }
  if (!r?.ok) return null;
  const url = URL.createObjectURL(new Blob([r.bytes], { type: r.mime }));
  imageUrls.set(hash, url);
  return url;
}

/** A row of thumbnails; each loads asynchronously. A missing file shows a labelled placeholder. */
function imageStrip(hashes, cls) {
  const box = el('div', cls);
  hashes.forEach((h, i) => {
    const img = el('img', 'thumb');
    img.alt = `Attached image ${i + 1}`;
    img.decoding = 'async';
    box.append(img);
    imageUrl(h).then((url) => { if (url) img.src = url; else img.replaceWith(el('span', 'thumb missing', 'Image missing')); });
  });
  return box;
}

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

/** Decodes and, if needed, scales an image to the policy. Returns {bytes, scaled, width, height} or {problem}. */
async function prepareImage(bytes, mime, name) {
  if (!IMG.types.includes(mime)) return { problem: `${name} isn't a PNG, JPEG or WebP image.` };
  if (bytes.byteLength > IMG.maxBytes) return { problem: `${name} is larger than 10 MB. Choose a smaller image or export a smaller copy.` };
  let bmp;
  try { bmp = await createImageBitmap(new Blob([bytes], { type: mime })); } catch { return { problem: `${name} couldn't be read as an image.` }; }
  const { width: w, height: h } = bmp;
  const scale = Math.min(1, IMG.maxSide / Math.max(w, h), Math.sqrt(IMG.maxPixels / (w * h)));
  if (scale >= 1) { bmp.close(); return { bytes, scaled: false, width: w, height: h }; }
  const W = Math.max(1, Math.floor(w * scale)), H = Math.max(1, Math.floor(h * scale));
  const canvas = new OffscreenCanvas(W, H);
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bmp, 0, 0, W, H);
  bmp.close();
  // JPEG stays JPEG; PNG and WebP (which may have transparency) become PNG.
  const blob = await canvas.convertToBlob(mime === 'image/jpeg' ? { type: 'image/jpeg', quality: 0.9 } : { type: 'image/png' });
  return { bytes: new Uint8Array(await blob.arrayBuffer()), scaled: true, width: W, height: H };
}

/** Adds files (from the picker as {name, mime, bytes}, or File objects from paste/drop) to the draft. */
async function attachFiles(files, fallbackName = 'That file', problems = []) {
  const c = conv;
  if (!c) return;
  let added = 0;
  for (const f of files) {
    if (c.draftImages.length >= IMG.max) { problems.push(`Up to ${IMG.max} images per message. Remove one to add another.`); break; }
    const name = f.name || fallbackName;
    // A File from paste/drop (Blob.bytes is a method there) or {name, mime, bytes} from the picker.
    const isBlob = f instanceof Blob;
    const bytes = isBlob ? new Uint8Array(await f.arrayBuffer()) : f.bytes;
    const mime = (isBlob ? f.type : f.mime) || '';
    const prep = await prepareImage(bytes, mime, name);
    if (prep.problem) { problems.push(prep.problem); continue; }
    let r;
    try { r = await api.images.add({ bytes: prep.bytes }); } catch { r = null; }
    if (!r?.ok) { problems.push(r?.message ? `${name}: ${r.message}` : `Ouh Llama could not attach ${name}.`); continue; }
    imageInfo.set(r.hash, { name, scaled: prep.scaled, width: r.width, height: r.height });
    if (!c.draftImages.includes(r.hash)) { c.draftImages.push(r.hash); added++; }
  }
  if (c === conv) { renderAttachments(); updateSend(); }
  scheduleSave(c, 0);
  if (problems.length) showNotice([...new Set(problems)].join(' '), null, { kind: 'attach' });
  else if (noticeKind === 'attach') hideNotice();
  if (added) announce(`${plural(added, 'image', 'images')} attached`);
}

els.attach.addEventListener('click', async () => {
  if (!conv || conv.draftImages.length >= IMG.max) return;
  let r;
  try { r = await api.images.pick(); } catch { r = null; }
  if (r?.code === 'cancelled') { els.input.focus(); return; }
  if (!r?.ok) { showNotice(r?.message || 'Ouh Llama could not open the file picker.'); return; }
  await attachFiles(r.files, 'That file', r.problems.map((p) => p.message));
  els.input.focus();
});

function renderAttachments() {
  const hashes = conv?.draftImages || [];
  els.attachments.hidden = !hashes.length;
  els.attachments.replaceChildren(...hashes.map((h, i) => {
    const info = imageInfo.get(h);
    const li = el('li', 'attachment');
    li.dataset.hash = h;
    const img = el('img', 'thumb');
    img.alt = `Attached image ${i + 1}${info?.name ? `: ${info.name}` : ''}`;
    if (info) li.title = `${info.name} · ${info.width}×${info.height}${info.scaled ? ' (scaled down for the model)' : ''}`;
    imageUrl(h).then((url) => { if (url) img.src = url; });
    const rm = iconBtn('attachment-remove', `Remove image ${i + 1}${info?.name ? `, ${info.name}` : ''}`, 'M7 7l10 10M17 7 7 17');
    rm.addEventListener('click', () => removeImage(h));
    li.append(img, rm);
    return li;
  }));
}

function removeImage(hash) {
  const c = conv;
  if (!c) return;
  const i = c.draftImages.indexOf(hash);
  if (i < 0) return;
  c.draftImages.splice(i, 1);
  renderAttachments();
  updateSend();
  scheduleSave(c, 0);
  announce('Image removed');
  (els.attachments.querySelectorAll('.attachment-remove')[Math.min(i, c.draftImages.length - 1)] || els.input).focus();
  if (noticeKind === 'no-vision' && !c.draftImages.length) hideNotice();
}
function removeAllImages() {
  if (!conv) return;
  conv.draftImages = [];
  renderAttachments();
  updateSend();
  scheduleSave(conv, 0);
  announce('Images removed');
  els.input.focus();
}

// ---- Rendering
const thoughtFor = (ms) => `Thought for ${Math.max(1, Math.round(ms / 1000))} s`;
const OFFLINE_CODES = ['unreachable', 'timeout', 'interrupted'];

function renderAll() {
  if (!conv) return;
  const keep = new Set();
  const nodes = conv.messages.map((m) => {
    keep.add(m.id);
    if (m.kind === 'user') return userView(m).item;
    renderReply(m);
    return views.get(m.id).item;
  });
  for (const id of views.keys()) if (!keep.has(id)) views.delete(id);
  els.messages.replaceChildren(...nodes);
  els.empty.hidden = conv.messages.length > 0;
}

function userView(m) {
  let v = views.get(m.id);
  if (!v) {
    const item = el('li', 'msg user');
    if (m.images?.length) item.append(imageStrip(m.images, 'user-images'));
    if (m.content || !m.images?.length) item.append(el('div', 'bubble', m.content));
    v = { item };
    views.set(m.id, v);
  }
  return v;
}

function replyView(r) {
  let v = views.get(r.id);
  if (v) return v;
  const item = el('li', 'msg assistant');
  item.dataset.status = r.status;
  const thinking = el('details', 'thinking');
  thinking.hidden = true;
  const summary = el('summary');
  const thinkLabel = el('span', null, 'Thinking…');
  summary.append(icon(ICON.bulb), thinkLabel);
  const thinkBody = el('div', 'think-body');
  thinking.append(summary, thinkBody);
  const steps = el('ol', 'steps');
  steps.hidden = true;
  steps.setAttribute('aria-label', 'Steps on this computer');
  const body = el('div', 'body');
  const error = el('p', 'error');
  error.hidden = true;
  error.setAttribute('role', 'alert');
  const meta = el('p', 'meta small muted');
  meta.hidden = true;
  const actions = el('div', 'reply-actions');
  actions.hidden = true;
  const metaRow = el('div', 'meta-row');
  metaRow.append(meta, actions);
  item.append(thinking, steps, body, error, metaRow);
  v = { item, thinking, thinkLabel, thinkBody, steps, stepViews: new Map(), body, error, meta, actions };
  views.set(r.id, v);
  return v;
}

function renderReply(r) {
  const v = replyView(r);
  const live = !TERMINAL.includes(r.status);
  v.item.dataset.status = r.status;
  v.item.classList.toggle('streaming', live);
  // Thinking stays collapsed unless the user opens it.
  if (r.thinking) {
    v.thinking.hidden = false;
    if (v.thinkBody.textContent !== r.thinking) v.thinkBody.textContent = r.thinking;
    v.thinkLabel.textContent = r.thinkMs != null ? thoughtFor(r.thinkMs) : 'Thinking…';
  }
  v.reply = r;
  renderSteps(r, v);
  if (v.rendered !== r.content) { if (live) scheduleBody(v); else paintBody(v); }
  const problem = problemText(r);
  v.error.hidden = !problem;
  if (problem && v.error.textContent !== problem) v.error.textContent = problem;
  v.meta.hidden = live;
  if (!live) v.meta.textContent = metaFor(r);
  renderActions(r, v);
}

// ---- Agent steps: what Ouh Llama did or wants to do on this computer, with approval cards for changes.
const SVG_NS = 'http://www.w3.org/2000/svg';
const STEP_ICONS = {
  list_directory: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z',
  find_files: 'M11 5a6 6 0 1 0 0 12 6 6 0 0 0 0-12zM20 20l-4.5-4.5',
  create_folder: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2zM12 10v6M9 13h6',
  read_file: 'M6 3h8l4 4v14H6zM14 3v4h4M9 12h6M9 16h6',
  write_file: 'M4 20h4L19 9l-4-4L4 16zM13 7l4 4',
  edit_file: 'M4 20h4L19 9l-4-4L4 16zM13 7l4 4',
  move_to_trash: 'M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13',
  run_command: 'M3 5h18v14H3zM7 9l3 3-3 3M13 15h4',
  run_python: 'M6 3h8l4 4v14H6zM14 3v4h4M10 12l-2 2 2 2M14 12l2 2-2 2'
};
const STEP_STATUS = { running: 'Running…', waiting: 'Needs your OK', done: 'Done', error: 'Failed', denied: 'Denied', cancelled: 'Cancelled' };
/** A small inline icon from one SVG path. */
function icon(d) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', d);
  svg.append(path);
  return svg;
}
const ICON = {
  bulb: 'M9.5 18h5M10.5 21h3M12 3a6 6 0 0 0-3.6 10.8c.7.5 1.1 1.3 1.1 2.1v.1h5v-.1c0-.8.4-1.6 1.1-2.1A6 6 0 0 0 12 3z',
  copy: 'M9 9h10v10H9zM5 15V5h10',
  retry: 'M4 12a8 8 0 1 0 2.3-5.6M4 4v4h4',
  warn: 'M12 3 2 20h20zM12 10v4M12 17v.01'
};
function stepIcon(tool) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', STEP_ICONS[tool] || 'M12 3v18M3 12h18');
  svg.append(path);
  return svg;
}
function renderSteps(r, v) {
  const steps = r.steps || [];
  v.steps.hidden = !steps.length;
  for (const s of steps) {
    let sv = v.stepViews.get(s.id);
    const key = JSON.stringify([s.status, s.title, s.command, s.note, s.exitCode, s.output?.length || 0]);
    if (sv?.key === key) continue;
    if (!sv) { sv = { li: el('li', 'step') }; v.stepViews.set(s.id, sv); v.steps.append(sv.li); }
    sv.key = key;
    fillStep(sv, s, r);
  }
}
function fillStep(sv, s, r) {
  const li = sv.li;
  li.dataset.status = s.status;
  li.dataset.tool = s.tool || '';
  const head = el('div', 'step-head');
  const secs = s.durationMs != null && s.status !== 'waiting' ? ` · ${s.durationMs < 1000 ? `${s.durationMs} ms` : `${Math.round(s.durationMs / 100) / 10} s`}` : '';
  head.append(stepIcon(s.tool), el('span', 'step-title', s.title || s.tool), el('span', 'step-status', `${STEP_STATUS[s.status] || s.status}${secs}`));
  const parts = [head];
  if (s.command && s.status !== 'waiting') {
    if (s.tool === 'run_python') {
      // A script can be long: it stays folded, like the output.
      const d = el('details', 'step-output');
      const lines = s.command.split('\n').length;
      d.append(el('summary', null, `Python script · ${lines} ${lines === 1 ? 'line' : 'lines'}${s.edited ? ' (edited by you)' : ''}`), el('pre', null, s.command));
      parts.push(d);
    } else parts.push(el('pre', 'step-cmd', `$ ${s.command}${s.edited ? '   (edited by you)' : ''}`));
  }
  if ((s.tool === 'run_command' || s.tool === 'run_python') && s.target && s.status !== 'waiting') parts.push(el('p', 'step-note', `in ${s.target}`));
  if (s.note) parts.push(el('p', 'step-note', s.note));
  if (s.auto && s.status !== 'waiting') parts.push(el('p', 'step-note', 'Done without asking (your setting: change files without asking)'));
  if (s.output) {
    const d = el('details', 'step-output');
    const lines = s.output.split('\n').length;
    d.append(el('summary', null, `Output · ${lines} ${lines === 1 ? 'line' : 'lines'}`), el('pre', null, s.output));
    if (s.status === 'running' || s.status === 'error') d.open = true;
    parts.push(d);
  }
  if (s.status === 'waiting') parts.push(approvalCard(s, r));
  li.replaceChildren(...parts);
  const out = li.querySelector('.step-output pre');
  if (out && s.status === 'running') out.scrollTop = out.scrollHeight;
}
function approvalCard(s, r) {
  const card = el('div', 'approval');
  card.setAttribute('role', 'group');
  card.setAttribute('aria-label', `Approval needed: ${s.title}`);
  let ta = null;
  const title = el('p', 'approval-title');
  title.append(icon(ICON.warn), el('span', null, s.tool === 'run_command' ? 'Ouh Llama wants to run a command' : s.tool === 'run_python' ? 'Ouh Llama wants to run a Python script' : `Ouh Llama wants to ${s.title.charAt(0).toLowerCase()}${s.title.slice(1)}`));
  card.append(title);
  if (s.tool === 'run_command' || s.tool === 'run_python') {
    const py = s.tool === 'run_python';
    card.append(el('p', null, `In ${s.target}. Check it (you can edit it), then allow or deny it.${py ? ' It runs with Ouh Llama\'s own Python and makes the files the script saves.' : ''}`));
    ta = el('textarea');
    ta.value = s.command || '';
    ta.rows = Math.min(py ? 14 : 6, Math.max(1, (s.command || '').split('\n').length));
    ta.spellcheck = false;
    ta.setAttribute('aria-label', py ? 'Python script to run' : 'Command to run');
    card.append(ta);
  } else {
    card.append(el('p', null, s.tool === 'move_to_trash' ? 'It goes to the Trash, so you can restore it. Allow it or deny it.' : 'Allow it or deny it.'));
    if (s.preview) {
      const d = el('details');
      d.open = true;
      d.append(el('summary', null, s.tool === 'edit_file' ? 'The change' : 'What it will write'), el('pre', 'step-preview', s.preview));
      card.append(d);
    }
  }
  const row = el('div', 'approval-row');
  const kind = s.approval === 'commands' ? 'commands' : 'file changes';
  const choices = [['once', 'Allow once', 'primary'], ['chat', `Allow ${kind} for this chat`, ''], ['deny', 'Deny', '']];
  const buttons = choices.map(([decision, label, cls]) => {
    const b = el('button', `action-btn ${cls}`.trim(), label);
    b.type = 'button';
    b.dataset.decision = decision;
    b.addEventListener('click', async () => {
      for (const x of buttons) x.disabled = true;
      if (ta) ta.readOnly = true;
      const res = await api.agent.approve({ requestId: r.requestId, stepId: s.id, decision, ...(ta ? { command: ta.value } : {}) }).catch(() => null);
      if (!res?.ok) { for (const x of buttons) x.disabled = false; if (ta) ta.readOnly = false; announce(res?.message || 'Ouh Llama could not send your answer.'); return; }
      announce(decision === 'deny' ? 'Denied' : decision === 'chat' ? `Allowed. ${kind[0].toUpperCase()}${kind.slice(1)} are allowed for the rest of this chat.` : 'Allowed once');
    });
    return b;
  });
  row.append(...buttons);
  card.append(row);
  return card;
}

/** Renders a reply's Markdown into its body now. Scroll follows only if the reader is at the bottom. */
function paintBody(v) {
  if (v.frame) { cancelAnimationFrame(v.frame); clearTimeout(v.timer); v.frame = v.timer = null; }
  const text = v.reply.content;
  if (v.rendered === text) return;
  v.body.replaceChildren(renderMarkdown(text));
  v.rendered = text;
  keepScrolled();
}
/** While a reply streams, its Markdown is re-rendered at most once per frame (a timer covers a hidden window). */
function scheduleBody(v) {
  if (v.frame) return;
  const run = () => { v.frame = v.timer = null; if (views.get(v.reply.id) === v) paintBody(v); };
  v.frame = requestAnimationFrame(() => { clearTimeout(v.timer); run(); });
  v.timer = setTimeout(() => { cancelAnimationFrame(v.frame); run(); }, 100);
}

/** Error text for a failed reply, or an explanation for a finished one that has no usable answer. */
function problemText(r) {
  if (r.status === 'error') return r.error.detail ? `${r.error.message} (${r.error.detail})` : r.error.message;
  const short = shortfall(r);
  if (!short || (short === 'cut-off' && r.content.trim())) return '';
  if (short === 'cut-off') return `${r.model} used the whole context${r.thinking ? ' thinking' : ''} and wrote no answer. Retry, ask a narrower question, or use a mode without thinking.`;
  return `${r.model} finished without writing an answer. Retry, or try another mode.`;
}

function metaFor(r) {
  const m = state.modes.find((x) => x.id === r.modeId);
  const parts = [r.model, m?.label];
  if (r.thinkMs != null) parts.push(`${Math.max(1, Math.round(r.thinkMs / 1000))} s thinking`);
  if (r.status === 'done' && r.metrics?.tokensPerSecond) parts.push(`${Math.round(r.metrics.tokensPerSecond)} tok/s`);
  if (r.steps?.length) parts.push(`Agent · ${r.steps.length} ${r.steps.length === 1 ? 'step' : 'steps'}`);
  if (r.status === 'stopped') parts.push('Stopped');
  if (shortfall(r) === 'cut-off') parts.push('Cut off at the context limit');
  if (r.dropped) parts.push(`Recent turns only: ${r.dropped} earlier ${r.dropped === 1 ? 'message' : 'messages'} left out to fit the context`);
  return parts.filter(Boolean).join(' · ');
}

/** Retry sits on the last reply only; a failed reply also gets the action that fixes its cause. */
function renderActions(r, v) {
  const buttons = [];
  if (TERMINAL.includes(r.status) && r.content) buttons.push(iconAct({ label: 'Copy', name: 'Copy reply', d: ICON.copy, run: (e) => copyText(r.content, e.currentTarget), cls: 'copy-reply' }));
  if (r === conv.lastReply && TERMINAL.includes(r.status) && !conv.busy) {
    if (r.status === 'error' && OFFLINE_CODES.includes(r.error.code)) buttons.push(actionBtn(checkAgain));
    if (r.status === 'error' && r.error.code === 'model-missing') buttons.push(actionBtn(install(r.model)), actionBtn(pickMode));
    buttons.push(iconAct({ label: 'Retry', name: 'Retry', d: ICON.retry, run: () => startTurn('retry'), cls: 'retry' }));
  }
  v.actions.replaceChildren(...buttons);
  v.actions.hidden = !buttons.length;
}

/** A small icon button on the meta line (Copy, Retry), as in the mockups; its word stays as a hidden label. */
function iconAct({ label, name, d, run, cls }) {
  const b = el('button', `icon-act ${cls}`);
  b.type = 'button';
  b.title = name;
  b.append(icon(d), el('span', 'visually-hidden btn-label', label));
  b.addEventListener('click', run);
  return b;
}
function actionBtn({ label, run, cls }) {
  const b = el('button', `action-btn${cls ? ` ${cls}` : ''}`, label);
  b.type = 'button';
  b.addEventListener('click', run);
  return b;
}

// ---- Store and recovery (Day 7)
const dayLabel = (day) => new Date(`${day}T12:00:00`).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });

async function openStore(result) {
  let r = result;
  if (!r) { try { r = await api.store.open(); } catch { r = null; } }
  if (!r?.ok) { hideRecovery(); showConversation(newConversation()); showNotice('Ouh Llama could not open its data folder. Chats will not be saved.'); return; }
  if (r.status === 'recovery') { showRecovery(r); return; }
  hideRecovery();
  document.documentElement.dataset.store = 'ready';
  document.documentElement.dataset.chats = String(r.conversations.length);
  await initLibrary(r);
  if (r.notices.length) showNotice(r.notices.map((n) => n.text).join(' '));
}

/** Fills the sidebar and reopens the chat that was open last (or a new one). */
async function initLibrary(r) {
  state.storeReady = true;
  summaries = r.conversations;
  for (const s of summaries) if (!s.missing) saved.add(s.id);
  if (r.settings.modeId) state.defaultModeId = r.settings.modeId;
  state.location = validLocation(r.settings.location) ? r.settings.location : null;
  setTheme(r.settings.theme);
  setMascotOn(r.settings.mascot !== false);
  state.agentFiles = r.settings.agentFiles !== false;
  syncMenuChecks();
  const last = r.settings.lastConversationId;
  if (last && summaries.some((s) => s.id === last)) await openConversation(last);
  else showConversation(newConversation());
  renderList();
}

function hideRecovery() {
  els.recovery.hidden = true;
  els.shell.hidden = false;
  els.shell.inert = false;
}

/** Explicit choices only: nothing on disk changes until one is picked. */
function showRecovery(r) {
  document.documentElement.dataset.store = 'recovery';
  els.shell.hidden = true;
  els.shell.inert = true;
  els.recovery.hidden = false;
  els.recoveryProblem.textContent = r.problem;
  els.recoveryUntouched.textContent = r.untouched;
  els.recoveryError.hidden = !r.error;
  els.recoveryError.textContent = r.error || '';
  els.recoveryDir.textContent = r.dataDir;
  const choices = [];
  const quit = { id: 'quit', label: 'Quit Ouh Llama', note: 'Nothing is changed. Open Ouh Llama again when you are ready.', run: () => api.windowControl('close') };
  const restores = r.snapshots.filter((s) => s.readable).map((s) => ({
    id: `restore-${s.day}`, label: `Restore the copy from ${dayLabel(s.day)}`,
    note: `${s.conversations ?? 0} ${s.conversations === 1 ? 'chat' : 'chats'} listed then. Your current files are kept, renamed.`,
    run: () => api.store.recover({ scope: 'index', action: 'restore', day: s.day })
  }));
  const empty = { id: 'start-empty', label: 'Start with an empty chat list', note: r.setAsideNote, run: () => api.store.recover({ scope: 'index', action: 'start-empty' }) };
  // A newer version's data is best left alone: Quit comes first then.
  if (r.kind === 'newer-schema') choices.push(quit, ...restores, empty); else choices.push(...restores, empty, quit);
  els.recoveryChoices.replaceChildren(...choices.map((c) => {
    const li = el('li');
    const b = el('button', 'choice');
    b.type = 'button';
    b.dataset.choice = c.id;
    b.append(el('span', 'choice-label', c.label), el('span', 'choice-note', c.note));
    b.addEventListener('click', async () => {
      for (const x of els.recoveryChoices.querySelectorAll('button')) x.disabled = true;
      let res;
      try { res = await c.run(); } catch { res = null; }
      if (c.id === 'quit') return;
      if (!res?.ok) { for (const x of els.recoveryChoices.querySelectorAll('button')) x.disabled = false; els.recoveryError.hidden = false; els.recoveryError.textContent = res?.message || 'Ouh Llama could not do that.'; return; }
      await openStore(res);
      if (res.status === 'ready') els.input.focus();
    });
    li.append(b);
    return li;
  }));
  els.recoveryChoices.querySelector('button')?.focus();
}

// ---- Scrolling (Day 12): the transcript sticks to the bottom while a reply grows, unless the reader scrolled up.
// Then it holds still and "Jump to latest" appears until they come back down.
let stick = true;
const distanceFromBottom = () => { const t = els.transcript; return t.scrollHeight - t.scrollTop - t.clientHeight; };
function keepScrolled(force = false) {
  if (force) stick = true;
  if (stick) els.transcript.scrollTop = els.transcript.scrollHeight;
  syncJump();
}
function syncJump() { els.jump.hidden = stick || distanceFromBottom() < 48; }
let lastScrollTop = 0;
els.transcript.addEventListener('scroll', () => {
  const t = els.transcript, d = distanceFromBottom();
  // Moving up by the reader's hand releases the stick; reaching the bottom again restores it.
  if (t.scrollTop < lastScrollTop - 2 && d > 48) stick = false;
  else if (d < 24) stick = true;
  lastScrollTop = t.scrollTop;
  syncJump();
}, { passive: true });
els.transcript.addEventListener('wheel', (e) => { if (e.deltaY < 0 && els.transcript.scrollHeight > els.transcript.clientHeight) stick = false; }, { passive: true });
els.jump.addEventListener('click', () => { keepScrolled(true); els.input.focus(); });
new ResizeObserver(() => keepScrolled()).observe(els.transcript);

// ---- Copy and links in replies
async function copyText(text, button) {
  let r;
  try { r = await api.copyText(text); } catch { r = null; }
  if (!r?.ok) { showNotice('Ouh Llama could not copy that.'); return; }
  announce('Copied');
  if (button) {
    // Icon buttons keep their icon: only the (hidden) label changes.
    const target = button.querySelector('.btn-label') || button;
    const old = target.textContent;
    target.textContent = 'Copied';
    if (target !== button) button.title = 'Copied';
    setTimeout(() => { if (target.textContent === 'Copied') { target.textContent = old; if (target !== button) button.title = 'Copy reply'; } }, 1500);
  }
}
els.messages.addEventListener('click', (e) => {
  const a = e.target.closest('a');
  if (a) { e.preventDefault(); const href = a.getAttribute('href'); if (href && isSafeLink(href)) confirmLink(href, a); return; }
  const copy = e.target.closest('[data-copy="code"]');
  if (copy) copyText(copy.closest('.code-block')?.querySelector('code')?.textContent || '', copy);
});
els.messages.addEventListener('auxclick', (e) => { if (e.target.closest('a')) e.preventDefault(); });
/** Links from model text open in the system browser only after the person confirms the exact address. */
function confirmLink(url, from) {
  els.linkUrl.textContent = url;
  els.linkDialog.returnValue = '';
  els.linkDialog.showModal();
  els.linkCancel.focus();
  els.linkDialog.onclose = async () => {
    if (els.linkDialog.returnValue !== 'open') { from?.focus(); return; }
    let r;
    try { r = await api.openExternal(url); } catch { r = null; }
    if (r?.ok) announce('Opened in your browser');
    else showNotice(r?.message || 'Ouh Llama could not open that link.');
    from?.focus();
  };
}
els.linkCancel.addEventListener('click', () => els.linkDialog.close('cancel'));
els.linkOpen.addEventListener('click', () => els.linkDialog.close('open'));

// ---- Keyboard (Day 15). Shortcuts work from anywhere in the shell; the sheet (Ctrl+/) lists them.
const anyDialogOpen = () => [...document.querySelectorAll('dialog')].some((d) => d.open);
function showSidebar() {
  if (sidebarShown()) return;
  els.shell.classList.remove('sidebar-hidden');
  if (narrow.matches) els.shell.classList.add('sidebar-open-narrow');
  syncToggle();
}
function toggleSidebar() {
  els.toggle.click();
  if (!sidebarShown() && els.shell.querySelector('.sidebar').contains(document.activeElement)) els.input.focus();
}
function openShortcuts() {
  els.shortcuts.showModal();
  els.shortcutsClose.focus();
}
els.shortcutsClose.addEventListener('click', () => els.shortcuts.close());
$('skip-link').addEventListener('click', (e) => { e.preventDefault(); els.input.focus(); });
// The close event arrives a moment later: only move focus if it was left nowhere (e.g. opened from the menu).
els.shortcuts.addEventListener('close', () => { const a = document.activeElement; if (!a || a === document.body || els.shortcuts.contains(a)) els.input.focus(); });
document.addEventListener('keydown', (e) => {
  if (!els.recovery.hidden) return;
  const k = e.key.toLowerCase();
  if (e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey) {
    if (anyDialogOpen() && k !== '/') return;
    if (k === 'n') { e.preventDefault(); $('new-chat').click(); }
    else if (k === 'k') { e.preventDefault(); showSidebar(); els.search.focus(); els.search.select(); }
    else if (k === 'b') { e.preventDefault(); toggleSidebar(); announce(sidebarShown() ? 'Sidebar shown' : 'Sidebar hidden'); }
    else if (k === 'l') { e.preventDefault(); els.input.focus(); }
    else if (k === 'm') { e.preventDefault(); openMenu(); }
    else if (k === '/') { e.preventDefault(); if (!els.shortcuts.open) openShortcuts(); }
    return;
  }
  // Escape stops the reply on screen, unless a menu, a dialog, a rename or the search box has it.
  if (e.key === 'Escape' && !e.defaultPrevented && conv?.busy && !anyDialogOpen() && els.modeMenu.hidden && els.exportMenu.hidden
    && !document.activeElement?.closest?.('.chat-item, .search')) { e.preventDefault(); stop(); }
  // At narrow widths the sidebar is an overlay: Escape closes it.
  else if (e.key === 'Escape' && narrow.matches && els.shell.classList.contains('sidebar-open-narrow') && !anyDialogOpen()) {
    els.shell.classList.remove('sidebar-open-narrow'); syncToggle(); els.toggle.focus();
  }
});

// ---- Suggestions in the empty state: fill the box (and pick a mode or open the picker); nothing is sent.
for (const b of document.querySelectorAll('.suggestion')) b.addEventListener('click', async () => {
  if (!conv) return;
  if (b.dataset.mode && state.modes.some((m) => m.id === b.dataset.mode)) { chooseMode(b.dataset.mode); }
  if (b.dataset.agent && state.home) { conv.workDir = `${state.home}/${b.dataset.agent}`; setAgent(true); }
  els.input.value = b.dataset.prompt || '';
  conv.draft = els.input.value;
  scheduleSave(conv);
  autosize();
  updateSend();
  els.input.focus();
  els.input.setSelectionRange(els.input.value.length, els.input.value.length);
  if (b.dataset.attach) els.attach.click();
});
window.addEventListener('focus', () => { if (!conv?.busy) refreshStatus(); });

updateSend();
syncToggle();
syncMenuChecks();
wake();
await Promise.all([openStore(), refreshStatus()]);
updateMascot();
if (els.recovery.hidden) els.input.focus();
document.documentElement.dataset.ready = 'true';
