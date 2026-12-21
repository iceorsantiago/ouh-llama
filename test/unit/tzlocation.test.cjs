// Starting location for the sunrise/sunset theme, from the system tz database.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { parseIso6709, lookupZone, timeZoneLocation } = require('../../src/main/tzlocation.cjs');

const TABLE = '# comment\nEC\t-0210-07950\tAmerica/Guayaquil\tEcuador (mainland)\nAU\t-3352+15113\tAustralia/Sydney\tNew South Wales\nGB,GG,IM,JE\t+513030-0000731\tEurope/London\n';

test('ISO 6709 coordinates in both precisions', () => {
  assert.deepEqual(parseIso6709('-0210-07950'), { lat: -2.1667, lon: -79.8333 });
  assert.deepEqual(parseIso6709('+513030-0000731'), { lat: 51.5083, lon: -0.1253 });
  for (const bad of ['', '0210-07950', '+9930+00000', '+0000+18100', '-0210-0795']) assert.equal(parseIso6709(bad), null, bad);
});

test('a zone is found with a readable city label', () => {
  assert.deepEqual(lookupZone(TABLE, 'America/Guayaquil'), { lat: -2.1667, lon: -79.8333, label: 'Guayaquil' });
  assert.equal(lookupZone(TABLE, 'Australia/Sydney').label, 'Sydney');
  assert.equal(lookupZone(TABLE, 'Mars/Olympus'), null);
  assert.equal(lookupZone(TABLE, '../../etc/passwd'), null);
});

test('missing tables and unknown zones give a code, never an exception', () => {
  assert.deepEqual(timeZoneLocation({ zone: 'Etc/UTC', tables: ['/nonexistent'] }), { ok: false, code: 'unknown-zone' });
  const r = timeZoneLocation({ zone: 'Europe/London', tables: ['/missing', 'x'], read: (f) => { if (f === 'x') return TABLE; throw new Error('ENOENT'); } });
  assert.equal(r.ok, true);
  assert.equal(r.label, 'London');
});

test('the real system table knows the common zones', { skip: !fs.existsSync('/usr/share/zoneinfo/zone1970.tab') }, () => {
  for (const zone of ['America/Guayaquil', 'Europe/Madrid', 'America/New_York', 'Asia/Tokyo']) assert.equal(timeZoneLocation({ zone }).ok, true, zone);
});
