// Recovery e2e (Day 7): the real app in a throwaway HOME, against data made with the store and then damaged.
//   A. index.json corrupt, good .bak      → opens normally, says so, keeps the damaged bytes
//   B. index.json and .bak both corrupt   → recovery screen; nothing changes until a choice; Quit changes nothing;
//                                           restoring a snapshot renames (keeps) the damaged files
//   C. newer schema / unknown schema      → recovery screen (Quit first for newer); start empty keeps the files
// Original bytes are checked by hash before and after every step. Uses the shared streaming mock Ollama.
//   LC_E2E_HEADLESS=1 node test/e2e/recovery.mjs     LC_E2E_SHOTS=<dir> saves screenshots
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { createReport, tempHome, baseEnv, launch, cdp, waitFor, sleep, removeHome } from './harness.mjs';
import { startMockOllama } from './mock-ollama.mjs';

const require = createRequire(import.meta.url);
const { resolvePaths } = require('../../src/main/paths.cjs');
const { createStore } = require('../../src/main/store.cjs');
const SHOTS = process.env.LC_E2E_SHOTS;
const { check, finish } = createReport();
const mock = await startMockOllama();
const homes = [];

const msg = (id, role, content) => ({ id, role, content, ...(role === 'assistant' ? { status: 'done', model: 'qwen3.5:4b', modeId: 'everyday' } : {}) });
/** Three chats over three days, so snapshots for 2026-11-18 and 2026-11-19 exist. */
function seed() {
  const home = tempHome();
  homes.push(home);
  const paths = resolvePaths({ env: {}, home });
  let day = '2026-11-17';
  const store = createStore({ paths, today: () => day });
  store.open();
  store.save({ id: 'c1', title: 'Lighthouses', messages: [msg('u1', 'user', 'what is a lighthouse for?'), msg('a1', 'assistant', 'Guiding ships.')] });
  store.save({ id: 'c2', title: 'Recipes', messages: [msg('u1', 'user', 'pasta?')] });
  day = '2026-11-18';
  store.save({ id: 'c3', title: 'Cats', messages: [msg('u1', 'user', 'why do cats purr?')] });
  day = '2026-11-19';
  store.saveSettings({ lastConversationId: 'c3', modeId: 'instant' });
  return { home, paths };
}

const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const walk = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)])) : []);
/** relative path → sha256 for every file in the data folder */
const tree = (dir) => Object.fromEntries(walk(dir).map((f) => [path.relative(dir, f), sha(fs.readFileSync(f))]));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
/** Every original file is byte-identical at its path; the only new files are kept copies of damaged ones. */
const untouched = (before, after) => Object.entries(before).every(([p, h]) => after[p] === h) && Object.keys(after).every((p) => p in before || /\.corrupt-/.test(p));
/** Every original file's bytes still exist somewhere in the folder (moved files are renamed, never rewritten). */
const bytesKept = (before, after) => Object.values(before).every((h) => Object.values(after).includes(h));

async function withApp(home, fn) {
  const app = launch(baseEnv(home, mock.url));
  try {
    const page = await cdp(await app.ws);
    const q = (expr) => page.evaluate(`return ${expr}`);
    await waitFor(() => q("document.documentElement.dataset.ready === 'true'"), 20000);
    const shot = async (name) => { if (SHOTS) { fs.mkdirSync(SHOTS, { recursive: true }); await page.screenshot(path.join(SHOTS, name)); } };
    const quitByChoice = await fn({ page, q, shot });
    if (!quitByChoice) page.close();
    const exited = await Promise.race([app.exited.then(() => true), sleep(10000).then(() => false)]);
    check(`app exited cleanly (${path.basename(home)})`, exited);
    check('no uncaught page errors', page.problems.length === 0, page.problems.slice(0, 2).join(' | '));
  } finally {
    app.killTree();
  }
}

const choices = (q) => q("[...document.querySelectorAll('#recovery-choices button')].map((b) => b.dataset.choice)");
const click = (page, id) => page.evaluate(`document.querySelector('[data-choice="${id}"]').click(); return true`);

try {
  // ---- A. Corrupt index, good .bak
  {
    const { home, paths } = seed();
    const damaged = Buffer.from('{"schema":1,"settings":{},"conversations":[{"id":"c1",');
    fs.writeFileSync(paths.index, damaged);
    const bakBefore = sha(fs.readFileSync(`${paths.index}.bak`));
    const beforeA = tree(paths.data);
    await withApp(home, async ({ q, shot }) => {
      check('A: corrupt index + good .bak opens normally', await waitFor(() => q("document.documentElement.dataset.store === 'ready'"), 5000) && (await q('document.getElementById("recovery").hidden')));
      check('A: the person is told the list was restored from its backup', /^Your chat list was damaged and has been restored from its backup\. The damaged file was kept as index\.json\.corrupt-/.test(await q("document.getElementById('notice-text').textContent")));
      check('A: chats from the backup are listed', (await q('document.documentElement.dataset.chats')) === '3', await q('document.documentElement.dataset.chats'));
      await shot('recovery-a-restored-from-backup.png');
    });
    const kept = fs.readdirSync(paths.data).filter((n) => n.startsWith('index.json.corrupt-'));
    check('A: the damaged bytes are kept unchanged', kept.length === 1 && fs.readFileSync(path.join(paths.data, kept[0])).equals(damaged));
    check('A: the good .bak is unchanged', sha(fs.readFileSync(`${paths.index}.bak`)) === bakBefore);
    // Every file except the restored index is byte-identical; the only new files are the kept damaged copy and snapshots.
    const afterA = tree(paths.data);
    const changed = Object.keys(beforeA).filter((p) => p !== 'index.json' && afterA[p] !== beforeA[p]);
    const added = Object.keys(afterA).filter((p) => !(p in beforeA) && !/\.corrupt-/.test(p) && !p.startsWith(`snapshots${path.sep}`));
    check('A: every other file (all conversations, the .bak) is byte-identical; nothing unexpected was added', changed.length === 0 && added.length === 0 && ['c1', 'c2', 'c3'].every((id) => `conversations${path.sep}${id}.json` in beforeA), JSON.stringify({ changed, added }));
  }

  // ---- B. Corrupt index and corrupt .bak
  {
    const { home, paths } = seed();
    fs.writeFileSync(paths.index, 'not json at all');
    fs.writeFileSync(`${paths.index}.bak`, '{"schema":1, truncated');
    const before = tree(paths.data);
    await withApp(home, async ({ page, q, shot }) => {
      check('B: corrupt index + corrupt .bak shows the recovery screen, not the chat', await waitFor(() => q("document.documentElement.dataset.store === 'recovery'"), 5000) && (await q("!document.getElementById('recovery').hidden && document.getElementById('shell').hidden")));
      check('B: it says what happened and that nothing changed', (await q("document.getElementById('recovery-problem').textContent")) === "Ouh Llama couldn't read your chat list (index.json), and its backup is damaged too." && (await q("document.getElementById('recovery-untouched').textContent")) === 'Nothing has been changed or deleted.');
      check('B: explicit choices: newest snapshot first, start empty, quit', same(await choices(q), ['restore-2026-11-19', 'restore-2026-11-18', 'restore-2026-11-17', 'start-empty', 'quit']), JSON.stringify(await choices(q)));
      check('B: focus is on the first choice', (await q('document.activeElement.dataset.choice')) === 'restore-2026-11-19');
      await shot('recovery-b-choices.png');
      await sleep(500);
      check('B: no file changed while the screen is up (one kept copy of the damaged index added)', untouched(before, tree(paths.data)));
      await click(page, 'quit');
      return true;
    });
    check('B: Quit changes nothing (every original byte-identical)', untouched(before, tree(paths.data)));
    const keptCopies = () => Object.keys(tree(paths.data)).filter((p) => /\.corrupt-/.test(p)).length;
    const keptAfterFirst = keptCopies();
    await withApp(home, async ({ page, q }) => {
      check('B: on the next start the screen is back, without another copy of the same damaged bytes', await waitFor(() => q("document.documentElement.dataset.store === 'recovery'"), 5000) && keptCopies() === keptAfterFirst, `${keptAfterFirst} → ${keptCopies()} kept copies`);
      await click(page, 'restore-2026-11-19');
      check('B: restoring the 2026-11-19 snapshot opens the chats', await waitFor(() => q("document.documentElement.dataset.store === 'ready'"), 5000) && (await q('document.documentElement.dataset.chats')) === '3' && !(await q("document.getElementById('shell').hidden")));
    });
    const after = tree(paths.data);
    check('B: original bytes kept (damaged index and .bak renamed, not rewritten)', bytesKept(before, after)
      && Object.keys(after).some((p) => p.startsWith('index.json.set-aside-')) && Object.keys(after).some((p) => p.startsWith('index.json.bak.set-aside-')));
    check('B: conversation files untouched', ['c1', 'c2', 'c3'].every((id) => after[`conversations/${id}.json`] === before[`conversations/${id}.json`]));
  }

  // ---- C1. Newer schema
  {
    const { home, paths } = seed();
    const raw = JSON.parse(fs.readFileSync(paths.index, 'utf8')); raw.schema = 2;
    fs.writeFileSync(paths.index, JSON.stringify(raw));
    const before = tree(paths.data);
    await withApp(home, async ({ page, q, shot }) => {
      check('C: a newer-version index shows the recovery screen', await waitFor(() => q("document.documentElement.dataset.store === 'recovery'"), 5000));
      check('C: it says a newer version made it', (await q("document.getElementById('recovery-problem').textContent")).startsWith('Your chat list was saved by a newer version of Ouh Llama'));
      check('C: Quit is the first choice for newer data', (await choices(q))[0] === 'quit', JSON.stringify(await choices(q)));
      await shot('recovery-c-newer.png');
      await click(page, 'quit');
      return true;
    });
    check('C: newer data byte-identical after Quit', untouched(before, tree(paths.data)));
  }

  // ---- C2. Unknown schema → start empty
  {
    const { home, paths } = seed();
    const raw = JSON.parse(fs.readFileSync(paths.index, 'utf8')); raw.schema = 'one';
    fs.writeFileSync(paths.index, JSON.stringify(raw));
    const before = tree(paths.data);
    await withApp(home, async ({ page, q }) => {
      check('C: an unknown-format index shows the recovery screen', await waitFor(() => q("document.getElementById('recovery-problem').textContent === \"Your chat list is in a format Ouh Llama doesn't recognize.\""), 5000));
      check('C: start empty explains the files are kept', (await q("document.querySelector('[data-choice=\"start-empty\"] .choice-note').textContent")).startsWith('Your current files are kept, renamed, in '));
      check('C: still nothing changed before the choice', untouched(before, tree(paths.data)));
      await click(page, 'start-empty');
      check('C: start empty opens, and chats whose files are fine come back', await waitFor(() => q("document.documentElement.dataset.store === 'ready'"), 5000) && (await q('document.documentElement.dataset.chats')) === '3');
    });
    const after = tree(paths.data);
    check('C: original bytes kept (unknown-format index renamed)', bytesKept(before, after) && Object.keys(after).some((p) => p.startsWith('index.json.set-aside-')));
  }
} catch (error) {
  check('e2e run completed', false, error.stack || error.message);
} finally {
  await mock.close();
  if (!process.env.LC_E2E_KEEP) for (const h of homes) await removeHome(h);
  process.exit(finish());
}
