// Chat list helpers (src/renderer/library.js): deterministic titles and the store round trip.
const test = require('node:test');
const assert = require('node:assert/strict');

let lib, turn;
test.before(async () => { lib = await import('../../src/renderer/library.js'); turn = await import('../../src/renderer/turn.js'); });

test('titleFrom: first non-empty line, whitespace collapsed, deterministic', () => {
  assert.equal(lib.titleFrom('What is a lighthouse for?'), 'What is a lighthouse for?');
  assert.equal(lib.titleFrom('\n\n   Hello    there  \nsecond line'), 'Hello there');
  assert.equal(lib.titleFrom(''), 'New chat');
  assert.equal(lib.titleFrom('   \n\t'), 'New chat');
  const long = 'Explain in detail how the Fresnel lens changed lighthouse design during the nineteenth century';
  assert.equal(lib.titleFrom(long), 'Explain in detail how the Fresnel lens changed lighthouse…');
  assert.equal(lib.titleFrom(long), lib.titleFrom(long), 'same input, same title');
  assert.ok([...lib.titleFrom(long)].length <= 60);
  const noSpaces = 'x'.repeat(100);
  assert.equal(lib.titleFrom(noSpaces), `${'x'.repeat(59)}…`);
  const emoji = '😀'.repeat(70);
  assert.equal([...lib.titleFrom(emoji)].length, 60, 'cut by code point, never mid-emoji');
  assert.ok(!lib.titleFrom(emoji).includes('�'));
  assert.equal(lib.titleFrom('Fix this, please: the build fails when the cache directory is missing on a fresh machine'), 'Fix this, please: the build fails when the cache directory…');
});

test('cleanTitle: one line, trimmed, capped; empty stays empty', () => {
  assert.equal(lib.cleanTitle('  Dinner\n ideas  '), 'Dinner ideas');
  assert.equal(lib.cleanTitle('   '), '');
  assert.equal([...lib.cleanTitle('a'.repeat(300))].length, 120);
});

test('toRecord/fromRecord round trip keeps messages, statuses, partial text, thinking, timings, draft, mode and title', () => {
  let n = 0;
  const conv = new turn.Conversation({ id: 'c1', newId: (k) => `${k}-${++n}` });
  conv.title = 'Lighthouses'; conv.modeId = 'everyday-think'; conv.createdAt = '2026-11-19T10:00:00.000Z';
  const ev = (requestId) => ({ requestId, conversationId: 'c1' });
  conv.begin({ text: 'q1', requestId: 'r1', modeId: 'everyday-think', model: 'qwen3.5:4b' });
  conv.apply({ ...ev('r1'), type: 'thinking', text: 'hmm' });
  conv.apply({ ...ev('r1'), type: 'content', text: 'Answer' });
  conv.apply({ ...ev('r1'), type: 'done', metrics: { tokensPerSecond: 30, outputTokens: 12, doneReason: 'stop' } });
  conv.begin({ text: 'q2', requestId: 'r2', modeId: 'everyday', model: 'qwen3.5:4b' });
  conv.apply({ ...ev('r2'), type: 'content', text: 'Partial ' });
  conv.apply({ ...ev('r2'), type: 'error', code: 'ollama-error', message: 'Ollama reported an error during the reply.', detail: 'boom' });
  conv.begin({ text: 'q3 in flight', requestId: 'r3', modeId: 'everyday', model: 'qwen3.5:4b' });
  conv.draft = 'next question';
  const rec = lib.toRecord(conv);
  assert.deepEqual(rec.messages.map((m) => `${m.role}:${m.status || ''}:${m.content}`), ['user::q1', 'assistant:done:Answer', 'user::q2', 'assistant:error:Partial ', 'user::q3 in flight'], 'the reply in flight is left out, the user turn is kept');
  assert.equal(rec.messages[1].thinking, 'hmm');
  assert.equal(rec.messages[1].timings.tokensPerSecond, 30);
  assert.equal(rec.messages[1].doneReason, 'stop');
  assert.deepEqual(rec.messages[3].error, { code: 'ollama-error', message: 'Ollama reported an error during the reply.', detail: 'boom' });
  assert.deepEqual([rec.title, rec.modeId, rec.draft], ['Lighthouses', 'everyday-think', 'next question']);
  // Through JSON, as the store does.
  const back = lib.fromRecord(JSON.parse(JSON.stringify(rec)));
  assert.deepEqual(lib.toRecord(back), rec);
  assert.equal(back.busy, false);
  assert.equal(back.canRetry, true, 'the last user turn (whose reply never arrived) can be retried after a restart');
  const r = back.retry({ requestId: 'r4', modeId: 'everyday', model: 'qwen3.5:4b' });
  assert.equal(r.messages.at(-1).content, 'q3 in flight');
  assert.equal(r.messages.filter((m) => m.role === 'user').length, 3);
});

test('isBlank: no messages and no draft', () => {
  const c = new turn.Conversation({ id: 'x' });
  assert.equal(lib.isBlank(c), true);
  c.draft = '  ';
  assert.equal(lib.isBlank(c), true);
  c.draft = 'hi';
  assert.equal(lib.isBlank(c), false);
});
