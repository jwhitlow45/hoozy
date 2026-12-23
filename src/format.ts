/**
 * Times as people say them: "3 min ago", "today at 1:42 PM", "Dec 20 at
 * 9:05 AM". They come lowercase, to sit inside a sentence such as "Signed in
 * today at 1:42 PM". A line that starts with one capitalizes it.
 *
 * The zone is the process's own, which the compose file sets with TZ.
 */

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

const clock = new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit" });
/** With no break before AM or PM. */
const clockTime = (date: Date) => clock.format(date).replace(/\s/, "\u00a0");
const monthDay = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" });
const monthDayYear = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric" });
const full = new Intl.DateTimeFormat("en-US", { dateStyle: "full", timeStyle: "long" });
const dayKey = new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit" });

function sameDay(a: Date, b: Date): boolean {
  return dayKey.format(a) === dayKey.format(b);
}

/** A past time, relative when recent. */
export function ago(date: Date, now: Date): string {
  const elapsed = now.getTime() - date.getTime();
  if (elapsed < 0) return at(date, now);
  if (elapsed < MINUTE) return "just now";
  if (elapsed < HOUR) return `${Math.floor(elapsed / MINUTE)} min ago`;
  return at(date, now);
}

/** A time stated plainly, with the date only when it is not today. */
export function at(date: Date, now: Date): string {
  if (sameDay(date, now)) return `today at ${clockTime(date)}`;
  const yesterday = new Date(now.getTime() - 24 * HOUR);
  if (sameDay(date, yesterday)) return `yesterday at ${clockTime(date)}`;
  const tomorrow = new Date(now.getTime() + 24 * HOUR);
  if (sameDay(date, tomorrow)) return `tomorrow at ${clockTime(date)}`;
  if (dayKey.format(date).slice(0, 4) === dayKey.format(now).slice(0, 4)) return `${monthDay.format(date)} at ${clockTime(date)}`;
  return monthDayYear.format(date);
}

/** The day a time falls on, as a date field sends it: 2026-12-31. */
export function dayOf(date: Date): string {
  return dayKey.format(date);
}

/** A day with no time to it, given as a date field sends it. */
export function day(value: string, now: Date): string {
  if (value === dayOf(now)) return "today";
  // Noon is on the same day whatever the clocks do.
  const date = new Date(`${value}T12:00:00`);
  return value.slice(0, 4) === dayOf(now).slice(0, 4) ? monthDay.format(date) : monthDayYear.format(date);
}

/** A time that must still read right much later, as in the log. */
export function stamp(date: Date): string {
  return `${monthDayYear.format(date)} at ${clockTime(date)}`;
}

/** The whole date and time, for a hover title. */
export function fullTime(date: Date): string {
  return full.format(date);
}

export function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

export function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}
