// WCAG 2.x contrast of the design tokens in src/renderer/styles.css, both themes (Day 14, Gate 3). Text pairs need
// 4.5:1; borders of inputs, focus rings and state dots need 3:1. LC_CONTRAST_TABLE=1 prints the table.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const css = fs.readFileSync(path.join(__dirname, '../../src/renderer/styles.css'), 'utf8');
const block = (selector) => {
  const i = css.indexOf(selector);
  assert.ok(i >= 0, selector);
  const body = css.slice(css.indexOf('{', i) + 1, css.indexOf('}', i));
  return Object.fromEntries([...body.matchAll(/--([a-z0-9-]+):\s*(#[0-9a-f]{6})/gi)].map((m) => [m[1], m[2].toLowerCase()]));
};
const light = block(':root {');
const dark = block(':root[data-theme="dark"] {');
const darkMedia = block(':root:not([data-theme="light"]) {');

const lum = (hex) => {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };

// [foreground, background, minimum, where it is used]
const PAIRS = [
  ['ink', 'bg', 4.5, 'body text'], ['ink', 'sidebar', 4.5, 'chat list'], ['ink', 'bubble', 4.5, 'user bubble, hover'],
  ['ink', 'code-bg', 4.5, 'code blocks'], ['ink', 'accent-soft', 4.5, 'selected chat, selected mode'], ['ink', 'warn-soft', 4.5, 'notice text'],
  ['ink2', 'bg', 4.5, 'meta lines, hints'], ['ink2', 'sidebar', 4.5, 'sidebar footer'], ['ink2', 'bubble', 4.5, 'mode tag on hover'],
  ['ink2', 'code-bg', 4.5, 'code language label'], ['ink2', 'accent-soft', 4.5, 'mode use line when selected'],
  ['link', 'bg', 4.5, 'links in replies'], ['link', 'bubble', 4.5, 'links on hover surfaces'],
  ['warn', 'warn-soft', 4.5, 'errors, "not installed" chip'], ['warn', 'bg', 4.5, 'warning text'],
  ['on-accent', 'accent', 4.5, 'Send, primary buttons'], ['bg', 'warn', 4.5, 'Delete button'],
  ['accent', 'bg', 3, 'focus ring, Send button shape'], ['accent', 'sidebar', 3, 'focus ring in the sidebar'],
  ['accent', 'bubble', 3, 'focus ring on hover surfaces'], ['accent', 'accent-soft', 3, 'focus ring on the selected chat'],
  ['border-input', 'bg', 3, 'composer, mode button, fields'], ['border-input', 'sidebar', 3, 'search field'],
  ['ok', 'sidebar', 3, 'Ollama running dot'], ['warn', 'sidebar', 3, 'Ollama down dot']
];

const rows = [];
test('the dark tokens are the same under prefers-color-scheme and data-theme="dark"', () => {
  assert.deepEqual(darkMedia, dark);
});

for (const [name, theme] of [['light', light], ['dark', dark]]) {
  test(`${name} theme: every text pair ≥ 4.5:1 and every UI pair ≥ 3:1`, () => {
    for (const [fg, bg, min, use] of PAIRS) {
      assert.ok(theme[fg] && theme[bg], `${name}: --${fg} and --${bg} are defined`);
      const r = ratio(theme[fg], theme[bg]);
      rows.push(`| ${name} | --${fg} ${theme[fg]} on --${bg} ${theme[bg]} | ${r.toFixed(2)} | ${min} | ${use} | ${r >= min ? 'pass' : 'FAIL'} |`);
      assert.ok(r >= min, `${name}: --${fg} on --${bg} is ${r.toFixed(2)}:1, needs ${min}:1 (${use})`);
    }
  });
}

test.after(() => {
  if (process.env.LC_CONTRAST_TABLE) console.log(['| Theme | Pair | Ratio | Need | Used for | Result |', '| --- | --- | --- | --- | --- | --- |', ...rows].join('\n'));
});
