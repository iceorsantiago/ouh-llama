// Sunrise and sunset, worked out on this computer (no network, no location service). Used by the
// "Sunrise and sunset" theme: light while the sun is up, dark otherwise.
// Algorithm: the sunrise equation (as in NOAA's simplified solar calculator), good to about a minute away from the
// poles. Times are absolute instants, so the result does not depend on the computer's time zone.

const RAD = Math.PI / 180;
const DAY_MS = 86400000;
const J2000 = 2451545;
const toJd = (ms) => ms / DAY_MS + 2440587.5;
const fromJd = (jd) => (jd - 2440587.5) * DAY_MS;
const mod360 = (x) => ((x % 360) + 360) % 360;
/** Longest the theme timer waits before checking again (clock changes, suspend). */
export const MAX_WAIT_MS = 6 * 3600000;

/**
 * Sun events for one solar day.
 * @param {number} n days since J2000 (integer)
 * @param {number} lat degrees, north positive
 * @param {number} lon degrees, east positive
 * @returns {{ transit: number, rise: number | null, set: number | null, polar: 'day' | 'night' | null }} epoch ms
 */
function solarDay(n, lat, lon) {
  const jStar = n - lon / 360;
  const m = mod360(357.5291 + 0.98560028 * jStar);
  const c = 1.9148 * Math.sin(m * RAD) + 0.02 * Math.sin(2 * m * RAD) + 0.0003 * Math.sin(3 * m * RAD);
  const lambda = mod360(m + c + 180 + 102.9372);
  const transit = J2000 + jStar + 0.0053 * Math.sin(m * RAD) - 0.0069 * Math.sin(2 * lambda * RAD);
  const sinDec = Math.sin(lambda * RAD) * Math.sin(23.4397 * RAD);
  const cosDec = Math.cos(Math.asin(sinDec));
  const cosW = (Math.sin(-0.833 * RAD) - Math.sin(lat * RAD) * sinDec) / (Math.cos(lat * RAD) * cosDec);
  if (cosW > 1) return { transit: fromJd(transit), rise: null, set: null, polar: 'night' };
  if (cosW < -1) return { transit: fromJd(transit), rise: null, set: null, polar: 'day' };
  const w = Math.acos(cosW) / RAD / 360;
  return { transit: fromJd(transit), rise: fromJd(transit - w), set: fromJd(transit + w), polar: null };
}

/** True for a usable latitude/longitude pair. */
export function validLocation(loc) {
  return !!loc && Number.isFinite(loc.lat) && Number.isFinite(loc.lon) && Math.abs(loc.lat) <= 90 && Math.abs(loc.lon) <= 180;
}

/**
 * Which theme the sun says now, and when that changes.
 * @param {{lat: number, lon: number}} loc
 * @param {number} [now] epoch ms
 * @returns {{ theme: 'light' | 'dark', next: number | null, polar: 'day' | 'night' | null,
 *             today: { sunrise: number | null, sunset: number | null } }}
 */
export function sunTheme(loc, now = Date.now()) {
  if (!validLocation(loc)) throw new TypeError('invalid location');
  const { lat, lon } = loc;
  const n0 = Math.round(toJd(now) - J2000 + lon / 360);
  const days = [];
  for (let n = n0 - 2; n <= n0 + 2; n++) days.push(solarDay(n, lat, lon));
  const events = days.flatMap((d) => [d.rise != null && { at: d.rise, theme: 'light' }, d.set != null && { at: d.set, theme: 'dark' }])
    .filter(Boolean).sort((a, b) => a.at - b.at);
  const last = events.filter((e) => e.at <= now).at(-1);
  const next = events.find((e) => e.at > now) || null;
  // The solar day whose noon is nearest to now: "today" for the times shown in the dialog.
  const today = days.reduce((a, b) => (Math.abs(b.transit - now) < Math.abs(a.transit - now) ? b : a));
  let theme;
  if (today.polar) theme = today.polar === 'day' ? 'light' : 'dark';
  else theme = last ? last.theme : (next?.theme === 'light' ? 'dark' : 'light');
  return { theme, next: next ? next.at : null, polar: today.polar, today: { sunrise: today.rise, sunset: today.set } };
}

/** Milliseconds until the theme should be checked again. */
export function waitFor(next, now = Date.now()) {
  if (next == null) return MAX_WAIT_MS;
  return Math.min(MAX_WAIT_MS, Math.max(1000, next - now + 1000));
}

/**
 * Reads coordinates typed or pasted by a person: "-0.22, -78.5", "0.22 S 78.5 W", "51.5°N, 0.13°W".
 * @returns {{lat: number, lon: number} | null}
 */
export function parseCoords(text) {
  const parts = String(text).trim().match(/^([+\-−]?\d+(?:[.,]\d+)?)\s*°?\s*([NSns])?\s*[,;\s]\s*([+\-−]?\d+(?:[.,]\d+)?)\s*°?\s*([EWOewo])?$/);
  if (!parts) return null;
  const num = (s) => Number(s.replace('−', '-').replace(',', '.'));
  let lat = num(parts[1]), lon = num(parts[3]);
  if (parts[2] && /s/i.test(parts[2])) lat = -Math.abs(lat);
  if (parts[4] && /[wo]/i.test(parts[4])) lon = -Math.abs(lon);
  const loc = { lat, lon };
  return validLocation(loc) ? loc : null;
}

/** One coordinate typed into its own box ("-78.5", "78,5", "−0.22"). */
export function parseDegree(text, max) {
  const t = String(text).trim().replace('−', '-').replace(',', '.');
  if (!/^[+-]?\d+(\.\d+)?$/.test(t)) return null;
  const v = Number(t);
  return Math.abs(v) <= max ? v : null;
}
