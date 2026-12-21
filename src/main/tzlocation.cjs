// A starting point for the sunrise/sunset theme: the coordinates of the principal city of the computer's time
// zone, read from the system tz database (zone1970.tab, ISO 6709). Nothing leaves the computer and nothing is
// saved until the person confirms the location in the dialog.
const fs = require('node:fs');

const TABLES = ['/usr/share/zoneinfo/zone1970.tab', '/usr/share/zoneinfo/zone.tab'];

/** "+5130-00008" or "-335231+1511257" (±DDMM[SS]±DDDMM[SS]) → {lat, lon}, or null. */
function parseIso6709(text) {
  const m = /^([+-])(\d{2})(\d{2})(\d{2})?([+-])(\d{3})(\d{2})(\d{2})?$/.exec(String(text));
  if (!m) return null;
  const deg = (sign, d, mm, ss) => (sign === '-' ? -1 : 1) * (Number(d) + Number(mm) / 60 + Number(ss || 0) / 3600);
  const lat = deg(m[1], m[2], m[3], m[4]), lon = deg(m[5], m[6], m[7], m[8]);
  if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
  return { lat: Math.round(lat * 1e4) / 1e4, lon: Math.round(lon * 1e4) / 1e4 };
}

/** Finds a zone (e.g. "America/Guayaquil") in a zone.tab-style table. */
function lookupZone(table, zone) {
  if (typeof zone !== 'string' || !/^[A-Za-z0-9_+\-/]{1,64}$/.test(zone)) return null;
  for (const line of String(table).split('\n')) {
    if (!line || line.startsWith('#')) continue;
    const [, coords, name] = line.split('\t');
    if (name !== zone) continue;
    const loc = parseIso6709(coords);
    if (!loc) return null;
    return { ...loc, label: zone.split('/').at(-1).replace(/_/g, ' ') };
  }
  return null;
}

/** @returns {{ok: true, zone: string, lat: number, lon: number, label: string} | {ok: false, code: string}} */
function timeZoneLocation({ zone = Intl.DateTimeFormat().resolvedOptions().timeZone, tables = TABLES, read = (f) => fs.readFileSync(f, 'utf8') } = {}) {
  for (const file of tables) {
    let text;
    try { text = read(file); } catch { continue; }
    const loc = lookupZone(text, zone);
    if (loc) return { ok: true, zone, ...loc };
  }
  return { ok: false, code: 'unknown-zone' };
}

module.exports = { parseIso6709, lookupZone, timeZoneLocation };
