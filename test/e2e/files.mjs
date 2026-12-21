// File actions outside the app's XDG folders (Day 17, repeated from the launcher on Day 19). The app runs as the
// user and may read and write anywhere the OS lets that user; main does the file work through validated IPC.
//   1. open an existing fixture (image picker) from a folder outside ~/.local/share|state|.config|.cache
//   2. create an export there, then overwrite it, verifying the bytes on disk each time
//   3. OS-denied read and write paths surface an actionable error and change nothing
// LC_E2E_FILES_DIR=<absolute dir> puts the outside folder somewhere specific (default: a new folder in /tmp).
//   LC_E2E_HEADLESS=1 node test/e2e/files.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { createReport, tempHome, baseEnv, launch, launchMode, cdp, waitFor, sleep, removeHome } from './harness.mjs';
import { startMockOllama, IMAGE_REPLY } from './mock-ollama.mjs';

const require = createRequire(import.meta.url);
const { circlePng } = require('../fixtures/png.cjs');
const { toMarkdown } = require('../../src/main/exporter.cjs');
const HOME = tempHome();
const { check, finish } = createReport();
const mock = await startMockOllama();
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const base = process.env.LC_E2E_FILES_DIR && path.isAbsolute(process.env.LC_E2E_FILES_DIR) ? process.env.LC_E2E_FILES_DIR : os.tmpdir();
const OUT = fs.mkdtempSync(path.join(base, 'local-chat-outside-'));
const fixtureDir = path.join(OUT, 'fixtures');
const exportDir = path.join(OUT, 'exports');
const deniedDir = path.join(OUT, 'read-only');
fs.mkdirSync(fixtureDir); fs.mkdirSync(exportDir, { mode: 0o755 }); fs.mkdirSync(deniedDir);
fs.chmodSync(exportDir, 0o755);
const exportMode = 0o755;
const fixture = path.join(fixtureDir, 'photo of a circle.png');
fs.writeFileSync(fixture, circlePng({ width: 300, height: 200, color: [10, 120, 200] }));
const fixtureHash = sha(fs.readFileSync(fixture));
const unreadable = path.join(fixtureDir, 'private.png');
fs.writeFileSync(unreadable, circlePng());
fs.chmodSync(unreadable, 0o000);
fs.chmodSync(deniedDir, 0o500);
const xdg = ['.local/share', '.local/state', '.config', '.cache'].map((d) => path.join(HOME, d));

let app;
const start = (extra) => { app = launch({ ...baseEnv(HOME, mock.url), ...extra }); return app.ws.then(cdp); };
try {
  check('the outside folder is not inside any XDG folder of the app', !xdg.some((d) => OUT.startsWith(d)), OUT);
  // ---- 1. Open an existing fixture, and an OS-denied one
  let page = await start({ LC_E2E_PICK: [fixture, unreadable].join(path.delimiter), LC_E2E_EXPORT_DIR: exportDir });
  if (launchMode === 'gio-launch') {
    // Started from a desktop entry by `gio launch`: the installed binary, as this user, with no extra privileges.
    const status = fs.readFileSync(`/proc/${app.child.pid}/status`, 'utf8');
    const uid = status.match(/^Uid:\s+(\d+)/m)[1], gid = status.match(/^Gid:\s+(\d+)/m)[1];
    check('started from a desktop entry with gio launch: the installed binary, the user\'s own uid/gid, no added capabilities',
      fs.readlinkSync(`/proc/${app.child.pid}/exe`) === process.env.LC_E2E_APP && Number(uid) === os.userInfo().uid && Number(gid) === os.userInfo().gid && /^CapEff:\s+0+$/m.test(status),
      `pid ${app.child.pid}, uid ${uid}, exe ${fs.readlinkSync(`/proc/${app.child.pid}/exe`)}`);
  }
  let q = (expr) => page.evaluate(`return ${expr}`);
  await waitFor(() => q("document.documentElement.dataset.ready === 'true'"));
  await page.evaluate("document.getElementById('attach').click(); return true");
  check('the fixture is opened and attached', await waitFor(() => q("document.querySelectorAll('#attachments .attachment').length === 1"), 6000));
  check('an unreadable file gives an actionable error', (await q("document.getElementById('notice-text').textContent")).includes("Ouh Llama isn't allowed to read private.png (permission denied). Check the file's permissions, or copy it to a folder you can read."));
  const stored = fs.readdirSync(path.join(HOME, '.local/share/local-chat/images'));
  check('the stored copy has the fixture\'s exact bytes (sha256)', stored.length === 1 && stored[0] === `${fixtureHash}.png` && sha(fs.readFileSync(path.join(HOME, '.local/share/local-chat/images', stored[0]))) === fixtureHash, stored.join(','));
  check('the fixture itself is unchanged', sha(fs.readFileSync(fixture)) === fixtureHash);
  await page.evaluate("document.getElementById('input').focus(); return true");
  await page.type('Describe this file');
  await page.key('Enter', { text: '\r' });
  await waitFor(() => q("document.querySelector('.msg.assistant')?.dataset.status === 'done'"), 8000);

  // ---- 2. Create an export outside, then overwrite it
  const exportAs = async (format) => {
    await page.evaluate(`document.getElementById('export-btn').click(); document.querySelector('[data-format=${format}]').click(); return true`);
    await waitFor(() => q("/^Exported as |Choose another folder/.test(document.getElementById('notice-text').textContent) && !document.getElementById('notice').hidden"), 5000);
    const text = await q("document.getElementById('notice-text').textContent");
    await page.evaluate("document.getElementById('notice-close').click(); return true");
    return text;
  };
  const md = path.join(exportDir, 'Describe this file.md');
  const json = path.join(exportDir, 'Describe this file.json');
  check('export (Markdown) is created outside the data folder', (await exportAs('md')) === 'Exported as Describe this file.md' && fs.existsSync(md));
  const conv = () => JSON.parse(fs.readFileSync(path.join(HOME, '.local/share/local-chat/conversations', fs.readdirSync(path.join(HOME, '.local/share/local-chat/conversations')).find((f) => f.endsWith('.json'))), 'utf8'));
  const expected = (bytes) => bytes.toString('utf8').replace(/on \d{4}-\d{2}-\d{2}/, 'on DATE');
  const first = fs.readFileSync(md);
  check('its bytes are exactly the export of the saved chat', expected(first) === toMarkdown(conv()).replace(/on \d{4}-\d{2}-\d{2}/, 'on DATE'), `${first.length} bytes`);
  check('…with the image noted and the reply text', first.toString().includes('_1 image attached') && first.toString().includes(IMAGE_REPLY));
  check('export (JSON) is created and parses back to the saved chat', (await exportAs('json')) === 'Exported as Describe this file.json' && JSON.parse(fs.readFileSync(json, 'utf8')).conversation.messages.length === conv().messages.length);
  const inodeBefore = fs.statSync(md).ino;
  await page.type('one more question');
  await page.key('Enter', { text: '\r' });
  await waitFor(() => q("document.querySelectorAll('.msg.assistant').length === 2 && document.querySelector('.msg.assistant:last-of-type').dataset.status === 'done'"), 8000);
  await sleep(300);
  check('exporting again overwrites the same file', (await exportAs('md')) === 'Exported as Describe this file.md');
  const second = fs.readFileSync(md);
  check('the overwritten bytes match the updated chat (4 messages)', expected(second) === toMarkdown(conv()).replace(/on \d{4}-\d{2}-\d{2}/, 'on DATE') && second.toString().includes('one more question') && !first.equals(second));
  check('the export folder\'s permissions are untouched, and the file is a normal user file (0644 with umask 022)', (fs.statSync(exportDir).mode & 0o777) === exportMode && (fs.statSync(md).mode & 0o777) === (0o666 & ~process.umask()), `${(fs.statSync(md).mode & 0o777).toString(8)}`);
  check('the overwrite is atomic: a new file replaced the old one, no temp or backup left', fs.statSync(md).ino !== inodeBefore && JSON.stringify(fs.readdirSync(exportDir).sort()) === JSON.stringify(['Describe this file.json', 'Describe this file.md']));
  page.close();
  await app.exited;

  // ---- 3. An OS-denied output folder
  page = await start({ LC_E2E_EXPORT_DIR: deniedDir });
  q = (expr) => page.evaluate(`return ${expr}`);
  await waitFor(() => q("document.documentElement.dataset.ready === 'true' && document.querySelectorAll('.msg').length === 4"), 8000);
  const msg = await exportAs('md');
  check('a folder the OS denies gives an actionable error', msg === "Ouh Llama isn't allowed to write in that folder (permission denied). Choose another folder and export again.", msg);
  check('nothing was written there and its permissions are unchanged (0500)', fs.readdirSync(deniedDir).length === 0 && (fs.statSync(deniedDir).mode & 0o777) === 0o500);
  check('no uncaught page errors', page.problems.length === 0, page.problems.slice(0, 2).join(' | '));
  page.close();
  await app.exited;
  const log = fs.readFileSync(path.join(HOME, '.local/state/local-chat/logs/main.log'), 'utf8');
  check('the log records the outcomes by code, never paths or names', /"msg":"export failed","kind":"md","code":"EACCES"/.test(log) && !log.includes(OUT) && !log.includes('Describe this file') && !log.includes('photo of a circle'));
} catch (error) {
  check('e2e run completed', false, error.stack || error.message);
  app?.killTree();
} finally {
  await mock.close();
  fs.chmodSync(deniedDir, 0o700);
  fs.chmodSync(unreadable, 0o600);
  fs.rmSync(OUT, { recursive: true, force: true });
  if (!process.env.LC_E2E_KEEP) await removeHome(HOME);
  process.exit(finish());
}
