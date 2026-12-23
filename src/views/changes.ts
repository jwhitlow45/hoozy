import { describe } from "../actions.ts";
import { type AuditEntry, ITSELF } from "../audit.ts";
import { type Html, html } from "../html.ts";
import { actionIcon } from "../icons.ts";
import { dots, type Frame, layout, nameOf, prose, time, token } from "./page.ts";

/** The log of changes. */

function entryRow(entry: AuditEntry, names: ReadonlyMap<string, string>, now: Date): Html {
  const date = new Date(entry.time);
  // An address ban's target is an address, never a person.
  const who = entry.action === "lift-ban" && entry.detail === "ip" ? token(entry.target) : nameOf(entry.target, names, entry.name);
  return html`<li class="item"><span class="item-text marked">
${actionIcon(entry.action)}
<span>${describe(entry, who)}</span>
${dots([time(Number.isNaN(date.getTime()) ? undefined : date, now, { capital: true }), entry.actor === ITSELF ? "Automatic" : html`By&nbsp;${nameOf(entry.actor, names)}`, entry.ip && html`From&nbsp;${token(entry.ip)}`])}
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
export function logPage(frame: Frame, entries: AuditEntry[], names: ReadonlyMap<string, string>, backups: boolean, now: Date): Html {
  const shown = entries.slice(0, LOG_SHOWN);
  return layout(
    frame,
    html`${backups ? html`<div class="title-row">
<h1>Changes</h1>
<a class="button" href="/backups">Backups</a>
</div>` : html`<h1>Changes</h1>`}
<section class="card">
${shown.length === 0 ? html`<p class="meta">Nothing yet.</p>` : html`<ul class="list">${shown.map((entry) => entryRow(entry, names, now))}</ul>`}
${entries.length > LOG_SHOWN && html`<p class="meta">${prose(`Only the latest ${LOG_SHOWN} are shown.`)}</p>`}
</section>`,
  );
}
