import type { AuditEntry } from "../audit.ts";
import { type Html, html, type Part } from "../html.ts";
import { back, dots, type Frame, layout, nameOf, prose, time, token } from "./page.ts";

/** The log of changes. */

/** Each kind of change in words, given who it was for. */
const ACTIONS: Record<string, (who: Part, entry: AuditEntry) => Part> = {
  "sign-in": () => "Signed in",
  "sign-in-refused": (who) => html`Refused ${who}, who isn’t an admin`,
  "sign-out": () => "Signed out",
  add: (who) => html`Added ${who}`,
  edit: (who) => html`Changed details for ${who}`,
  apps: (who, e) => html`Changed apps for ${who}: ${e.detail ?? ""}`,
  "set-password": (who) => html`Set a password for ${who}`,
  "temporary-password": (who) => html`Made a temporary password for ${who}`,
  disable: (who) => html`Disabled ${who}`,
  enable: (who) => html`Enabled ${who}`,
  delete: (who) => html`Deleted ${who}`,
  "delete-passkey": (who, e) => html`Removed passkey “${e.detail ?? ""}” for ${who}`,
  "delete-passkeys": (who) => html`Removed all passkeys for ${who}`,
  "delete-factor": (who, e) => html`Removed “${e.detail ?? ""}” for ${who}`,
  "sign-in-link": (who) => html`Made a sign\u2011in link for ${who}`,
  "delete-totp": (who) => html`Removed the authenticator app for ${who}`,
  "lift-ban": (who) => html`Lifted the ban on ${who}`,
};

function entryRow(entry: AuditEntry, names: ReadonlyMap<string, string>, now: Date): Html {
  const describe = ACTIONS[entry.action];
  const date = new Date(entry.time);
  // An address ban's target is an address, never a person.
  const who = entry.action === "lift-ban" && entry.detail === "ip" ? token(entry.target) : nameOf(entry.target, names, entry.name);
  return html`<li class="item"><span class="item-text">
<span>${describe ? describe(who, entry) : html`${entry.action} ${who}`}</span>
${dots([time(Number.isNaN(date.getTime()) ? undefined : date, now, { capital: true }), html`By&nbsp;${nameOf(entry.actor, names)}`, entry.ip && html`From&nbsp;${token(entry.ip)}`])}
</span></li>`;
}

export function recentCard(entries: AuditEntry[], names: ReadonlyMap<string, string>, now: Date): Html {
  const shown = entries.slice(0, 5);
  return html`<section class="card" aria-labelledby="changes">
<h2 id="changes">Recent changes</h2>
${shown.length === 0 ? html`<p class="meta">Nothing yet.</p>` : html`<ul class="list">${shown.map((entry) => entryRow(entry, names, now))}</ul>`}
${entries.length > 5 && html`<a class="go" href="/log">See all changes</a>`}
</section>`;
}

/** How many changes the log page lists. The audit file keeps every one. */
export const LOG_SHOWN = 20;

/** The newest changes, given one more than are shown, so the page can say when there are older ones. */
export function logPage(frame: Frame, entries: AuditEntry[], names: ReadonlyMap<string, string>, now: Date): Html {
  const shown = entries.slice(0, LOG_SHOWN);
  return layout(
    frame,
    html`${back("/", "People")}
<h1>Changes</h1>
<section class="card">
${shown.length === 0 ? html`<p class="meta">Nothing yet.</p>` : html`<ul class="list">${shown.map((entry) => entryRow(entry, names, now))}</ul>`}
${entries.length > LOG_SHOWN && html`<p class="meta">${prose(`Only the latest ${LOG_SHOWN} are shown.`)}</p>`}
</section>`,
  );
}
