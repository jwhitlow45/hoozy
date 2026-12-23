/**
 * Checks on everything a form sends. Each returns the cleaned value or a
 * message for the person filling in the form, written to sit under its field.
 */

import type { AppList } from "./apps.ts";
import { dayOf } from "./format.ts";
import { NAME } from "./names.ts";

export type Checked<T> = { ok: true; value: T } | { ok: false; error: string };

export const DISPLAY_NAME_MAX = 64;
export const EMAIL_MAX = 254;
export const PASSWORD_MIN = 12;
/** Long enough for any passphrase, short enough that hashing stays cheap. */
export const PASSWORD_MAX = 128;
const GROUPS_MAX = 50;

/** Control characters, including line breaks, have no place in a one-line field. Nor do the two that YAML can't hold. */
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\ufffe\uffff]/;

/** The one rule a name breaks, so the message says what to change. */
function nameProblem(value: string): string | undefined {
  if (NAME.test(value)) return undefined;
  if (value.length > 32) return "Keep it to 32 characters.";
  if (/[^a-z0-9._-]/.test(value)) return "Use only lowercase letters, digits, dots, dashes and underscores.";
  return "Start with a letter or digit.";
}

export function username(raw: string): Checked<string> {
  const value = raw.trim();
  if (!value) return { ok: false, error: "Enter a username." };
  const problem = nameProblem(value);
  return problem ? { ok: false, error: problem } : { ok: true, value };
}

export function displayName(raw: string): Checked<string> {
  const value = raw.trim().replace(/\s+/g, " ");
  if (!value) return { ok: false, error: "Enter a name." };
  if (CONTROL.test(value)) return { ok: false, error: "Use letters, digits, spaces and punctuation only." };
  if ([...value].length > DISPLAY_NAME_MAX) return { ok: false, error: `Keep it to ${DISPLAY_NAME_MAX} characters.` };
  return { ok: true, value };
}

/** Empty means no email. Anything else must look like one address. */
export function email(raw: string): Checked<string | undefined> {
  const value = raw.trim();
  if (!value) return { ok: true, value: undefined };
  if (value.length > EMAIL_MAX || CONTROL.test(value) || !/^[^\s@"<>]+@[^\s@"<>]+\.[^\s@"<>.]{2,}$/.test(value)) {
    return { ok: false, error: "Enter an email address like name@example.com." };
  }
  return { ok: true, value };
}

/**
 * Groups picked from the ones in use, plus new ones typed as one field,
 * split on commas or spaces. Deduplicated, picked ones first. One in use
 * already is fine whatever its name, as it may have
 * been made in the provider itself. An app's group is not: it belongs with the apps, where
 * it is clear what it lets someone into.
 */
export function groups(list: AppList, picked: string[], typed: string, inUse: string[]): Checked<string[]> {
  const names = [...new Set([...picked, ...typed.split(/[\s,]+/).filter(Boolean)])];
  const [app] = list.of(names);
  if (app) return { ok: false, error: `“${app.group}” is for an app. Pick ${app.name} under Apps instead.` };
  const bad = names.find((name) => !NAME.test(name) && !inUse.includes(name));
  if (bad !== undefined) return { ok: false, error: `“${bad.slice(0, 40)}” isn’t a valid group. ${nameProblem(bad)}` };
  if (names.length > GROUPS_MAX) return { ok: false, error: `Keep it to ${GROUPS_MAX} groups.` };
  return { ok: true, value: names };
}

/** Someone's last day, as a date field sends it. Empty means there is none. */
export function lastDay(raw: string, now: Date): Checked<string | undefined> {
  const value = raw.trim();
  if (!value) return { ok: true, value: undefined };
  const noon = new Date(`${value}T12:00:00`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(noon.getTime()) || dayOf(noon) !== value) return { ok: false, error: "Enter a date like 2026-12-31." };
  if (value < dayOf(now)) return { ok: false, error: "Pick today or a later day." };
  return { ok: true, value };
}

/** Apps picked by their IDs, as the groups that let someone into them. */
export function apps(list: AppList, ids: string[]): Checked<string[]> {
  if (ids.some((id) => !list.all.some((app) => app.id === id))) return { ok: false, error: "Pick apps from the list." };
  return { ok: true, value: list.all.filter((app) => ids.includes(app.id)).map((app) => app.group) };
}

/**
 * A new password, typed twice. Length counts code points, so an emoji counts
 * once. A mismatch is reported on the second field, where it was typed.
 */
export function newPassword(first: string, second: string): { ok: true; value: string } | { ok: false; error: string; field: "password" | "password2" } {
  const length = [...first].length;
  if (length < PASSWORD_MIN) return { ok: false, error: `Use at least ${PASSWORD_MIN} characters.`, field: "password" };
  if (length > PASSWORD_MAX) return { ok: false, error: `Keep it to ${PASSWORD_MAX} characters.`, field: "password" };
  if (first !== second) return { ok: false, error: "The passwords didn’t match. Type both again.", field: "password2" };
  return { ok: true, value: first };
}
