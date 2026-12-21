// Main process: owns the window, filesystem, dialogs, logs and loopback HTTP to Ollama.
// One sandboxed renderer, no tray, no background windows.
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { pathToFileURL } = require('node:url');
const { app, BrowserWindow, Menu, clipboard, dialog, ipcMain, nativeTheme, session, shell } = require('electron');
const { resolvePaths } = require('./paths.cjs');
const { createLogger } = require('./log.cjs');
const { createOllama, resolveEndpoint } = require('./ollama.cjs');
const { createChatStream } = require('./chat-stream.cjs');
const { createPuller } = require('./pull.cjs');
const { createIpc, validateWindow, validateExternal, validateCopy } = require('./ipc.cjs');
const { createStore } = require('./store.cjs');
const { createStoreIpc } = require('./store-ipc.cjs');
const { atomicWrite } = require('./store.cjs');
const { fileName, toMarkdown, toJson } = require('./exporter.cjs');
const { createImageIpc } = require('./images.cjs');
const { timeZoneLocation } = require('./tzlocation.cjs');
const { createAgent } = require('./agent.cjs');

const RENDERER = path.join(__dirname, '..', 'renderer', 'index.html');
const RENDERER_URL = pathToFileURL(RENDERER).href;
const PRELOAD = path.join(__dirname, '..', 'preload', 'preload.cjs');

const paths = resolvePaths();
// Keep Chromium's profile in ~/.config/local-chat rather than "~/.config/Ouh Llama".
app.setPath('userData', paths.config);
const log = createLogger({ dir: paths.logs });
// LC_OLLAMA_URL (tests) is validated like any endpoint; an invalid value falls back to nothing reachable.
let endpoint;
try { endpoint = resolveEndpoint(); } catch { endpoint = 'http://127.0.0.1:9'; log.warn('endpoint rejected', { code: 'invalid-endpoint' }); }
const ollama = createOllama({ log });
const store = createStore({ paths, log });
const chatStream = createChatStream({ ollama, log });
const agent = createAgent({ chat: chatStream, log });
const ipc = createIpc({ ollama, chat: chatStream, agent, puller: createPuller({ ollama, log }), images: store, endpoint, log });
const storeIpc = createStoreIpc({ store, dataDir: paths.data, log });
// Tests only: LC_E2E_PICK lists absolute paths (separated by ':') that the open dialog "returns", because the
// system dialog cannot be driven over CDP. It changes nothing else; files are still read with the user's rights.
const E2E_PICK = process.env.LC_E2E_PICK ? process.env.LC_E2E_PICK.split(path.delimiter).filter((p) => path.isAbsolute(p)) : null;
const imageIpc = createImageIpc({
  store, log,
  choose: async () => {
    if (E2E_PICK) return E2E_PICK;
    const res = await dialog.showOpenDialog(win, {
      title: 'Attach images', defaultPath: app.getPath('pictures'), properties: ['openFile', 'multiSelections'],
      filters: [{ name: 'Images (PNG, JPEG, WebP)', extensions: ['png', 'jpg', 'jpeg', 'webp'] }]
    });
    return res.canceled ? null : res.filePaths;
  }
});

/** Only our own page may load in the window. */
function isOwnPage(url) {
  try {
    const a = new URL(url), b = new URL(RENDERER_URL);
    return a.protocol === 'file:' && a.pathname === b.pathname;
  } catch {
    return false;
  }
}

let win = null;
let pickCount = 0; // tests only: which LC_E2E_PICK_DIR folder to hand out next

function createWindow() {
  win = new BrowserWindow({
    width: 1100, height: 760, minWidth: 600, minHeight: 480,
    title: 'Ouh Llama',
    icon: path.join(__dirname, '..', '..', 'assets', 'icons', '256.png'),
    // Frameless: the toolbar draws its own controls (niri has no server decorations either).
    frame: false,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#1e1e20' : '#ffffff',
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: PRELOAD,
      webSecurity: true,
      spellcheck: false
    }
  });
  win.once('ready-to-show', () => win.show());
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event, url) => {
    if (isOwnPage(url)) return;
    event.preventDefault();
    let scheme = 'invalid';
    try { scheme = new URL(url).protocol.replace(':', ''); } catch {}
    log.warn('navigation blocked', { scheme });
  });
  win.webContents.on('will-attach-webview', (event) => event.preventDefault());
  win.webContents.on('render-process-gone', (_event, details) => {
    (details?.reason === 'clean-exit' ? log.info : log.error)('renderer gone', { reason: details?.reason, exitCode: details?.exitCode });
  });
  win.on('closed', () => { win = null; });
  win.loadFile(RENDERER);
}

/** IPC is accepted only from our own page in our own window. */
function fromOwnPage(event) {
  return !!win && event.sender === win.webContents && isOwnPage(event.senderFrame?.url || '');
}

function registerIpc() {
  const guard = (channel, fn) => ipcMain.handle(channel, (event, ...args) => {
    if (!fromOwnPage(event)) { log.warn('ipc rejected', { kind: channel, code: 'sender' }); return { ok: false, code: 'bad-args', message: 'Not allowed.' }; }
    return fn(event, ...args);
  });
  // niri (a scrollable tiling compositor) has no minimized state, so Minimize would do nothing there: hide it.
  const canMinimize = !/(^|:)niri(:|$)/i.test(process.env.XDG_CURRENT_DESKTOP || '');
  guard('app:status', async () => ({ ...(await ipc.status()), sleepAfterMs: SLEEP_AFTER_MS, canMinimize, home: os.homedir() }));
  guard('chat:send', (event, args) => {
    const wc = event.sender;
    return ipc.send((payload) => { if (!wc.isDestroyed()) wc.send('chat:event', payload); })(args);
  });
  guard('chat:stop', (_event, args) => ipc.stop(args));
  guard('agent:approve', (_event, args) => ipc.approve(args));
  // A path dropped onto the window: is it a folder or a file? (Only this; nothing is read.)
  guard('agent:check-path', (_event, p) => {
    if (typeof p !== 'string' || !path.isAbsolute(p) || p.length > 4096 || p.includes('\0')) return { ok: false, code: 'bad-args', message: 'Not allowed.' };
    try { const st = fs.statSync(p); return { ok: true, kind: st.isDirectory() ? 'folder' : 'file' }; }
    catch { return { ok: false, code: 'missing', message: 'That path is not there any more.' }; }
  });
  // Agent mode's working folder, chosen in the system folder dialog. Tests only: LC_E2E_PICK_DIR answers instead.
  guard('agent:pick-folder', async (_event, current) => {
    const start = typeof current === 'string' && path.isAbsolute(current) && current.length < 4096 ? current : os.homedir();
    if (process.env.LC_E2E_PICK_DIR) {
      // Tests: one or more absolute folders separated by ':', handed out in turn (the last one repeats).
      const list = process.env.LC_E2E_PICK_DIR.split(path.delimiter).filter((p) => path.isAbsolute(p));
      if (list.length) return { ok: true, path: list[Math.min(pickCount++, list.length - 1)] };
    }
    const res = await dialog.showOpenDialog(win, { title: 'Choose the working folder', defaultPath: start, properties: ['openDirectory', 'createDirectory'] });
    if (res.canceled || !res.filePaths[0]) return { ok: false, code: 'cancelled', message: 'No folder chosen.' };
    let ok = false;
    try { ok = fs.statSync(res.filePaths[0]).isDirectory(); } catch {}
    return ok ? { ok: true, path: res.filePaths[0] } : { ok: false, code: 'no-folder', message: 'That is not a folder.' };
  });
  guard('models:pull', (event, args) => {
    const wc = event.sender;
    return ipc.pull((payload) => { if (!wc.isDestroyed()) wc.send('models:event', payload); })(args);
  });
  guard('models:cancel', (_event, args) => ipc.cancelPull(args));
  guard('models:ps', (_event, model) => ipc.ps(model));
  guard('app:theme', (_event, theme) => {
    if (!['system', 'light', 'dark'].includes(theme)) return { ok: false, code: 'bad-args', message: 'Not allowed.' };
    nativeTheme.themeSource = theme; // native dialogs and the window background follow the app's theme
    win?.setBackgroundColor(nativeTheme.shouldUseDarkColors ? '#1e1e20' : '#ffffff');
    return { ok: true, dark: nativeTheme.shouldUseDarkColors };
  });
  guard('app:tz-location', () => timeZoneLocation());
  guard('store:open', () => storeIpc.open());
  guard('store:recover', (_event, args) => storeIpc.recover(args));
  guard('store:load', (_event, id) => storeIpc.load(id));
  guard('store:save', (_event, record) => storeIpc.save(record));
  guard('store:remove', (_event, id) => storeIpc.remove(id));
  guard('store:settings', (_event, patch) => storeIpc.saveSettings(patch));
  guard('store:search', (_event, query) => storeIpc.search(query));
  guard('chat:export', (_event, args) => exportChat(args));
  guard('images:pick', () => imageIpc.pick());
  guard('images:add', (_event, args) => imageIpc.add(args));
  guard('images:get', (_event, hash) => imageIpc.get(hash));
  guard('app:copy', (_event, text) => {
    try { clipboard.writeText(validateCopy(text)); return { ok: true }; } catch { return { ok: false, code: 'bad-args', message: 'Ouh Llama could not copy that.' }; }
  });
  guard('app:open-external', async (_event, url) => {
    let href;
    try { href = validateExternal(url); } catch { return { ok: false, code: 'bad-args', message: 'Only http and https links can be opened.' }; }
    const scheme = new URL(href).protocol.replace(':', '');
    // Tests never open a browser: LC_E2E_NO_EXTERNAL records the request instead.
    if (process.env.LC_E2E_NO_EXTERNAL) { log.info('external link', { scheme, status: 'test' }); return { ok: true }; }
    try { await shell.openExternal(href); log.info('external link', { scheme, status: 'opened' }); return { ok: true }; }
    catch { log.warn('external link', { scheme, status: 'failed' }); return { ok: false, code: 'open', message: 'No browser could open that link.' }; }
  });
  guard('window:control', (_event, action) => {
    try { validateWindow(action); } catch { return { ok: false, code: 'bad-args', message: 'Not allowed.' }; }
    if (action === 'minimize') win.minimize();
    else if (action === 'maximize') (win.isMaximized() ? win.unmaximize() : win.maximize());
    else win.close();
    return { ok: true };
  });
}

// Tests only: an absolute folder where exports are written without the save dialog (the dialog cannot be driven
// over CDP). Ignored unless absolute; it only changes where an export the person asked for is written.
const EXPORT_DIR = process.env.LC_E2E_EXPORT_DIR && path.isAbsolute(process.env.LC_E2E_EXPORT_DIR) ? process.env.LC_E2E_EXPORT_DIR : null;
const EXPORT_ID = /^[A-Za-z0-9_-]{1,64}$/;
// The mascot falls asleep after 10 minutes without activity; LC_E2E_SLEEP_MS shortens that in tests only.
const SLEEP_AFTER_MS = Number.isInteger(Number(process.env.LC_E2E_SLEEP_MS)) && Number(process.env.LC_E2E_SLEEP_MS) > 0 ? Number(process.env.LC_E2E_SLEEP_MS) : 600000;

/** Exports a saved chat as Markdown or JSON to a file the person picks. Returns the file's name, never its path. */
async function exportChat(args) {
  const bad = { ok: false, code: 'bad-args', message: 'Ouh Llama could not export that chat.' };
  if (!args || typeof args !== 'object' || Object.keys(args).some((k) => !['id', 'format'].includes(k)) || typeof args.id !== 'string' || !EXPORT_ID.test(args.id) || !['md', 'json'].includes(args.format)) return bad;
  let record;
  try { record = store.load(args.id); } catch { return { ok: false, code: 'not-found', message: 'Save the chat first: Ouh Llama could not read it to export.' }; }
  const name = fileName(record.title, args.format);
  let target;
  if (EXPORT_DIR) target = path.join(EXPORT_DIR, name);
  else {
    const res = await dialog.showSaveDialog(win, {
      title: 'Export chat', defaultPath: path.join(app.getPath('documents'), name), properties: ['showOverwriteConfirmation', 'createDirectory'],
      filters: args.format === 'md' ? [{ name: 'Markdown', extensions: ['md'] }] : [{ name: 'JSON', extensions: ['json'] }]
    });
    if (res.canceled || !res.filePath) return { ok: false, code: 'cancelled', message: '' };
    target = res.filePath;
  }
  try {
    // The person's own folder: never created or chmod-ed here; a normal user file (0666 minus the umask).
    atomicWrite(target, args.format === 'md' ? toMarkdown(record) : toJson(record), { backup: false, ownDir: false, mode: 0o666 });
    log.info('chat exported', { kind: args.format });
    return { ok: true, name: path.basename(target) };
  } catch (error) {
    log.warn('export failed', { kind: args.format, code: error?.code });
    const why = {
      EACCES: 'Ouh Llama isn\'t allowed to write in that folder (permission denied).',
      EPERM: 'Ouh Llama isn\'t allowed to write there (operation not permitted).',
      EROFS: 'That folder is on a read-only disk.',
      ENOSPC: 'The disk is full.',
      ENOENT: 'That folder no longer exists.',
      EISDIR: 'A folder already has that name.'
    }[error?.code] || 'Ouh Llama could not write the export there.';
    return { ok: false, code: 'write', message: `${why} Choose another folder and export again.` };
  }
}

// One instance: opening Ouh Llama again focuses the open window. On Wayland a window may take focus only with an
// xdg-activation token, which the launcher gives the *new* process: it is handed to the running one, which sets it
// where Chromium's Wayland backend reads it (XDG_ACTIVATION_TOKEN) just before focusing.
const TOKEN = /^[A-Za-z0-9_.:\-]{1,256}$/;
function focusOnNiri() {
  const { execFile } = require('node:child_process');
  execFile('niri', ['msg', '--json', 'windows'], { timeout: 3000 }, (err, out) => {
    if (err) return;
    let id;
    try { id = JSON.parse(out).find((w) => w.pid === process.pid && w.app_id === 'local-chat')?.id; } catch {}
    if (Number.isInteger(id)) execFile('niri', ['msg', 'action', 'focus-window', '--id', String(id)], { timeout: 3000 }, () => {});
  });
}
if (!app.requestSingleInstanceLock({ xdgActivationToken: process.env.XDG_ACTIVATION_TOKEN || '' })) {
  app.quit();
} else {
  app.on('second-instance', (_event, argv, _cwd, data) => {
    if (!win) return;
    const fromArgs = argv.find((a) => a.startsWith('--xdg-activation-token='))?.slice(23);
    const token = [data?.xdgActivationToken, fromArgs].find((t) => typeof t === 'string' && TOKEN.test(t));
    if (token) process.env.XDG_ACTIVATION_TOKEN = token;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    // Without a token the compositor may refuse the focus. On niri, ask it directly for our own window (matched by
    // this process's PID); nothing else is touched. Other desktops keep the token path only.
    if (!token && process.env.NIRI_SOCKET) focusOnNiri();
    log.info('second instance', { status: token ? 'activation-token' : process.env.NIRI_SOCKET ? 'niri' : 'no-token' });
  });

  app.whenReady().then(() => {
    log.info('start', { version: app.getVersion(), electron: process.versions.electron, platform: process.platform, arch: process.arch });
    // The renderer needs no device or browser permissions.
    session.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => {
      log.warn('permission denied', { permission });
      callback(false);
    });
    session.defaultSession.setPermissionCheckHandler(() => false);
    registerIpc();
    // A minimal menu (never shown: the window is frameless) so its shortcuts work: editing, zoom up to 200 % and
    // full screen. Electron's default menu is replaced because it reloads the page on Ctrl+R (dropping replies in
    // flight) and opens DevTools; DevTools stay available only when running from source.
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      { role: 'editMenu' },
      { label: 'View', submenu: [
        { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomIn', accelerator: 'CommandOrControl+=', visible: false }, { role: 'zoomOut' },
        { role: 'togglefullscreen' }, ...(app.isPackaged ? [] : [{ role: 'toggleDevTools' }])
      ] },
      { label: 'Window', submenu: [{ role: 'quit', accelerator: 'CommandOrControl+Q' }] } // no minimize role: its Ctrl+M is the mode menu
    ]));
    createWindow();
  });

  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', () => ollama.close());
  app.on('quit', () => log.info('quit'));
}
