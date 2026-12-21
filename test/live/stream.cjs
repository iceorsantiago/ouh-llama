// Live check against the real Ollama (read-only use of the running service; downloads nothing).
// Run: HOME=$(mktemp -d) node test/live/stream.cjs
const root = require('node:path').join(__dirname, '..', '..');
const { createOllama, resolveEndpoint } = require(root + '/src/main/ollama.cjs');
const { createChatStream } = require(root + '/src/main/chat-stream.cjs');
(async () => {
  const ollama = createOllama(), chat = createChatStream({ ollama }), ep = resolveEndpoint({});
  const run = async (label, args, cancelAfter) => {
    const counts = {}; let first = null; const t0 = Date.now();
    const r = await chat.stream({ endpoint: ep, conversationId: 'live', ...args, onEvent: (e) => {
      counts[e.type] = (counts[e.type] || 0) + 1; if (e.type === 'content' && first === null) first = Date.now() - t0;
      if (cancelAfter && e.type === 'content' && counts.content === cancelAfter) console.log(label, 'cancel() during body ->', ollama.cancel(args.requestId));
    } });
    console.log(label, JSON.stringify({ status: r.status, events: counts, firstTokenMs: first, contentChars: r.content.length, thinkingChars: r.thinking.length, sample: r.content.slice(0, 60), metrics: r.metrics, error: r.error }));
  };
  await run('gemma3:1b', { requestId: 'live-1', model: 'gemma3:1b', messages: [{ role: 'user', content: 'Reply with exactly: Hola 😀 ñandú' }] });
  await run('qwen3.5:2b think', { requestId: 'live-2', model: 'qwen3.5:2b', think: true, messages: [{ role: 'user', content: 'What is 17*3? Answer with the number only.' }] });
  await run('qwen3.5:2b cancel', { requestId: 'live-3', model: 'qwen3.5:2b', think: false, messages: [{ role: 'user', content: 'Write a 300-word story about a lighthouse.' }] }, 5);
  await run('missing model', { requestId: 'live-4', model: 'nope:1b', messages: [{ role: 'user', content: 'hi' }] });
  console.log('cancel after end ->', ollama.cancel('live-3'));
  ollama.close();
})();
