// Agent mode's tools: what the model may do on this computer, as the user who runs Ouh Llama, with that user's
// own file permissions. Reading and listing need no approval; every change (write, edit, move to Trash) and every
// command needs the person's approval first (agent.cjs asks). Starting point: the GTK prototype's file_agent.py
// (absolute paths, atomic write that keeps the file mode, edit = exactly one match, 8 KiB read windows).
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');

const READ_WINDOW = 8192;
const MAX_LIST = 300;
const MAX_WRITE = 2 * 1024 * 1024;
const RESULT_CHARS = 6000; // what goes back to the model per tool call
const UI_OUTPUT = 64 * 1024; // what the window shows of a command's output
const COMMAND_TIMEOUT_S = 120;
const MAX_TIMEOUT_S = 900;
const MAX_CODE = 256 * 1024;

// Agent mode's own Python, for files that are not plain text (PDF, Word, PowerPoint, Excel, charts). A venv owned by
// the user, outside the chat data; install.sh sets it up and run_python sets it up on first use if it is missing.
const PY_PACKAGES = ['fpdf2', 'python-docx', 'python-pptx', 'openpyxl', 'matplotlib', 'pillow'];
const pythonDir = (env = process.env) => (env.LC_PYTHON_DIR && path.isAbsolute(env.LC_PYTHON_DIR) ? env.LC_PYTHON_DIR : path.join(os.homedir(), '.local/lib/local-chat-python'));
const HELPER = path.join(__dirname, 'python', 'ouh_docs.py');

const PATH_ARG = { type: 'string', description: 'A path: absolute, ~/…, or relative to the working folder' };
const tool = (name, description, properties, required = Object.keys(properties)) => ({
  type: 'function', function: { name, description, parameters: { type: 'object', properties, required } }
});

/** Ollama tool definitions. */
const TOOLS = [
  tool('list_directory', 'List the entries of a folder (folders end with /).', { path: PATH_ARG }),
  tool('find_files', 'Find files or folders whose name matches a pattern (e.g. "*.pdf", "notes*", "report.docx") inside a folder and its subfolders. Returns full paths. Use it to answer "where is…".', {
    path: { ...PATH_ARG, description: 'Folder to search in (default: the working folder). ~ searches the home folder.' },
    pattern: { type: 'string', description: 'A name or a pattern with * and ?; case does not matter' }
  }, ['pattern']),
  tool('create_folder', 'Create a folder (and any missing parent folders). Needs the user\'s approval.', { path: PATH_ARG }),
  tool('read_file', 'Read a UTF-8 text file, about 8 KB at a time. Lines start at 1.', { path: PATH_ARG, start_line: { type: 'integer', minimum: 1, description: 'First line to read (default 1)' } }, ['path']),
  tool('write_file', 'Create a text file, or replace one with the complete new content. Creates missing folders. Needs the user\'s approval.', { path: PATH_ARG, content: { type: 'string' } }),
  tool('edit_file', 'Replace exactly one occurrence of old_text with new_text in an existing text file. Needs the user\'s approval.', { path: PATH_ARG, old_text: { type: 'string' }, new_text: { type: 'string' } }),
  tool('move_to_trash', 'Move a file or folder to the Trash (it can be restored from there). Needs the user\'s approval.', { path: PATH_ARG }),
  tool('run_python', 'Run a Python 3 script to make files that are not plain text: PDF, Word (.docx), PowerPoint (.pptx), Excel (.xlsx), charts and images. It has fpdf2, python-docx, python-pptx, openpyxl, matplotlib and Pillow, plus ouh_docs: from ouh_docs import pdf, docx, pptx, xlsx. Needs the user\'s approval. Returns the exit code and the output.', {
    code: { type: 'string', description: 'The complete Python script, with all the text it needs. Save files with full paths (~/… works with ouh_docs) and print where they went.' },
    cwd: { type: 'string', description: 'Folder to run in (default: the working folder)' },
    timeout_seconds: { type: 'integer', minimum: 1, maximum: MAX_TIMEOUT_S, description: `Default ${COMMAND_TIMEOUT_S}` }
  }, ['code']),
  tool('run_command', 'Run a shell command (bash) in the working folder, e.g. to create a Python venv, install packages, run a script or git. Needs the user\'s approval. Returns the exit code and the output.', {
    command: { type: 'string' },
    cwd: { type: 'string', description: 'Folder to run in (default: the working folder)' },
    timeout_seconds: { type: 'integer', minimum: 1, maximum: MAX_TIMEOUT_S, description: `Default ${COMMAND_TIMEOUT_S}` }
  }, ['command'])
];
const NAMES = TOOLS.map((t) => t.function.name);
/** Which approval each tool needs (null: none). "Allow for this chat" is granted per kind. */
const APPROVAL = { list_directory: null, find_files: null, create_folder: 'files', read_file: null, write_file: 'files', edit_file: 'files', move_to_trash: 'files', run_command: 'commands', run_python: 'commands' };

class ToolError extends Error {}
/** Commands that ask for root (sudo, pkexec, su, doas, run0), anywhere in a pipeline or chain. */
const NEEDS_ROOT = /(^|[;&|(`]|\$\(|\s)(sudo|pkexec|su|doas|run0)(\s|$)/;
/** Python that starts a root command through subprocess or os (text that only mentions sudo is fine). */
const PY_NEEDS_ROOT = /\b(subprocess|os\.system|os\.popen|os\.exec\w*|os\.spawn\w*|Popen)\b[^\n]{0,200}["'\s[(](sudo|pkexec|su|doas|run0)["'\s,\]]/;

const home = () => os.homedir();
/** "~/x" → "/home/u/x"; "/abs" stays; "rel" → working folder + rel. Always normalized and absolute. */
function resolvePath(p, workDir) {
  if (typeof p !== 'string' || !p.trim() || p.includes('\0')) throw new ToolError('A path is required.');
  let s = p.trim();
  if (s === '~') s = home();
  else if (s.startsWith('~/')) s = path.join(home(), s.slice(2));
  return path.resolve(path.isAbsolute(s) ? s : path.join(workDir || home(), s));
}
/** A path as people read it: "~/…" inside the home folder. */
const pretty = (p) => (p === home() ? '~' : p.startsWith(home() + path.sep) ? `~/${p.slice(home().length + 1)}` : p);

/** Parses Ollama's tool-call arguments (an object, or a JSON string from some models). */
function argsOf(call) {
  let a = call?.function?.arguments;
  if (typeof a === 'string') { try { a = JSON.parse(a); } catch { a = null; } }
  return a && typeof a === 'object' && !Array.isArray(a) ? a : {};
}

/**
 * What a call will do, in words, before it runs: the step title and what the approval card shows.
 * @returns {{name: string, args: object, approval: null | 'files' | 'commands', title: string, target: string,
 *   command?: string, cwd?: string, preview?: string, error?: string}}
 */
function describe(call, workDir) {
  const d = describeCall(call, workDir);
  return { ...d, workDir: workDir || home() };
}
function describeCall(call, workDir) {
  const name = call?.function?.name;
  const args = argsOf(call);
  if (!NAMES.includes(name)) return { name: String(name || 'unknown').slice(0, 60), args, approval: null, title: `Unknown tool ${String(name || '').slice(0, 60)}`, target: '', error: 'There is no such tool.' };
  const approval = APPROVAL[name];
  try {
    if (name === 'run_command') {
      if (typeof args.command !== 'string' || !args.command.trim()) throw new ToolError('A command is required.');
      // The user's rule: no sudo password for Ouh Llama. Anything that asks for root is refused before it runs.
      if (NEEDS_ROOT.test(args.command)) throw new ToolError(`Ouh Llama does not use sudo or your password. Give the user this command to run in a terminal themselves: ${args.command.trim().slice(0, 400)}`);
      const cwd = args.cwd ? resolvePath(args.cwd, workDir) : (workDir || home());
      return { name, args, approval, title: 'Run a command', target: pretty(cwd), command: args.command, cwd };
    }
    if (name === 'run_python') {
      if (typeof args.code !== 'string' || !args.code.trim()) throw new ToolError('code (the Python script) is required.');
      if (args.code.length > MAX_CODE) throw new ToolError('That script is larger than 256 KB.');
      if (PY_NEEDS_ROOT.test(args.code)) throw new ToolError('Ouh Llama does not use sudo or your password. Tell the user the command to run in a terminal themselves.');
      const cwd = args.cwd ? resolvePath(args.cwd, workDir) : (workDir || home());
      return { name, args, approval, title: 'Run a Python script', target: pretty(cwd), command: args.code, cwd };
    }
    if (name === 'find_files') {
      if (typeof args.pattern !== 'string' || !args.pattern.trim() || args.pattern.length > 200) throw new ToolError('A name pattern is required.');
      const root = args.path ? resolvePath(args.path, workDir) : (workDir || home());
      return { name, args, approval, title: `Find "${args.pattern.trim()}" in ${pretty(root)}`, target: pretty(root), root };
    }
    const p = resolvePath(args.path, workDir);
    const target = pretty(p);
    if (name === 'list_directory') return { name, args, approval, title: `List ${target}`, target };
    if (name === 'create_folder') {
      let exists = false;
      try { exists = fs.statSync(p).isDirectory(); } catch {}
      return { name, args, approval: exists ? null : approval, title: exists ? `${target} already exists` : `Create the folder ${target}`, target, exists };
    }
    if (name === 'read_file') return { name, args, approval, title: `Read ${target}`, target };
    if (name === 'move_to_trash') return { name, args, approval, title: `Move ${target} to the Trash`, target };
    if (name === 'write_file') {
      if (typeof args.content !== 'string') throw new ToolError('content must be text.');
      let exists = false;
      try { exists = fs.statSync(p).isFile(); } catch {}
      return { name, args, approval, title: `${exists ? 'Overwrite' : 'Create'} ${target}`, target, preview: args.content.slice(0, 4000) };
    }
    if (typeof args.old_text !== 'string' || !args.old_text || typeof args.new_text !== 'string') throw new ToolError('edit_file needs old_text (not empty) and new_text.');
    return { name, args, approval, title: `Edit ${target}`, target, preview: `− ${args.old_text.slice(0, 1800)}\n+ ${args.new_text.slice(0, 1800)}` };
  } catch (e) {
    return { name, args, approval, title: name.replace(/_/g, ' '), target: '', error: e instanceof ToolError ? e.message : 'The arguments were not usable.' };
  }
}

/** Atomic write: temp file in the same folder, fsync, rename; an existing file keeps its permissions. */
function writeAtomic(p, text) {
  const data = Buffer.from(text, 'utf8');
  if (data.length > MAX_WRITE) throw new ToolError('That content is larger than 2 MB.');
  fs.mkdirSync(path.dirname(p), { recursive: true });
  let mode = 0o644 & ~process.umask();
  try {
    const st = fs.statSync(p);
    if (!st.isFile()) throw new ToolError('The destination is a folder or a special file, not a regular file.');
    mode = st.mode & 0o7777;
  } catch (e) { if (e instanceof ToolError) throw e; }
  const tmp = path.join(path.dirname(p), `.ouh-llama-${process.pid}-${Math.random().toString(36).slice(2)}`);
  const fd = fs.openSync(tmp, 'wx', mode);
  try {
    fs.writeSync(fd, data);
    fs.fchmodSync(fd, mode);
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  try { fs.renameSync(tmp, p); } catch (e) { try { fs.rmSync(tmp, { force: true }); } catch {} throw e; }
  return data.length;
}

/** Friendly text for an OS error; the code is kept for the model. */
function osMessage(e, target) {
  const by = { ENOENT: `${target} does not exist.`, EACCES: `Your account is not allowed to do that with ${target} (permission denied).`, EPERM: `The system does not allow that for ${target}.`,
    EISDIR: `${target} is a folder.`, ENOTDIR: `${target} is not a folder.`, EEXIST: `${target} already exists.`, ENOSPC: 'The disk is full.', EROFS: `${target} is on a read-only disk.` };
  return by[e?.code] || (e instanceof ToolError ? e.message : `That did not work (${e?.code || 'error'}).`);
}

/** Runs a file tool (everything except run_command). @returns {Promise<object>} result for the model and the window */
async function runFileTool(d, { trash = gioTrash } = {}) {
  if (d.name === 'find_files') return findFiles(d.root, d.args.pattern.trim());
  const p = resolvePath(d.args.path, d.workDir);
  switch (d.name) {
    case 'create_folder': {
      if (d.exists) return { folder: pretty(p), existed: true, summary: 'Already there' };
      fs.mkdirSync(p, { recursive: true });
      return { folder: pretty(p), created: true, summary: 'Folder created' };
    }
    case 'list_directory': {
      const entries = fs.readdirSync(p, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
      const names = entries.slice(0, MAX_LIST).map((e) => e.name + (e.isDirectory() ? '/' : ''));
      return { path: pretty(p), entries: names, truncated: entries.length > MAX_LIST, summary: `${entries.length} ${entries.length === 1 ? 'entry' : 'entries'}` };
    }
    case 'read_file': {
      const st = fs.statSync(p);
      if (!st.isFile()) throw new ToolError(`${pretty(p)} is not a regular file.`);
      const start = Number.isInteger(d.args.start_line) && d.args.start_line > 0 ? d.args.start_line : 1;
      const buf = fs.readFileSync(p);
      if (buf.subarray(0, 8000).includes(0)) throw new ToolError(`${pretty(p)} is not a text file.`);
      const lines = buf.toString('utf8').split('\n');
      let text = '', i = start - 1;
      while (i < lines.length && text.length + lines[i].length + 1 <= READ_WINDOW) { text += lines[i] + (i < lines.length - 1 ? '\n' : ''); i++; }
      if (i === start - 1 && i < lines.length) { text = lines[i].slice(0, READ_WINDOW); i++; }
      const more = i < lines.length;
      return { path: pretty(p), start_line: start, text, more, ...(more ? { next_line: i + 1 } : {}), summary: `${st.size} bytes${more ? `, lines ${start}–${i}` : ''}` };
    }
    case 'write_file': {
      const existed = fs.existsSync(p);
      const bytes = writeAtomic(p, d.args.content);
      return { written: pretty(p), bytes, summary: `${existed ? 'Replaced' : 'Created'} · ${bytes} bytes` };
    }
    case 'edit_file': {
      const st = fs.statSync(p);
      if (!st.isFile()) throw new ToolError(`${pretty(p)} is not a regular file.`);
      const original = fs.readFileSync(p, 'utf8');
      const count = original.split(d.args.old_text).length - 1;
      if (count !== 1) throw new ToolError(count === 0 ? 'old_text was not found in the file.' : `old_text appears ${count} times; it must appear exactly once.`);
      const bytes = writeAtomic(p, original.replace(d.args.old_text, () => d.args.new_text));
      return { edited: pretty(p), bytes, summary: `Edited · ${bytes} bytes` };
    }
    case 'move_to_trash':
      if (!fs.existsSync(p)) throw new ToolError(`${pretty(p)} does not exist.`);
      if (p === home() || p === '/' || p === path.parse(p).root) throw new ToolError('That folder cannot be moved to the Trash from here.');
      return trash(p).then(() => ({ trashed: pretty(p), summary: 'Moved to the Trash' }));
    default:
      throw new ToolError('There is no such tool.');
  }
}

const FIND_SKIP = new Set(['node_modules', '.git', '.cache', '__pycache__', '.venv', 'venv', '.npm', '.local', '.mozilla', '.config', 'snap', '.Trash']);
const FIND_MAX = 200;
const FIND_DEPTH = 8;
/** Breadth-first name search; skips hidden folders, caches and environments; stops at 200 hits or ~20,000 entries. */
function findFiles(root, pattern) {
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) throw new ToolError(`${pretty(root)} is not a folder.`);
  const rx = new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`, 'i');
  const contains = !/[*?]/.test(pattern) ? pattern.toLowerCase() : null;
  const hits = [];
  let seen = 0, truncated = false;
  const queue = [[root, 0]];
  while (queue.length && hits.length < FIND_MAX) {
    const [dir, depth] = queue.shift();
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (++seen > 20000) { truncated = true; queue.length = 0; break; }
      const full = path.join(dir, e.name);
      if (rx.test(e.name) || (contains && e.name.toLowerCase().includes(contains))) hits.push(pretty(full) + (e.isDirectory() ? '/' : ''));
      if (hits.length >= FIND_MAX) { truncated = true; break; }
      if (e.isDirectory() && depth < FIND_DEPTH && !FIND_SKIP.has(e.name) && !(e.name.startsWith('.') && dir === home())) queue.push([full, depth + 1]);
    }
  }
  // An empty search says where else to look, so the model tries again instead of giving up.
  const hint = hits.length ? {} : { hint: root === home() ? 'Nothing matched. Try a shorter part of the name, or a pattern like *part*.' : `Nothing matched in ${pretty(root)}. The user's home folder is ${home()}; search there (path "~") or try a shorter part of the name.` };
  return { searched: pretty(root), pattern, matches: hits, truncated, ...hint, summary: `${hits.length} ${hits.length === 1 ? 'match' : 'matches'}${truncated ? ' (stopped early)' : ''}` };
}

/** Moves a path to the Trash with GIO (the desktop's own Trash; restorable from the file manager). */
function gioTrash(p) {
  return new Promise((resolve, reject) => execFile('gio', ['trash', '--', p], { timeout: 30000 }, (err) => (err ? reject(new ToolError('The Trash is not available (gio trash failed).')) : resolve())));
}

/**
 * Runs a command with bash as the user, in `cwd`, in its own process group so Stop and timeouts end everything it
 * started. Output (stdout and stderr together) streams to onOutput.
 * @returns {{promise: Promise<{exitCode: number | null, signal: string | null, timedOut: boolean, output: string, durationMs: number}>, kill: () => void}}
 */
function runCommand({ command, cwd, timeoutSeconds = COMMAND_TIMEOUT_S, onOutput = () => {}, env = process.env }) {
  const started = Date.now();
  const limit = Math.min(MAX_TIMEOUT_S, Math.max(1, Number.isInteger(timeoutSeconds) ? timeoutSeconds : COMMAND_TIMEOUT_S));
  let output = '', timedOut = false, child;
  const killGroup = () => { try { process.kill(-child.pid, 'SIGTERM'); } catch {} setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} }, 2000).unref(); };
  const promise = new Promise((resolve, reject) => {
    try { if (!fs.statSync(cwd).isDirectory()) throw new ToolError(`${pretty(cwd)} is not a folder.`); }
    catch (e) { reject(e instanceof ToolError ? e : new ToolError(osMessage(e, pretty(cwd)))); return; }
    // A login shell reads the user's profile, but Debian's /etc/profile resets PATH, which would drop what the
    // desktop session had (fnm's Node, ~/.local/bin). So the session's PATH and fnm's default Node go back in front.
    child = spawn('/bin/bash', ['-lc', `PATH="$OUH_LLAMA_PATH:$PATH"; export PATH\n${command}`], { cwd, env: { ...env, OUH_LLAMA_PATH: commandPath(env) }, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const timer = setTimeout(() => { timedOut = true; killGroup(); }, limit * 1000);
    const take = (chunk) => {
      const text = chunk.toString('utf8');
      output = (output + text).slice(-UI_OUTPUT);
      onOutput(text);
    };
    child.stdout.on('data', take);
    child.stderr.on('data', take);
    child.on('error', (e) => { clearTimeout(timer); reject(new ToolError(osMessage(e, 'bash'))); });
    child.on('close', (code, signal) => { clearTimeout(timer); resolve({ exitCode: code, signal, timedOut, output, durationMs: Date.now() - started }); });
  });
  return { promise, kill: () => { if (child) killGroup(); } };
}

/**
 * Runs a Python script (run_python) with Agent mode's own Python, setting that up first if it is missing. Same
 * process-group, timeout and output rules as runCommand. The script goes to a private temp folder, removed afterwards.
 */
function runPython({ code, cwd, timeoutSeconds = COMMAND_TIMEOUT_S, onOutput = () => {}, env = process.env }) {
  const dir = pythonDir(env);
  const lib = path.join(dir, 'ouh');
  fs.mkdirSync(lib, { recursive: true });
  // The helper ships inside the app (app.asar), which Python cannot read: keep a current copy beside the venv.
  const helper = fs.readFileSync(HELPER);
  const copy = path.join(lib, 'ouh_docs.py');
  let same = false;
  try { same = fs.readFileSync(copy).equals(helper); } catch {}
  if (!same) fs.writeFileSync(copy, helper);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ouh-llama-py-'));
  const script = path.join(tmp, 'script.py');
  fs.writeFileSync(script, code, { mode: 0o600 });
  const setup = [
    'if [ ! -x "$OUH_PY_DIR/bin/python" ] || [ ! -f "$OUH_PY_DIR/.ouh-ready" ]; then',
    '  echo "Setting up Python for documents (one time; downloads about 60 MB)…"',
    `  { python3 -m venv "$OUH_PY_DIR" && "$OUH_PY_DIR/bin/pip" install -q --disable-pip-version-check ${PY_PACKAGES.join(' ')} && touch "$OUH_PY_DIR/.ouh-ready"; } || echo "Python packages could not be installed; running with plain python3."`,
    'fi',
    'PY="$OUH_PY_DIR/bin/python"; [ -x "$PY" ] || PY=python3',
    'PYTHONPATH="$OUH_PY_LIB${PYTHONPATH:+:$PYTHONPATH}" MPLBACKEND=Agg PYTHONIOENCODING=utf-8 "$PY" "$OUH_PY_SCRIPT"'
  ].join('\n');
  const h = runCommand({ command: setup, cwd, timeoutSeconds, onOutput, env: { ...env, OUH_PY_DIR: dir, OUH_PY_LIB: lib, OUH_PY_SCRIPT: script } });
  const cleanup = () => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} };
  h.promise.then(cleanup, cleanup);
  return h;
}

/** PATH entries commands should see first: fnm's default Node (if installed), then the app's own PATH. */
function commandPath(env = process.env) {
  const fnmDefault = path.join(home(), '.local/share/fnm/aliases/default/bin');
  const parts = [fs.existsSync(fnmDefault) ? fnmDefault : null, ...(env.PATH || '').split(':')].filter(Boolean);
  return [...new Set(parts)].join(':');
}

/** Shortens a result for the model so a big file or log cannot flood the context. */
function forModel(result) {
  const text = JSON.stringify(result);
  if (text.length <= RESULT_CHARS) return text;
  if (typeof result.output === 'string') return JSON.stringify({ ...result, output: `…(first part cut)…\n${result.output.slice(-(RESULT_CHARS - 400))}` });
  if (typeof result.text === 'string') return JSON.stringify({ ...result, text: `${result.text.slice(0, RESULT_CHARS - 400)}\n…(cut; use start_line to read on)…` });
  if (Array.isArray(result.entries)) return JSON.stringify({ ...result, entries: result.entries.slice(0, 120), truncated: true });
  return text.slice(0, RESULT_CHARS);
}

module.exports = { PY_NEEDS_ROOT, PY_PACKAGES, pythonDir, runPython, NEEDS_ROOT, commandPath, TOOLS, NAMES, APPROVAL, ToolError, resolvePath, pretty, describe, runFileTool, runCommand, writeAtomic, osMessage, forModel, gioTrash, COMMAND_TIMEOUT_S };
