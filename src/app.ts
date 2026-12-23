import type { IncomingMessage, ServerResponse } from "node:http";
import type { Admins } from "./admins.ts";
import type { AppList } from "./apps.ts";
import type { AuditLog } from "./audit.ts";
import { leavesAdmins, LockoutError, mustKeep, refuseLockout } from "./guard.ts";
import {
  appendCookie,
  clearCookie,
  cookie,
  HttpError,
  parseCookies,
  readForm,
  redirect,
  sendHtml,
  sendText,
  setSecurityHeaders,
} from "./http.ts";
import { LoginRefused, type Login } from "./oidc.ts";
import { temporaryPassword } from "./passwords.ts";
import { type Ban, ConflictError, type Directory, type NewPerson, NotFoundError, type Outcome, type Person, type Provider, ProviderError, TakenError } from "./provider.ts";
import { LOGIN_COOKIE, LOGIN_MS, sameSecret, SESSION_COOKIE, type Session, type SessionStore } from "./session.ts";
import * as check from "./validate.ts";
import * as views from "./views.ts";

export interface AppDeps {
  /** The origin the browser sees, such as https://accounts.example.com. */
  publicOrigin: string;
  admins: Admins;
  provider: Provider;
  apps: AppList;
  audit: AuditLog;
  login: Login;
  sessions: SessionStore;
  stylesheet: Buffer;
  now?: () => Date;
  log?: (message: string) => void;
}

export type Handler = (req: IncomingMessage, res: ServerResponse) => Promise<void>;

interface Ctx {
  req: IncomingMessage;
  res: ServerResponse;
  session: Session;
  /** Empty for a GET. */
  form: URLSearchParams;
  ip: string;
  /** Read for this request, after any change before it was done. */
  directory: Directory;
  /** The admin whose session it is, as the directory has them. */
  me: Person;
}

type Route = { method: "GET" | "POST"; pattern: RegExp; run: (ctx: Ctx, params: string[]) => Promise<void> };

const CONFLICT = "This changed while you were here. This is the current version. Try again.";

export function createApp(deps: AppDeps): Handler {
  const now = deps.now ?? (() => new Date());
  const log = deps.log ?? ((message: string) => console.error(message));
  const host = new URL(deps.publicOrigin).host;
  const { provider, apps: appList, audit, sessions, admins } = deps;
  const site: views.Site = { name: provider.name, features: provider.features, apps: appList, admins };

  // ------------------------------------------------------------- helpers

  function frame(ctx: Ctx, title: string): { title: string; session: Session; flash: Session["flash"] } {
    const flash = ctx.session.flash;
    ctx.session.flash = undefined;
    return { title, session: ctx.session, flash };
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

  function personPath(username: string, rest = ""): string {
    return `/people/${encodeURIComponent(username)}${rest}`;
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

  function field(ctx: Ctx, name: string): string {
    return ctx.form.get(name) ?? "";
  }

  function accessFrom(ctx: Ctx): views.AccessFormValues {
    return { groups: ctx.form.getAll("group"), newGroups: field(ctx, "newgroups"), apps: ctx.form.getAll("app") };
  }

  /** Every group there is, apart from the apps' own. */
  function plainGroups(directory: Directory): string[] {
    return appList.others(directory.groups);
  }

  async function recordApps(ctx: Ctx, target: Pick<Person, "username" | "displayname">, before: string[], after: string[]): Promise<void> {
    const [had, has] = [appList.of(before), appList.of(after)];
    const added = has.filter((app) => !had.includes(app)).map((app) => app.name);
    const removed = had.filter((app) => !has.includes(app)).map((app) => app.name);
    if (added.length + removed.length === 0) return;
    await record(ctx, "apps", target, [added.length > 0 && `added ${added.join(", ")}`, removed.length > 0 && `removed ${removed.join(", ")}`].filter(Boolean).join(", "));
  }

  /**
   * One change at a time, so two sent at once can't both pass a check that
   * only one of them should, such as for the admin's last second factor.
   */
  let changes: Promise<void> = Promise.resolve();
  function inTurn(work: () => Promise<void>): Promise<void> {
    const result = changes.then(work);
    changes = result.catch(() => {});
    return result;
  }

  // -------------------------------------------------------------- routes

  const routes: Route[] = [];
  const get = (pattern: RegExp, run: Route["run"]) => routes.push({ method: "GET", pattern, run });
  const post = (pattern: RegExp, run: Route["run"]) => routes.push({ method: "POST", pattern, run });

  get(/^\/$/, async (ctx) => {
    const [overview, recent] = await Promise.all([provider.overview(ctx.directory), audit.recent(6)]);
    sendHtml(ctx.res, 200, views.homePage(frame(ctx, "People"), site, { people: ctx.directory.people, overview, recent, me: ctx.me.username, now: now() }));
  });

  get(/^\/log$/, async (ctx) => {
    sendHtml(ctx.res, 200, views.logPage(frame(ctx, "Changes"), await audit.recent(views.LOG_SHOWN + 1), namesOf(ctx.directory), now()));
  });

  // ------------------------------------------------------------- adding
  // The form lives outside /people/, so /people/<name> always means that
  // person, even one whose username is "new".

  get(/^\/add$/, async (ctx) => {
    sendHtml(ctx.res, 200, views.addPage(frame(ctx, "Add person"), site, ctx.directory.version, plainGroups(ctx.directory), { username: "", displayname: "", email: "", groups: [], newGroups: "", apps: [], mode: "temporary" }, {}));
  });

  post(/^\/add$/, async (ctx) => {
    const current = ctx.directory;
    const values: views.PersonFormValues = {
      username: field(ctx, "username"),
      displayname: field(ctx, "displayname"),
      email: field(ctx, "email"),
      ...accessFrom(ctx),
      mode: field(ctx, "mode") === "typed" ? "typed" : "temporary",
    };
    const byLink = provider.features.credential === "link";
    const username = check.username(values.username);
    const displayname = check.displayName(values.displayname);
    const email = check.email(values.email);
    const groups = check.groups(appList, values.groups, values.newGroups, plainGroups(current));
    const apps = check.apps(appList, values.apps);
    const password = values.mode === "typed" && !byLink ? check.newPassword(field(ctx, "password"), field(ctx, "password2")) : ({ ok: true, value: temporaryPassword() } as const);
    const errors: views.FieldErrors = {
      username: username.ok ? undefined : username.error,
      displayname: displayname.ok ? undefined : displayname.error,
      email: email.ok ? undefined : email.error,
      groups: groups.ok ? undefined : groups.error,
      apps: apps.ok ? undefined : apps.error,
      ...(password.ok ? {} : { [password.field]: password.error }),
    };
    const show = async (status: number, extra: views.FieldErrors) => {
      const directory = await provider.directory();
      sendHtml(ctx.res, status, views.addPage(frame(ctx, "Add person"), site, directory.version, plainGroups(directory), values, { ...errors, ...extra }));
    };
    if (!username.ok || !displayname.ok || !email.ok || !groups.ok || !apps.ok || !password.ok) return show(422, {});

    if (current.people.some((p) => p.username === username.value)) return show(422, { username: "That username is taken." });
    if (current.version !== field(ctx, "version")) return show(409, { form: CONFLICT });

    const person: NewPerson = {
      username: username.value,
      displayname: displayname.value,
      email: email.value,
      groups: [...groups.value, ...apps.value],
      password: byLink ? undefined : password.value,
      temporary: values.mode === "temporary",
    };
    let outcome: Outcome;
    try {
      outcome = await provider.add(person, field(ctx, "version"));
    } catch (error) {
      if (error instanceof TakenError) return show(422, { username: error.message });
      if (error instanceof ConflictError) return show(409, { form: CONFLICT });
      if (error instanceof ProviderError) {
        if (error.log) log(error.log);
        return show(503, { form: error.message });
      }
      throw error;
    }
    await record(ctx, "add", person, outcome.detail);
    await recordApps(ctx, person, [], person.groups);
    const path = personPath(person.username);
    // The link is made from its own page, so a reload here can't make another.
    if (byLink) return done(ctx, path, sentence(`Added ${person.displayname}`, { ...outcome, note: outcome.note ?? "but they can’t sign in until you give them a sign\u2011in link" }));
    if (person.temporary) {
      if (outcome.note) ctx.session.flash = { kind: "good", text: sentence("Added", outcome) };
      // Shown in this response and never stored, so it appears exactly once.
      // A reload would post again and be refused, as the username is taken now.
      sendHtml(ctx.res, 200, views.temporaryPasswordPage(frame(ctx, "Added"), site, person, password.value, true));
      return;
    }
    done(ctx, path, sentence(`Added ${person.displayname}`, outcome));
  });

  // ------------------------------------------------------------- one person

  get(/^\/people\/([^/]+)$/, async (ctx, [raw = ""]) => {
    const person = personIn(ctx.directory, raw);
    const details = await provider.details(person);
    sendHtml(ctx.res, 200, views.personPage(frame(ctx, person.displayname), site, { person, details, me: ctx.me.username, now: now() }));
  });

  get(/^\/people\/([^/]+)\/edit$/, async (ctx, [raw = ""]) => {
    const person = personIn(ctx.directory, raw);
    const values = { displayname: person.displayname, email: person.email ?? "", groups: appList.others(person.groups), newGroups: "", apps: appList.of(person.groups).map((app) => app.id) };
    sendHtml(ctx.res, 200, views.editPage(frame(ctx, "Edit details"), site, person, plainGroups(ctx.directory), values, {}));
  });

  post(/^\/people\/([^/]+)\/edit$/, async (ctx, [raw = ""]) => {
    const person = personIn(ctx.directory, raw);
    const values = { displayname: field(ctx, "displayname"), email: field(ctx, "email"), ...accessFrom(ctx) };
    const displayname = check.displayName(values.displayname);
    const email = check.email(values.email);
    const groups = check.groups(appList, values.groups, values.newGroups, plainGroups(ctx.directory));
    const apps = check.apps(appList, values.apps);
    if (!displayname.ok || !email.ok || !groups.ok || !apps.ok) {
      const errors = { displayname: displayname.ok ? undefined : displayname.error, email: email.ok ? undefined : email.error, groups: groups.ok ? undefined : groups.error, apps: apps.ok ? undefined : apps.error };
      sendHtml(ctx.res, 422, views.editPage(frame(ctx, "Edit details"), site, person, plainGroups(ctx.directory), values, errors));
      return;
    }
    // The groups they keep stay in the order they had, so a save changes only what it means to.
    const wanted = [...groups.value, ...apps.value];
    const after = [...person.groups.filter((group) => wanted.includes(group)), ...wanted.filter((group) => !person.groups.includes(group))];
    if (leavesAdmins(person, after, ctx.me.username, admins)) {
      sendHtml(ctx.res, 422, views.editPage(frame(ctx, "Edit details"), site, person, plainGroups(ctx.directory), values, { groups: `You can’t take yourself out of ${admins.group}. Another admin can.` }));
      return;
    }
    await attempt(ctx, personPath(person.username), async () => {
      try {
        await provider.update(person, { displayname: displayname.value, email: email.value, groups: after }, field(ctx, "version"));
      } catch (error) {
        if (!(error instanceof ConflictError)) throw error;
        // The form is shown again with what was typed, against the current version.
        const fresh = await provider.directory();
        sendHtml(ctx.res, 409, views.editPage(frame(ctx, "Edit details"), site, personIn(fresh, raw), plainGroups(fresh), values, { form: CONFLICT }));
        return;
      }
      const target = { username: person.username, displayname: displayname.value };
      await record(ctx, "edit", target);
      await recordApps(ctx, target, person.groups, after);
      done(ctx, personPath(person.username), "Saved.");
    });
  });

  if (provider.features.credential === "password") {
    get(/^\/people\/([^/]+)\/password$/, async (ctx, [raw = ""]) => {
      const person = personIn(ctx.directory, raw);
      sendHtml(ctx.res, 200, views.passwordPage(frame(ctx, "Set password"), person, isMe(ctx, person), {}));
    });

    post(/^\/people\/([^/]+)\/password$/, async (ctx, [raw = ""]) => {
      const person = personIn(ctx.directory, raw);
      const password = check.newPassword(field(ctx, "password"), field(ctx, "password2"));
      if (!password.ok) {
        sendHtml(ctx.res, 422, views.passwordPage(frame(ctx, "Set password"), person, isMe(ctx, person), { [password.field]: password.error }));
        return;
      }
      if (person.version !== field(ctx, "version")) {
        sendHtml(ctx.res, 409, views.passwordPage(frame(ctx, "Set password"), person, isMe(ctx, person), { form: CONFLICT }));
        return;
      }
      await attempt(ctx, personPath(person.username), async () => {
        await provider.setPassword(person, password.value, false, field(ctx, "version"));
        await record(ctx, "set-password", person);
        done(ctx, personPath(person.username), "Password set.");
      });
    });

    get(/^\/people\/([^/]+)\/temporary-password$/, async (ctx, [raw = ""]) => {
      const person = personIn(ctx.directory, raw);
      sendHtml(
        ctx.res,
        200,
        views.confirmPage(frame(ctx, "Make temporary password"), {
          title: "Make a temporary password?",
          message: `${isMe(ctx, person) ? "Your" : "Their"} current password stops working. The new one is shown once, for you to pass on.`,
          action: personPath(person.username, "/temporary-password"),
          button: "Make temporary password",
          backHref: personPath(person.username),
          backLabel: person.displayname,
          version: person.version,
        }),
      );
    });

    post(/^\/people\/([^/]+)\/temporary-password$/, async (ctx, [raw = ""]) => {
      const person = personIn(ctx.directory, raw);
      const password = temporaryPassword();
      await attempt(ctx, personPath(person.username), async () => {
        await provider.setPassword(person, password, true, field(ctx, "version"));
        await record(ctx, "temporary-password", person);
        sendHtml(ctx.res, 200, views.temporaryPasswordPage(frame(ctx, "Temporary password"), site, person, password, false));
      });
    });
  } else {
    post(/^\/people\/([^/]+)\/sign-in-link$/, async (ctx, [raw = ""]) => {
      const person = personIn(ctx.directory, raw);
      await attempt(ctx, personPath(person.username), async () => {
        if (!provider.signInLink) throw new Error(`${provider.name} makes no sign-in links`);
        const link = await provider.signInLink(person);
        await record(ctx, "sign-in-link", person);
        // Shown in this response and never stored, like a temporary password.
        sendHtml(ctx.res, 200, views.linkPage(frame(ctx, "Sign\u2011in link"), person, link, now()));
      });
    });
  }

  for (const disabled of [true, false]) {
    post(new RegExp(`^/people/([^/]+)/${disabled ? "disable" : "enable"}$`), async (ctx, [raw = ""]) => {
      const person = personIn(ctx.directory, raw);
      await attempt(ctx, personPath(person.username), async () => {
        if (disabled) refuseLockout(person.username, ctx.me.username, admins, "disable");
        await provider.setDisabled(person, disabled, field(ctx, "version"));
        await record(ctx, disabled ? "disable" : "enable", person);
        done(ctx, personPath(person.username), `${disabled ? "Disabled" : "Enabled"} ${person.displayname}.`);
      });
    });
  }

  function deleteConfirm(person: Person, error?: string): views.Confirm {
    return {
      title: "Delete this person?",
      message: `Their account and second factors are deleted. ${provider.features.deleteWarning} This can’t be undone.`,
      action: personPath(person.username, "/delete"),
      button: "Delete person",
      backHref: personPath(person.username),
      backLabel: person.displayname,
      typeToConfirm: person.username,
      version: person.version,
      error,
    };
  }

  get(/^\/people\/([^/]+)\/delete$/, async (ctx, [raw = ""]) => {
    const person = personIn(ctx.directory, raw);
    await attempt(ctx, personPath(person.username), async () => {
      refuseLockout(person.username, ctx.me.username, admins, "delete");
      sendHtml(ctx.res, 200, views.confirmPage(frame(ctx, "Delete person"), deleteConfirm(person)));
    });
  });

  post(/^\/people\/([^/]+)\/delete$/, async (ctx, [raw = ""]) => {
    const person = personIn(ctx.directory, raw);
    if (field(ctx, "confirm").trim() !== person.username) {
      sendHtml(ctx.res, 422, views.confirmPage(frame(ctx, "Delete person"), deleteConfirm(person, "That doesn’t match. Type it exactly as shown.")));
      return;
    }
    await attempt(ctx, personPath(person.username), async () => {
      refuseLockout(person.username, ctx.me.username, admins, "delete");
      const outcome = await provider.remove(person, field(ctx, "version"));
      await record(ctx, "delete", person, outcome.detail);
      const report = outcome.note?.startsWith("but ") ? refuse : done;
      report(ctx, "/", sentence(`Deleted ${person.displayname}`, outcome));
    });
  });

  // ------------------------------------------------------------- second factors

  function factorId(raw: string): string {
    try {
      return decodeURIComponent(raw);
    } catch {
      throw new HttpError(404, "There is no such second factor.");
    }
  }

  get(/^\/people\/([^/]+)\/factors\/([^/]+)\/delete$/, async (ctx, [raw = "", rawId = ""]) => {
    const person = personIn(ctx.directory, raw);
    const id = factorId(rawId);
    const factor = (await provider.details(person)).factors?.find((f) => f.id === id);
    if (!factor) throw new HttpError(404, "There is no such second factor.");
    const what = views.factorWord(factor);
    sendHtml(
      ctx.res,
      200,
      views.confirmPage(frame(ctx, `Remove ${what}`), {
        title: `Remove ${what}?`,
        message: factor.kind === "totp" ? `${isMe(ctx, person) ? "Your" : "Their"} authenticator app codes stop working. This can’t be undone.` : `“${factor.name}” stops working. This can’t be undone.`,
        action: personPath(person.username, `/factors/${encodeURIComponent(factor.id)}/delete`),
        button: `Remove ${what}`,
        backHref: personPath(person.username),
        backLabel: person.displayname,
      }),
    );
  });

  post(/^\/people\/([^/]+)\/factors\/([^/]+)\/delete$/, async (ctx, [raw = "", rawId = ""]) => {
    const person = personIn(ctx.directory, raw);
    const id = factorId(rawId);
    await attempt(ctx, personPath(person.username), async () => {
      const factor = await provider.removeFactor(person, id, keepOne(ctx, person));
      await record(ctx, factor.kind === "totp" ? "delete-totp" : factor.kind === "passkey" ? "delete-passkey" : "delete-factor", person, factor.kind === "totp" ? undefined : factor.name);
      done(ctx, personPath(person.username), factor.kind === "totp" ? "Removed the authenticator app." : `Removed ${views.factorWord(factor)} “${factor.name}”.`);
    });
  });

  get(/^\/people\/([^/]+)\/passkeys\/delete$/, async (ctx, [raw = ""]) => {
    const person = personIn(ctx.directory, raw);
    const count = (await provider.details(person)).factors?.filter((factor) => factor.kind === "passkey").length ?? 0;
    if (count === 0) return refuse(ctx, personPath(person.username), "There are no passkeys to remove.");
    sendHtml(
      ctx.res,
      200,
      views.confirmPage(frame(ctx, "Remove all passkeys"), {
        title: "Remove all passkeys?",
        message: `All ${count} of ${isMe(ctx, person) ? "your" : "their"} passkeys stop working. This can’t be undone.`,
        action: personPath(person.username, "/passkeys/delete"),
        button: "Remove all passkeys",
        backHref: personPath(person.username),
        backLabel: person.displayname,
      }),
    );
  });

  post(/^\/people\/([^/]+)\/passkeys\/delete$/, async (ctx, [raw = ""]) => {
    const person = personIn(ctx.directory, raw);
    await attempt(ctx, personPath(person.username), async () => {
      const count = await provider.removePasskeys(person, keepOne(ctx, person));
      await record(ctx, "delete-passkeys", person, String(count));
      done(ctx, personPath(person.username), `Removed ${count === 1 ? "1 passkey" : `${count} passkeys`}.`);
    });
  });

  // ------------------------------------------------------------- bans

  post(/^\/bans\/(user|ip)\/([A-Za-z0-9-]{1,64})\/lift$/, async (ctx, [kind = "", id = ""]) => {
    await attempt(ctx, "/", async () => {
      const target = await provider.liftBan(kind as Ban["kind"], id);
      // A user ban names the person, an address ban only the address.
      const person = kind === "user" ? ctx.directory.people.find((p) => p.username === target) : undefined;
      await record(ctx, "lift-ban", person ?? target, kind);
      done(ctx, "/", `Lifted the ban on ${person?.displayname ?? target}.`);
    });
  });

  // ------------------------------------------------------------- signing in and out

  /**
   * Whether the browser is opening a page, by Fetch Metadata. A browser that
   * sends none of it is taken as opening one, so it can still sign in. A page
   * loaded ahead of time, in case it is opened, is not one yet.
   */
  function isNavigation(req: IncomingMessage): boolean {
    if (!Object.keys(req.headers).some((name) => name.startsWith("sec-fetch-"))) return true;
    if (String(req.headers["sec-purpose"] ?? "").includes("prefetch")) return false;
    return req.headers["sec-fetch-mode"] === "navigate";
  }

  /** An admin by their username, if they are one now and not disabled. */
  function adminIn(directory: Directory, username: string): Person | undefined {
    const person = directory.people.find((p) => p.username === username);
    return person && !person.disabled && admins.includes(person) ? person : undefined;
  }

  function endSession(session: Session, res: ServerResponse): void {
    sessions.destroy(session.id);
    appendCookie(res, clearCookie(SESSION_COOKIE, "Strict"));
  }

  async function startLogin(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // An image, a fetch or a prefetch would otherwise start a sign-in of its
    // own and replace the login cookie of one already under way.
    if (!isNavigation(req)) return sendText(res, 401, "Sign in first.");
    let start;
    try {
      start = await deps.login.begin();
    } catch (error) {
      log(`sign-in: ${(error as Error).message}`);
      sendHtml(res, 503, views.messagePage("Can’t sign in", `${provider.name} isn’t answering. Try again in a minute.`, { href: "/auth/login", label: "Try again" }));
      return;
    }
    const pending = sessions.startLogin(start.state, start.nonce, start.codeVerifier);
    appendCookie(res, cookie(LOGIN_COOKIE, pending.id, { sameSite: "Lax", maxAgeSeconds: LOGIN_MS / 1000 }));
    redirect(res, start.url.href);
  }

  async function finishLogin(url: URL, res: ServerResponse, cookies: Map<string, string>, ip: string): Promise<void> {
    const pending = sessions.takeLogin(cookies.get(LOGIN_COOKIE));
    appendCookie(res, clearCookie(LOGIN_COOKIE, "Lax"));
    if (!pending) {
      sendHtml(res, 400, views.messagePage("Sign\u2011in expired", "That sign\u2011in took too long or was already used. Start again.", { href: "/auth/login", label: "Sign in" }));
      return;
    }
    let identity;
    try {
      // Built on the public origin from the path and query alone, so the
      // request can't choose the host openid-client sees.
      identity = await deps.login.finish(new URL(url.pathname + url.search, deps.publicOrigin), pending);
    } catch (error) {
      if (error instanceof LoginRefused) {
        sendHtml(res, 403, views.messagePage("Can’t sign in", error.message));
        return;
      }
      log(`sign-in refused: ${(error as Error).name}: ${(error as Error).message}`);
      sendHtml(res, 400, views.messagePage("Sign\u2011in failed", `${provider.name}’s answer didn’t check out, so you’re not signed in.`, { href: "/auth/login", label: "Try again" }));
      return;
    }
    // The provider's own access policy should refuse everyone else already.
    // This is the app's own check, in case that policy is ever changed or
    // was never made.
    const { username, sub } = identity;
    const person = adminIn(await provider.directory(), username);
    if (!person || !admins.matches(username, sub)) {
      await audit.record({ actor: username, action: "sign-in-refused", target: username, ip });
      sendHtml(res, 403, views.messagePage("Can’t sign in", "Only an admin can use this page."));
      return;
    }
    // A new ID at every sign-in, so no ID seen before it is ever trusted after.
    sessions.destroy(cookies.get(SESSION_COOKIE));
    const session = sessions.create({ id: person.id, username, sub });
    appendCookie(res, cookie(SESSION_COOKIE, session.id, { sameSite: "Strict" }));
    await audit.record({ actor: username, action: "sign-in", target: username, name: person.displayname, ip });
    sendHtml(res, 200, views.signedInPage());
  }

  // ------------------------------------------------------------- dispatch

  function clientIp(req: IncomingMessage): string {
    // The reverse proxy should replace any X-Forwarded-For a client sends with
    // the address it saw. Only ever shown, never trusted.
    const forwarded = req.headers["x-forwarded-for"];
    const first = (Array.isArray(forwarded) ? forwarded[0] : forwarded)?.split(",")[0]?.trim();
    return (first || req.socket.remoteAddress || "").slice(0, 64);
  }

  async function dispatch(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method ?? "";
    if (method !== "GET" && method !== "POST") {
      res.setHeader("Allow", "GET, POST");
      return sendText(res, 405, "Only GET and POST.");
    }
    // Only a path. A target such as //evil.example/auth/callback, the same
    // with a backslash, or an absolute URL names a host of its own once parsed.
    const target = req.url ?? "";
    const url = /^\/(?![/\\])/.test(target) ? URL.parse(target, "http://placeholder") : null;
    if (url?.host !== "placeholder") return sendText(res, 400, "Bad request.");
    const path = url.pathname;

    // The health check comes from inside the container, by IP, before the host check.
    if (path === "/healthz" && method === "GET") return sendText(res, 200, "ok");

    // Anything not addressed to the public name, such as a DNS rebinding
    // attempt against the local port, is refused.
    if (req.headers.host !== host) return sendText(res, 421, "Wrong host.");

    if (path === "/style.css" && method === "GET") {
      res.writeHead(200, { "Content-Type": "text/css; charset=utf-8", "Content-Length": deps.stylesheet.length });
      res.end(deps.stylesheet);
      return;
    }
    if (path === "/favicon.ico") return sendText(res, 404, "Not found.");

    const cookies = parseCookies(req.headers.cookie);
    const ip = clientIp(req);

    if (method === "POST") {
      // An exact match, not a prefix or a suffix: a form posted from any
      // other origin, including another subdomain, carries a different one.
      if (req.headers.origin !== deps.publicOrigin) return sendText(res, 403, "This form came from another site.");
      const site = req.headers["sec-fetch-site"];
      if (site !== undefined && site !== "same-origin") return sendText(res, 403, "This form came from another site.");
    }

    if (method === "GET" && path === "/auth/callback") return finishLogin(url, res, cookies, ip);
    if (method === "GET" && path === "/signed-out") {
      return sendHtml(res, 200, views.messagePage("Signed out", `You’re signed out of Accounts. ${provider.name} still has you signed in for your other apps.`, { href: "/auth/login", label: "Sign in" }));
    }

    const session = sessions.get(cookies.get(SESSION_COOKIE));
    if (method === "GET" && path === "/auth/login") return session ? redirect(res, "/") : startLogin(req, res);

    if (!session) {
      if (method === "GET") return startLogin(req, res);
      if (path === "/auth/logout") return redirect(res, "/signed-out");
      return sendHtml(res, 403, views.messagePage("Signed out", "Your session ended, so nothing changed. Sign in and try again.", { href: "/auth/login", label: "Sign in" }));
    }

    let form = new URLSearchParams();
    if (method === "POST") {
      form = await readForm(req);
      if (!sameSecret(form.get("csrf") ?? "", session.csrf)) return sendText(res, 403, "This form is out of date. Go back, reload, and try again.");
    }

    if (method === "POST" && path === "/auth/logout") {
      endSession(session, res);
      await audit.record({ actor: session.user.username, action: "sign-out", target: session.user.username, ip });
      return redirect(res, "/signed-out");
    }

    for (const route of routes) {
      if (route.method !== method) continue;
      const match = route.pattern.exec(path);
      if (!match) continue;
      const run = async () => {
        const directory = await provider.directory();
        // Checked on every request, so whoever stops being an admin is out at once, however new their session is.
        const me = adminIn(directory, session.user.username);
        if (!me || me.id !== session.user.id) {
          endSession(session, res);
          return sendHtml(res, 403, views.messagePage("Signed out", "Your account isn’t an admin any more."));
        }
        return route.run({ req, res, session, form, ip, directory, me }, match.slice(1));
      };
      return method === "POST" ? inTurn(run) : run();
    }
    throw new HttpError(404, "There’s nothing here.");
  }

  return async (req, res) => {
    setSecurityHeaders(res);
    try {
      await dispatch(req, res);
    } catch (error) {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (error instanceof HttpError) {
        // A body that was cut off may still be arriving. Close the connection
        // rather than read the rest of it.
        if (error.status === 413) res.setHeader("Connection", "close");
        sendHtml(res, error.status, views.messagePage(error.status === 404 ? "Not found" : "Can’t do that", error.message, { href: "/", label: "Go to people" }));
        return;
      }
      if (error instanceof ProviderError) {
        // A page needed the provider and could not read it.
        log(error.log ?? `${provider.name}: ${error.message}`);
        sendHtml(res, 503, views.messagePage(`Can’t read ${provider.name}`, error.message, { href: "/", label: "Try again" }));
        return;
      }
      log(`error: ${(error as Error).stack ?? String(error)}`);
      sendHtml(res, 500, views.messagePage("Something went wrong", "The server hit an error. Check the container’s log.", { href: "/", label: "Go to people" }));
    }
  };
}
