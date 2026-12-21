// Export formats (src/main/exporter.cjs) and local search (store.search).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { tempDir } = require('./helpers.cjs');
const { resolvePaths } = require('../../src/main/paths.cjs');
const { createStore } = require('../../src/main/store.cjs');
const { fileName, toMarkdown, toJson } = require('../../src/main/exporter.cjs');

const rec = {
  id: 'c1', title: 'Lighthouses', createdAt: '2026-11-19T10:00:00.000Z', modeId: 'everyday', draft: '',
  messages: [
    { id: 'u1', role: 'user', content: 'What is a lighthouse for?' },
    { id: 'a1', role: 'assistant', content: 'Guiding ships 😀.', thinking: 'They warn of rocks.', model: 'qwen3.5:4b', modeId: 'everyday-think', status: 'done', error: null },
    { id: 'u2', role: 'user', content: 'More?' },
    { id: 'a2', role: 'assistant', content: 'Partial', thinking: '', model: 'qwen3.5:2b', modeId: 'instant', status: 'stopped', error: null },
    { id: 'u3', role: 'user', content: 'Again' },
    { id: 'a3', role: 'assistant', content: '', thinking: '', model: 'qwen3.5:2b', modeId: 'instant', status: 'error', error: { code: 'unreachable', message: 'Ollama is not running on this computer.' } }
  ]
};
const at = new Date('2026-11-19T12:00:00Z');

test('Markdown export: title, date, speakers, collapsed thinking, stopped and failed replies noted', () => {
  assert.equal(toMarkdown(rec, { exportedAt: at }), [
    '# Lighthouses', '', '_Exported from Ouh Llama on 2026-11-19 · 6 messages_', '',
    '## You', '', 'What is a lighthouse for?', '',
    '## qwen3.5:4b · everyday-think', '', '<details><summary>Thinking</summary>', '', 'They warn of rocks.', '', '</details>', '', 'Guiding ships 😀.', '',
    '## You', '', 'More?', '', '## qwen3.5:2b · instant', '', 'Partial', '', '> Stopped before the end.', '',
    '## You', '', 'Again', '', '## qwen3.5:2b · instant', '', '> The reply failed: Ollama is not running on this computer.', ''
  ].join('\n'));
});

test('JSON export holds the whole record and reads back', () => {
  const back = JSON.parse(toJson(rec, { exportedAt: at }));
  assert.deepEqual(back, { format: 'local-chat-export', version: 1, exportedAt: '2026-11-19T12:00:00.000Z', conversation: rec });
});

test('file names are safe and never empty', () => {
  assert.equal(fileName('Lighthouses', 'md'), 'Lighthouses.md');
  assert.equal(fileName('../../etc/passwd', 'json'), 'etc passwd.json');
  assert.equal(fileName('a/b\\c:d*e?f"g<h>i|j', 'md'), 'a b c d e f g h i j.md');
  assert.equal(fileName('Ñandú · facts 😀', 'md'), 'Ñandú facts.md');
  assert.equal(fileName('', 'md'), 'Ouh Llama.md');
  assert.equal(fileName('...', 'md'), 'Ouh Llama.md');
  assert.equal(fileName('x'.repeat(200), 'md'), `${'x'.repeat(80)}.md`);
});

test('search: titles and text, case- and accent-insensitive, all words, recent first, with a snippet', (t) => {
  const store = createStore({ paths: resolvePaths({ env: {}, home: tempDir(t) }) });
  store.open();
  store.save({ id: 'a', title: 'Ñandú facts', messages: [{ id: 'u', role: 'user', content: 'Tell me about the ÑANDÚ, a big flightless bird from South America' }] });
  store.save({ id: 'b', title: 'Lighthouses', messages: [{ id: 'u', role: 'user', content: 'what is a lighthouse for?' }, { id: 'r', role: 'assistant', content: 'It guides ships past rocks at night.', status: 'done' }] });
  store.save({ id: 'c', title: 'Birds', messages: [{ id: 'u', role: 'user', content: 'Which birds cannot fly?' }] });
  assert.deepEqual(store.search('nandu').map((h) => h.id), ['a']);
  assert.deepEqual(store.search('SHIPS rocks').map((h) => h.id), ['b'], 'every word, from a reply');
  assert.deepEqual(store.search('bird').map((h) => h.id), ['c', 'a'], 'most recent first; title or text');
  assert.deepEqual(store.search('ships zebra'), []);
  assert.deepEqual(store.search('   '), []);
  assert.equal(store.search('night')[0].snippet, 'It guides ships past rocks at night.');
  assert.equal(store.search('america')[0].snippet, '…flightless bird from South America');
});

test('search: a damaged chat is still found by its title, and is not changed', (t) => {
  const paths = resolvePaths({ env: {}, home: tempDir(t) });
  const store = createStore({ paths });
  store.open();
  store.save({ id: 'a', title: 'Recipes', messages: [{ id: 'u', role: 'user', content: 'pasta' }] });
  const file = `${paths.conversations}/a.json`;
  fs.writeFileSync(file, 'broken'); fs.rmSync(`${file}.bak`, { force: true });
  const fresh = createStore({ paths });
  fresh.open();
  assert.deepEqual(fresh.search('recipes').map((h) => h.id), ['a']);
  assert.deepEqual(fresh.search('pasta'), []);
  assert.equal(fs.readFileSync(file, 'utf8'), 'broken');
});
