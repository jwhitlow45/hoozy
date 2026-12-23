import type { Admins } from "./admins.ts";
import type { AppList } from "./apps.ts";
import type { AuditEntry } from "./audit.ts";
import { ago, at, capitalize, fullTime, plural } from "./format.ts";
import { lasts, mustKeep } from "./guard.ts";
import { Html, html, type Part } from "./html.ts";
import { groupIcon } from "./icons.ts";
import type { Ban, Code, Factor, Features, Link, Overview, Person, PersonDetails, Summary } from "./provider.ts";
import type { Flash, Session } from "./session.ts";
import { PASSWORD_MIN } from "./validate.ts";

/**
 * Every page, as HTML with no script. Copy is short and plain: headings
 * name the thing, buttons say what they do, and help text says only what
 * someone would otherwise get wrong. A compound in the copy, such as
 * sign\u2011in, takes a non-breaking hyphen, so a line never ends on half
 * of it.
 */

const FRESH_CODE_MS = 15 * 60 * 1000;

/** The same on every page: the provider, by name and by what it can do, the apps, and who is an admin. */
export interface Site {
  /** The provider's name, such as Authelia. */
  name: string;
  features: Features;
  apps: AppList;
  admins: Admins;
}

interface Frame {
  title: string;
  session?: Session | undefined;
  flash?: Flash | undefined;
}

/**
 * A page. Content given as `head` and `body` puts the flash message between
 * them, below the back link and heading it reports on.
 */
export function layout(frame: Frame, content: Part | { head: Part; body: Part }): Html {
  const { session } = frame;
  const split = typeof content === "object" && content !== null && !(content instanceof Html) && !Array.isArray(content) && "head" in content;
  const head = split ? content.head : undefined;
  const body = split ? content.body : (content as Part);
  return html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>${frame.title} · Accounts</title>
<link rel="stylesheet" href="/style.css">
</head>
<body>
<header class="bar"><div class="column bar-row">
<a class="brand" href="/">Accounts</a>
${session && html`<form class="bar-end" method="post" action="/auth/logout">${csrfField(session)}<button class="button quiet">Sign out</button></form>`}
</div></header>
<main class="column page">
${head}
${frame.flash && html`<p class="notice ${frame.flash.kind}" role="status">${message(frame.flash.text)}</p>`}
${body}
</main>
</body>
</html>
`;
}

function csrfField(session: Session): Html {
  return html`<input type="hidden" name="csrf" value="${session.csrf}">`;
}

/** A time inside a sentence. `capital` capitalizes it when it starts a fact of its own. */
function time(date: Date | undefined, now: Date, options: { style?: "ago" | "at"; capital?: boolean } = {}): Html {
  if (!date) return html`<span>${options.capital ? "Unknown time" : "at an unknown time"}</span>`;
  const words = options.style === "at" ? at(date, now) : ago(date, now);
  return html`<time datetime="${date.toISOString()}" title="${fullTime(date)}">${options.capital ? capitalize(words) : words}</time>`;
}

/** Short facts in one line, split by dots that never start a wrapped line (see .dots in the stylesheet). */
function dots(facts: Part[], className = "meta"): Html {
  const shown = facts.filter((fact) => fact !== false && fact !== null && fact !== undefined && fact !== "");
  return html`<span class="${className} dots">${shown.map((fact) => html`<span>${fact}</span>`)}</span>`;
}

/** The fewest characters a wrapped token leaves on a line, so a break never strands a stub like "334". */
const TOKEN_PART_MIN = 4;

/**
 * A username, email address, group or IP address: text that can be one
 * long word. It may wrap only after a separator (. _ - :) or before an @,
 * so it splits between its parts rather than inside one, and never where
 * fewer than four characters would end up on a line of their own. A hyphen
 * it must not break at is held to the next character. With `hyphens:
 * false` it never breaks at a hyphen at all: for a name someone must type,
 * where a hyphen at the end of a line could pass for a line-break hyphen.
 * A part too long for a whole line still splits, by the stylesheet's
 * overflow-wrap.
 */
function token(text: string, options: { hyphens?: boolean } = {}): Html {
  const breaks = new Set<number>();
  let last = 0;
  for (let i = 1; i < text.length; i++) {
    const before = text[i - 1]!;
    const separator = ".:_".includes(before) || (before === "-" && options.hyphens !== false) || text[i] === "@";
    if (separator && i - last >= TOKEN_PART_MIN && text.length - i >= TOKEN_PART_MIN) {
      breaks.add(i);
      last = i;
    }
  }
  const out: Part[] = [];
  for (let i = 0; i < text.length; ) {
    if (breaks.has(i)) out.push(html`<wbr>`);
    if (text[i] === "-" && i + 1 < text.length && !breaks.has(i + 1)) {
      out.push(html`<span class="nobreak">${text.slice(i, i + 2)}</span>`);
      i += 2;
      continue;
    }
    let end = i + 1;
    while (end < text.length && !breaks.has(end) && text[end] !== "-") end++;
    out.push(text.slice(i, end));
    i = end;
  }
  return html`<span class="token">${out}</span>`;
}

/**
 * A paragraph's text with its last two words held together, so its last
 * line never holds one word alone. Otherwise a paragraph fills each line as
 * far as it goes (see the stylesheet).
 */
function prose(text: string): string {
  return text.replace(/ (\S+)$/, "\u00a0$1");
}

/** A message from the server, as prose, with any address in it wrapping like a token. */
function message(text: string): Html {
  return html`${prose(text).split(/( )/).map((word) => (/[@:]./.test(word) ? token(word) : word))}`;
}

function back(href: string, label: string): Html {
  return html`<a class="back" href="${href}"><span class="chevron" aria-hidden="true"></span>${label}</a>`;
}

interface Chip {
  name: string;
  icon: Html;
}

function chips(label: string, items: readonly Chip[]): Html {
  if (items.length === 0) return html``;
  return html`<ul class="chips" aria-label="${label}">${items.map((item) => html`<li class="chip">${item.icon}${token(item.name)}</li>`)}</ul>`;
}

function groupChips({ apps }: Site, groups: string[]): Chip[] {
  return apps.others(groups).map((group) => ({ name: group, icon: groupIcon(group) }));
}

function appCount({ apps }: Site, groups: string[]): Part {
  if (apps.all.length === 0) return undefined;
  const count = apps.of(groups).length;
  if (count === apps.all.length) return "All apps";
  return count === 0 ? "No apps" : plural(count, "app");
}

function personPath(username: string, rest = ""): string {
  return `/people/${encodeURIComponent(username)}${rest}`;
}

function problemNotice(problem: string | undefined): Part {
  return problem && html`<p class="notice warn">${prose(problem)}</p>`;
}

// ------------------------------------------------------------------- home

export interface HomeData {
  people: Person[];
  overview: Overview;
  recent: AuditEntry[];
  /** The username of the admin at the page. */
  me: string;
  now: Date;
}

export function homePage(frame: Frame, site: Site, data: HomeData): Html {
  const { now, overview } = data;
  const names = new Map(data.people.map((person) => [person.username, person.displayname]));
  const code = overview.code && codeCard(site, overview.code, now);
  const fresh = overview.code?.date && now.getTime() - overview.code.date.getTime() < FRESH_CODE_MS;
  return layout(
    frame,
    html`
${fresh && code}
<section class="section" aria-labelledby="people">
<div class="title-row">
<h1 id="people">People</h1>
<a class="button" href="/add">Add person</a>
</div>
${problemNotice(overview.problem)}
<ul class="card people">
${data.people.map((person) => personRow(site, person, overview, data.me, now))}
</ul>
</section>
${!fresh && code}
${overview.bans.length > 0 && bansCard(overview.bans, names, frame.session, overview.writable, now)}
${recentCard(data.recent, names, now)}
`,
  );
}

/** What is known about how someone signs in. Undefined parts are left out rather than guessed at. */
function factorFacts(summary: Summary | undefined): Part[] {
  const { passkeys, totp, others }: Partial<Summary> = summary ?? {};
  if (passkeys === 0 && !totp && others) return ["Other second factor"];
  if (passkeys === 0 && totp === false) return [others === false ? "No second factor" : "No passkey or authenticator app"];
  return [passkeys !== undefined && passkeys > 0 && plural(passkeys, "passkey"), passkeys === 0 && totp === undefined && "No passkey", totp && "Authenticator app"];
}

function personRow(site: Site, person: Person, overview: Overview, me: string, now: Date): Html {
  const summary = overview.summaries.get(person.username);
  const failures = summary?.failuresToday ?? 0;
  return html`<li><a class="person" href="${personPath(person.username)}">
<span class="person-text">
<span class="person-name"><span class="name">${person.displayname}</span>${badges(site, person, me)}</span>
${dots([token(person.username), person.email && token(person.email)])}
${dots([
  ...factorFacts(summary),
  summary?.lastSignIn ? html`Signed in ${time(summary.lastSignIn, now)}` : overview.knowsSignIns && "Never signed in",
  appCount(site, person.groups),
  failures > 0 && html`<span class="bad">${plural(failures, "failed sign\u2011in")} today</span>`,
])}
${chips("Groups", groupChips(site, person.groups))}
</span>
<span class="chevron" aria-hidden="true"></span>
</a></li>`;
}

function badges({ admins }: Site, person: Person, me: string): Html {
  const role = person.username === me ? "You" : admins.includes(person) && "Admin";
  return html`${role && html` <span class="badge">${role}</span>`}${person.disabled && html` <span class="badge warn">Disabled</span>`}`;
}

/** The newest message the provider would have mailed, which holds the code someone needs to change a second factor. */
function codeCard(site: Site, code: Code, now: Date): Html {
  const who = code.recipient ? token(code.recipient) : "someone";
  return html`<section class="card" aria-labelledby="code">
<h2 id="code">One\u2011time code</h2>
<p class="meta">${prose(`${site.name} asks for it before someone adds or removes a passkey or authenticator app.`)}</p>
${code.code ? html`<p class="code">${code.code}</p>` : html`<p>${code.subject || "A message with no code"}</p>`}
${dots([html`Sent to&nbsp;${who}`, code.date ? time(code.date, now, { capital: true }) : code.dateText, code.ip && html`From&nbsp;${token(code.ip)}`])}
</section>`;
}

/** Someone named in a change or a ban: by display name while they have one, or as recorded with the change. */
function nameOf(username: string, names: ReadonlyMap<string, string>, recorded?: string): Part {
  return names.get(username) ?? recorded ?? token(username);
}

function bansCard(bans: Ban[], names: ReadonlyMap<string, string>, session: Session | undefined, writable: boolean, now: Date): Html {
  return html`<section class="card" aria-labelledby="bans">
<h2 id="bans">Bans</h2>
<ul class="list">
${bans.map(
  (ban) => html`<li class="item">
<span class="item-text">
<span class="item-title">${ban.kind === "user" ? nameOf(ban.target, names) : token(ban.target)}</span>
${dots([ban.kind === "user" ? "User" : "Address", html`Banned ${time(ban.time, now)}`, ban.expires ? html`Until ${time(ban.expires, now, { style: "at" })}` : "No end", ban.reason])}
</span>
${session && writable && html`<form method="post" action="/bans/${ban.kind}/${ban.id}/lift">${csrfField(session)}<button class="button small">Lift ban</button></form>`}
</li>`,
)}
</ul>
</section>`;
}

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

function recentCard(entries: AuditEntry[], names: ReadonlyMap<string, string>, now: Date): Html {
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

// ----------------------------------------------------------------- person

export interface PersonData {
  person: Person;
  details: PersonDetails;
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
<div><dt>Name</dt><dd>${person.displayname}</dd></div>
<div><dt>Username</dt><dd>${token(person.username)}</dd></div>
<div><dt>Email</dt><dd>${person.email ? token(person.email) : none}</dd></div>
<div><dt>Groups</dt><dd>${groups.length > 0 ? chips("Groups", groups) : none}</dd></div>
${site.apps.all.length > 0 && html`<div><dt>Apps</dt><dd>${apps.length > 0 ? chips("Apps", apps) : none}</dd></div>`}
</dl>
<div class="actions"><a class="button small" href="${personPath(person.username, "/edit")}">Edit</a></div>
</section>

${site.features.credential === "password" ? passwordCard(person, self) : linkCard(site, person, self, session)}
${details.factors && factorsCard(site, person, details.factors, data, self, kept)}
${details.signIns && signInsCard(details.signIns, now)}

<section class="card" aria-labelledby="account">
<h2 id="account">Account</h2>
${kept
  ? html`<p class="meta">${prose(`This is ${self ? "your" : "the main admin’s"} account, so it can’t be disabled or deleted here.`)}</p>`
  : html`<p class="meta">${prose(person.disabled ? "Disabled. They can’t sign in." : "Disabling stops sign\u2011in until you enable it again.")}</p>
<div class="actions">
<form method="post" action="${personPath(person.username, person.disabled ? "/enable" : "/disable")}">${csrfField(session)}<input type="hidden" name="version" value="${person.version}"><button class="button small">${person.disabled ? "Enable" : "Disable"}</button></form>
${details.writable && html`<a class="button small danger" href="${personPath(person.username, "/delete")}">Delete person</a>`}
</div>`}
</section>
`,
  });
}

function passwordCard(person: Person, self: boolean): Html {
  return html`<section class="card" aria-labelledby="password">
<h2 id="password">Password</h2>
<p class="meta">${prose(`Type a new one, or make a temporary one to pass on. ${self ? "Your" : "Their"} current password stops working.`)}</p>
<div class="actions">
<a class="button small" href="${personPath(person.username, "/password")}">Set password</a>
<a class="button small" href="${personPath(person.username, "/temporary-password")}">Make temporary password</a>
</div>
</section>`;
}

function linkCard(site: Site, person: Person, self: boolean, session: Session): Html {
  return html`<section class="card" aria-labelledby="link">
<h2 id="link">Sign\u2011in link</h2>
<p class="meta">${prose(`${site.name} has no passwords. A link signs ${self ? "you" : "them"} in once, to add a passkey on a new device.`)}</p>
<div class="actions">
<form method="post" action="${personPath(person.username, "/sign-in-link")}">${csrfField(session)}<button class="button small">Make sign\u2011in link</button></form>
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
  return html`<section class="card" aria-labelledby="factors">
<h2 id="factors">${site.features.credential === "link" ? "Passkeys" : "Second factors"}</h2>
<ul class="list">
${factors.map(
  (factor) => html`<li class="item">
<span class="item-text">
<span class="item-title">${factor.name}</span>
${dots([kinds[factor.kind], factor.createdAt && html`Added ${time(factor.createdAt, now, { style: "at" })}`, factor.lastUsedAt === null ? "Never used" : factor.lastUsedAt && html`Used ${time(factor.lastUsedAt, now)}`])}
</span>
${details.writable && factor !== only && html`<a class="button small danger" href="${personPath(person.username, `/factors/${encodeURIComponent(factor.id)}/delete`)}">Remove</a>`}
</li>`,
)}
${factors.length === 0 && html`<li class="item"><span class="meta">${prose(none)}</span></li>`}
</ul>
${only && html`<p class="meta">${prose(factors.length === 1 ? `This is ${self ? "your" : "their"} only second factor, so it can’t be removed here.` : `${self ? "Your" : "Their"} only ${factorWord(only)} can’t be removed here, as the rest can run out.`)}</p>`}
${details.writable && passkeys > 1 && (!kept || lasting.length > passkeys) && html`<div class="actions"><a class="button small danger" href="${personPath(person.username, "/passkeys/delete")}">Remove all passkeys</a></div>`}
</section>`;
}

function signInsCard(signIns: NonNullable<PersonDetails["signIns"]>, now: Date): Html {
  return html`<section class="card" aria-labelledby="sign-ins">
<h2 id="sign-ins">Sign\u2011ins</h2>
${signIns.length === 0
  ? html`<p class="meta">None yet.</p>`
  : html`<ul class="list">${signIns.map(
      (signIn) => html`<li class="item"><span class="item-text">
${dots([signIn.method, !signIn.successful && html`<span class="bad">Failed</span>`, signIn.banned && html`<span class="bad">Banned</span>`], "item-title")}
${dots([time(signIn.time, now, { capital: true }), signIn.ip && html`From&nbsp;${token(signIn.ip)}`])}
</span></li>`,
    )}</ul>`}
</section>`;
}

// ------------------------------------------------------------------ forms

export interface FieldErrors {
  [field: string]: string | undefined;
}

interface FieldOptions {
  name: string;
  label: Part;
  value?: string | undefined;
  type?: string;
  help?: string;
  error?: string | undefined;
  autocomplete?: string;
  required?: boolean;
  placeholder?: string;
  inputmode?: string;
  maxlength?: number;
}

function field(o: FieldOptions): Html {
  const id = `field-${o.name}`;
  const described = [o.help && `${id}-help`, o.error && `${id}-error`].filter(Boolean).join(" ");
  return html`<div class="field">
<label for="${id}">${o.label}</label>
${o.help && html`<p class="help" id="${id}-help">${prose(o.help)}</p>`}
<input id="${id}" name="${o.name}" type="${o.type ?? "text"}"${o.value !== undefined && html` value="${o.value}"`}${o.autocomplete && html` autocomplete="${o.autocomplete}"`}${o.inputmode && html` inputmode="${o.inputmode}"`}${o.maxlength && html` maxlength="${String(o.maxlength)}"`}${o.required && html` required`}${o.placeholder && html` placeholder="${o.placeholder}"`}${described && html` aria-describedby="${described}"`}${o.error && html` aria-invalid="true"`} autocapitalize="off" spellcheck="false">
${o.error && html`<p class="field-error" id="${id}-error">${prose(o.error)}</p>`}
</div>`;
}

interface PickerOption extends Chip {
  value: string;
}

/**
 * A dropdown that picks any number of things, with no script. Closed, it
 * reads as a field holding a chip for each one picked. Open, the same
 * checkboxes become a list to tick. The stylesheet switches between the two
 * by whether its details element is open. The boxes it hides are still sent
 * with the form, so what is picked never depends on what is showing.
 */
function picker(o: { name: string; label: string; help?: string; options: readonly PickerOption[]; picked: readonly string[]; extra?: Part; error?: string | undefined }): Html {
  const id = `picker-${o.name}`;
  const described = [o.help && `${id}-help`, o.error && `${id}-error`].filter(Boolean).join(" ");
  return html`<fieldset class="field"${described && html` aria-describedby="${described}"`}>
<legend>${o.label}</legend>
${o.help && html`<p class="help" id="${id}-help">${prose(o.help)}</p>`}
<div class="picker">
<details${o.error && html` open`}><summary><span class="picker-label">Choose ${o.label.toLowerCase()}</span><span class="picker-none" aria-hidden="true">None</span><span class="chevron" aria-hidden="true"></span></summary></details>
<ul class="options">${o.options.map((option) => html`<li><label class="option"><input type="checkbox" name="${o.name}" value="${option.value}"${o.picked.includes(option.value) && html` checked`}>${option.icon}${token(option.name)}</label></li>`)}</ul>
${o.extra}
</div>
${o.error && html`<p class="field-error" id="${id}-error">${prose(o.error)}</p>`}
</fieldset>`;
}

/** What someone belongs to and can open, as a form holds it before it is checked. */
export interface AccessFormValues {
  groups: string[];
  newGroups: string;
  apps: string[];
}

/** "A", "A and B" or "A, B and C". */
function listed(names: string[]): string {
  return names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

/** How soon taking an app away takes effect, which differs by how the app asks the provider. */
function appsHelp({ name, apps }: Site): string {
  const open = `What they can sign in to through ${name}.`;
  const later = apps.all.filter((app) => !app.everyRequest).map((app) => app.name);
  if (later.length === 0) return `${open} Removing one works at once.`;
  if (later.length === apps.all.length) return `${open} After you remove one, end their session in the app too.`;
  return `${open} Removing one works at once, except ${listed(later)}. End their session there too.`;
}

function accessFields(site: Site, values: AccessFormValues, groupsInUse: string[], errors: FieldErrors): Html {
  const groups = [...new Set([...groupsInUse, ...values.groups])];
  return html`${picker({
    name: "group",
    label: "Groups",
    ...(site.admins.group !== undefined && { help: `Anyone in ${site.admins.group} can use this page.` }),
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

function formError(errors: FieldErrors): Part {
  return errors.form && html`<p class="notice error" role="alert">${prose(errors.form)}</p>`;
}

export interface PersonFormValues extends AccessFormValues {
  username: string;
  displayname: string;
  email: string;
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
${field({ name: "displayname", label: "Name", value: values.displayname, error: errors.displayname, autocomplete: "off", required: true, maxlength: 64 })}
${field({ name: "email", label: "Email", value: values.email, help: "Optional.", type: "email", error: errors.email, autocomplete: "off", maxlength: 254 })}
${accessFields(site, values, groupsInUse, errors)}
${site.features.credential === "password" && html`<fieldset class="choices">
<legend>Password</legend>
<label class="choice"><input type="radio" name="mode" value="temporary" id="mode-temporary"${values.mode === "temporary" && html` checked`}> Make a temporary one</label>
<label class="choice"><input type="radio" name="mode" value="typed" id="mode-typed"${values.mode === "typed" && html` checked`}> Type one</label>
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
}

export function editPage(frame: Frame & { session: Session }, site: Site, person: Person, groupsInUse: string[], values: DetailsFormValues, errors: FieldErrors): Html {
  return layout(
    frame,
    html`${back(personPath(person.username), person.displayname)}
<h1>Edit details</h1>
${formError(errors)}
<form class="card stack" method="post" action="${personPath(person.username, "/edit")}">
${csrfField(frame.session)}
<input type="hidden" name="version" value="${person.version}">
${field({ name: "displayname", label: "Name", value: values.displayname, error: errors.displayname, autocomplete: "off", required: true, maxlength: 64 })}
${field({ name: "email", label: "Email", value: values.email, help: "Optional.", type: "email", error: errors.email, autocomplete: "off", maxlength: 254 })}
${accessFields(site, values, groupsInUse, errors)}
<div class="actions"><button class="button primary">Save</button><a class="button quiet" href="${personPath(person.username)}">Cancel</a></div>
</form>`,
  );
}

export function passwordPage(frame: Frame & { session: Session }, person: Person, self: boolean, errors: FieldErrors): Html {
  return layout(
    frame,
    html`${back(personPath(person.username), person.displayname)}
<h1>Set password</h1>
${formError(errors)}
<form class="card stack" method="post" action="${personPath(person.username, "/password")}">
${csrfField(frame.session)}
<input type="hidden" name="version" value="${person.version}">
<p class="meta">${prose(self ? "Your current password stops working." : `For ${person.displayname}. Their current password stops working.`)}</p>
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
<p class="code secret">${password}</p>
<p class="meta">${prose(`Shown only once. Copy it now and pass it on.${site.features.temporaryExpires ? " They choose their own when they sign in with it." : ""}`)}</p>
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
<p class="code secret link">${link.url}</p>
<p class="meta">${prose("Shown only once. Anyone with it can sign in as them, so pass it on privately.")}${link.expires && html` It works until ${time(link.expires, now, { style: "at" })}.`}</p>
<div class="actions"><a class="button primary" href="${personPath(person.username)}">Done</a></div>
</section>`,
  );
}

// -------------------------------------------------------------- confirming

export interface Confirm {
  title: string;
  message: string;
  action: string;
  button: string;
  backHref: string;
  backLabel: string;
  /** When set, the person must type this to confirm. */
  typeToConfirm?: string;
  version?: string;
  error?: string | undefined;
}

export function confirmPage(frame: Frame & { session: Session }, c: Confirm): Html {
  return layout(
    frame,
    html`${back(c.backHref, c.backLabel)}
<h1>${c.title}</h1>
<form class="card stack" method="post" action="${c.action}">
${csrfField(frame.session)}
${c.version && html`<input type="hidden" name="version" value="${c.version}">`}
<p>${prose(c.message)}</p>
${c.typeToConfirm !== undefined && field({ name: "confirm", label: html`Type <code class="exact">${token(c.typeToConfirm, { hyphens: false })}</code> to confirm`, error: c.error, autocomplete: "off", required: true })}
<div class="actions"><button class="button danger confirm">${c.button}</button><a class="button quiet" href="${c.backHref}">Keep</a></div>
</form>`,
  );
}

// ------------------------------------------------------------------ other

export function messagePage(title: string, message: string, link?: { href: string; label: string }): Html {
  return layout(
    { title },
    html`<h1>${title}</h1>
<section class="card">
<p>${prose(message)}</p>
${link && html`<div class="actions"><a class="button primary" href="${link.href}">${link.label}</a></div>`}
</section>`,
  );
}

/**
 * The step after a successful sign-in. A refresh, not a redirect: when the
 * trip to the provider started on another site, the browser would still count a
 * redirect from here as cross-site and hold back the new SameSite=Strict
 * session cookie. A refresh starts a fresh navigation from this origin.
 */
export function signedInPage(): Html {
  return html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta http-equiv="refresh" content="0;url=/">
<title>Signed in · Accounts</title>
<link rel="stylesheet" href="/style.css">
</head>
<body>
<main class="column page"><p><a class="go" href="/">Continue</a></p></main>
</body>
</html>
`;
}
