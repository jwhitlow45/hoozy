import type { App } from "../apps.ts";
import { plural } from "../format.ts";
import { type Html, html } from "../html.ts";
import type { Person } from "../provider.ts";
import type { Session } from "../session.ts";
import { back, badges, csrfField, dots, type Frame, layout, prose, type Site, token } from "./page.ts";

/** The apps, and who can log in to each. */

export function appPath(app: App): string {
  return `/apps/${encodeURIComponent(app.id)}`;
}

/** Someone disabled can open nothing, so they don't count. */
function reach(app: App, people: Person[]): string {
  const enabled = people.filter((person) => !person.disabled);
  const count = enabled.filter((person) => person.groups.includes(app.group)).length;
  if (count === 0) return "Nobody";
  return count === enabled.length ? "Everyone" : plural(count, "person", "people");
}

export function appsPage(frame: Frame, { apps }: Site, people: Person[]): Html {
  return layout(
    frame,
    html`<h1>Apps</h1>
<ul class="card rows">
${apps.all.map(
  (app) => html`<li><a class="row" href="${appPath(app)}">
${app.icon}
<span class="row-text line">
<span class="row-name">${app.name}</span>
<span class="meta">${reach(app, people)}</span>
</span>
<span class="chevron" aria-hidden="true"></span>
</a></li>`,
)}
</ul>`,
  );
}

export function appPage(frame: Frame & { session: Session }, site: Site, app: App, people: Person[], me: string): Html {
  const has = people.filter((person) => person.groups.includes(app.group));
  return layout(frame, {
    head: html`${back("/apps", "Apps")}
<div class="heading">
<h1>${app.name}</h1>
${dots([html`Group&nbsp;${token(app.group)}`, reach(app, people)])}
</div>`,
    body: html`<form class="card stack" method="post" action="${appPath(app)}">
${csrfField(frame.session)}
${has.map((person) => html`<input type="hidden" name="had" value="${person.username}">`)}
<fieldset class="choices">
<legend><h2>Who can log in</h2></legend>
${people.map(
  (person) => html`<label class="choice"><input type="checkbox" name="person" value="${person.username}"${has.includes(person) && html` checked`}><span class="choice-text">
<span><span class="name">${person.displayname}</span> <span class="meta">(${token(person.username)})</span></span>${badges(site, person, me)}
</span></label>`,
)}
</fieldset>
<p class="help">${prose(app.everyRequest ? "Removing someone takes effect immediately." : "Removing someone stops new logins. To log them out now, end their session in the app.")}</p>
<div class="actions"><button class="button primary">Save</button><a class="button quiet" href="/apps">Cancel</a></div>
</form>`,
  });
}
