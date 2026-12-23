import { describe } from "../actions.ts";
import type { AppList } from "../apps.ts";
import type { AuditEntry } from "../audit.ts";
import { type Html, html, type Part } from "../html.ts";
import type { EndDates } from "../end-dates.ts";
import { APP_NAME } from "../logo.ts";
import type { Backup, BackupContents, Backups, Person } from "../provider.ts";
import type { Session } from "../session.ts";
import { back, csrfField, dots, type Frame, layout, listed, prose, time } from "./page.ts";

/** The accounts as they were before earlier changes, and going back to one of those. */

export function backupPath(id: string): string {
  return `/backups/${encodeURIComponent(id)}`;
}

/** One person's difference between the accounts now and those in a backup. */
export interface Difference {
  name: string;
  /** What would change, each as a short fact. */
  facts: string[];
  /** Whether they have no account now. */
  returns?: boolean;
  /** Whether they could sign in again, with no last day to stop them. */
  opens?: boolean;
}

export function differences(now: Person[], then: BackupContents, apps: AppList, endDates: Pick<EndDates, "of">): Difference[] {
  const found: Difference[] = [];
  for (const old of then.people) {
    const person = now.find(({ username }) => username === old.username);
    if (!person) {
      found.push({ name: old.displayname, facts: [old.disabled ? "Comes back, disabled" : "Comes back"], returns: true, opens: !old.disabled });
      continue;
    }
    const facts: string[] = [];
    if (old.disabled !== person.disabled) facts.push(old.disabled ? "Disabled" : "Enabled");
    if (then.passwords.includes(old.username)) facts.push("Goes back to an earlier password");
    if (old.displayname !== person.displayname) facts.push(`Name goes back to ${old.displayname}`);
    if (old.email !== person.email) facts.push(old.email ? `Email goes back to ${old.email}` : "Email is removed");
    for (const [what, before, after] of [
      ["app", apps.of(person.groups).map((app) => app.name), apps.of(old.groups).map((app) => app.name)],
      ["group", apps.others(person.groups), apps.others(old.groups)],
    ] as const) {
      const [gained, lost] = [after.filter((name) => !before.includes(name)), before.filter((name) => !after.includes(name))];
      if (gained.length > 0) facts.push(`Gets ${what}${gained.length > 1 ? "s" : ""} ${listed(gained)}`);
      if (lost.length > 0) facts.push(`Loses ${what}${lost.length > 1 ? "s" : ""} ${listed(lost)}`);
    }
    if (then.others.includes(old.username)) facts.push("Other details change");
    if (facts.length > 0) found.push({ name: person.displayname, facts, opens: person.disabled && !old.disabled && endDates.of(person.id) === undefined });
  }
  for (const person of now) if (!then.people.some(({ username }) => username === person.username)) found.push({ name: person.displayname, facts: ["Is deleted"] });
  return found;
}

/** `before` is the change each backup was made for, where the log still has it. */
export function backupsPage(frame: Frame, backups: Backup[], before: ReadonlyMap<string, AuditEntry>, names: ReadonlyMap<string, string>, now: Date): Html {
  const what = (backup: Backup): Part => {
    const entry = before.get(backup.id);
    return entry && html`Before: ${describe(entry, names.get(entry.target) ?? entry.name ?? entry.target)}`;
  };
  return layout(frame, {
    head: html`${back("/log", "Changes")}
<h1>Backups</h1>`,
    body: html`<section class="card">
<p class="meta">${prose(`Restore all accounts to how they were before a change. ${APP_NAME} keeps the latest 20 backups.`)}</p>
${backups.length > 0 && html`<ul class="list">
${backups.map(
  (backup) => html`<li class="item">
<span class="item-text">
<span class="item-title">${time(backup.time, now, { capital: true })}</span>
${dots([what(backup)])}
</span>
<a class="button small" href="${backupPath(backup.id)}">Restore</a>
</li>`,
)}
</ul>`}
</section>`,
  });
}

export function restorePage(frame: Frame & { session: Session }, backup: Backup, changes: Difference[], ownPassword: boolean, { leaves, missing }: Backups, version: string, now: Date): Html {
  return layout(frame, {
    head: html`${back("/backups", "Backups")}
<h1>Restore this backup?</h1>`,
    body: html`<form class="card stack" method="post" action="${backupPath(backup.id)}">
${csrfField(frame.session)}
<input type="hidden" name="version" value="${version}">
<p>${changes.length === 0 ? prose("Nothing will change. The accounts already match this backup.") : html`These accounts will go back to how they were ${time(backup.time, now, { style: "at" })}:`}</p>
${changes.length > 0 && html`<ul class="list">
${changes.map((change) => html`<li class="item"><span class="item-text">
<span class="item-title">${change.name}</span>
${dots(change.facts)}
</span></li>`)}
</ul>
${ownPassword && html`<p>${prose("Your own password will go back to an earlier one. Make sure you still know it.")}</p>`}
${changes.some((change) => change.opens) && html`<p>${prose("Backups don’t include last days, so anyone who comes back or is enabled again won’t have one.")}</p>`}
<p class="meta">${prose(`${leaves} ${changes.some((change) => change.returns) ? `${missing} ` : ""}The current accounts will be backed up first.`)}</p>`}
<div class="actions">${changes.length > 0 && html`<button class="button danger confirm">Restore</button>`}<a class="button quiet" href="/backups">${changes.length > 0 ? "Cancel" : "Back"}</a></div>
</form>`,
  });
}
