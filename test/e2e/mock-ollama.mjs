// Streaming mock Ollama for the e2e suites (moved out of shell.mjs on Day 7). Writes NDJSON with delays so the
// renderer sees real streaming. Prompt keywords pick the behaviour:
//   'fail'      first attempt: one delta, then an {error} line; later attempts: "Recovered on retry."
//   'overthink' thinking only, then done_reason "length" (a reply cut off at the context limit)
//   'slow'      a long reply at 80 ms per word (for Stop and mid-stream switching)
//   'markdown'  MALICIOUS_MD: rich Markdown plus every injection the renderer must keep inert
//   'warmup'    1.5 s before the first token (a model loading: the mascot is "eating")
//   'sample'    SAMPLE_MD: an ordinary Markdown answer with a list, a table and a code block (screenshots)
//   'long'      LONG_REPLY: many paragraphs at 15 ms per word (for scrolling during a stream)
//   otherwise   "Hola 😀, this reply streams in small pieces."
// A request with think:true streams thinking first.
import http from 'node:http';
import { sleep } from './harness.mjs';

const line = (o) => JSON.stringify(o) + '\n';
const words = (text) => text.match(/\S+\s*/g);
export const SLOW_REPLY = 'This is a long answer that keeps going for a while so it can be stopped half way through. '.repeat(6);
export const DEFAULT_REPLY = 'Hola 😀, this reply streams in small pieces.';
export const SAMPLE_MD = [
  'Here is a small **Python** function that counts words, and how to use it:', '',
  '```python', 'from collections import Counter', '', 'def top_words(text, n=3):', '    words = text.lower().split()', '    return Counter(words).most_common(n)', '```', '',
  '1. Split the text into words.', '2. Count them with `Counter`.', '3. Return the `n` most common.', '',
  '| Input | Output |', '| --- | --- |', '| `"a b a"` | `[("a", 2), ("b", 1)]` |', '',
  'See the [collections docs](https://docs.python.org/3/library/collections.html) for more.'
].join('\n');
export const LONG_REPLY = Array.from({ length: 40 }, (_, i) => `Paragraph ${i + 1} of a long answer, written slowly so the reader can scroll away while it grows.`).join('\n\n');
// Every line is something model text must not be able to do. Rendered, none of it may run, load or navigate.
export const MALICIOUS_MD = [
  '# Heading', '', 'Some **bold**, _italic_ and `inline code`.', '',
  '```js', 'console.log("</code></pre><script>window.__pwned = 1</script>");', '```', '',
  '- [safe link](https://example.com/docs?q=1)', '- [js link](javascript:window.__pwned=2)', '- [JS upper](JaVaScRiPt:window.__pwned=3)',
  '- [entity js](&#106;avascript:window.__pwned=4)', '- [data link](data:text/html,<script>window.__pwned=5</script>)',
  '- [file link](file:///etc/passwd)', '- [mail](mailto:someone@example.com)', '- <javascript:window.__pwned=6>', '- [ref link][r1]', '',
  '[r1]: javascript:window.__pwned=7', '',
  '![remote image](https://example.com/tracker.png)', '',
  '<script>window.__pwned = 8</script>', '<img src="x" onerror="window.__pwned = 9">', '<iframe src="https://example.com"></iframe>',
  '<a href="https://example.com" onclick="window.__pwned = 10">raw anchor</a>', '<style>body { display: none }</style>',
  '<svg onload="window.__pwned = 11"><circle r="5"/></svg>', '<details open ontoggle="window.__pwned = 12"><summary>x</summary></details>',
  '<form action="https://example.com"><button>go</button></form>', '<math><mi xlink:href="javascript:window.__pwned=13">m</mi></math>',
  '<object data="x"></object><embed src="x"><base href="https://example.com/"><meta http-equiv="refresh" content="0;url=https://example.com">', '',
  '| a | b |', '| - | - |', '| <b onmouseover="window.__pwned=14">cell</b> | [t](javascript:window.__pwned=15) |', '',
  '- [ ] task', '- [x] done task', '', 'Visit www.example.org for more.'
].join('\n');

// A request whose last message carries images gets IMAGE_REPLY. opts.caps overrides /api/show per model.
export const IMAGE_REPLY = 'I see a red circle on a white background.';
/** @param {{installed?: string[], port?: number, caps?: Record<string, string[]>, pulls?: (body: object, res: http.ServerResponse) => Promise<void> | void}} [opts] */
export async function startMockOllama(opts = {}) {
  // `gone`: tags still listed by /api/tags whose /api/chat answers 404 (deleted between the app's check and the send).
  // psPartial: /api/ps reports the model only 60 % in GPU memory (partly on the CPU).
  const mock = { psPartial: false, gone: [], chats: [], closedEarly: 0, failures: 0, installed: opts.installed || ['qwen3.5:2b', 'qwen3.5:4b', 'qwen3.5:9b'], requests: [] };
  // Agent mode: the user's request (the last user message) picks a scripted list of tool calls, one per round; after
  // the last tool result the mock answers with a summary that quotes the results it got back.
  const AGENT_SCRIPTS = {
    'agent-venv': [{ name: 'run_command', arguments: { command: 'python3 -m venv .venv && .venv/bin/python -c "import sys; print(sys.prefix)"' } }],
    'agent-write': [{ name: 'write_file', arguments: { path: 'notes/hello.txt', content: 'Hola desde Ouh Llama\n' } }],
    'agent-read': [{ name: 'list_directory', arguments: { path: '.' } }, { name: 'read_file', arguments: { path: 'existing.txt' } }],
    'agent-edit': [{ name: 'edit_file', arguments: { path: 'existing.txt', old_text: 'line two', new_text: 'line 2' } }],
    'agent-trash': [{ name: 'move_to_trash', arguments: { path: 'old.txt' } }],
    'agent-sleep': [{ name: 'run_command', arguments: { command: 'echo started; sleep 30; echo never' } }],
    'agent-twice': [{ name: 'run_command', arguments: { command: 'echo one' } }, { name: 'run_command', arguments: { command: 'echo two' } }],
    'agent-deny': [{ name: 'run_command', arguments: { command: 'rm -rf ~/important' } }],
    'agent-sudo': [{ name: 'run_command', arguments: { command: 'sudo apt install htop' } }],
    'agent-autowrite': [{ name: 'write_file', arguments: { path: 'auto/made-by-agent.txt', content: 'no card needed\n' } }]
  };
  async function agentReply(res, body) {
    const ask = [...body.messages].reverse().find((m) => m.role === 'user')?.content || '';
    const key = Object.keys(AGENT_SCRIPTS).find((k) => ask.includes(k));
    const lastUser = body.messages.map((m) => m.role).lastIndexOf('user');
    const results = body.messages.slice(lastUser + 1).filter((m) => m.role === 'tool');
    const script = key ? AGENT_SCRIPTS[key] : [];
    const write = (o) => res.write(line(o));
    if (results.length < script.length) {
      write({ message: { role: 'assistant', content: results.length ? '' : 'Let me do that. ' }, done: false });
      await sleep(40);
      write({ message: { role: 'assistant', content: '', tool_calls: [{ function: script[results.length] }] }, done: false });
      res.end(line({ message: { content: '' }, done: true, done_reason: 'stop', eval_count: 5, eval_duration: 100_000_000 }));
      return;
    }
    const summary = results.map((r) => r.content).join(' | ').slice(0, 300);
    for (const w of words(`Done. Results: ${summary || 'none'}`)) { write({ message: { content: w }, done: false }); await sleep(10); }
    res.end(line({ message: { content: '' }, done: true, done_reason: 'stop', eval_count: 12, eval_duration: 400_000_000, total_duration: 900_000_000 }));
  }
  async function streamChat(res, body) {
    mock.chats.push(body);
    if (!mock.installed.includes(body.model) || mock.gone.includes(body.model)) { res.writeHead(404, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: `model '${body.model}' not found` })); return; }
    const prompt = body.messages.at(-1).content;
    res.writeHead(200, { 'content-type': 'application/x-ndjson' });
    if (Array.isArray(body.tools)) { await agentReply(res, body); return; }
    let gone = false;
    res.on('close', () => { if (!res.writableEnded) { gone = true; mock.closedEarly++; } });
    const write = async (o, gap = 60) => { if (gone) return false; res.write(line(o)); await sleep(gap); return !gone; };
    if (prompt.includes('warmup')) await sleep(1500);
    if (prompt.includes('fail') && mock.failures++ === 0) { await write({ message: { content: 'Partial ' }, done: false }); res.end(line({ error: 'model runner has unexpectedly stopped' })); return; }
    if (prompt.includes('overthink')) {
      for (const t of words('Hmm, let me consider every possibility in great detail.')) if (!(await write({ message: { content: '', thinking: t }, done: false }, 30))) return;
      res.end(line({ message: { content: '' }, done: true, done_reason: 'length', eval_count: 4068, eval_duration: 90_000_000_000 }));
      return;
    }
    if (body.think) for (const t of words('Let me work this out carefully.')) if (!(await write({ message: { content: '', thinking: t }, done: false }, 120))) return;
    const reply = body.messages.at(-1).images?.length ? IMAGE_REPLY : prompt.includes('fail') ? 'Recovered on retry.' : prompt.includes('slow') ? SLOW_REPLY : prompt.includes('sample') ? SAMPLE_MD : prompt.includes('markdown') ? MALICIOUS_MD : prompt.includes('long') ? LONG_REPLY : DEFAULT_REPLY;
    const gap = prompt.includes('slow') ? 80 : prompt.includes('long') ? 15 : prompt.includes('markdown') || prompt.includes('sample') ? 5 : 60;
    // Split on spaces but keep newlines inside the pieces, so Markdown structure arrives as Ollama would send it.
    const pieces = prompt.includes('markdown') || prompt.includes('sample') || prompt.includes('long') ? reply.match(/[^ ]+ */g) : words(reply);
    for (const w of pieces) if (!(await write({ message: { content: w }, done: false }, gap))) return;
    res.end(line({ message: { content: '' }, done: true, done_reason: 'stop', eval_count: 12, eval_duration: 400_000_000, total_duration: 900_000_000 }));
  }
  const server = http.createServer(async (req, res) => {
    let raw = ''; for await (const c of req) raw += c;
    const body = raw ? JSON.parse(raw) : null;
    mock.requests.push({ method: req.method, url: req.url, body });
    const json = (o, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (req.url === '/api/version') return json({ version: '0.40.16-mock' });
    if (req.url === '/api/tags') return json({ models: mock.installed.map((name) => ({ name })) });
    if (req.url === '/api/show') return json({ capabilities: opts.caps?.[body?.model] || ['completion', 'vision', 'tools', 'thinking'] });
    if (req.url === '/api/chat') return streamChat(res, body);
    if (req.url === '/api/ps') return json({ models: mock.psPartial && mock.chats.length ? [{ name: mock.chats.at(-1).model, size: 100, size_vram: 60 }] : mock.chats.length ? [{ name: mock.chats.at(-1).model, size: 100, size_vram: 100 }] : [] });
    if (req.url === '/api/pull' && opts.pulls) return opts.pulls(body, res);
    json({ error: 'not found' }, 404);
  });
  await new Promise((r, j) => { server.once('error', j); server.listen(opts.port || 0, '127.0.0.1', r); });
  mock.port = server.address().port;
  mock.url = `http://127.0.0.1:${mock.port}`;
  mock.close = () => new Promise((r) => { server.closeAllConnections(); server.close(() => r()); });
  return mock;
}
