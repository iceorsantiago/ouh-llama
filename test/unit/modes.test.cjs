// The four presets must match the prototype exactly: label, tag and think flag.
const test = require('node:test');
const assert = require('node:assert/strict');
const { MODES, DEFAULT_MODE, modeById, chipsFor, describeModes } = require('../../src/main/modes.cjs');

test('exactly four presets with the prototype\'s tags and think flags', () => {
  assert.deepEqual(MODES.map((m) => [m.label, m.model, m.think]), [
    ['Instant', 'qwen3.5:2b', false],
    ['Everyday', 'qwen3.5:4b', false],
    ['Everyday · Think', 'qwen3.5:4b', true],
    ['High Effort', 'qwen3.5:9b', true]
  ]);
  assert.equal(new Set(MODES.map((m) => m.id)).size, 4);
  assert.ok(MODES.every((m) => m.use.length > 0 && m.use.length <= 60));
});

test('Everyday is the default and presets cannot be changed at runtime', () => {
  assert.equal(DEFAULT_MODE, 'everyday');
  assert.equal(modeById(DEFAULT_MODE).model, 'qwen3.5:4b');
  assert.equal(modeById('nope'), undefined);
  assert.throws(() => { 'use strict'; MODES[0].model = 'evil:1b'; }, TypeError);
  assert.throws(() => { 'use strict'; MODES.push({}); }, TypeError);
});

test('capability chips: text, images, thinking, agent (tools); embedding stays hidden', () => {
  assert.deepEqual(chipsFor(['completion', 'vision', 'tools', 'thinking']), ['text', 'images', 'thinking', 'agent']);
  assert.deepEqual(chipsFor(['completion', 'tools']), ['text', 'agent']);
  assert.deepEqual(chipsFor(['embedding']), []);
  assert.deepEqual(chipsFor([]), []);
});

test('describeModes reports install state, chips and whether thinking is supported', () => {
  const caps = { 'qwen3.5:4b': ['completion', 'vision', 'tools', 'thinking'], 'qwen3.5:9b': ['completion'] };
  const out = describeModes(['qwen3.5:4b', 'qwen3.5:9b'], caps);
  const by = Object.fromEntries(out.map((m) => [m.id, m]));
  assert.equal(by.instant.installed, false);
  assert.deepEqual(by.instant.chips, []);
  assert.equal(by.instant.thinkSupported, null);
  assert.deepEqual(by.everyday.chips, ['text', 'images', 'thinking', 'agent']);
  assert.equal(by.everyday.tools, true);
  assert.equal(by['high-effort'].tools, false);
  assert.equal(by.instant.tools, null);
  assert.equal(by['everyday-think'].thinkSupported, true);
  assert.equal(by['high-effort'].thinkSupported, false, 'flagged: preset wants thinking, model lacks it');
  assert.equal(by['high-effort'].model, 'qwen3.5:9b');
});
