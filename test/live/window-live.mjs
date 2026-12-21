// Window controls on the real desktop (Day 19): the installed build in a visible window on niri. Maximize toggles
// the window's size as niri reports it, Minimize is hidden on niri (it has no minimized state), Close quits.
//   node test/live/window-live.mjs [app]
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createReport, tempHome, baseEnv, cdp, waitFor, sleep, removeHome } from '../e2e/harness.mjs';
import { spawn } from 'node:child_process';

const APP = process.argv[2] || path.join(os.homedir(), '.local/lib/local-chat/local-chat');
const HOME = tempHome();
const { check, finish } = createReport();
const win = (pid) => JSON.parse(execFileSync('niri', ['msg', '--json', 'windows'], { encoding: 'utf8' })).find((w) => w.pid === pid);
let child;
try {
  child = spawn(APP, ['--remote-debugging-port=0'], { env: baseEnv(HOME, 'http://127.0.0.1:9'), stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  let err = '';
  const ws = await new Promise((resolve) => child.stderr.on('data', (d) => { err += d; const m = err.match(/DevTools listening on (ws:\/\/\S+)/); if (m) resolve(m[1]); }));
  const page = await cdp(ws);
  const q = (e) => page.evaluate(`return ${e}`);
  await waitFor(() => q("document.documentElement.dataset.ready === 'true'"));
  check('the window is on screen (niri)', await waitFor(() => !!win(child.pid), 10000));
  check('Minimize is hidden on niri; Maximize and Close are shown', await waitFor(() => q("document.querySelector('[data-window=minimize]').hidden && !document.querySelector('[data-window=maximize]').hidden && !document.querySelector('[data-window=close]').hidden"), 3000));
  const size = () => { const w = win(child.pid); return w?.layout?.window_size || w?.layout?.tile_size || null; };
  const before = size();
  await page.evaluate("document.querySelector('[data-window=maximize]').click(); return true");
  await sleep(800);
  const max = size();
  check('Maximize makes the window larger', before && max && max[0] > before[0], `${JSON.stringify(before)} → ${JSON.stringify(max)}`);
  await page.evaluate("document.querySelector('[data-window=maximize]').click(); return true");
  await sleep(800);
  check('Maximize again restores it', JSON.stringify(size()) === JSON.stringify(before), JSON.stringify(size()));
  const exited = new Promise((r) => child.on('exit', r));
  await page.evaluate("document.querySelector('[data-window=close]').click(); return true");
  check('Close quits the app', await Promise.race([exited.then(() => true), sleep(8000).then(() => false)]));
} catch (error) {
  check('window run completed', false, error.stack || error.message);
  try { process.kill(-child.pid, 'SIGKILL'); } catch {}
} finally {
  await removeHome(HOME);
  process.exit(finish());
}
