// Agent mode (src/main/agent-tools.cjs, src/main/agent.cjs): tools, approvals, Stop, logs. A scripted fake model
// replaces Ollama; commands and files run for real inside temporary folders.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { tempDir } = require('./helpers.cjs');
const T = require('../../src/main/agent-tools.cjs');
const { createAgent } = require('../../src/main/agent.cjs');
const { createLogger } = require('../../src/main/log.cjs');
const { validateSend, validateApprove } = require('../../src/main/ipc.cjs');

const call = (name, args) => ({ function: { name, arguments: args } });
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const waitFor = async (fn, ms = 5000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await new Promise((r) => setTimeout(r, 20)); } return false; };

// ---- tools

test('paths: ~, relative to the working folder, absolute; normalized', () => {
  const home = os.homedir();
  assert.equal(T.resolvePath('~', '/w'), home);
  assert.equal(T.resolvePath('~/a/b', '/w'), path.join(home, 'a/b'));
  assert.equal(T.resolvePath('src/x.py', '/w/p'), '/w/p/src/x.py');
  assert.equal(T.resolvePath('../y', '/w/p'), '/w/y');
  assert.equal(T.resolvePath('/etc/hosts', '/w'), '/etc/hosts');
  for (const bad of ['', '   ', null, 'a\0b']) assert.throws(() => T.resolvePath(bad, '/w'), T.ToolError);
  assert.equal(T.pretty(path.join(home, 'Documents')), '~/Documents');
});

test('describe: titles, which approval each tool needs, unknown tools and bad arguments', (t) => {
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'x');
  assert.equal(T.describe(call('list_directory', { path: '.' }), dir).approval, null);
  assert.equal(T.describe(call('read_file', { path: 'a.txt' }), dir).approval, null);
  const w = T.describe(call('write_file', { path: 'a.txt', content: 'y' }), dir);
  assert.equal(w.approval, 'files');
  assert.match(w.title, /^Overwrite /);
  assert.match(T.describe(call('write_file', { path: 'new.txt', content: 'y' }), dir).title, /^Create /);
  const c = T.describe(call('run_command', JSON.stringify({ command: 'ls' })), dir); // arguments as a JSON string
  assert.equal(c.approval, 'commands');
  assert.equal(c.command, 'ls');
  assert.equal(c.cwd, dir);
  assert.equal(T.describe(call('format_disk', {}), dir).error, 'There is no such tool.');
  assert.ok(T.describe(call('edit_file', { path: 'a.txt', old_text: '', new_text: 'z' }), dir).error);
  assert.ok(T.describe(call('run_command', { command: '  ' }), dir).error);
});

test('file tools: list, read in windows, refuse binary files', async (t) => {
  const dir = tempDir(t);
  fs.mkdirSync(path.join(dir, 'sub'));
  fs.writeFileSync(path.join(dir, 'b.txt'), Array.from({ length: 2000 }, (_, i) => `line ${i + 1}`).join('\n'));
  fs.writeFileSync(path.join(dir, 'bin'), Buffer.from([1, 0, 2, 3]));
  const list = await T.runFileTool(T.describe(call('list_directory', { path: '.' }), dir));
  assert.deepEqual(list.entries, ['b.txt', 'bin', 'sub/']);
  const r1 = await T.runFileTool(T.describe(call('read_file', { path: 'b.txt' }), dir));
  assert.ok(r1.more && r1.text.startsWith('line 1\n') && r1.text.length <= 8192);
  const r2 = await T.runFileTool(T.describe(call('read_file', { path: 'b.txt', start_line: r1.next_line }), dir));
  assert.ok(r2.text.startsWith(`line ${r1.next_line}\n`));
  await assert.rejects(T.runFileTool(T.describe(call('read_file', { path: 'bin' }), dir)), /not a text file/);
  await assert.rejects(T.runFileTool(T.describe(call('read_file', { path: 'missing' }), dir)), (e) => e.code === 'ENOENT');
});

test('write: creates folders, atomic (no temp left), keeps an existing file\'s permissions', async (t) => {
  const dir = tempDir(t);
  const r = await T.runFileTool(T.describe(call('write_file', { path: 'deep/er/new.txt', content: 'hola ñ\n' }), dir));
  assert.equal(fs.readFileSync(path.join(dir, 'deep/er/new.txt'), 'utf8'), 'hola ñ\n');
  assert.equal(r.bytes, Buffer.byteLength('hola ñ\n'));
  const f = path.join(dir, 'secret.txt');
  fs.writeFileSync(f, 'old');
  fs.chmodSync(f, 0o600);
  await T.runFileTool(T.describe(call('write_file', { path: 'secret.txt', content: 'new' }), dir));
  assert.equal(fs.readFileSync(f, 'utf8'), 'new');
  assert.equal(fs.statSync(f).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(dir).filter((n) => n.startsWith('.ouh-llama-')), []);
  fs.mkdirSync(path.join(dir, 'adir'));
  await assert.rejects(T.runFileTool(T.describe(call('write_file', { path: 'adir', content: 'x' }), dir)), /folder or a special file/);
});

test('edit: exactly one match, otherwise a clear refusal and the file is unchanged', async (t) => {
  const dir = tempDir(t);
  const f = path.join(dir, 'e.txt');
  fs.writeFileSync(f, 'a\nline two\nb\nb\n');
  await T.runFileTool(T.describe(call('edit_file', { path: 'e.txt', old_text: 'line two', new_text: 'line $& 2' }), dir));
  assert.equal(fs.readFileSync(f, 'utf8'), 'a\nline $& 2\nb\nb\n', 'replacement text is literal');
  await assert.rejects(T.runFileTool(T.describe(call('edit_file', { path: 'e.txt', old_text: 'nope', new_text: 'x' }), dir)), /not found/);
  await assert.rejects(T.runFileTool(T.describe(call('edit_file', { path: 'e.txt', old_text: 'b\n', new_text: 'x' }), dir)), /2 times/);
  assert.equal(fs.readFileSync(f, 'utf8'), 'a\nline $& 2\nb\nb\n');
});

test('trash: through the desktop Trash; never the home folder', async (t) => {
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, 'old.txt'), 'x');
  const trashed = [];
  const d = T.describe(call('move_to_trash', { path: 'old.txt' }), dir);
  assert.equal(d.approval, 'files');
  await T.runFileTool(d, { trash: async (p) => { trashed.push(p); } });
  assert.deepEqual(trashed, [path.join(dir, 'old.txt')]);
  await assert.rejects(T.runFileTool(T.describe(call('move_to_trash', { path: '~' }), dir), { trash: async () => {} }), /cannot be moved/);
});

test('commands: bash in the working folder, output and exit code', async (t) => {
  const dir = tempDir(t);
  const seen = [];
  const r = await T.runCommand({ command: 'pwd; echo out; echo err >&2; exit 3', cwd: dir, onOutput: (x) => seen.push(x) }).promise;
  assert.equal(r.exitCode, 3);
  assert.match(r.output, new RegExp(`${dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\n`));
  assert.match(r.output, /out/);
  assert.match(r.output, /err/);
  assert.ok(seen.length > 0);
  await assert.rejects(T.runCommand({ command: 'true', cwd: path.join(dir, 'missing') }).promise, /does not exist/);
});

test('commands: a time limit or kill() ends the whole process group, children included', async (t) => {
  const dir = tempDir(t);
  const pidFile = path.join(dir, 'pid');
  const timed = await T.runCommand({ command: `sleep 30 & echo $! > ${pidFile}; wait`, cwd: dir, timeoutSeconds: 1 }).promise;
  assert.equal(timed.timedOut, true);
  const child = Number(fs.readFileSync(pidFile, 'utf8'));
  assert.ok(await waitFor(() => !alive(child)), 'the background child was killed too');
  const h = T.runCommand({ command: 'echo started; sleep 30', cwd: dir });
  await new Promise((r) => setTimeout(r, 300));
  h.kill();
  const r = await h.promise;
  assert.notEqual(r.exitCode, 0);
  assert.ok(r.durationMs < 5000);
});

test('results sent back to the model are bounded', () => {
  assert.ok(T.forModel({ output: 'x'.repeat(100000), exit_code: 0 }).length <= 6100);
  assert.ok(T.forModel({ text: 'y'.repeat(100000) }).includes('start_line'));
  assert.ok(T.forModel({ entries: Array.from({ length: 1000 }, (_, i) => `file-${i}.txt`) }).length < 6100);
});

// ---- the loop

/** A fake model: each round returns the next scripted reply; records what it was sent. */
function fakeChat(rounds) {
  const sent = [];
  let i = 0;
  return {
    sent,
    stream: async ({ messages, tools, onEvent, options }) => {
      sent.push({ messages: messages.map((m) => ({ ...m })), tools, options });
      const r = rounds[Math.min(i++, rounds.length - 1)];
      if (r.text) onEvent({ type: 'content', text: r.text });
      return { status: r.status || 'done', content: r.text || '', thinking: '', metrics: { outputTokens: 1 }, error: r.error || null, toolCalls: r.calls || [] };
    }
  };
}
function harness(rounds, extra = {}) {
  const chat = fakeChat(rounds);
  const events = [];
  const agent = createAgent({ chat, ...extra });
  return { chat, agent, events, deliver: (e) => events.push(e) };
}
const runArgs = (h, dir, conversationId = 'c1', requestId = 'r1') => ({ endpoint: 'http://127.0.0.1:11434', requestId, conversationId, model: 'qwen3.5:4b', think: false, messages: [{ role: 'user', content: 'do it' }], workDir: dir, deliver: h.deliver });
const steps = (events) => events.filter((e) => e.type === 'step').map((e) => e.step);
const waiting = (h) => waitFor(() => steps(h.events).some((s) => s.status === 'waiting'));

test('loop: reading runs at once; the result goes back to the model; one terminal "done"', async (t) => {
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'hello');
  const h = harness([{ text: 'Looking. ', calls: [call('read_file', { path: 'a.txt' })] }, { text: 'It says hello.' }]);
  await h.agent.run(runArgs(h, dir));
  const terminal = h.events.filter((e) => ['done', 'error', 'cancelled'].includes(e.type));
  assert.deepEqual(terminal.map((e) => e.type), ['done']);
  assert.deepEqual(steps(h.events).map((s) => s.status), ['running', 'done']);
  const second = h.chat.sent[1].messages;
  assert.equal(second[0].role, 'system');
  assert.match(second[0].content, new RegExp(`Working folder: ${dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  assert.equal(second.at(-2).role, 'assistant');
  assert.equal(second.at(-1).role, 'tool');
  assert.match(second.at(-1).content, /hello/);
  assert.equal(h.chat.sent[0].options.num_ctx, 8192);
  assert.ok(h.chat.sent[0].tools.length >= 6);
  // Text from the second round starts a new paragraph.
  assert.equal(h.events.filter((e) => e.type === 'content').map((e) => e.text).join(''), 'Looking. \n\nIt says hello.');
});

test('loop: a write waits for approval; Allow once writes; Deny writes nothing and tells the model', async (t) => {
  const dir = tempDir(t);
  const h = harness([{ calls: [call('write_file', { path: 'x.txt', content: 'one' })] }, { calls: [call('write_file', { path: 'y.txt', content: 'two' })] }, { text: 'ok' }]);
  const done = h.agent.run(runArgs(h, dir));
  assert.ok(await waiting(h));
  assert.equal(fs.existsSync(path.join(dir, 'x.txt')), false, 'nothing written before approval');
  const w1 = steps(h.events).find((s) => s.status === 'waiting');
  assert.equal(w1.approval, 'files');
  assert.equal(w1.preview, 'one');
  assert.equal(h.agent.approve({ requestId: 'r1', stepId: 'nope', decision: 'once' }), false);
  assert.equal(h.agent.approve({ requestId: 'r1', stepId: w1.id, decision: 'once' }), true);
  await waitFor(() => steps(h.events).filter((s) => s.status === 'waiting').length === 2);
  const w2 = steps(h.events).filter((s) => s.status === 'waiting')[1];
  h.agent.approve({ requestId: 'r1', stepId: w2.id, decision: 'deny' });
  await done;
  assert.equal(fs.readFileSync(path.join(dir, 'x.txt'), 'utf8'), 'one');
  assert.equal(fs.existsSync(path.join(dir, 'y.txt')), false);
  assert.equal(steps(h.events).at(-1).status, 'denied');
  assert.match(h.chat.sent[2].messages.at(-1).content, /denied/);
});

test('loop: "Allow for this chat" lets later commands of the same kind run without asking, in that chat only', async (t) => {
  const dir = tempDir(t);
  const h = harness([{ calls: [call('run_command', { command: 'echo one' })] }, { calls: [call('run_command', { command: 'echo two' })] }, { text: 'ok' }]);
  const done = h.agent.run(runArgs(h, dir));
  assert.ok(await waiting(h));
  h.agent.approve({ requestId: 'r1', stepId: 's1', decision: 'chat' });
  await done;
  assert.equal(steps(h.events).filter((s) => s.status === 'waiting').length, 1, 'only the first asked');
  assert.match(steps(h.events).find((s) => s.id === 's2' && s.status === 'done').output, /two/);
  assert.equal(h.agent.isAllowed('c1', 'commands'), true);
  assert.equal(h.agent.isAllowed('c1', 'files'), false);
  assert.equal(h.agent.isAllowed('c2', 'commands'), false);
});

test('loop: an edited command runs instead of the proposed one', async (t) => {
  const dir = tempDir(t);
  const h = harness([{ calls: [call('run_command', { command: 'echo proposed' })] }, { text: 'ok' }]);
  const done = h.agent.run(runArgs(h, dir));
  assert.ok(await waiting(h));
  h.agent.approve({ requestId: 'r1', stepId: 's1', decision: 'once', command: 'echo edited' });
  await done;
  const s = steps(h.events).find((x) => x.status === 'done');
  assert.equal(s.command, 'echo edited');
  assert.equal(s.edited, true);
  assert.match(s.output, /edited/);
  assert.doesNotMatch(s.output, /proposed/);
});

test('loop: Stop while a step waits ends the turn as cancelled and runs nothing', async (t) => {
  const dir = tempDir(t);
  const h = harness([{ calls: [call('write_file', { path: 'x.txt', content: 'one' })] }]);
  const done = h.agent.run(runArgs(h, dir));
  assert.ok(await waiting(h));
  assert.equal(h.agent.cancel('r1'), true);
  await done;
  assert.equal(h.events.at(-1).type, 'cancelled');
  assert.equal(fs.existsSync(path.join(dir, 'x.txt')), false);
  assert.equal(h.agent.cancel('r1'), false, 'nothing left to cancel');
});

test('loop: Stop during a command kills it and ends the turn as cancelled', async (t) => {
  const dir = tempDir(t);
  const h = harness([{ calls: [call('run_command', { command: 'echo started; sleep 30' })] }]);
  const done = h.agent.run(runArgs(h, dir));
  assert.ok(await waiting(h));
  h.agent.approve({ requestId: 'r1', stepId: 's1', decision: 'once' });
  assert.ok(await waitFor(() => steps(h.events).some((s) => s.status === 'running' && /started/.test(s.output || ''))));
  const t0 = Date.now();
  h.agent.cancel('r1');
  await done;
  assert.ok(Date.now() - t0 < 5000);
  assert.equal(h.events.at(-1).type, 'cancelled');
  assert.equal(steps(h.events).at(-1).status, 'cancelled');
});

test('loop: a model that never stops asking is cut off after the round limit with a clear message', async (t) => {
  const dir = tempDir(t);
  const h = harness([{ calls: [call('list_directory', { path: '.' })] }]);
  await h.agent.run(runArgs(h, dir));
  const end = h.events.at(-1);
  assert.equal(end.type, 'error');
  assert.equal(end.code, 'agent-limit');
  assert.match(end.message, /continue/);
});

test('loop: the log has metadata only: no paths, commands or output', async (t) => {
  const dir = tempDir(t);
  const logDir = tempDir(t);
  const log = createLogger({ dir: logDir });
  const h = harness([{ calls: [call('run_command', { command: 'echo topsecret-output' }), call('read_file', { path: 'private-diary.txt' })] }, { text: 'ok' }], { log });
  fs.writeFileSync(path.join(dir, 'private-diary.txt'), 'dear diary');
  const done = h.agent.run(runArgs(h, dir));
  assert.ok(await waiting(h));
  h.agent.approve({ requestId: 'r1', stepId: 's1', decision: 'once' });
  await done;
  const text = fs.readFileSync(log.file, 'utf8');
  assert.match(text, /"msg":"agent step"/);
  assert.doesNotMatch(text, /topsecret|private-diary|dear diary|echo/);
  assert.ok(!text.includes(dir));
});

// ---- IPC validation

test('IPC: agent turns need an existing absolute folder; approvals are strictly shaped', (t) => {
  const dir = tempDir(t);
  const base = { requestId: 'r1', conversationId: 'c1', modeId: 'everyday', messages: [{ role: 'user', content: 'hi' }] };
  assert.equal(validateSend({ ...base, agent: { workDir: dir } }).agent.workDir, dir);
  assert.equal(validateSend(base).agent, null);
  assert.throws(() => validateSend({ ...base, agent: { workDir: 'relative/path' } }), (e) => e.code === 'bad-args');
  assert.throws(() => validateSend({ ...base, agent: { workDir: path.join(dir, 'missing') } }), (e) => e.code === 'no-folder');
  assert.throws(() => validateSend({ ...base, agent: { workDir: dir, extra: 1 } }), (e) => e.code === 'bad-args');
  assert.deepEqual(validateApprove({ requestId: 'r1', stepId: 's3', decision: 'chat' }), { requestId: 'r1', stepId: 's3', decision: 'chat' });
  for (const bad of [{ requestId: 'r1', stepId: 's1', decision: 'always' }, { requestId: 'r1', stepId: '../x', decision: 'once' }, { requestId: 'r1', stepId: 's1', decision: 'once', command: 'a\0b' }, { requestId: 'r1', stepId: 's1', decision: 'once', extra: 1 }]) {
    assert.throws(() => validateApprove(bad), (e) => e.code === 'bad-args', JSON.stringify(bad));
  }
});

test('find_files returns full paths for a pattern or a plain name, and skips caches and environments', async (t) => {
  const dir = tempDir(t);
  for (const d of ['a/b', 'node_modules/x', '.venv/lib', 'c']) fs.mkdirSync(path.join(dir, d), { recursive: true });
  for (const f of ['a/b/Report.PDF', 'node_modules/x/report.pdf', '.venv/lib/notes.pdf', 'c/notes.md', 'a/b/my-notes.txt']) fs.writeFileSync(path.join(dir, f), 'x');
  const find = (args) => T.runFileTool(T.describe(call('find_files', args), dir));
  const d = T.describe(call('find_files', { pattern: '*.pdf' }), dir);
  assert.equal(d.approval, null, 'searching needs no approval');
  assert.deepEqual((await find({ pattern: '*.pdf' })).matches, [path.join(dir, 'a/b/Report.PDF')]);
  assert.deepEqual((await find({ pattern: 'notes' })).matches.sort(), [path.join(dir, 'a/b/my-notes.txt'), path.join(dir, 'c/notes.md')].sort());
  assert.deepEqual((await find({ pattern: 'b', path: '.' })).matches, [path.join(dir, 'a/b') + '/']);
  assert.equal((await find({ pattern: 'zzz' })).summary, '0 matches');
  assert.ok(T.describe(call('find_files', { pattern: '' }), dir).error);
});

test('create_folder: needs approval, creates parents; an existing folder needs no approval', async (t) => {
  const dir = tempDir(t);
  const d = T.describe(call('create_folder', { path: 'projects/new/app' }), dir);
  assert.equal(d.approval, 'files');
  assert.match(d.title, /^Create the folder /);
  await T.runFileTool(d);
  assert.ok(fs.statSync(path.join(dir, 'projects/new/app')).isDirectory());
  const again = T.describe(call('create_folder', { path: 'projects/new/app' }), dir);
  assert.equal(again.approval, null);
  assert.equal((await T.runFileTool(again)).existed, true);
});

test('sudo and other root commands are refused before they run, with the command to run yourself', (t) => {
  const dir = tempDir(t);
  for (const cmd of ['sudo apt install htop', 'echo hi && sudo rm -rf /x', 'pkexec systemctl restart ollama', 'su -c whoami', 'ls | doas tee /etc/x', 'x=$(sudo cat /etc/shadow)', 'run0 id']) {
    const d = T.describe(call('run_command', { command: cmd }), dir);
    assert.match(d.error || '', /does not use sudo or your password/, cmd);
    assert.ok(d.error.includes(cmd.slice(0, 20)), 'the refusal quotes the command for the user');
  }
  for (const ok of ['echo pseudo', 'python3 sudoku.py', 'ls ~/sudo-notes', 'grep -r "su" .']) assert.equal(T.describe(call('run_command', { command: ok }), dir).error, undefined, ok);
});

test('loop: with "change files without asking" on, file changes run at once; commands still ask', async (t) => {
  const dir = tempDir(t);
  const h = harness([{ calls: [call('write_file', { path: 'auto.txt', content: 'x' }), call('create_folder', { path: 'made' })] }, { calls: [call('run_command', { command: 'echo hi' })] }, { text: 'ok' }]);
  const done = h.agent.run({ ...runArgs(h, dir), allowFiles: true });
  assert.ok(await waiting(h));
  const w = steps(h.events).filter((s) => s.status === 'waiting');
  assert.equal(w.length, 1);
  assert.equal(w[0].tool, 'run_command', 'only the command asked');
  assert.equal(fs.readFileSync(path.join(dir, 'auto.txt'), 'utf8'), 'x');
  assert.ok(fs.statSync(path.join(dir, 'made')).isDirectory());
  assert.ok(steps(h.events).filter((s) => s.status === 'done').every((s) => s.auto === true));
  h.agent.approve({ requestId: 'r1', stepId: w[0].id, decision: 'once' });
  await done;
});

test('loop: a refused sudo command reaches the model as an error and nothing runs', async (t) => {
  const dir = tempDir(t);
  const h = harness([{ calls: [call('run_command', { command: 'sudo touch /root/x' })] }, { text: 'Run it yourself.' }]);
  await h.agent.run(runArgs(h, dir));
  assert.equal(steps(h.events).filter((s) => s.status === 'waiting').length, 0, 'no approval card for a refused command');
  assert.equal(steps(h.events).at(-1).status, 'error');
  assert.match(h.chat.sent[1].messages.at(-1).content, /sudo/);
  assert.equal(h.events.at(-1).type, 'done');
});

// ---- run_python: files that are not plain text (PDF, Word, PowerPoint, Excel) come from a Python script

/** A ready "venv" whose python is the system's python3, so tests never download packages. */
function fakePython(t) {
  const dir = tempDir(t);
  fs.mkdirSync(path.join(dir, 'bin'));
  fs.symlinkSync('/usr/bin/python3', path.join(dir, 'bin/python'));
  fs.writeFileSync(path.join(dir, '.ouh-ready'), '');
  const before = process.env.LC_PYTHON_DIR;
  process.env.LC_PYTHON_DIR = dir;
  t.after(() => { if (before === undefined) delete process.env.LC_PYTHON_DIR; else process.env.LC_PYTHON_DIR = before; });
  return dir;
}

test('run_python: described as a command (asks first); the script is what the card shows; root through subprocess is refused', (t) => {
  const dir = tempDir(t);
  const d = T.describe(call('run_python', { code: 'print(1)' }), dir);
  assert.equal(d.approval, 'commands');
  assert.equal(d.command, 'print(1)');
  assert.equal(d.title, 'Run a Python script');
  assert.equal(d.cwd, dir);
  assert.match(T.describe(call('run_python', { code: '  ' }), dir).error, /required/);
  for (const bad of ['import subprocess\nsubprocess.run(["sudo", "apt", "install", "x"])', 'import os\nos.system("sudo reboot")', 'subprocess.Popen("pkexec id", shell=True)']) {
    assert.match(T.describe(call('run_python', { code: bad }), dir).error || '', /does not use sudo/, bad);
  }
  // A guide that only talks about sudo is fine.
  assert.equal(T.describe(call('run_python', { code: 'text = "Use sudo apt install nginx"\nprint(text)' }), dir).error, undefined);
  assert.ok(T.TOOLS.some((x) => x.function.name === 'run_python'));
});

test('run_python: runs in the working folder with ouh_docs importable; the temp script is removed', async (t) => {
  const py = fakePython(t);
  const dir = tempDir(t);
  const code = 'import os, sys\nfrom ouh_docs import out_path\np = out_path("sub/ñandú.txt")\nopen(p, "w").write("hola")\nprint("saved", p, sys.argv[0])';
  const h = harness([{ calls: [call('run_python', { code })] }, { text: 'Listo.' }]);
  const done = h.agent.run(runArgs(h, dir));
  assert.ok(await waiting(h));
  const w = steps(h.events).find((s) => s.status === 'waiting');
  assert.equal(w.tool, 'run_python');
  assert.equal(w.approval, 'commands');
  assert.equal(fs.existsSync(path.join(dir, 'sub')), false, 'nothing ran before approval');
  h.agent.approve({ requestId: 'r1', stepId: w.id, decision: 'once' });
  await done;
  assert.equal(fs.readFileSync(path.join(dir, 'sub/ñandú.txt'), 'utf8'), 'hola');
  const s = steps(h.events).find((x) => x.status === 'done');
  assert.equal(s.exitCode, 0);
  const script = s.output.match(/saved \S+ (\S+)/)[1];
  assert.equal(fs.existsSync(script), false, 'temp script removed');
  assert.ok(fs.existsSync(path.join(py, 'ouh/ouh_docs.py')), 'helper copied beside the venv');
  assert.match(h.chat.sent[1].messages.at(-1).content, /"exit_code":0/);
});

test('run_python: an edited script runs instead; a failing script reports its error to the model', async (t) => {
  fakePython(t);
  const dir = tempDir(t);
  const h = harness([{ calls: [call('run_python', { code: 'print("proposed")' })] }, { calls: [call('run_python', { code: 'raise SystemExit("boom")' })] }, { text: 'ok' }]);
  const done = h.agent.run(runArgs(h, dir));
  assert.ok(await waiting(h));
  h.agent.approve({ requestId: 'r1', stepId: 's1', decision: 'chat', command: 'print("edited")' });
  await done;
  const [first, second] = steps(h.events).filter((s) => s.status === 'done' || s.status === 'error');
  assert.equal(first.edited, true);
  assert.match(first.output, /edited/);
  assert.doesNotMatch(first.output, /proposed/);
  assert.equal(second.status, 'error', 'Allow for this chat covered the second script too');
  assert.match(h.chat.sent[2].messages.at(-1).content, /boom/);
});

test('system prompt: the agent makes PDFs and other files with Python instead of refusing', () => {
  const { systemPrompt } = require('../../src/main/agent.cjs');
  const p = systemPrompt('/w');
  assert.match(p, /Never say you cannot make or send a file/);
  assert.match(p, /run_python/);
  assert.match(p, /from ouh_docs import pdf/);
});

const realPy = path.join(T.pythonDir({}), 'bin/python');
test('ouh_docs with the real Agent Python: PDF (accents), Word, PowerPoint and Excel files', { skip: !fs.existsSync(realPy) && 'Agent Python not set up (./install.sh does it)' }, async (t) => {
  const dir = tempDir(t);
  const code = [
    'from ouh_docs import pdf, docx, pptx, xlsx',
    'text = """# Guía\\n\\nTexto con **negrita** y acentos: ñ á é.\\n\\n- uno\\n- dos\\n\\n| A | B |\\n|---|---|\\n| 1 | 2 |"""',
    'pdf("g.pdf", text, title="Guía de defensa")', 'docx("g.docx", text)', 'pptx("s.pptx", [("Uno", ["a", "b"])], title="Deck")', 'xlsx("d.xlsx", [["a", "b"], [1, 2]])'
  ].join('\n');
  const before = process.env.LC_PYTHON_DIR;
  delete process.env.LC_PYTHON_DIR;
  t.after(() => { if (before !== undefined) process.env.LC_PYTHON_DIR = before; });
  const r = await T.runPython({ code, cwd: dir }).promise;
  assert.equal(r.exitCode, 0, r.output);
  assert.equal(fs.readFileSync(path.join(dir, 'g.pdf')).subarray(0, 5).toString(), '%PDF-');
  for (const f of ['g.docx', 's.pptx', 'd.xlsx']) assert.equal(fs.readFileSync(path.join(dir, f)).subarray(0, 2).toString(), 'PK', f);
});
