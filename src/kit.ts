import type { IncomingMessage, ServerResponse } from "node:http";
import type { Admins } from "./admins.ts";
import type { Alerts } from "./alerts.ts";
import type { AppList } from "./apps.ts";
import type { AuditLog } from "./audit.ts";
import type { EndDates } from "./end-dates.ts";
import { lasts, LockoutError, mustKeep } from "./guard.ts";
import { HttpError, redirect } from "./http.ts";
import { ICONS, MARKS } from "./icons.ts";
import type { Login } from "./oidc.ts";
import { ConflictError, type Directory, NotFoundError, type Outcome, type Person, type Provider, ProviderError } from "./provider.ts";
import type { Session, SessionStore } from "./session.ts";
import type { Frame, NavLink, Site } from "./views/page.ts";

/** What the routes in routes/ share: what a request comes with, and how a change is reported and recorded. */

export interface AppDeps {
  /** The origin the browser sees, such as https://accounts.example.com. */
  publicOrigin: string;
  admins: Admins;
  provider: Provider;
  apps: AppList;
  audit: AuditLog;
  endDates: EndDates;
  alerts?: Alerts | undefined;
  /** Whether signing in here is refused without proof of a second factor. */
  checksSecondFactor: boolean;
  login: Login;
  sessions: SessionStore;
  stylesheet: Buffer;
  /** The PNG for a phone's home screen. */
  homeScreenIcon: Buffer;
  now?: () => Date;
  log?: (message: string) => void;
}

export interface Ctx {
  req: IncomingMessage;
  res: ServerResponse;
  session: Session;
  query: URLSearchParams;
  /** Empty for a GET. */
  form: URLSearchParams;
  ip: string;
  /** Read for this request, after any change before it was done. */
  directory: Directory;
  /** The admin whose session it is, as the directory has them. */
  me: Person;
}

export type Route = { method: "GET" | "POST"; pattern: RegExp; run: (ctx: Ctx, params: string[]) => Promise<void> };

export const CONFLICT = "This changed while you were here. This is the current version. Try again.";

/** A list of routes, and the two ways to add to it. */
export function router(): { routes: Route[]; get: (pattern: RegExp, run: Route["run"]) => void; post: (pattern: RegExp, run: Route["run"]) => void } {
  const routes: Route[] = [];
  return { routes, get: (pattern, run) => void routes.push({ method: "GET", pattern, run }), post: (pattern, run) => void routes.push({ method: "POST", pattern, run }) };
}

export type Kit = ReturnType<typeof createKit>;

export function createKit(deps: AppDeps) {
  const now = deps.now ?? (() => new Date());
  const log = deps.log ?? ((message: string) => console.error(message));
  const { provider, apps, audit, admins, endDates, alerts, sessions } = deps;
  const site: Site = { name: provider.name, features: provider.features, apps, admins };

  /** The links at the top, each with what the paths of its own page and of those below it look like. */
  const pages = [
    { href: "/", label: "People", icon: ICONS.people, section: /^\/(add$|people\/|$)/ },
    ...(apps.all.length > 0 ? [{ href: "/apps", label: "Apps", icon: ICONS.app, section: /^\/apps(\/|$)/ }] : []),
    { href: "/log", label: "Changes", icon: MARKS.history, section: /^\/(log|backups)(\/|$)/ },
    { href: "/setup", label: "Setup", icon: MARKS.sliders, section: /^\/setup(\/|$)/ },
  ];

  function frame(ctx: Ctx, title: string): Frame & { session: Session } {
    const flash = ctx.session.flash;
    ctx.session.flash = undefined;
    const path = ctx.req.url?.split("?")[0] ?? "";
    const canRefresh = ctx.req.method === "GET";
    // A page that led to itself. A saved form does too, but then there is a message to show.
    const refreshed = canRefresh && !flash && ctx.req.headers.referer === `${deps.publicOrigin}${ctx.req.url}`;
    return { title, session: ctx.session, flash, canRefresh, refreshed, nav: pages.map(({ href, label, icon, section }): NavLink => ({ href, label, icon, here: href === path ? "page" : section.test(path) && "section" })) };
  }

  function done(ctx: Ctx, location: string, text: string): void {
    ctx.session.flash = { kind: "good", text };
    redirect(ctx.res, location);
  }

  function refuse(ctx: Ctx, location: string, text: string): void {
    ctx.session.flash = { kind: "error", text };
    redirect(ctx.res, location);
  }

  /** A change in the audit log. A person is recorded by username and by the name they had at the time. */
  async function record(ctx: Ctx, action: string, target: string | Pick<Person, "username" | "displayname">, detail?: string): Promise<void> {
    const who = typeof target === "string" ? { target } : { target: target.username, name: target.displayname };
    await audit.record({ actor: ctx.session.user.username, action, ...who, ip: ctx.ip, ...(detail === undefined ? {} : { detail }) });
  }

  function namesOf(directory: Directory): Map<string, string> {
    return new Map(directory.people.map((person) => [person.username, person.displayname]));
  }

  /** What happened, and what else did, as one sentence. */
  function sentence(text: string, outcome: Outcome): string {
    if (!outcome.note) return `${text}.`;
    return `${text}, ${outcome.note.startsWith("but ") ? "" : "and "}${outcome.note}.`;
  }

  /**
   * A person named in the path, or a 404. Matched exactly, with no check on
   * the name's shape: a username made in the provider itself can be one this
   * app would not create, such as Guest.User, and is still theirs.
   */
  function personIn(directory: Directory, raw: string): Person {
    let username: string;
    try {
      username = decodeURIComponent(raw);
    } catch {
      throw new HttpError(404, "There is no such person.");
    }
    const person = directory.people.find((p) => p.username === username);
    if (!person) throw new HttpError(404, "There is no such person.");
    return person;
  }

  function isMe(ctx: Ctx, person: Person): boolean {
    return person.username === ctx.me.username;
  }

  /** Whether this person must be left with a second factor. */
  function keepOne(ctx: Ctx, person: Person): boolean {
    return mustKeep(person.username, ctx.me.username, admins);
  }

  /**
   * Runs a change and turns the errors a person can act on into a message
   * on the page they go back to. Anything else is a bug and becomes a 500.
   */
  async function attempt(ctx: Ctx, backTo: string, work: () => Promise<void>): Promise<void> {
    try {
      await work();
    } catch (error) {
      if (error instanceof ConflictError) return refuse(ctx, backTo, CONFLICT);
      if (error instanceof LockoutError || error instanceof NotFoundError) return refuse(ctx, backTo, error.message);
      if (error instanceof ProviderError) {
        if (error.log) log(error.log);
        return refuse(ctx, backTo, error.message);
      }
      throw error;
    }
  }

  /** What changed in the apps someone can open, if anything did. */
  async function recordApps(ctx: Ctx, target: Pick<Person, "username" | "displayname">, before: string[], after: string[]): Promise<void> {
    const [had, has] = [apps.of(before), apps.of(after)];
    const added = has.filter((app) => !had.includes(app)).map((app) => app.name);
    const removed = had.filter((app) => !has.includes(app)).map((app) => app.name);
    if (added.length + removed.length === 0) return;
    await record(ctx, "apps", target, [added.length > 0 && `added ${added.join(", ")}`, removed.length > 0 && `removed ${removed.join(", ")}`].filter(Boolean).join(", "));
  }

  /**
   * Whoever takes away the way in that others fall back on must have one of
   * their own that lasts, or nobody may be left with any. That way in is the
   * main admin's, or any other admin's while there is no main admin who
   * could sign in. A session here doesn't prove it: the provider can still
   * have them signed in from before their last second factor was removed.
   */
  async function needsOwnFactor(ctx: Ctx, others: Pick<Person, "username" | "groups">[]): Promise<void> {
    const main = ctx.directory.people.find((person) => person.username === admins.main && !person.disabled);
    const fallsBackOn = (person: Pick<Person, "username" | "groups">) => (main ? person.username === main.username : admins.includes(person));
    if (!others.some((person) => person.username !== ctx.me.username && fallsBackOn(person))) return;
    if (!(await provider.details(ctx.me)).factors?.some(lasts)) throw new LockoutError(`Add a second factor of your own in ${provider.name} first. Without one, there might be no admin left who can sign in.`);
  }

  /**
   * Ends someone's sessions here, apart from the one asking, after a change
   * to how they sign in. An admin whose last second factor is gone could
   * otherwise go on to remove everyone else's. And with Authelia, whose IDs
   * are usernames, a deleted admin would be back in once someone new is made
   * an admin under the same one.
   */
  function endSessions(ctx: Ctx, person: Person): void {
    sessions.destroyOthers(ctx.session, person.id);
  }

  /** Whether someone has become an admin or stopped being one, in words of its own, as no other change opens up as much. */
  async function recordAdmin(ctx: Ctx, target: Pick<Person, "username" | "displayname">, before: string[], after: string[]): Promise<void> {
    const [was, is] = [before, after].map((groups) => admins.includes({ username: target.username, groups }));
    if (was !== is) await record(ctx, is ? "admin" : "not-admin", target);
  }

  function field(ctx: Ctx, name: string): string {
    return ctx.form.get(name) ?? "";
  }

  return { checksSecondFactor: deps.checksSecondFactor, provider, apps, audit, admins, endDates, alerts, sessions, site, now, log, frame, done, refuse, record, recordAdmin, recordApps, namesOf, sentence, personIn, isMe, keepOne, attempt, needsOwnFactor, endSessions, field };
}
