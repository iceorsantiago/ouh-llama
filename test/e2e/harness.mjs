// Shared e2e harness: launches the real Electron app in a throwaway HOME and drives it over the Chrome DevTools
// Protocol. Adapted from an earlier Electron app test/e2e/smoke.mjs.
//   LC_E2E_HEADLESS=1  no window (Chromium's headless Ozone backend)
//   LC_E2E_KEEP=1      keep the temporary HOME for inspection
//   LC_E2E_LAUNCHER=1  with LC_E2E_APP: start the app through a desktop entry with `gio launch`, as the menu does
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const ELECTRON = require('electron');

export function createReport() {
  const results = [];
  const check = (name, ok, detail = '') => { results.push({ name, ok: !!ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`); };
  const finish = () => {
    const failed = results.filter((r) => !r.ok);
    console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
    return failed.length ? 1 : 0;
  };
  return { check, finish, results };
}

export const tempHome = () => fs.mkdtempSync(path.join(os.tmpdir(), 'local-chat-e2e-home-'));

/** Removes a throwaway HOME, then again after a moment: a helper process may still write its profile on exit. */
export async function removeHome(dir) {
  for (let i = 0; i < 3; i++) {
    fs.rmSync(dir, { recursive: true, force: true });
    await new Promise((r) => setTimeout(r, 500));
    if (!fs.existsSync(dir)) return;
  }
}

/** Only display/session variables pass through; HOME and XDG dirs point into the throwaway folder. */
export function baseEnv(home, ollamaUrl = 'http://127.0.0.1:9') {
  const keep = ['PATH', 'WAYLAND_DISPLAY', 'DISPLAY', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS', 'XDG_SESSION_TYPE', 'XDG_CURRENT_DESKTOP', 'LANG', 'XAUTHORITY'];
  const env = Object.fromEntries(keep.filter((k) => process.env[k]).map((k) => [k, process.env[k]]));
  // Port 9 (discard) is never Ollama: by default no automated check may reach the real service .
  return { ...env, HOME: home, LC_OLLAMA_URL: ollamaUrl, LC_E2E_NO_EXTERNAL: '1' };
}

// LC_E2E_APP: an absolute path to a packaged executable (e.g. ~/.local/opt/local-chat/local-chat) to test the
// installed build instead of the source tree.
const APP = process.env.LC_E2E_APP && path.isAbsolute(process.env.LC_E2E_APP) ? process.env.LC_E2E_APP : null;

const VIA_LAUNCHER = !!process.env.LC_E2E_LAUNCHER && !!APP;
export const launchMode = VIA_LAUNCHER ? 'gio-launch' : APP ? 'packaged' : 'source';

/**
 * Starts the installed app the way the desktop does: `gio launch` on a desktop entry whose Exec is the installed
 * binary (plus the DevTools switch). The app inherits the environment given here, like any app the session starts.
 * Chromium writes the DevTools port to DevToolsActivePort in the app's profile folder (~/.config/local-chat).
 */
function launchViaDesktopEntry(env, headless) {
  const dir = fs.mkdtempSync(path.join(env.HOME, 'launcher-'));
  const entry = path.join(dir, 'local-chat-e2e.desktop');
  fs.writeFileSync(entry, ['[Desktop Entry]', 'Type=Application', 'Name=Ouh Llama (test)', `Exec="${APP}" --remote-debugging-port=0${headless ? ' --ozone-platform=headless' : ''}`, 'Terminal=false', 'NoDisplay=true', 'StartupWMClass=local-chat', ''].join('\n'));
  const portFile = path.join(env.HOME, '.config', 'local-chat', 'DevToolsActivePort');
  const launched = spawnSync('gio', ['launch', entry], { env, stdio: 'ignore' });
  let pid = null;
  const alive = () => pid != null && fs.existsSync(`/proc/${pid}`);
  const exited = new Promise((resolve) => {
    const tick = setInterval(() => { if (pid != null && !alive()) { clearInterval(tick); resolve({ code: null, signal: null }); } }, 200);
  });
  const ws = (async () => {
    if (launched.status !== 0) throw new Error(`gio launch failed (${launched.status})`);
    const end = Date.now() + 30000;
    while (Date.now() < end) {
      try {
        const [port, wsPath] = fs.readFileSync(portFile, 'utf8').trim().split('\n');
        const listener = execFileSync('ss', ['-Hltnp', `sport = :${port}`], { encoding: 'utf8' }).match(/pid=(\d+)/);
        if (listener) { pid = Number(listener[1]); return `ws://127.0.0.1:${port}${wsPath}`; }
      } catch {}
      await new Promise((r) => setTimeout(r, 200));
    }
    throw new Error('The app started by gio launch did not open DevTools in 30 s');
  })();
  const killTree = () => {
    if (!alive()) return;
    try { const pgid = Number(fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1].split(' ')[2]); process.kill(-pgid, 'SIGKILL'); } catch { try { process.kill(pid, 'SIGKILL'); } catch {} }
  };
  return { child: { get pid() { return pid; } }, exited, ws, killTree, via: 'gio-launch' };
}

export function launch(env, { headless = !!process.env.LC_E2E_HEADLESS } = {}) {
  if (VIA_LAUNCHER) return launchViaDesktopEntry(env, headless);
  const args = [...(APP ? [] : [ROOT]), '--remote-debugging-port=0', ...(headless ? ['--ozone-platform=headless'] : [])];
  // Its own process group, so cleanup can end Electron's helpers too (they write to HOME on their way out).
  const child = spawn(APP || ELECTRON, args, { env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  const killTree = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} };
  let stderr = '';
  const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })));
  const ws = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Electron did not open DevTools in 30 s:\n' + stderr.slice(-2000))), 30000);
    child.stderr.on('data', (d) => { stderr += d; const m = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/); if (m) { clearTimeout(timer); resolve(m[1]); } });
    exited.then(() => reject(new Error('Electron exited early:\n' + stderr.slice(-2000))));
  });
  return { child, exited, ws, killTree };
}

export async function cdp(browserWs) {
  const { port } = new URL(browserWs);
  let page;
  for (let i = 0; i < 100 && !page; i++) {
    const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    page = list.find((t) => t.type === 'page' && t.url.startsWith('file://'));
    if (!page) await new Promise((r) => setTimeout(r, 200));
  }
  if (!page) throw new Error('no page target');
  const sock = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { sock.onopen = resolve; sock.onerror = reject; });
  let id = 0; const waiting = new Map(); const problems = [];
  let closed = false;
  // If the app exits (or someone closes the window), fail every pending and later call instead of hanging.
  const gone = { result: { exceptionDetails: { exception: { description: 'DevTools connection closed: the app exited or its window was closed' } } } };
  sock.onclose = () => { closed = true; for (const resolve of waiting.values()) resolve(gone); waiting.clear(); };
  sock.onmessage = (event) => {
    const msg = JSON.parse(event.data);
    if (msg.id && waiting.has(msg.id)) { waiting.get(msg.id)(msg); waiting.delete(msg.id); }
    if (msg.method === 'Runtime.exceptionThrown') problems.push(msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text);
  };
  const send = (method, params = {}) => new Promise((resolve) => { if (closed) return resolve(gone); const n = ++id; waiting.set(n, resolve); sock.send(JSON.stringify({ id: n, method, params })); });
  await send('Runtime.enable');
  const evaluate = async (expression) => {
    const r = await send('Runtime.evaluate', { expression: `(async () => { ${expression} })()`, awaitPromise: true, returnByValue: true });
    if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description || 'evaluate failed');
    return r.result?.result?.value;
  };
  /** Real keyboard input through Chromium (not synthetic DOM events). */
  const VK = { Enter: 13, Escape: 27, Tab: 9, ArrowUp: 38, ArrowDown: 40, ArrowLeft: 37, ArrowRight: 39, Home: 36, End: 35, ' ': 32, Shift: 16, '/': 191, '=': 187, '-': 189 };
  const CODE = { '/': 'Slash', '=': 'Equal', '-': 'Minus', ' ': 'Space' };
  /** One key press. Letters with ctrl get their real key codes (KeyN, 78) so shortcuts see them as a person types. */
  const key = (k, { shift = false, ctrl = false, code, text } = {}) => {
    const vk = VK[k] ?? (k.length === 1 ? k.toUpperCase().charCodeAt(0) : 0);
    const c = code || CODE[k] || (/^[a-z]$/i.test(k) ? `Key${k.toUpperCase()}` : k);
    const modifiers = (shift ? 8 : 0) | (ctrl ? 2 : 0);
    return send('Input.dispatchKeyEvent', { type: 'keyDown', key: k, code: c, modifiers, windowsVirtualKeyCode: vk, ...(text ? { text } : {}) })
      .then(() => send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code: c, modifiers, windowsVirtualKeyCode: vk }));
  };
  const type = (text) => send('Input.insertText', { text });
  /** @param {string} file @param {{x: number, y: number, width: number, height: number}} [clip] CSS pixels */
  const screenshot = async (file, clip) => { const r = await send('Page.captureScreenshot', { format: 'png', ...(clip ? { clip: { ...clip, scale: 1 } } : {}) }); fs.writeFileSync(file, Buffer.from(r.result.data, 'base64')); };
  /** Emulates CSS media features, e.g. {'prefers-color-scheme': 'dark'}; {} resets. */
  const media = (features) => send('Emulation.setEmulatedMedia', { features: Object.entries(features).map(([name, value]) => ({ name, value })) });
  const browser = new WebSocket(browserWs);
  await new Promise((resolve) => { browser.onopen = resolve; });
  const close = () => browser.send(JSON.stringify({ id: 1, method: 'Browser.close' }));
  /** Sets the page's size (the headless window is 600×480, which is the narrow layout). */
  const viewport = (width, height) => send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
  return { evaluate, send, key, type, screenshot, problems, close, viewport, media };
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const waitFor = async (fn, ms = 20000) => { const end = Date.now() + ms; while (Date.now() < end) { try { if (await fn()) return true; } catch {} await sleep(100); } return false; };
