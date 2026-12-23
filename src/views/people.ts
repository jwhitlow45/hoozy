import type { AuditEntry } from "../audit.ts";
import type { EndDates } from "../end-dates.ts";
import { copyable } from "../copy.ts";
import { capitalize, day, plural } from "../format.ts";
import { lasts, mustKeep } from "../guard.ts";
import { type Html, html, type Part } from "../html.ts";
import { groupIcon, ICONS, MARKS } from "../icons.ts";
import { APP_NAME } from "../logo.ts";
import type { Ban, Code, Factor, Link, Overview, Person, PersonDetails, SignIn, SignInPage, Summary } from "../provider.ts";
import type { Session } from "../session.ts";
import { QUERY_MAX } from "../search.ts";
import { PASSWORD_MIN } from "../validate.ts";
import { recentCard } from "./changes.ts";
import { back, badges, chips, csrfField, dots, fact, field, type FieldErrors, formError, type Frame, groupChips, layout, listed, nameOf, personPath, picker, problemNotice, prose, type Site, time, token } from "./page.ts";

/** The people list, one person's page, and the forms about them. */

const FRESH_CODE_MS = 15 * 60 * 1000;
/** A shorter list is quicker to read than to search. */
const SEARCH_FROM = 6;

// ------------------------------------------------------------------- home

export interface HomeData {
  people: Person[];
  /** What was searched for. Empty when nothing was, and then `found` is everyone. */
  query: string;
  found: Person[];
  endDates: Pick<EndDates, "of">;
  overview: Overview;
  recent: AuditEntry[];
  /** The username of the admin at the page. */
  me: string;
  now: Date;
}

export function homePage(frame: Frame, site: Site, data: HomeData): Html {
  const { now, overview } = data;
  const names = new Map(data.people.map((person) => [person.username, person.displayname]));
  const fresh = Boolean(overview.code?.date && now.getTime() - overview.code.date.getTime() < FRESH_CODE_MS);
  const code = overview.code !== undefined && codeCard(site, overview.code, now);
  const list = html`<section class="section" aria-labelledby="people">
<div class="title-row">
<h1 id="people">People</h1>
<a class="button" href="/add">${MARKS.plus}Add person</a>
</div>
${problemNotice(overview.problem)}
${(data.query !== "" || data.people.length >= SEARCH_FROM) && searchForm(data.query)}
${data.found.length > 0
  ? html`<ul class="card rows">
${data.found.map((person) => personRow(site, person, overview, data.endDates.of(person.id), data.me, now))}
</ul>`
  : html`<p class="card meta">${prose("No matches. Search by name, username, email, group or app.")}</p>`}
</section>`;
  // Only what was searched for, and the way back to the rest.
  if (data.query !== "") return layout(frame, list);
  return layout(
    frame,
    html`
${fresh && code}
${list}
${!fresh && code}
${overview.bans.length > 0 && bansCard(overview.bans, names, frame.session, overview.writable, now)}
${recentCard(data.recent, names, now)}
`,
  );
}

function searchForm(query: string): Html {
  return html`<form class="search" method="get" action="/" role="search">
<input name="q" type="search" value="${query}" aria-label="Search people" placeholder="Search people" autocomplete="off" autocapitalize="off" spellcheck="false" maxlength="${String(QUERY_MAX)}">
<button class="button">Search</button>
${query !== "" && html`<a class="button quiet" href="/">Clear</a>`}
</form>`;
}

/** Whether it is certain that someone who can sign in has no second factor. */
function unprotected(person: Person, summary: Summary | undefined): boolean {
  return !person.disabled && summary?.passkeys === 0 && summary.totp === 0 && summary.others === false;
}

/**
 * How many passkeys, authenticator apps and apps someone has, each in the
 * same place for everyone in the list. What the provider doesn't say is left
 * out rather than guessed at.
 */
function counts(site: Site, person: Person, summary: Summary | undefined): Html {
  const { passkeys, totp }: Partial<Summary> = summary ?? {};
  const apps = site.apps.of(person.groups).length;
  const factor = unprotected(person, summary) ? "warn" : "";
  return html`<span class="meta counts">${passkeys !== undefined && count(ICONS.key, passkeys, plural(passkeys, "passkey"), factor)}${totp !== undefined && count(MARKS.phone, totp, plural(totp, "authenticator app"), factor)}${site.apps.all.length > 0 && count(ICONS.app, apps, plural(apps, "app"))}</span>`;
}

function count(icon: Html, number: number, words: string, className = ""): Html {
  return html`<span class="count${number > 0 ? " some" : className && ` ${className}`}" role="img" aria-label="${words}" title="${words}">${icon}${String(number)}</span>`;
}

/** Each kind of fact has a line of its own, so it is in the same place for everyone in the list. */
function personRow(site: Site, person: Person, overview: Overview, until: string | undefined, me: string, now: Date): Html {
  const summary = overview.summaries.get(person.username);
  const failures = summary?.failuresToday ?? 0;
  return html`<li><a class="row" href="${personPath(person.username)}">
<span class="row-name"><span class="name">${person.displayname}</span>${badges(site, person, me)}</span>
<span class="row-text">
${dots([token(person.username), person.email && token(person.email)])}
${counts(site, person, summary)}
${summary?.lastSignIn ? fact(MARKS.clock, html`Signed in ${time(summary.lastSignIn, now)}`) : overview.knowsSignIns && fact(MARKS.clock, "Never signed in")}
${until !== undefined && !person.disabled && fact(MARKS.calendar, `Last day ${day(until, now)}`)}
${!summary?.passkeys && !summary?.totp && summary?.others && fact(ICONS.shield, "Other second factor")}
${unprotected(person, summary) && fact(MARKS.unlocked, "No second factor", "warn")}
${failures > 0 && fact(MARKS.alert, `${plural(failures, "failed sign\u2011in")} today`, "bad")}
${chips("Groups", groupChips(site, person.groups))}
</span>
<span class="chevron" aria-hidden="true"></span>
</a></li>`;
}

/**
 * The newest message the provider would have mailed, which holds the code
 * someone needs to change a second factor. There with none waiting too, so an
 * admin knows where to look.
 */
function codeCard(site: Site, code: Code | null, now: Date): Html {
  return html`<section class="card" aria-labelledby="code">
<h2 id="code">One\u2011time code</h2>
<p class="meta">${prose(code?.code ? `Enter this code in ${site.name} to add or remove a passkey or authenticator app.` : "When someone adds or removes a passkey or authenticator app, their code shows here.")}</p>
${code === null ? html`<p>No code waiting.</p>` : sentCode(code, now)}
</section>`;
}

function sentCode(code: Code, now: Date): Html {
  return html`${code.code ? copyable(html`<p class="code">${code.code}</p>`) : html`<p>${code.subject || "A message with no code"}</p>`}
${dots([html`Sent to&nbsp;${code.recipient ? token(code.recipient) : "someone"}`, code.date ? time(code.date, now, { capital: true }) : code.dateText, code.ip && html`From&nbsp;${token(code.ip)}`])}`;
}

function bansCard(bans: Ban[], names: ReadonlyMap<string, string>, session: Session | undefined, writable: boolean, now: Date): Html {
  return html`<section class="card" aria-labelledby="bans">
<h2 id="bans">Bans</h2>
<ul class="list">
${bans.map(
  (ban) => html`<li class="item">
<span class="item-text marked bad-mark">
${MARKS.blocked}
<span class="item-title">${ban.kind === "user" ? nameOf(ban.target, names) : token(ban.target)}</span>
${dots([ban.kind === "user" ? "User" : "Address", html`Banned ${time(ban.time, now)}`, ban.expires ? html`Until ${time(ban.expires, now, { style: "at" })}` : "Until lifted", ban.reason])}
</span>
${session && writable && html`<form method="post" action="/bans/${ban.kind}/${ban.id}/lift">${csrfField(session)}<button class="button small">Lift ban</button></form>`}
</li>`,
)}
</ul>
</section>`;
}

// ----------------------------------------------------------------- person

export interface PersonData {
  person: Person;
  details: PersonDetails;
  /** Their last day, if they have one. */
  until: string | undefined;
  /** The username of the admin at the page. */
  me: string;
  now: Date;
}

/** What a second factor is called in the middle of a sentence. */
export function factorWord(factor: Pick<Factor, "kind">): string {
  return factor.kind === "passkey" ? "passkey" : factor.kind === "totp" ? "authenticator" : "second factor";
}

export function personPage(frame: Frame & { session: Session }, site: Site, data: PersonData): Html {
  const { person, details, now } = data;
  const { session } = frame;
  const self = person.username === data.me;
  const kept = mustKeep(person.username, data.me, site.admins);
  const groups = groupChips(site, person.groups);
  const apps = site.apps.of(person.groups);
  const none = html`<span class="none">None</span>`;
  return layout(frame, {
    head: html`${back("/", "People")}
<div class="heading">
<h1>${person.displayname}</h1>
${dots([token(person.username), self ? "You" : site.admins.includes(person) && "Admin", person.disabled && html`<span class="bad">Disabled</span>`])}
</div>`,
    body: html`${problemNotice(details.problem)}

<section class="card" aria-labelledby="details">
<h2 id="details">Details</h2>
<dl class="facts">
<div><dt>Email</dt><dd>${person.email ? token(person.email) : none}</dd></div>
<div><dt>Groups</dt><dd>${groups.length > 0 ? chips("Groups", groups) : none}</dd></div>
${site.apps.all.length > 0 && html`<div><dt>Apps</dt><dd>${apps.length > 0 ? chips("Apps", apps) : none}</dd></div>`}
${data.until && html`<div><dt>Last day</dt><dd>${capitalize(day(data.until, now))}</dd></div>`}
</dl>
<div class="actions"><a class="button small" href="${personPath(person.username, "/edit")}">${MARKS.pencil}Edit</a></div>
</section>

${site.features.credential === "password" ? passwordCard(person, self) : linkCard(site, person, self, session)}
${details.factors && factorsCard(site, person, details.factors, data, self, kept)}
${details.signIns && signInsCard(person, details.signIns, now)}

<section class="card" aria-labelledby="account">
<h2 id="account">Account</h2>
${kept
  ? html`<p class="meta">${prose(`This is ${self ? "your" : "the main admin’s"} account, so it can’t be disabled or deleted here.`)}</p>`
  : html`<p class="meta">${prose(person.disabled ? "Enable the account to allow sign in again." : "Disable the account to block sign in until you enable it again.")}</p>
<div class="actions">
<form method="post" action="${personPath(person.username, person.disabled ? "/enable" : "/disable")}">${csrfField(session)}<input type="hidden" name="version" value="${person.version}"><button class="button small">${person.disabled ? "Enable" : "Disable"}</button></form>
${details.writable && html`<a class="button small danger" href="${personPath(person.username, "/delete")}">${MARKS.trash}Delete person</a>`}
</div>`}
</section>
`,
  });
}

function passwordCard(person: Person, self: boolean): Html {
  return html`<section class="card" aria-labelledby="password">
<h2 id="password">Password</h2>
<p class="meta">${prose(`Set a new password or generate a temporary one. ${self ? "Your" : "Their"} current password will stop working.`)}</p>
<div class="actions">
<a class="button small" href="${personPath(person.username, "/password")}">Set password</a>
<a class="button small" href="${personPath(person.username, "/temporary-password")}">Generate temporary password</a>
</div>
</section>`;
}

function linkCard(site: Site, person: Person, self: boolean, session: Session): Html {
  return html`<section class="card" aria-labelledby="link">
<h2 id="link">Sign\u2011in link</h2>
<p class="meta">${prose(`Generate a one\u2011time link to sign ${self ? "in" : "them in"} and add a passkey. ${site.name} doesn’t use passwords.`)}</p>
<div class="actions">
<form method="post" action="${personPath(person.username, "/sign-in-link")}">${csrfField(session)}<button class="button small">Generate sign\u2011in link</button></form>
</div>
</section>`;
}

function factorsCard(site: Site, person: Person, factors: Factor[], { details, now }: PersonData, self: boolean, kept: boolean): Html {
  const passkeys = factors.filter((factor) => factor.kind === "passkey").length;
  // What an admin who must stay one would be left with has to be enough to get back in here.
  const lasting = factors.filter(lasts);
  const only = kept && lasting.length === 1 ? lasting[0] : undefined;
  const none = !site.features.asksForFactor
    ? "None yet."
    : person.disabled
      ? `None yet. Once you enable them, ${site.name} asks for one at their next sign\u2011in.`
      : `None yet. ${site.name} asks for one at their next sign\u2011in.`;
  const kinds = { passkey: "Passkey", totp: undefined, other: undefined };
  const icons = { passkey: ICONS.key, totp: MARKS.phone, other: ICONS.shield };
  return html`<section class="card" aria-labelledby="factors">
<h2 id="factors">${site.features.credential === "link" ? "Passkeys" : "Second factors"}</h2>
<ul class="list">
${factors.map(
  (factor) => html`<li class="item">
<span class="item-text marked">
${icons[factor.kind]}
<span class="item-title">${factor.name}</span>
${dots([kinds[factor.kind], factor.createdAt && html`Added ${time(factor.createdAt, now, { style: "at" })}`, factor.lastUsedAt === null ? "Never used" : factor.lastUsedAt && html`Used ${time(factor.lastUsedAt, now)}`])}
</span>
${details.writable && factor !== only && html`<a class="button small danger" href="${personPath(person.username, `/factors/${encodeURIComponent(factor.id)}/delete`)}">${MARKS.trash}Remove</a>`}
</li>`,
)}
${factors.length === 0 && html`<li class="item"><span class="meta">${prose(none)}</span></li>`}
</ul>
${only && html`<p class="meta">${prose(factors.length === 1 ? `This is ${self ? "your" : "their"} only second factor, so it can’t be removed here.` : `${self ? "Your" : "Their"} only ${factorWord(only)} can’t be removed here, because the others can run out.`)}</p>`}
${details.writable && passkeys > 1 && (!kept || lasting.length > passkeys) && html`<div class="actions"><a class="button small danger" href="${personPath(person.username, "/passkeys/delete")}">${MARKS.trash}Remove all passkeys</a></div>`}
</section>`;
}

function signInsCard(person: Person, { signIns, more }: SignInPage, now: Date): Html {
  return html`<section class="card" aria-labelledby="sign-ins">
<h2 id="sign-ins">Sign\u2011ins</h2>
${signIns.length === 0 ? html`<p class="meta">None yet.</p>` : signInList(signIns, now)}
${more && html`<a class="go" href="${personPath(person.username, "/sign-ins")}">See all sign\u2011ins</a>`}
</section>`;
}

function signInList(signIns: SignIn[], now: Date): Html {
  return html`<ul class="list">${signIns.map(
    (signIn) => html`<li class="item"><span class="item-text marked ${signIn.successful ? "good-mark" : "bad-mark"}">
${signIn.successful ? MARKS.check : signIn.banned ? MARKS.blocked : MARKS.cross}
${dots([signIn.method, !signIn.successful && html`<span class="bad">Failed</span>`, signIn.banned && html`<span class="bad">Banned</span>`], "item-title")}
${dots([time(signIn.time, now, { capital: true }), signIn.ip && html`From&nbsp;${token(signIn.ip)}`])}
</span></li>`,
  )}</ul>`;
}

/** Someone's whole history, a page at a time. `history` is undefined when the provider can't say. */
export function signInsPage(frame: Frame, site: Site, person: Person, history: SignInPage | undefined, page: number, now: Date): Html {
  const path = (to: number) => personPath(person.username, `/sign-ins${to > 1 ? `?page=${to}` : ""}`);
  const none = page > 1 ? "There are no older sign\u2011ins." : "None yet.";
  return layout(frame, {
    head: html`${back(personPath(person.username), person.displayname)}
<h1>Sign\u2011ins</h1>`,
    body: html`<section class="card">
${history === undefined
  ? html`<p class="meta">${prose(`${site.name}’s sign\u2011ins can’t be read right now.`)}</p>`
  : history.signIns.length === 0
    ? html`<p class="meta">${none}</p>`
    : signInList(history.signIns, now)}
${(page > 1 || history?.more) && html`<div class="actions">${page > 1 && html`<a class="button small" href="${path(page - 1)}">Newer</a>`}${history?.more && html`<a class="button small" href="${path(page + 1)}">Older</a>`}</div>`}
</section>`,
  });
}

// ------------------------------------------------------------------ forms

/** What someone belongs to and can log in to, as a form holds it before it is checked. */
export interface AccessFormValues {
  groups: string[];
  newGroups: string;
  apps: string[];
}

/** How soon taking an app away takes effect, which differs by how the app asks the provider. */
function appsHelp({ name, apps }: Site): string {
  const open = `Choose the apps they can log in to through ${name}.`;
  const later = apps.all.filter((app) => !app.everyRequest).map((app) => app.name);
  if (later.length === 0) return `${open} Removing one takes effect immediately.`;
  if (later.length === apps.all.length) return `${open} Removing one stops new logins. To log them out now, end their session in the app.`;
  return `${open} Removing one takes effect immediately, except for ${listed(later)}. For those, also end their session in the app.`;
}

function accessFields(site: Site, values: AccessFormValues, groupsInUse: string[], errors: FieldErrors): Html {
  const groups = [...new Set([...groupsInUse, ...values.groups])];
  return html`${picker({
    name: "group",
    label: "Groups",
    ...(site.admins.group !== undefined && { help: `Anyone in ${site.admins.group} can use ${APP_NAME}.` }),
    options: groups.map((group) => ({ value: group, name: group, icon: groupIcon(group) })),
    picked: values.groups,
    extra: html`<div class="picker-extra">${field({ name: "newgroups", label: "New group", value: values.newGroups, help: "Separate several with commas.", placeholder: "For example, guests", autocomplete: "off" })}</div>`,
    error: errors.groups,
  })}
${site.apps.all.length > 0 && picker({
  name: "app",
  label: "Apps",
  help: appsHelp(site),
  options: site.apps.all.map((app) => ({ value: app.id, name: app.name, icon: app.icon })),
  picked: values.apps,
  error: errors.apps,
})}`;
}

function lastDayField(value: string, errors: FieldErrors): Html {
  return field({ name: "until", label: "Last day", type: "date", value, help: "Optional. Their account will be disabled after this day.", error: errors.until });
}

export interface PersonFormValues extends AccessFormValues {
  username: string;
  displayname: string;
  email: string;
  until: string;
  mode: "temporary" | "typed";
}

export function addPage(frame: Frame & { session: Session }, site: Site, version: string, groupsInUse: string[], values: PersonFormValues, errors: FieldErrors): Html {
  return layout(
    frame,
    html`${back("/", "People")}
<h1>Add person</h1>
${formError(errors)}
<form class="card stack" method="post" action="/add">
${csrfField(frame.session)}
<input type="hidden" name="version" value="${version}">
${field({ name: "username", label: "Username", value: values.username, help: "Lowercase letters, digits, dots, dashes and underscores. It can’t be changed later.", error: errors.username, autocomplete: "off", required: true, maxlength: 32 })}
${field({ name: "displayname", label: "Name", value: values.displayname, error: errors.displayname, autocomplete: "off", required: true, maxlength: 64, capitalize: true })}
${field({ name: "email", label: "Email", value: values.email, help: "Optional.", type: "email", error: errors.email, autocomplete: "off", maxlength: 254 })}
${accessFields(site, values, groupsInUse, errors)}
${lastDayField(values.until, errors)}
${site.features.credential === "password" && html`<fieldset class="choices">
<legend>Password</legend>
<label class="choice"><input type="radio" name="mode" value="temporary" id="mode-temporary"${values.mode === "temporary" && html` checked`}> Generate a temporary password</label>
<label class="choice"><input type="radio" name="mode" value="typed" id="mode-typed"${values.mode === "typed" && html` checked`}> Set a password</label>
<div class="typed stack">
${passwordFields(errors)}
</div>
</fieldset>`}
<div class="actions"><button class="button primary">Add person</button><a class="button quiet" href="/">Cancel</a></div>
</form>`,
  );
}

function passwordFields(errors: FieldErrors): Html {
  return html`${field({ name: "password", label: "New password", type: "password", help: `At least ${PASSWORD_MIN} characters.`, error: errors.password, autocomplete: "new-password", maxlength: 128 })}
${field({ name: "password2", label: "Confirm password", type: "password", error: errors.password2, autocomplete: "new-password", maxlength: 128 })}`;
}

export interface DetailsFormValues extends AccessFormValues {
  displayname: string;
  email: string;
  until: string;
}

export function editPage(frame: Frame & { session: Session }, site: Site, person: Person, groupsInUse: string[], values: DetailsFormValues, drawn: { version: string; until: string }, errors: FieldErrors): Html {
  return layout(
    frame,
    html`${back(personPath(person.username), person.displayname)}
<h1>Edit details</h1>
${formError(errors)}
<form class="card stack" method="post" action="${personPath(person.username, "/edit")}">
${csrfField(frame.session)}
<input type="hidden" name="version" value="${drawn.version}">
<input type="hidden" name="had-until" value="${drawn.until}">
${field({ name: "displayname", label: "Name", value: values.displayname, error: errors.displayname, autocomplete: "off", required: true, maxlength: 64, capitalize: true })}
${field({ name: "email", label: "Email", value: values.email, help: "Optional.", type: "email", error: errors.email, autocomplete: "off", maxlength: 254 })}
${accessFields(site, values, groupsInUse, errors)}
${!site.admins.includes(person) && lastDayField(values.until, errors)}
<div class="actions"><button class="button primary">Save</button><a class="button quiet" href="${personPath(person.username)}">Cancel</a></div>
</form>`,
  );
}

export function passwordPage(frame: Frame & { session: Session }, person: Person, version: string, self: boolean, errors: FieldErrors): Html {
  return layout(
    frame,
    html`${back(personPath(person.username), person.displayname)}
<h1>Set password</h1>
${formError(errors)}
<form class="card stack" method="post" action="${personPath(person.username, "/password")}">
${csrfField(frame.session)}
<input type="hidden" name="version" value="${version}">
<p class="meta">${prose(`Set a new password${self ? "" : ` for ${person.displayname}`}. ${self ? "Your" : "Their"} current password will stop working.`)}</p>
${passwordFields(errors)}
<div class="actions"><button class="button primary">Set password</button><a class="button quiet" href="${personPath(person.username)}">Cancel</a></div>
</form>`,
  );
}

export function temporaryPasswordPage(frame: Frame, site: Site, person: Pick<Person, "username" | "displayname">, password: string, added: boolean): Html {
  return layout(
    frame,
    html`<h1>${added ? `Added ${person.displayname}` : "Temporary password"}</h1>
<section class="card">
<p>${added ? "Their temporary password:" : `For ${person.displayname}:`}</p>
${copyable(html`<p class="code secret">${password}</p>`)}
<p class="meta">${prose(`Copy it now. You won’t see it again.${site.features.temporaryExpires ? " They choose their own when they sign in with it." : ""}`)}</p>
<div class="actions"><a class="button primary" href="${personPath(person.username)}">Done</a></div>
</section>`,
  );
}

export function linkPage(frame: Frame, person: Pick<Person, "username" | "displayname">, link: Link, now: Date): Html {
  return layout(
    frame,
    html`<h1>Sign\u2011in link</h1>
<section class="card">
<p>For ${person.displayname}:</p>
${copyable(html`<p class="code secret link">${link.url}</p>`)}
<p class="meta">${prose("Copy it now. You won’t see it again. Anyone with this link can sign in as them, so send it privately.")}${link.expires && html` It works until ${time(link.expires, now, { style: "at" })}.`}</p>
<div class="actions"><a class="button primary" href="${personPath(person.username)}">Done</a></div>
</section>`,
  );
}
