// Day 17: the full e2e matrix against the packaged build (not the source tree). Packages first unless --no-build,
// or tests another executable given with --app <absolute path> (e.g. the installed ~/.local/lib/local-chat/local-chat).
// Each suite runs headless in its own throwaway HOME against the mock Ollama; screenshots and logs go to
// qa-evidence/<label>/. Usage: node scripts/e2e-packaged.mjs [--no-build] [--app <path>] [--label <name>]
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const opt = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : null; };
const SUITES = ['csp', 'shell', 'recovery', 'conversations', 'chat', 'states', 'transcript', 'images', 'design', 'a11y', 'files', 'frontend', 'agent'];
let app = opt('--app');
if (!app) {
  if (!argv.includes('--no-build')) {
    console.log('==> Packaging');
    const r = spawnSync('npx', ['electron-forge', 'package', '--platform=linux', '--arch=x64'], { cwd: ROOT, stdio: ['ignore', 'ignore', 'inherit'] });
    if (r.status !== 0) process.exit(r.status || 1);
  }
  app = path.join(ROOT, 'out', 'Ouh Llama-linux-x64', 'local-chat');
}
if (!path.isAbsolute(app) || !fs.existsSync(app)) { console.error(`No packaged app at ${app}`); process.exit(1); }
const label = opt('--label') || 'packaged';
const out = path.join(ROOT, 'qa-evidence', label);
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
const summary = [`Packaged e2e matrix · ${new Date().toISOString()}`, `app: ${app}`, `electron: ${fs.readFileSync(path.join(path.dirname(app), 'version'), 'utf8').trim()}`, ''];
let failed = 0;
for (const suite of SUITES) {
  const t0 = Date.now();
  const r = spawnSync(process.execPath, [path.join(ROOT, 'test/e2e', `${suite}.mjs`)], {
    cwd: ROOT, encoding: 'utf8', timeout: 600000,
    env: { ...process.env, LC_E2E_APP: app, LC_E2E_HEADLESS: '1', LC_E2E_SHOTS: path.join(out, suite) }
  });
  const text = `${r.stdout || ''}${r.stderr || ''}`;
  fs.writeFileSync(path.join(out, `${suite}.txt`), text);
  const result = /(\d+)\/(\d+) checks passed/.exec(text);
  const ok = r.status === 0 && result && result[1] === result[2];
  if (!ok) failed++;
  const line = `${ok ? 'PASS' : 'FAIL'}  ${suite.padEnd(14)} ${result ? `${result[1]}/${result[2]}` : 'no result'}  ${((Date.now() - t0) / 1000).toFixed(0)} s`;
  console.log(line);
  summary.push(line, ...text.split('\n').filter((l) => l.startsWith('FAIL')).map((l) => `      ${l}`));
}
summary.push('', failed ? `${failed} suite(s) failed` : 'All suites passed');
fs.writeFileSync(path.join(out, 'summary.txt'), `${summary.join('\n')}\n`);
console.log(failed ? `\n${failed} suite(s) failed (qa-evidence/${label}/)` : `\nAll ${SUITES.length} suites passed (qa-evidence/${label}/)`);
process.exit(failed ? 1 : 0);
