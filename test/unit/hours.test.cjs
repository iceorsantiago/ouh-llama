// "Day and night hours" theme (src/renderer/hours.js): light 07:00–19:00, dark 19:00–07:00, Ecuador time (UTC−5).
const test = require('node:test');
const assert = require('node:assert/strict');

/** @type {typeof import('../../src/renderer/hours.js')} */
let h;
test.before(async () => { h = await import('../../src/renderer/hours.js'); });

// Ecuador is UTC−5 all year: 07:00 ECT = 12:00 UTC, 19:00 ECT = 00:00 UTC.
const at = (iso) => Date.parse(iso);

test('light from 07:00 to 19:00 Ecuador time, dark otherwise', () => {
  const cases = [
    ['2026-11-22T11:59:00Z', 'dark'],  // 06:59
    ['2026-11-22T12:00:00Z', 'light'], // 07:00
    ['2026-11-22T17:00:00Z', 'light'], // 12:00
    ['2026-11-22T23:59:00Z', 'light'], // 18:59
    ['2026-11-23T00:00:00Z', 'dark'],  // 19:00
    ['2026-11-23T05:00:00Z', 'dark'],  // 00:00
    ['2026-06-21T12:30:00Z', 'light']  // no daylight saving in Ecuador
  ];
  for (const [iso, theme] of cases) assert.equal(h.hoursTheme(at(iso)).theme, theme, iso);
});

test('the next change is the next 07:00 or 19:00 Ecuador time', () => {
  assert.equal(h.hoursTheme(at('2026-11-22T17:00:00Z')).next, at('2026-11-23T00:00:00Z')); // noon → 19:00
  assert.equal(h.hoursTheme(at('2026-11-23T01:30:00Z')).next, at('2026-11-23T12:00:00Z')); // 20:30 → 07:00
  assert.equal(h.hoursTheme(at('2026-11-23T00:00:00Z')).next, at('2026-11-23T12:00:00Z')); // exactly 19:00 → 07:00
  assert.equal(h.hoursTheme(at('2026-11-22T12:00:00Z')).next, at('2026-11-23T00:00:00Z')); // exactly 07:00 → 19:00
});

test('the result does not depend on the computer\'s time zone', () => {
  // minutesIn always reads the schedule's zone
  assert.equal(h.minutesIn('America/Guayaquil', at('2026-11-22T17:00:00Z')), 12 * 60);
  assert.equal(h.minutesIn('Asia/Tokyo', at('2026-11-22T17:00:00Z')), 2 * 60);
});
