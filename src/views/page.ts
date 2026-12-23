import type { Admins } from "../admins.ts";
import type { AppList } from "../apps.ts";
import { ago, at, capitalize, fullTime } from "../format.ts";
import { Html, html, type Part } from "../html.ts";
import { groupIcon, MARKS } from "../icons.ts";
import { APP_NAME, LOGO, VIOLET } from "../logo.ts";
import type { Features, Person } from "../provider.ts";
import type { Flash, Session } from "../session.ts";

/**
 * What every page is made of, as HTML with no script but the one in copy.ts. Copy is short and plain: headings
 * name the thing, buttons say what they do, and help text says only what
 * someone would otherwise get wrong. A compound in the copy, such as
 * sign\u2011in, takes a non-breaking hyphen, so a line never ends on half
 * of it.
 */

/** The same on every page: the provider, by name and by what it can do, the apps, and who is an admin. */
export interface Site {
  /** The provider's name, such as Authelia. */
  name: string;
  features: Features;
  apps: AppList;
  admins: Admins;
}

export interface Frame {
  title: string;
  session?: Session | undefined;
  flash?: Flash | undefined;
  /**
   * Whether the page has a refresh button, which an app on a home screen has
   * no other way to do. Not on the answer to a form: that may show a password
   * once, which a refresh would lose.
   */
  canRefresh?: boolean;
  /** Whether the page was just refreshed, so the button can show that something happened. */
  refreshed?: boolean;
  /** The links at the top, for someone signed in. */
  nav?: readonly NavLink[] | undefined;
}

export interface NavLink {
  href: string;
  label: string;
  icon: Html;
  /** Whether the page being shown is the one it leads to, or one below that. */
  here: "page" | "section" | false;
}

/** What every page's head has. The two names are what a phone puts under the icon on its home screen. */
function commonHead(title: string): Html {
  return html`<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="light dark">
<meta name="theme-color" content="${VIOLET}">
<title>${title} · ${APP_NAME}</title>
<meta name="application-name" content="${APP_NAME}">
<meta name="apple-mobile-web-app-title" content="${APP_NAME}">
<link rel="icon" type="image/svg+xml" sizes="any" href="/icon.svg">
<link rel="apple-touch-icon" href="/icon.png">
<link rel="stylesheet" href="/style.css">`;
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
${commonHead(frame.title)}
</head>
<body>
<div class="top-edge"></div>
<header class="bar"><div class="column bar-row">
<a class="brand" href="/">${LOGO}${APP_NAME}</a>
${frame.nav && html`<nav class="nav" aria-label="Pages">${frame.nav.map(({ href, label, icon, here }) => html`<a href="${href}"${here && html` aria-current="${here === "page" ? "page" : "true"}"`}>${icon}${label}</a>`)}</nav>`}
${session && html`<div class="bar-end">${frame.canRefresh && html`<a class="button quiet${frame.refreshed && " refreshed"}" href="" aria-label="Refresh">${MARKS.refresh}</a>`}<form method="post" action="/auth/logout">${csrfField(session)}<button class="button quiet">Sign out</button></form></div>`}
</div></header>
<main class="column page">
${head}
${frame.flash && notice(frame.flash.kind, message(frame.flash.text), "status")}
${body}
</main>
</body>
</html>
`;
}

export function csrfField(session: Session): Html {
  return html`<input type="hidden" name="csrf" value="${session.csrf}">`;
}

/** A time inside a sentence. `capital` capitalizes it when it starts a fact of its own. */
export function time(date: Date | undefined, now: Date, options: { style?: "ago" | "at"; capital?: boolean } = {}): Html {
  if (!date) return html`<span>${options.capital ? "Unknown time" : "at an unknown time"}</span>`;
  const words = options.style === "at" ? at(date, now) : ago(date, now);
  return html`<time datetime="${date.toISOString()}" title="${fullTime(date)}">${options.capital ? capitalize(words) : words}</time>`;
}

/** Short facts in one line, split by dots that never start a wrapped line (see .dots in the stylesheet). */
export function dots(facts: Part[], className = "meta"): Html {
  const shown = facts.filter((fact) => fact !== false && fact !== null && fact !== undefined && fact !== "");
  return html`<span class="${className} dots">${shown.map((fact) => html`<span>${fact}</span>`)}</span>`;
}

/** A short fact with an icon to spot it by. A longer one wraps under its own words, not under the icon. */
export function fact(icon: Html, words: Part, className = ""): Html {
  return html`<span class="fact${className && ` ${className}`}">${icon}<span>${words}</span></span>`;
}

/** Facts with icons in one row. The icons set them apart, so there are no dots. */
export function factRow(facts: (Html | false | undefined)[]): Html {
  return html`<span class="meta fact-row">${facts.filter((one) => one)}</span>`;
}

/** What just happened, or what is wrong, in a box above what it is about. */
export function notice(kind: "good" | "warn" | "error", words: Part, role?: "status" | "alert"): Html {
  return html`<p class="notice ${kind}"${role && html` role="${role}"`}>${kind === "good" ? MARKS.check : MARKS.alert}<span>${words}</span></p>`;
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
export function token(text: string, options: { hyphens?: boolean } = {}): Html {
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
export function prose(text: string): string {
  return text.replace(/ (\S+)$/, "\u00a0$1");
}

/** A message from the server, as prose, with any address in it wrapping like a token. */
export function message(text: string): Html {
  return html`${prose(text).split(/( )/).map((word) => (/[@:]./.test(word) ? token(word) : word))}`;
}

export function back(href: string, label: string): Html {
  return html`<a class="back" href="${href}"><span class="chevron" aria-hidden="true"></span>${label}</a>`;
}

export interface Chip {
  name: string;
  icon: Html;
}

export function chips(label: string, items: readonly Chip[]): Html {
  if (items.length === 0) return html``;
  return html`<ul class="chips" aria-label="${label}">${items.map((item) => html`<li class="chip">${item.icon}${token(item.name)}</li>`)}</ul>`;
}

export function groupChips({ apps }: Site, groups: string[]): Chip[] {
  return apps.others(groups).map((group) => ({ name: group, icon: groupIcon(group) }));
}

export function personPath(username: string, rest = ""): string {
  return `/people/${encodeURIComponent(username)}${rest}`;
}

export function problemNotice(problem: string | undefined): Part {
  return problem && notice("warn", prose(problem));
}

/** What sets someone apart, after their name. */
export function badges({ admins }: Site, person: Person, me: string): Html {
  const role = person.username === me ? "You" : admins.includes(person) && "Admin";
  return html`${(role || person.disabled) && html` <span class="badges">${role && html`<span class="badge">${role}</span>`}${person.disabled && html`<span class="badge warn">Disabled</span>`}</span>`}`;
}

/** Someone named in a change or a ban: by display name while they have one, or as recorded with the change. */
export function nameOf(username: string, names: ReadonlyMap<string, string>, recorded?: string): Part {
  return names.get(username) ?? recorded ?? token(username);
}

/** "A", "A and B" or "A, B and C". */
export function listed(names: string[]): string {
  return names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

// ------------------------------------------------------------------ forms

export interface FieldErrors {
  [field: string]: string | undefined;
}

export interface FieldOptions {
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
  /** Whether a phone's keyboard starts each word with a capital, as for a person's name. */
  capitalize?: boolean;
}

export function field(o: FieldOptions): Html {
  const id = `field-${o.name}`;
  const described = [o.help && `${id}-help`, o.error && `${id}-error`].filter(Boolean).join(" ");
  return html`<div class="field">
<label for="${id}">${o.label}</label>
${o.help && html`<p class="help" id="${id}-help">${prose(o.help)}</p>`}
<input id="${id}" name="${o.name}" type="${o.type ?? "text"}"${o.value !== undefined && html` value="${o.value}"`}${o.autocomplete && html` autocomplete="${o.autocomplete}"`}${o.inputmode && html` inputmode="${o.inputmode}"`}${o.maxlength && html` maxlength="${String(o.maxlength)}"`}${o.required && html` required`}${o.placeholder && html` placeholder="${o.placeholder}"`}${described && html` aria-describedby="${described}"`}${o.error && html` aria-invalid="true"`} autocapitalize="${o.capitalize ? "words" : "off"}" spellcheck="false">
${o.error && html`<p class="field-error" id="${id}-error">${prose(o.error)}</p>`}
</div>`;
}

export interface PickerOption extends Chip {
  value: string;
}

/**
 * A dropdown that picks any number of things, with no script. Closed, it
 * reads as a field holding a chip for each one picked. Open, the same
 * checkboxes become a list to tick. The stylesheet switches between the two
 * by whether its details element is open. The boxes it hides are still sent
 * with the form, so what is picked never depends on what is showing.
 */
export function picker(o: { name: string; label: string; help?: string; options: readonly PickerOption[]; picked: readonly string[]; extra?: Part; error?: string | undefined }): Html {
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

/** Above a form that was sent back. A marked field can be far below what a phone shows first, so the top says so too. */
export function formError(errors: FieldErrors): Part {
  const words = errors.form ?? (Object.values(errors).some(Boolean) && "Not saved. Fix what’s marked below.");
  return words && notice("error", prose(words), "alert");
}

// -------------------------------------------------------------- confirming

export interface Confirm {
  title: string;
  message: string;
  action: string;
  button: string;
  backHref: string;
  backLabel: string;
  /** For a change that takes nothing away for good, so the button is not a warning and there is nothing to keep. */
  gentle?: boolean;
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
<div class="actions"><button class="button ${c.gentle ? "primary" : "danger confirm"}">${c.button}</button><a class="button quiet" href="${c.backHref}">${c.gentle ? "Cancel" : "Keep"}</a></div>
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
${commonHead("Signed in")}
<meta http-equiv="refresh" content="0;url=/">
</head>
<body>
<main class="column page"><p><a class="go" href="/">Continue</a></p></main>
</body>
</html>
`;
}
