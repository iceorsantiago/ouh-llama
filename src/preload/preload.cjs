// The only bridge between the sandboxed renderer and main. Pattern from an earlier Electron app preload.cjs, narrowed to
// what the shell needs; each argument is validated again in main (src/main/ipc.cjs).
const { contextBridge, ipcRenderer, webUtils } = require('electron');

const listeners = new Set();
ipcRenderer.on('chat:event', (_event, payload) => { for (const fn of listeners) { try { fn(payload); } catch {} } });
const modelListeners = new Set();
ipcRenderer.on('models:event', (_event, payload) => { for (const fn of modelListeners) { try { fn(payload); } catch {} } });

contextBridge.exposeInMainWorld('localChat', Object.freeze({
  /** Ollama state and the four presets with install state and capability chips. */
  status: () => ipcRenderer.invoke('app:status'),
  chat: Object.freeze({
    /** @param {{requestId: string, conversationId: string, modeId: string, messages: {role: string, content: string}[], agent?: {workDir: string}}} args */
    send: (args) => ipcRenderer.invoke('chat:send', args),
    /** @param {{requestId: string}} args */
    stop: (args) => ipcRenderer.invoke('chat:stop', args),
    /** Exports a saved chat via the save dialog. @param {{id: string, format: 'md' | 'json'}} args */
    export: (args) => ipcRenderer.invoke('chat:export', args),
    /** Subscribes to stream events; returns an unsubscribe function. */
    onEvent: (fn) => {
      if (typeof fn !== 'function') return () => {};
      listeners.add(fn);
      return () => listeners.delete(fn);
    }
  }),
  agent: Object.freeze({
    /** The answer to a waiting step. @param {{requestId: string, stepId: string, decision: 'once' | 'chat' | 'deny', command?: string}} args */
    approve: (args) => ipcRenderer.invoke('agent:approve', args),
    /** Chooses the working folder in the system dialog: {ok, path} or {ok: false}. */
    pickFolder: (current) => ipcRenderer.invoke('agent:pick-folder', current),
    /** Whether a dropped path is a folder or a file: {ok, kind: 'folder' | 'file'}. */
    checkPath: (p) => ipcRenderer.invoke('agent:check-path', p),
    /** The real path of a file or folder dropped onto the window (Electron's webUtils). */
    pathForFile: (file) => { try { return webUtils.getPathForFile(file) || ''; } catch { return ''; } }
  }),
  store: Object.freeze({
    /** Opens the chat list: {status: 'ready', conversations, settings, notices} or {status: 'recovery', ...choices}. */
    open: () => ipcRenderer.invoke('store:open'),
    /** @param {{scope: 'index', action: 'restore' | 'start-empty', day?: string}} args */
    recover: (args) => ipcRenderer.invoke('store:recover', args),
    /** One conversation record, or {status: 'recovery', ...} for a file that cannot be used. */
    load: (id) => ipcRenderer.invoke('store:load', id),
    /** Saves a conversation record; returns {summary}. */
    save: (record) => ipcRenderer.invoke('store:save', record),
    /** Deletes a conversation (after the person confirmed). */
    remove: (id) => ipcRenderer.invoke('store:remove', id),
    /** @param {{lastConversationId?: string | null, modeId?: string | null, theme?: 'system' | 'light' | 'dark' | 'auto' | 'hours', mascot?: boolean, location?: {lat: number, lon: number, label?: string | null} | null}} patch */
    settings: (patch) => ipcRenderer.invoke('store:settings', patch),
    /** Searches titles and message text: {hits: [{id, title, snippet}]} */
    search: (query) => ipcRenderer.invoke('store:search', query)
  }),
  images: Object.freeze({
    /** Opens the file picker; resolves with {files: [{name, mime, bytes}], problems: [{code, message}]} (not stored yet). */
    pick: () => ipcRenderer.invoke('images:pick'),
    /** Stores image bytes (PNG/JPEG/WebP within 1024×768): {hash, mime, width, height, size}. @param {{bytes: Uint8Array}} args */
    add: (args) => ipcRenderer.invoke('images:add', args),
    /** A stored image's bytes for display: {mime, bytes}. */
    get: (hash) => ipcRenderer.invoke('images:get', hash)
  }),
  models: Object.freeze({
    /** Installs a preset's model (the person asked to). @param {{model: string}} args */
    pull: (args) => ipcRenderer.invoke('models:pull', args),
    /** @param {{model: string}} args */
    cancel: (args) => ipcRenderer.invoke('models:cancel', args),
    /** How much of a loaded model is in GPU memory: {loaded, gpuShare (0–1) | null}. @param {string} model */
    ps: (model) => ipcRenderer.invoke('models:ps', model),
    /** Install progress and outcome; returns an unsubscribe function. */
    onEvent: (fn) => {
      if (typeof fn !== 'function') return () => {};
      modelListeners.add(fn);
      return () => modelListeners.delete(fn);
    }
  }),
  /** Puts text on the clipboard (Copy on a reply or code block). */
  copyText: (text) => ipcRenderer.invoke('app:copy', text),
  /** Opens an http(s) link in the system browser, after the person confirmed it. */
  openExternal: (url) => ipcRenderer.invoke('app:open-external', url),
  /** Sets the theme for native dialogs and the window background: 'system' | 'light' | 'dark'. */
  setTheme: (theme) => ipcRenderer.invoke('app:theme', theme),
  /** Suggested sunrise/sunset location from the time zone: {ok, zone, lat, lon, label} or {ok: false, code}. */
  timeZoneLocation: () => ipcRenderer.invoke('app:tz-location'),
  /** Frameless window controls: 'minimize' | 'maximize' | 'close'. */
  windowControl: (action) => ipcRenderer.invoke('window:control', action)
}));
