import type { IncomingMessage, ServerResponse } from "node:http";
import { alertFor } from "./alerts.ts";
import { ITSELF } from "./audit.ts";
import { dayOf } from "./format.ts";
import { appendCookie, clearCookie, cookie, HttpError, parseCookies, readForm, redirect, sendHtml, sendText, setSecurityHeaders } from "./http.ts";
import { type AppDeps, createKit } from "./kit.ts";
import { APP_NAME, LOGO } from "./logo.ts";
import { LoginRefused } from "./oidc.ts";
import { type Directory, type Person, ProviderError } from "./provider.ts";
import { appRoutes } from "./routes/apps.ts";
import { backupRoutes } from "./routes/backups.ts";
import { changeRoutes } from "./routes/changes.ts";
import { peopleRoutes } from "./routes/people.ts";
import { setupRoutes } from "./routes/setup.ts";
import { LOGIN_COOKIE, LOGIN_MS, sameSecret, SESSION_COOKIE, type Session } from "./session.ts";
import { messagePage, signedInPage } from "./views/page.ts";

export interface App {
  handle: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
  /** What the app does with nobody asking. Called every minute, and never throws. */
  tick: () => Promise<void>;
}

/**
 * The server: who is asking, whether they may, and which route answers. The
 * pages and changes themselves are in routes/.
 */
export function createApp(deps: AppDeps): App {
  const host = new URL(deps.publicOrigin).host;
  /** What anyone may load, signed in or not. */
  const files = new Map([
    ["/style.css", { type: "text/css; charset=utf-8", content: deps.stylesheet }],
    ["/icon.svg", { type: "image/svg+xml", content: Buffer.from(LOGO.value) }],
    ["/icon.png", { type: "image/png", content: deps.homeScreenIcon }],
  ]);
  const { sessions } = deps;
  const kit = createKit(deps);
  const { provider, admins, audit, endDates, alerts, now, log } = kit;
  const routes = [...peopleRoutes(kit), ...appRoutes(kit), ...changeRoutes(kit), ...backupRoutes(kit), ...setupRoutes(kit)];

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

  /** Those with a last day who weren't there at the last look. */
  let missing = new Set<string>();

  /** Disables everyone whose last day is over. One that fails is tried again the next time. */
  async function endAccounts(): Promise<void> {
    if (endDates.due(dayOf(now())).length === 0) return;
    await inTurn(async () => {
      const missed = missing;
      missing = new Set();
      for (const id of endDates.due(dayOf(now()))) {
        // Read again for each, as disabling the one before can change the version.
        const person = (await provider.directory()).people.find((p) => p.id === id);
        try {
          // An admin's account could be the only way in, so someone made one since stays.
          const keep = person && admins.includes(person);
          // A provider that lists people a page at a time can leave someone out when another is deleted meanwhile. Gone twice is gone.
          if (!person && !missed.has(id)) {
            missing.add(id);
            continue;
          }
          if (person && !person.disabled) {
            if (!keep) await provider.setDisabled(person, true, person.version);
            await audit.record({ actor: ITSELF, action: keep ? "not-ended" : "ended", target: person.username, name: person.displayname });
          }
          if (!person) log(`last day of ${id}: dropped, as there is no such account any more`);
          await endDates.set(id, undefined);
        } catch (error) {
          log(`last day of ${person?.username ?? id}: ${(error instanceof ProviderError && error.log) || (error as Error).message}`);
        }
      }
    });
  }

  if (alerts) {
    audit.listen((entry) => {
      const text = alertFor(entry);
      if (text) alerts.send(text);
    });
  }

  /** What was already there at the last look. Undefined before the first, which only takes stock, so a restart repeats nothing. */
  let known: Set<string> | undefined;

  /** Sends an alert for each new ban, and for a code someone is waiting for. */
  async function watch(): Promise<void> {
    if (!alerts || !provider.news) return;
    const { bans, code } = await provider.news();
    const news = new Map(bans.map((ban) => [`${ban.kind} ${ban.id}`, `${provider.name} banned ${ban.kind === "ip" ? "the address " : ""}${ban.target}: ${ban.reason}`]));
    // Without the code itself: it lets someone change a second factor, and alerts can be read by others.
    if (code) news.set(`code ${code.recipient} ${code.dateText}`, `${provider.name} has ${code.code ? "a one\u2011time code" : "a message"} for ${code.recipient || "someone"}. It’s on the Accounts page.`);
    for (const [key, text] of news) if (known && !known.has(key)) alerts.send(text);
    known = new Set(news.keys());
  }

  /** The last failure of each job, so one that goes on isn't logged every minute. */
  const failing = new Map<string, string>();

  async function tick(): Promise<void> {
    for (const [job, work] of Object.entries({ "last days": endAccounts, alerts: watch })) {
      try {
        await work();
        failing.delete(job);
      } catch (error) {
        const why = (error instanceof ProviderError && error.log) || (error as Error).message;
        if (failing.get(job) !== why) log(`${job}: ${why}`);
        failing.set(job, why);
      }
    }
  }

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

  function sessionEnded(res: ServerResponse): void {
    sendHtml(res, 403, messagePage("Signed out", "Your session ended, so nothing changed. Sign in and try again.", { href: "/auth/login", label: "Sign in" }));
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
      sendHtml(res, 503, messagePage("Can’t sign in", `${provider.name} isn’t answering. Try again in a minute.`, { href: "/auth/login", label: "Try again" }));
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
      sendHtml(res, 400, messagePage("Sign\u2011in expired", "That sign\u2011in took too long or was already used. Start again.", { href: "/auth/login", label: "Sign in" }));
      return;
    }
    let identity;
    try {
      // Built on the public origin from the path and query alone, so the
      // request can't choose the host openid-client sees.
      identity = await deps.login.finish(new URL(url.pathname + url.search, deps.publicOrigin), pending);
    } catch (error) {
      if (error instanceof LoginRefused) {
        sendHtml(res, 403, messagePage("Can’t sign in", error.message));
        return;
      }
      log(`sign-in refused: ${(error as Error).name}: ${(error as Error).message}`);
      sendHtml(res, 400, messagePage("Sign\u2011in failed", `${provider.name}’s answer didn’t check out, so you’re not signed in.`, { href: "/auth/login", label: "Try again" }));
      return;
    }
    // The provider's own access policy should refuse everyone else already.
    // This is the app's own check, in case that policy is ever changed or
    // was never made.
    const { username, sub } = identity;
    const person = adminIn(await provider.directory(), username);
    if (!person || !admins.matches(username, sub)) {
      await audit.record({ actor: username, action: "sign-in-refused", target: username, ip });
      sendHtml(res, 403, messagePage("Can’t sign in", "Only an admin can use this page."));
      return;
    }
    // A new ID at every sign-in, so no ID seen before it is ever trusted after.
    sessions.destroy(cookies.get(SESSION_COOKIE));
    const session = sessions.create({ id: person.id, username, sub });
    appendCookie(res, cookie(SESSION_COOKIE, session.id, { sameSite: "Strict" }));
    await audit.record({ actor: username, action: "sign-in", target: username, name: person.displayname, ip });
    sendHtml(res, 200, signedInPage());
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

    const file = method === "GET" ? files.get(path) : undefined;
    if (file) {
      res.writeHead(200, { "Content-Type": file.type, "Content-Length": file.content.length });
      res.end(file.content);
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
      return sendHtml(res, 200, messagePage("Signed out", `You’re signed out of ${APP_NAME}. ${provider.name} still has you signed in for your other apps.`, { href: "/auth/login", label: "Sign in" }));
    }

    const session = sessions.get(cookies.get(SESSION_COOKIE));
    if (method === "GET" && path === "/auth/login") return session ? redirect(res, "/") : startLogin(req, res);

    if (!session) {
      if (method === "GET") return startLogin(req, res);
      if (path === "/auth/logout") return redirect(res, "/signed-out");
      return sessionEnded(res);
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
        // It can have ended while this request was still arriving or waiting its turn.
        if (sessions.get(session.id) !== session) return sessionEnded(res);
        const directory = await provider.directory();
        // Checked on every request, so whoever stops being an admin is out at once, however new their session is.
        const me = adminIn(directory, session.user.username);
        if (!me || me.id !== session.user.id) {
          endSession(session, res);
          return sendHtml(res, 403, messagePage("Signed out", "Your account isn’t an admin any more."));
        }
        return route.run({ req, res, session, query: url.searchParams, form, ip, directory, me }, match.slice(1));
      };
      return method === "POST" ? inTurn(run) : run();
    }
    throw new HttpError(404, "There’s nothing here.");
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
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
        sendHtml(res, error.status, messagePage(error.status === 404 ? "Not found" : "Can’t do that", error.message, { href: "/", label: "Go to people" }));
        return;
      }
      if (error instanceof ProviderError) {
        // A page needed the provider and could not read it.
        log(error.log ?? `${provider.name}: ${error.message}`);
        sendHtml(res, 503, messagePage(`Can’t read ${provider.name}`, error.message, { href: "/", label: "Try again" }));
        return;
      }
      log(`error: ${(error as Error).stack ?? String(error)}`);
      sendHtml(res, 500, messagePage("Something went wrong", "The server hit an error. Check the container’s log.", { href: "/", label: "Go to people" }));
    }
  }

  return { handle, tick };
}
