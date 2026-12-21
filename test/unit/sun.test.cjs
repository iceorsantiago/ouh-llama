// Sunrise/sunset theme (src/renderer/sun.js). Reference times are published almanac values (UTC), checked to 5 min.
const test = require('node:test');
const assert = require('node:assert/strict');

/** @type {typeof import('../../src/renderer/sun.js')} */
let sun;
test.before(async () => { sun = await import('../../src/renderer/sun.js'); });

const MIN = 60000;
const near = (actual, expectedIso, label) => {
  const diff = Math.abs(actual - Date.parse(expectedIso)) / MIN;
  assert.ok(diff <= 5, `${label}: ${new Date(actual).toISOString()} vs ${expectedIso} (${diff.toFixed(1)} min off)`);
};

test('London on the June solstice: sunrise 03:43, sunset 20:21 UTC', () => {
  const r = sun.sunTheme({ lat: 51.5074, lon: -0.1278 }, Date.parse('2026-06-21T12:00:00Z'));
  near(r.today.sunrise, '2026-06-21T03:43:00Z', 'sunrise');
  near(r.today.sunset, '2026-06-21T20:21:00Z', 'sunset');
  assert.equal(r.theme, 'light');
  near(r.next, '2026-06-21T20:21:00Z', 'next change is sunset');
});

test('Sydney in December, across the date line from UTC: sunrise 18:41 UTC (the day before), sunset 09:05 UTC', () => {
  const r = sun.sunTheme({ lat: -33.8688, lon: 151.2093 }, Date.parse('2026-12-21T02:00:00Z'));
  near(r.today.sunrise, '2026-12-20T18:41:00Z', 'sunrise');
  near(r.today.sunset, '2026-12-21T09:05:00Z', 'sunset');
  assert.equal(r.theme, 'light');
});

test('New York at the March equinox: sunrise 11:00, sunset 23:12 UTC; dark before dawn', () => {
  const before = sun.sunTheme({ lat: 40.7128, lon: -74.006 }, Date.parse('2026-03-20T09:00:00Z'));
  assert.equal(before.theme, 'dark');
  near(before.next, '2026-03-20T11:00:00Z', 'next change is sunrise');
  near(before.today.sunset, '2026-03-20T23:12:00Z', 'sunset');
});

test('near the equator the day is about 12 hours all year', () => {
  for (const iso of ['2026-01-15T17:00:00Z', '2026-06-15T17:00:00Z', '2026-11-22T17:00:00Z']) {
    const r = sun.sunTheme({ lat: -0.22, lon: -78.51 }, Date.parse(iso));
    const hours = (r.today.sunset - r.today.sunrise) / 3600000;
    assert.ok(hours > 11.9 && hours < 12.3, `${iso}: ${hours.toFixed(2)} h`);
  }
});

test('after sunset it is dark until the next sunrise', () => {
  const r = sun.sunTheme({ lat: 51.5074, lon: -0.1278 }, Date.parse('2026-06-21T22:00:00Z'));
  assert.equal(r.theme, 'dark');
  near(r.next, '2026-06-22T03:43:00Z', 'next sunrise');
});

test('polar night and midnight sun (Tromsø) have no events and a fixed theme', () => {
  const winter = sun.sunTheme({ lat: 69.6492, lon: 18.9553 }, Date.parse('2026-12-21T11:00:00Z'));
  assert.equal(winter.polar, 'night');
  assert.equal(winter.theme, 'dark');
  assert.equal(winter.today.sunrise, null);
  const summer = sun.sunTheme({ lat: 69.6492, lon: 18.9553 }, Date.parse('2026-06-21T23:30:00Z'));
  assert.equal(summer.polar, 'day');
  assert.equal(summer.theme, 'light');
  assert.equal(sun.waitFor(null), sun.MAX_WAIT_MS);
});

test('opposite sides of the world have opposite themes at the same instant', () => {
  const now = Date.parse('2026-11-22T17:00:00Z');
  assert.notEqual(sun.sunTheme({ lat: 0, lon: -78 }, now).theme, sun.sunTheme({ lat: 0, lon: 102 }, now).theme);
});

test('the theme timer waits until just after the change, at most 6 hours, at least 1 second', () => {
  const now = 1_000_000;
  assert.equal(sun.waitFor(now + 60000, now), 61000);
  assert.equal(sun.waitFor(now + 48 * 3600000, now), sun.MAX_WAIT_MS);
  assert.equal(sun.waitFor(now - 5000, now), 1000);
});

test('invalid locations are refused', () => {
  for (const loc of [null, {}, { lat: 91, lon: 0 }, { lat: 0, lon: -181 }, { lat: NaN, lon: 0 }, { lat: '1', lon: '2' }]) {
    assert.equal(sun.validLocation(loc), false, JSON.stringify(loc));
  }
  assert.throws(() => sun.sunTheme({ lat: 100, lon: 0 }), TypeError);
});

test('coordinates are read the way people paste them', () => {
  assert.deepEqual(sun.parseCoords('-0.22, -78.5'), { lat: -0.22, lon: -78.5 });
  assert.deepEqual(sun.parseCoords('-0.22,-78.5'), { lat: -0.22, lon: -78.5 });
  assert.deepEqual(sun.parseCoords('0.22 S 78.5 W'), { lat: -0.22, lon: -78.5 });
  assert.deepEqual(sun.parseCoords('51.5°N, 0.13°W'), { lat: 51.5, lon: -0.13 });
  assert.deepEqual(sun.parseCoords('−33.87; 151.21'), { lat: -33.87, lon: 151.21 });
  for (const bad of ['', 'Quito', '95, 10', '10', '1, 2, 3']) assert.equal(sun.parseCoords(bad), null, bad);
  assert.equal(sun.parseDegree('−78,5', 180), -78.5);
  assert.equal(sun.parseDegree('91', 90), null);
  assert.equal(sun.parseDegree('12abc', 90), null);
});
