// IPC for the store (Day 7): opening the chat list at start and the recovery choices when it cannot be used.
// Electron-free so it can be unit-tested. Every result is a plain object with fixed wording; paths shown to the
// person are their own data folder and file names inside it, never stacks or raw exceptions.
const path = require('node:path');

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const SCOPES = ['index', 'conversation'];
const ACTIONS = { index: ['restore', 'start-empty'], conversation: ['restore', 'set-aside'] };
const MAX_MESSAGES = 5000;
const RECORD_KEYS = ['id', 'title', 'createdAt', 'modeId', 'draft', 'draftImages', 'messages', 'agent', 'workDir', 'folders'];
const BAD = { ok: false, code: 'bad-args', message: 'Ouh Llama could not do that.' };
const NOT_SAVED = { ok: false, code: 'not-saved', message: 'Ouh Llama could not save this chat. It is still open; try again, or copy what you need.' };

/** What the recovery screen says for each kind of problem. Nothing is changed before the person chooses. */
const CONV_PROBLEM = {
  damaged: 'This chat\'s file and its backup could not be read.',
  'newer-schema': 'This chat was saved by a newer version of Ouh Llama.',
  'unknown-schema': 'This chat\'s file is in a format Ouh Llama doesn\'t recognize.',
  'not-found': 'This chat\'s file is missing from the data folder.'
};

const PROBLEM = {
  damaged: 'Ouh Llama couldn\'t read your chat list (index.json), and its backup is damaged too.',
  'newer-schema': 'Your chat list was saved by a newer version of Ouh Llama. Install that version to open it, or choose below.',
  'unknown-schema': 'Your chat list is in a format Ouh Llama doesn\'t recognize.'
};

const plain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;

/**
 * @param {{store: ReturnType<import('./store.cjs').createStore>, dataDir: string, log?: any}} deps
 */
function createStoreIpc({ store, dataDir, log }) {
  /** Opens the index. `ready` with the list, or `recovery` with the problem and the choices. Never throws. */
  function open() {
    try {
      const r = store.open();
      const notices = [];
      if (r.recovered?.from === 'backup') notices.push({ kind: 'recovered-from-backup', text: `Your chat list was damaged and has been restored from its backup.${r.recovered.kept ? ` The damaged file was kept as ${r.recovered.kept}.` : ''}` });
      if (r.repairs.problems.length) notices.push({ kind: 'repaired', text: `Some entries in your chat list could not be read and were left out. The file as it was is kept as ${r.repairs.kept}.` });
      return { ok: true, status: 'ready', conversations: r.conversations, settings: r.settings, notices };
    } catch (error) {
      const lock = store.index.lockInfo();
      if (!lock) {
        log?.error('store open failed', { code: 'unexpected' });
        return { ok: false, code: 'store', message: 'Ouh Llama could not open its data folder.' };
      }
      return recoveryState(lock);
    }
  }

  function recoveryState(lock) {
    const o = store.index.recoveryOptions();
    return {
      ok: true, status: 'recovery', scope: 'index', kind: lock.kind,
      problem: PROBLEM[lock.kind] || PROBLEM.damaged,
      untouched: 'Nothing has been changed or deleted.',
      dataDir,
      snapshots: o.snapshots.map((s) => ({ day: s.day, readable: s.readable, conversations: s.conversations ?? null, reason: s.reason || null })),
      kept: o.kept,
      // Shown with "start empty": what happens to the files.
      setAsideNote: `Your current files are kept, renamed, in ${dataDir}. Chats whose own files are fine come back in the list.`
    };
  }

  /** One conversation, or its recovery state (choices for that file only) when it cannot be used. */
  function load(id) {
    if (typeof id !== 'string' || !ID.test(id)) return BAD;
    try { return { ok: true, status: 'ready', conversation: store.load(id) }; }
    catch (error) {
      if (!['damaged', 'newer-schema', 'unknown-schema', 'not-found'].includes(error?.kind)) { log?.error('store load failed', { code: 'unexpected' }); return { ok: false, code: 'store', message: 'Ouh Llama could not open this chat.' }; }
      return conversationRecovery(id, error.kind);
    }
  }

  function conversationRecovery(id, kind) {
    const o = store.conversation(id).recoveryOptions();
    return {
      ok: true, status: 'recovery', scope: 'conversation', id, kind, problem: CONV_PROBLEM[kind] || CONV_PROBLEM.damaged,
      untouched: 'Nothing has been changed or deleted.',
      snapshots: o.snapshots.filter((s) => s.readable).map((s) => ({ day: s.day, messages: s.messages ?? null })),
      setAsideNote: kind === 'not-found' ? 'Removes it from the list.' : 'Removes it from the list. Its files are kept, renamed, in the data folder.'
    };
  }

  /** Saves a conversation record; returns its new summary. The store reshapes and size-checks it. */
  function save(record) {
    if (!plain(record) || !Object.keys(record).every((k) => RECORD_KEYS.includes(k)) || typeof record.id !== 'string' || !ID.test(record.id)
      || !Array.isArray(record.messages) || record.messages.length > MAX_MESSAGES) return BAD;
    try { return { ok: true, summary: store.save(record) }; }
    catch (error) { log?.warn('store save refused', { code: error?.kind || 'unexpected' }); return error?.kind === 'locked' ? { ...NOT_SAVED, code: 'locked' } : NOT_SAVED; }
  }

  /** Deletes a conversation the person confirmed deleting. */
  function remove(id) {
    if (typeof id !== 'string' || !ID.test(id)) return BAD;
    try { store.remove(id); return { ok: true }; }
    catch (error) { log?.warn('store delete refused', { code: error?.kind || 'unexpected' }); return { ok: false, code: 'not-saved', message: 'Ouh Llama could not delete this chat.' }; }
  }

  /** Local search over titles and text. */
  function search(query) {
    if (typeof query !== 'string' || query.length > 200) return BAD;
    try { return { ok: true, hits: store.search(query) }; }
    catch { return { ok: false, code: 'store', message: 'Ouh Llama could not search your chats.' }; }
  }

  /** A sunrise/sunset location from the renderer: null, or exactly {lat, lon, label} with numbers in range. */
  function validLocation(v) {
    if (v === null) return true;
    if (!plain(v)) return false;
    const keys = Object.keys(v);
    if (!keys.every((k) => ['lat', 'lon', 'label'].includes(k)) || !keys.includes('lat') || !keys.includes('lon')) return false;
    return Number.isFinite(v.lat) && Number.isFinite(v.lon) && Math.abs(v.lat) <= 90 && Math.abs(v.lon) <= 180
      && (v.label === undefined || v.label === null || (typeof v.label === 'string' && v.label.length <= 60));
  }

  /** Saves settings (last open chat, default mode, theme, llama, sunrise/sunset location). */
  function saveSettings(patch) {
    const valid = { lastConversationId: (v) => v === null || (typeof v === 'string' && ID.test(v)), modeId: (v) => v === null || (typeof v === 'string' && ID.test(v)),
      theme: (v) => ['system', 'light', 'dark', 'auto', 'hours'].includes(v), mascot: (v) => typeof v === 'boolean', agentFiles: (v) => typeof v === 'boolean', location: validLocation };
    if (!plain(patch) || !Object.entries(patch).every(([k, v]) => Object.hasOwn(valid, k) && valid[k](v))) return BAD;
    try { return { ok: true, settings: store.saveSettings(patch) }; }
    catch { return NOT_SAVED; }
  }

  /** Applies one explicit recovery choice, then opens again. */
  function recover(args) {
    if (!plain(args) || !Object.keys(args).every((k) => ['scope', 'action', 'day', 'id'].includes(k)) || !SCOPES.includes(args.scope) || !ACTIONS[args.scope].includes(args.action)) return BAD;
    if (args.scope === 'conversation') return recoverConversation(args);
    if (args.id !== undefined) return BAD;
    if (!store.index.isLocked()) return open(); // nothing to recover (e.g. a second click)
    try {
      if (args.action === 'restore') {
        if (typeof args.day !== 'string' || !DAY.test(args.day)) return { ok: false, code: 'bad-args', message: 'Ouh Llama could not do that.' };
        store.index.restoreSnapshot(args.day);
      } else {
        store.index.startEmpty();
      }
      log?.warn('store recovery chosen', { kind: 'index', status: args.action });
    } catch (error) {
      log?.error('store recovery failed', { kind: 'index', code: error?.kind || 'unexpected' });
      const lock = store.index.lockInfo();
      const state = lock ? recoveryState(lock) : open();
      return { ...state, error: error?.kind === 'not-found' ? 'That copy is no longer there.' : 'That copy could not be used. Choose another.' };
    }
    return open();
  }

  function recoverConversation({ id, action, day }) {
    if (typeof id !== 'string' || !ID.test(id)) return BAD;
    const f = store.conversation(id);
    try {
      if (action === 'restore') {
        if (typeof day !== 'string' || !DAY.test(day)) return BAD;
        f.restoreSnapshot(day);
        // The summary in the index follows the restored file.
        store.save(store.load(id));
      } else {
        f.setAside();
        store.forget(id);
      }
      log?.warn('store recovery chosen', { kind: 'conversation', status: action });
    } catch (error) {
      log?.error('store recovery failed', { kind: 'conversation', code: error?.kind || 'unexpected' });
      return { ...load(id), error: error?.kind === 'not-found' ? 'That copy is no longer there.' : 'That could not be done. Choose another.' };
    }
    return action === 'restore' ? load(id) : { ok: true, status: 'removed', id };
  }

  return { open, recover, load, save, remove, saveSettings, search };
}

module.exports = { createStoreIpc, PROBLEM };
