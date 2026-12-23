import type { AuditEntry } from "./audit.ts";

/** Each kind of change in the log, in words. {who} is the person it was for, and {detail} what the entry has beside that. */
const ACTIONS: Record<string, string> = {
  "sign-in": "Signed in",
  "sign-in-refused": "Refused {who}, who isn’t an admin",
  "sign-out": "Signed out",
  add: "Added {who}",
  edit: "Changed details for {who}",
  admin: "Made {who} an admin",
  "not-admin": "Removed {who} as an admin",
  apps: "Changed apps for {who}: {detail}",
  "last-day": "Set the last day for {who} to {detail}",
  "no-last-day": "Removed the last day for {who}",
  ended: "Disabled {who} after their last day",
  "not-ended": "Kept {who} enabled past their last day, as an admin",
  "set-password": "Set a password for {who}",
  "temporary-password": "Generated a temporary password for {who}",
  "sign-in-link": "Generated a sign\u2011in link for {who}",
  disable: "Disabled {who}",
  enable: "Enabled {who}",
  delete: "Deleted {who}",
  "delete-passkey": "Removed passkey “{detail}” for {who}",
  "delete-passkeys": "Removed all passkeys for {who}",
  "delete-totp": "Removed the authenticator app for {who}",
  "delete-factor": "Removed “{detail}” for {who}",
  restore: "Restored the accounts from {detail}",
  "lift-ban": "Lifted the ban on {who}",
};

/** An entry's words, with `who` in place of the person. In parts, so a page can draw a part its own way. */
export function describe<T>(entry: AuditEntry, who: T): (string | T)[] {
  return (ACTIONS[entry.action] ?? `${entry.action} {who}`).split(/(\{who\}|\{detail\})/).map((part) => (part === "{who}" ? who : part === "{detail}" ? (entry.detail ?? "") : part));
}
