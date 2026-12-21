// "Day and night hours" theme: light from 07:00 to 19:00 on Ecuador time (America/Guayaquil, UTC−5 all year,
// no daylight saving), dark from 19:00 to 07:00. Worked out from the clock alone, whatever the computer's time zone.

export const HOURS = Object.freeze({ timeZone: 'America/Guayaquil', lightFrom: 7 * 60, darkFrom: 19 * 60 });

/** Minutes since midnight (with seconds as a fraction) at `now` in the schedule's time zone. */
export function minutesIn(timeZone, now) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone, hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date(now)).map((p) => [p.type, p.value]));
  return Number(parts.hour) * 60 + Number(parts.minute) + Number(parts.second) / 60;
}

/**
 * @param {number} [now] epoch ms
 * @returns {{ theme: 'light' | 'dark', next: number }} next: when the theme changes (epoch ms)
 */
export function hoursTheme(now = Date.now(), s = HOURS) {
  const m = minutesIn(s.timeZone, now);
  const light = m >= s.lightFrom && m < s.darkFrom;
  const target = light ? s.darkFrom : s.lightFrom;
  const ahead = (target - m + 1440) % 1440 || 1440;
  return { theme: light ? 'light' : 'dark', next: now + Math.round(ahead * 60000) };
}

/** "7:00" style label in the person's locale, for a minutes-since-midnight value. */
export const hourLabel = (minutes) => new Date(Date.UTC(2000, 0, 1, Math.floor(minutes / 60), minutes % 60)).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', timeZone: 'UTC' });
