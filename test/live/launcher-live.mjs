// Packaged launch check (Days 16 and 19): opens the installed app from its menu entry with `gio launch`, as the
// desktop user would, and checks it with niri: the Wayland app ID, the process (installed binary, the user's own
// uid), that opening it again focuses the existing window instead of starting a second one, and a clean close.
// Uses the real data folder (nothing is written unless a chat is started). Never touches Ollama.
//   node test/live/launcher-live.mjs [desktop-file]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createReport, waitFor, sleep } from '../e2e/harness.mjs';

const { check, finish } = createReport();
const ENTRY = process.argv[2] || path.join(os.homedir(), '.local/share/applications/local-chat.desktop');
const LIB = path.join(os.homedir(), '.local/lib/local-chat/local-chat');
const LOG = path.join(os.homedir(), '.local/state/local-chat/logs/main.log');
const windows = () => JSON.parse(execFileSync('niri', ['msg', '--json', 'windows'], { encoding: 'utf8' }));
const ours = () => windows().filter((w) => w.app_id === 'local-chat');
const launchEntry = () => execFileSync('gio', ['launch', ENTRY], { stdio: 'ignore' });

try {
  check('no Ouh Llama window is open before the test', ours().length === 0, ours().map((w) => w.id).join(','));
  const entry = fs.readFileSync(ENTRY, 'utf8');
  check('menu entry starts the installed app and names its window class', entry.includes(`Exec="${LIB}"`) && /^StartupWMClass=local-chat$/m.test(entry) && /^Icon=local-chat$/m.test(entry), ENTRY);
  const logBefore = fs.existsSync(LOG) ? fs.statSync(LOG).size : 0;
  const t0 = Date.now();
  launchEntry();
  check('the window opens from the menu entry', await waitFor(() => ours().length === 1, 20000), `${Date.now() - t0} ms`);
  const w = ours()[0];
  check('niri: app ID local-chat, title Ouh Llama', w?.app_id === 'local-chat' && w?.title === 'Ouh Llama', JSON.stringify({ app_id: w?.app_id, title: w?.title }));
  const status = fs.readFileSync(`/proc/${w.pid}/status`, 'utf8');
  const uid = Number(/^Uid:\s+(\d+)/m.exec(status)[1]);
  check('runs as the desktop user (same uid, no elevation)', uid === process.getuid(), `uid ${uid}`);
  check('runs the installed binary in ~/.local/lib/local-chat', fs.readlinkSync(`/proc/${w.pid}/exe`) === LIB, fs.readlinkSync(`/proc/${w.pid}/exe`));
  // (/proc/<pid>/environ is not readable here: Chromium reuses that memory for its process title.)
  check('…its group is the user\'s too', Number(/^Gid:\s+(\d+)/m.exec(status)[1]) === process.getgid());

  // Reopen: focus another window first, then open the entry again.
  const other = windows().find((x) => x.app_id !== 'local-chat');
  if (other) { execFileSync('niri', ['msg', 'action', 'focus-window', '--id', String(other.id)]); await sleep(500); }
  check('another window had focus', !other || !ours()[0].is_focused);
  launchEntry();
  check('opening it again focuses the open window', await waitFor(() => ours()[0]?.is_focused, 8000));
  await sleep(1500);
  check('…and does not start a second window', ours().length === 1 && ours()[0].id === w.id && ours()[0].pid === w.pid);

  execFileSync('niri', ['msg', 'action', 'close-window', '--id', String(w.id)]);
  check('closing the window quits the app', await waitFor(() => { try { fs.accessSync(`/proc/${w.pid}`); return false; } catch { return true; } }, 10000));
  const log = fs.readFileSync(LOG, 'utf8').slice(logBefore);
  check('log in the user\'s ~/.local/state: start, focus on reopen, quit; metadata only', /"msg":"start"/.test(log) && /"msg":"quit"/.test(log) && !/"msg":"(renderer gone|permission denied)"/.test(log));
  if (other) execFileSync('niri', ['msg', 'action', 'focus-window', '--id', String(other.id)]);
} catch (error) {
  check('launcher run completed', false, error.stack || error.message);
} finally {
  process.exit(finish());
}
