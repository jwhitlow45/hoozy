import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import { addPersonRecords, APPS } from "../fixtures/build.ts";
import { CONTENT_SECURITY_POLICY, COPY_PAGE_POLICY } from "../src/http.ts";
import { hashPassword } from "../src/providers/authelia/hash.ts";
import { addPerson } from "../src/providers/authelia/users-file.ts";
import { LOGIN_COOKIE, SESSION_COOKIE } from "../src/session.ts";
import { cookieFor, HISTORY_TABLES, ORIGIN, postForm, recordsOf, request, startApp, type TestApp } from "./helpers.ts";

let app: TestApp;
before(async () => {
  app = await startApp();
});
after(() => app.close());

async function versionOf(): Promise<string> {
  return (await app.users.read()).version;
}

// ------------------------------------------------------------------ headers and methods

test("every response carries the security headers, errors included", async () => {
  const session = app.signIn();
  for (const response of [
    await request(app.port, { path: "/log", headers: cookieFor(session) }),
    await request(app.port, { path: "/nothing-here", headers: cookieFor(session) }),
    await request(app.port, { path: "/" }),
    await request(app.port, { method: "PUT", path: "/" }),
    await request(app.port, { path: "/style.css" }),
    await request(app.port, { path: "/icon.svg" }),
  ]) {
    assert.equal(response.headers["content-security-policy"], CONTENT_SECURITY_POLICY);
    assert.equal(response.headers["x-content-type-options"], "nosniff");
    assert.equal(response.headers["referrer-policy"], "same-origin");
    assert.equal(response.headers["cache-control"], "no-store");
    assert.equal(response.headers["cross-origin-opener-policy"], "same-origin");
    assert.match(String(response.headers["strict-transport-security"]), /max-age=31536000/);
  }
  assert.doesNotMatch(CONTENT_SECURITY_POLICY, /script-src/, "no script source at all, so default-src 'none' applies");
  assert.equal(COPY_PAGE_POLICY.replace(/; script-src 'sha256-[\w+/]{43}='$/, ""), CONTENT_SECURITY_POLICY, "one script more, and nothing else");
  assert.match(CONTENT_SECURITY_POLICY, /default-src 'none'/);
  assert.match(CONTENT_SECURITY_POLICY, /frame-ancestors 'none'/);
});

test("the pages hold no script and no inline style", async () => {
  const session = app.signIn();
  for (const path of ["/people/alex", "/add", "/people/robin/edit", "/people/robin/password", "/people/robin/temporary-password", "/people/robin/delete", "/log"]) {
    const { status, body } = await request(app.port, { path, headers: cookieFor(session) });
    assert.equal(status, 200, path);
    assert.doesNotMatch(body, /<script|javascript:|\son[a-z]+=|style=/i, path);
  }
});

test("a page with something to copy may run the script that copies it, and no other", async () => {
  const own = await startApp();
  try {
    const session = own.signIn();
    const home = () => request(own.port, { path: "/", headers: cookieFor(session) });
    const made = await postForm(own.port, "/people/robin/temporary-password", session, { version: (await own.users.read()).version });
    for (const { headers, body } of [await home(), made]) {
      const scripts = [...body.matchAll(/<script\b([^>]*)>([^]*?)<\/script>/g)];
      assert.equal(scripts.length, 1);
      assert.equal(scripts[0]![1], "", "nothing loaded from elsewhere");
      assert.equal(headers["content-security-policy"], `${CONTENT_SECURITY_POLICY}; script-src 'sha256-${createHash("sha256").update(scripts[0]![2]!).digest("base64")}'`);
      assert.match(body, /<p class="code[^"]*">[^<]+<\/p><button class="button copy"[^>]* hidden>[^]*?<\/button><script>/, "the script finds the button before it, and the value before that");
      assert.doesNotMatch(body.replace(scripts[0]![0], ""), /<script|javascript:|\son[a-z]+=|style=/i);
    }
    writeFileSync(own.fixture.notificationFile, "");
    const empty = await home();
    assert.doesNotMatch(empty.body, /<script|class="button copy"/);
    assert.equal(empty.headers["content-security-policy"], CONTENT_SECURITY_POLICY);
  } finally {
    await own.close();
  }
});

test("only GET and POST", async () => {
  for (const method of ["PUT", "DELETE", "PATCH", "HEAD", "OPTIONS"]) {
    const { status, headers } = await request(app.port, { method, path: "/" });
    assert.equal(status, 405, method);
    if (method !== "HEAD") assert.equal(headers.allow, "GET, POST");
  }
});

test("a request for another host is refused", async () => {
  const { status } = await request(app.port, { path: "/", headers: { host: "127.0.0.1:9092" } });
  assert.equal(status, 421);
  assert.equal((await request(app.port, { path: "/healthz", headers: { host: "127.0.0.1:3000" } })).status, 200, "the health check works by IP");
});

// ------------------------------------------------------------------ signing in

test("without a session a page sends you to sign in, with a Lax login cookie", async () => {
  const response = await request(app.port, { path: "/people/alex" });
  assert.equal(response.status, 303);
  assert.equal(response.headers.location, "https://auth.test/authorize?client_id=accounts");
  const setCookie = String(response.headers["set-cookie"]);
  assert.match(setCookie, new RegExp(`^${LOGIN_COOKIE}=[A-Za-z0-9_-]{43}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=600$`));
});

test("only opening a page starts a sign-in, so nothing else replaces the login cookie", async () => {
  const navigate = await request(app.port, { path: "/people/alex", headers: { "sec-fetch-mode": "navigate", "sec-fetch-dest": "document", "sec-fetch-site": "none" } });
  assert.equal(navigate.status, 303);
  assert.match(String(navigate.headers["set-cookie"]), new RegExp(`^${LOGIN_COOKIE}=`));
  const others: Record<string, string>[] = [
    { "sec-fetch-mode": "no-cors", "sec-fetch-dest": "image", "sec-fetch-site": "cross-site" },
    { "sec-fetch-mode": "cors", "sec-fetch-dest": "empty", "sec-fetch-site": "same-origin" },
    { "sec-fetch-dest": "document" },
    { "sec-fetch-mode": "navigate", "sec-fetch-dest": "document", "sec-purpose": "prefetch;prerender" },
  ];
  for (const headers of others) {
    for (const path of ["/people/alex", "/auth/login"]) {
      const response = await request(app.port, { path, headers });
      assert.equal(response.status, 401, `${path} ${JSON.stringify(headers)}`);
      assert.equal(response.headers["set-cookie"], undefined, `${path} ${JSON.stringify(headers)}`);
    }
  }
});

test("the callback makes a new session with a Strict cookie, and the login cookie works once", async () => {
  const start = await request(app.port, { path: "/auth/login" });
  const loginCookie = String(start.headers["set-cookie"]).split(";")[0]!;
  const old = app.signIn();
  const callback = await request(app.port, { path: "/auth/callback?code=c&state=s", headers: { cookie: `${loginCookie}; ${SESSION_COOKIE}=${old.id}` } });
  assert.equal(callback.status, 200);
  assert.match(callback.body, /<meta http-equiv="refresh" content="0;url=\/">/);
  const cookies = callback.headers["set-cookie"] ?? [];
  const session = cookies.find((c) => c.startsWith(`${SESSION_COOKIE}=`));
  assert.match(String(session), /; Path=\/; Secure; HttpOnly; SameSite=Strict$/);
  const id = String(session).split(";")[0]!.split("=")[1]!;
  assert.notEqual(id, old.id, "a fresh ID");
  assert.equal(app.sessions.get(old.id), undefined, "the session from before is gone");
  assert.ok(app.sessions.get(id));
  assert.ok(cookies.some((c) => c.startsWith(`${LOGIN_COOKIE}=;`) && c.includes("Max-Age=0")), "login cookie cleared");

  const replay = await request(app.port, { path: "/auth/callback?code=c&state=s", headers: { cookie: loginCookie } });
  assert.equal(replay.status, 400, "the same login cookie cannot finish a second sign-in");
});

test("the callback URL is built on the public origin, and a target that names a host is refused", async () => {
  const seen: string[] = [];
  const own = await startApp({
    login: {
      async begin() {
        return { url: new URL("https://auth.test/authorize"), state: "s", nonce: "n", codeVerifier: "v" };
      },
      async finish(callbackUrl) {
        seen.push(callbackUrl.href);
        return { sub: "sub-alex", username: "alex" };
      },
    },
  });
  try {
    for (const path of ["//evil.example/auth/callback?code=c&state=s", "/\\evil.example/auth/callback?code=c&state=s", "http://evil.example/auth/callback?code=c&state=s", "//placeholder/auth/callback?code=c&state=s", "/\\placeholder/auth/callback?code=c&state=s", "//", "*"]) {
      const response = await request(own.port, { path });
      assert.equal(response.status, 400, path);
      assert.equal(response.headers["set-cookie"], undefined, path);
    }
    const start = await request(own.port, { path: "/auth/login" });
    const loginCookie = String(start.headers["set-cookie"]).split(";")[0]!;
    const callback = await request(own.port, { path: "/auth/callback?code=c&state=s", headers: { cookie: loginCookie } });
    assert.equal(callback.status, 200);
    assert.deepEqual(seen, [`${ORIGIN}/auth/callback?code=c&state=s`]);
  } finally {
    await own.close();
  }
});

test("a refused sign-in makes no session", async () => {
  const refusing = await startApp({
    login: {
      async begin() {
        return { url: new URL("https://auth.test/authorize"), state: "s", nonce: "n", codeVerifier: "v" };
      },
      async finish() {
        const { LoginRefused } = await import("../src/oidc.ts");
        throw new LoginRefused("Sign in with a second factor.");
      },
    },
  });
  try {
    const start = await request(refusing.port, { path: "/auth/login" });
    const loginCookie = String(start.headers["set-cookie"]).split(";")[0]!;
    const callback = await request(refusing.port, { path: "/auth/callback?code=c&state=s", headers: { cookie: loginCookie } });
    assert.equal(callback.status, 403);
    assert.match(callback.body, /Sign in with a second\sfactor/);
    assert.ok(!(callback.headers["set-cookie"] ?? []).some((c) => c.startsWith(`${SESSION_COOKIE}=`) && !c.includes("Max-Age=0")));
    assert.equal(refusing.sessions.size, 0);
  } finally {
    await refusing.close();
  }
});

test("signing out ends the session and clears the cookie", async () => {
  const session = app.signIn();
  const response = await postForm(app.port, "/auth/logout", session, {});
  assert.equal(response.status, 303);
  assert.equal(response.headers.location, "/signed-out");
  assert.ok((response.headers["set-cookie"] ?? []).some((c) => c.startsWith(`${SESSION_COOKIE}=;`) && c.includes("Max-Age=0")));
  assert.equal(app.sessions.get(session.id), undefined);
});

// ------------------------------------------------------------------ CSRF and Origin

test("a POST without the exact Origin is refused before anything happens", async () => {
  const session = app.signIn();
  const version = await versionOf();
  const fields = { version };
  for (const origin of [undefined, "null", "https://evil.test", "https://accounts.test.evil.test", "http://accounts.test", "https://auth.test", `${ORIGIN}/`]) {
    const headers: Record<string, string> = origin === undefined ? {} : { origin };
    const response = await postForm(app.port, "/people/robin/disable", session, fields, origin === undefined ? { origin: "" } : headers);
    assert.equal(response.status, 403, String(origin));
  }
  assert.equal((await app.users.read()).people.find((p) => p.username === "robin")?.disabled, false);
});

test("a POST from another site by Sec-Fetch-Site is refused even with a matching Origin", async () => {
  const session = app.signIn();
  const response = await postForm(app.port, "/people/robin/disable", session, { version: await versionOf() }, { "sec-fetch-site": "same-site" });
  assert.equal(response.status, 403);
});

test("a POST without the session's CSRF token is refused", async () => {
  const session = app.signIn();
  const other = app.signIn();
  const version = await versionOf();
  for (const csrf of ["", "wrong", other.csrf]) {
    const response = await postForm(app.port, "/people/robin/disable", session, { version, csrf });
    assert.equal(response.status, 403, csrf);
  }
  assert.equal((await app.users.read()).people.find((p) => p.username === "robin")?.disabled, false);
});

test("a POST without a session is refused", async () => {
  const response = await postForm(app.port, "/people/robin/disable", undefined, { version: await versionOf(), csrf: "x" });
  assert.equal(response.status, 403);
});

test("only urlencoded forms, and nothing over 128 KiB", async () => {
  const session = app.signIn();
  const json = await request(app.port, { method: "POST", path: "/add", body: "{}", headers: { "content-type": "application/json", origin: ORIGIN, ...cookieFor(session) } });
  assert.equal(json.status, 415);
  const large = await postForm(app.port, "/add", session, { displayname: "x".repeat(129 * 1024) });
  assert.equal(large.status, 413);
});

// ------------------------------------------------------------------ changes

test("adding a person with a typed password", async () => {
  const session = app.signIn();
  const response = await postForm(app.port, "/add", session, {
    version: await versionOf(),
    username: "newbie",
    displayname: "New <b>Person</b>",
    email: "newbie@example.com",
    group: "household",
    newgroups: "media, garage",
    app: ["sonarr", "nextcloud"],
    mode: "typed",
    password: "a long enough password",
    password2: "a long enough password",
  });
  assert.equal(response.status, 303);
  assert.equal(response.headers.location, "/people/newbie");
  const page = await request(app.port, { path: "/people/newbie", headers: cookieFor(session) });
  assert.match(page.body, /New &lt;b&gt;Person&lt;\/b&gt;/, "escaped on the way out");
  assert.match(page.body, /Added New\s&lt;b&gt;Person&lt;\/b&gt;\./);
  assert.deepEqual((await app.users.read()).people.find((p) => p.username === "newbie")?.groups, ["household", "media", "garage", "app-nextcloud", "app-sonarr"]);
  assert.match(readFileSync(app.fixture.usersFile, "utf8"), /newbie:\n {4}displayname: 'New <b>Person<\/b>'\n {4}password: '\$argon2id\$v=19\$m=65536,t=3,p=4\$/);
});

test("adding a person with a temporary password shows it once", async () => {
  const session = app.signIn();
  const response = await postForm(app.port, "/add", session, { version: await versionOf(), username: "temp", displayname: "Temp", email: "", mode: "temporary" });
  assert.equal(response.status, 200);
  const shown = /<p class="code secret">([^<]+)<\/p>/.exec(response.body)?.[1];
  assert.match(String(shown), /^[A-Za-z2-9]{5}(-[A-Za-z2-9]{5}){3}$/);
  assert.doesNotMatch(readFileSync(app.fixture.usersFile, "utf8"), new RegExp(String(shown)), "only the hash is stored");
  assert.doesNotMatch(readFileSync(app.audit.path, "utf8"), new RegExp(String(shown)), "and the audit log never has it");
});

test("the edit form shows each group in use and each app, ticked where the person has it", async () => {
  const own = await startApp();
  try {
    const page = await request(own.port, { path: "/people/robin/edit", headers: cookieFor(own.signIn()) });
    const boxes = (name: string) => [...page.body.matchAll(new RegExp(`<input type="checkbox" name="${name}" value="([^"]+)"( checked)?>`, "g"))].map((m) => [m[1], m[2] !== undefined]);
    const groups = boxes("group");
    assert.deepEqual(groups.filter(([, on]) => on), [["household", true]]);
    assert.ok(groups.some(([name]) => name === "admins"), "a group only someone else is in is offered");
    assert.ok(groups.some(([name]) => name === "app-jellyfin"), "the group of an app no longer listed can still be taken away");
    assert.ok(!groups.some(([name]) => name === "app-nextcloud"), "a listed app's group is not offered as a group");
    assert.deepEqual(boxes("app").filter(([, on]) => on).map(([id]) => id), ["home-assistant", "nextcloud", "sonarr"]);
    assert.equal(boxes("app").length, APPS.all.length);
  } finally {
    await own.close();
  }
});

test("saving apps changes only those groups, keeps the file's order, and logs what was given and taken away", async () => {
  const own = await startApp();
  try {
    const session = own.signIn();
    const save = async (app: string[], group: string[]) => postForm(own.port, "/people/robin/edit", session, { version: (await own.users.read()).version, displayname: "Robin", email: "", group, app });
    const groups = async () => (await own.users.read()).people.find((p) => p.username === "robin")?.groups;
    assert.equal((await save(["nextcloud", "radarr", "home-assistant"], ["household"])).status, 303);
    assert.deepEqual(await groups(), ["household", "app-home-assistant", "app-nextcloud", "app-radarr"]);
    const entries = await own.audit.recent(2);
    assert.deepEqual(entries.map((e) => [e.action, e.detail]), [["apps", "added Radarr, removed Sonarr"]], "no edit entry when only apps changed");

    assert.equal((await save(["nextcloud", "radarr", "home-assistant"], [])).status, 303);
    assert.deepEqual(await groups(), ["app-home-assistant", "app-nextcloud", "app-radarr"]);
    assert.equal((await own.audit.recent(1))[0]?.action, "edit", "no apps entry when no app changed");

    const before = readFileSync(own.fixture.usersFile, "utf8");
    const unknown = await save(["portainer"], []);
    assert.equal(unknown.status, 422);
    assert.match(unknown.body, /Pick apps from the\slist\./);
    const smuggled = await save([], ["app-navidrome"]);
    assert.equal(smuggled.status, 422);
    assert.match(smuggled.body, /Pick Navidrome under Apps\sinstead\./);
    assert.equal(readFileSync(own.fixture.usersFile, "utf8"), before);
  } finally {
    await own.close();
  }
});

test("a temporary password is made only from its confirm page", async () => {
  const session = app.signIn();
  const before = readFileSync(app.fixture.usersFile, "utf8");
  const confirm = await request(app.port, { path: "/people/robin/temporary-password", headers: cookieFor(session) });
  assert.equal(confirm.status, 200);
  assert.match(confirm.body, /Their current password will stop working\./);
  assert.match(confirm.body, /<button class="button primary">Generate temporary password<\/button><a [^>]*>Cancel</, "it takes nothing away for good, so it is not red");
  assert.equal(readFileSync(app.fixture.usersFile, "utf8"), before, "the confirm page changes nothing");
  const made = await postForm(app.port, "/people/robin/temporary-password", session, { version: await versionOf() });
  assert.equal(made.status, 200);
  assert.match(made.body, /<p class="code secret">/);
  assert.notEqual(readFileSync(app.fixture.usersFile, "utf8"), before);
});

test("a bad form comes back with messages and what was typed", async () => {
  const session = app.signIn();
  const response = await postForm(app.port, "/add", session, { version: await versionOf(), username: "Bad Name", displayname: "", email: "nope", newgroups: "ok, Not-OK", mode: "typed", password: "short", password2: "short" });
  assert.equal(response.status, 422);
  assert.match(response.body, /value="Bad Name"/);
  assert.match(response.body, /Use only lowercase letters, digits, dots, dashes and\sunderscores\./);
  assert.match(response.body, /Enter a\sname\./);
  assert.match(response.body, /Enter an email address/);
  assert.match(response.body, /isn’t a valid group/);
  assert.match(response.body, /Use at least 12\scharacters\./);
  assert.match(response.body, /aria-invalid="true"/);
});

test("adding a username clears what Authelia still kept under it from before", async () => {
  const own = await startApp();
  try {
    const session = own.signIn();
    const identifier = "44444444-4444-4444-8444-444444444444";
    addPersonRecords(own.fixture.dbFile, "lodger", identifier);
    const added = await postForm(own.port, "/add", session, { version: (await own.users.read()).version, username: "lodger", displayname: "Lodger", email: "", mode: "typed", password: "a long enough password", password2: "a long enough password" });
    assert.equal(added.status, 303);
    for (const [table, rows] of recordsOf(own.fixture.dbFile, "lodger", identifier)) {
      if (!HISTORY_TABLES.includes(table)) assert.equal(rows, 0, table);
    }
    const page = await request(own.port, { path: "/people/lodger", headers: cookieFor(session) });
    assert.match(page.body, /Added Lodger, and cleared what Authelia still kept under this username from\sbefore\./);
    assert.doesNotMatch(page.body, /Old phone/, "the old passkey is gone");
    assert.match(page.body, /None yet\. Authelia asks for one/);
    const entry = (await own.audit.recent(1))[0];
    assert.equal(entry?.action, "add");
    assert.match(String(entry?.detail), /^cleared .*webauthn_credentials 1.*user_opaque_identifier 1/);
  } finally {
    await own.close();
  }
});

test("an add refused because someone else added that username first leaves their records alone", async () => {
  const own = await startApp();
  try {
    const session = own.signIn();
    const identifier = "55555555-5555-4555-8555-555555555555";
    addPersonRecords(own.fixture.dbFile, "lodger", identifier);
    const records = [...recordsOf(own.fixture.dbFile, "lodger", identifier)];
    const { version } = await own.users.read();
    // The other add lands right after the form's own checks read the file.
    const read = own.users.read.bind(own.users);
    own.users.read = async () => {
      own.users.read = read;
      const snapshot = await read();
      await own.users.change(snapshot.version, addPerson({ username: "lodger", displayname: "First Lodger", email: undefined, groups: [], passwordHash: await hashPassword("some other password") }));
      return snapshot;
    };
    const refused = await postForm(own.port, "/add", session, { version, username: "lodger", displayname: "Lodger", email: "", mode: "typed", password: "a long enough password", password2: "a long enough password" });
    assert.equal(refused.status, 409);
    assert.deepEqual([...recordsOf(own.fixture.dbFile, "lodger", identifier)], records, "nothing was cleared");
    assert.equal((await own.users.read()).people.find((p) => p.username === "lodger")?.displayname, "First Lodger");
  } finally {
    await own.close();
  }
});

test("an add is refused with the file untouched when clearing the old records fails", async () => {
  const own = await startApp();
  try {
    const session = own.signIn();
    const before = readFileSync(own.fixture.usersFile, "utf8");
    own.db.forgetPerson = () => {
      throw new Error("database is locked");
    };
    const response = await postForm(own.port, "/add", session, { version: (await own.users.read()).version, username: "lodger", displayname: "Lodger", email: "", mode: "temporary" });
    assert.equal(response.status, 503);
    assert.match(response.body, /Authelia’s database can’t be changed right now, so nobody was\sadded\./);
    assert.equal(readFileSync(own.fixture.usersFile, "utf8"), before);
  } finally {
    await own.close();
  }
});

test("an add is refused while Authelia's database can't be changed", async () => {
  for (const problem of ["a newer schema", "a missing file"] as const) {
    const own = await startApp();
    try {
      if (problem === "a missing file") rmSync(own.fixture.dbFile);
      else {
        const db = new DatabaseSync(own.fixture.dbFile);
        db.prepare("INSERT INTO migrations (applied, version_before, version_after, application_version) VALUES ('2026-12-22 12:00:00', 29, 30, 'v4.40.0')").run();
        db.close();
      }
      const session = own.signIn();
      const before = readFileSync(own.fixture.usersFile, "utf8");
      const response = await postForm(own.port, "/add", session, { version: (await own.users.read()).version, username: "lodger", displayname: "Lodger", email: "", mode: "temporary" });
      assert.equal(response.status, 503, problem);
      assert.match(response.body, /Authelia’s database can’t be changed right now, so nobody was\sadded\./, problem);
      assert.match(response.body, /value="Lodger"/, "what was typed is kept");
      assert.equal(readFileSync(own.fixture.usersFile, "utf8"), before, problem);
    } finally {
      await own.close();
    }
  }
});

test("a person named new is that person's page, not the add form", async () => {
  const session = app.signIn();
  const added = await postForm(app.port, "/add", session, { version: await versionOf(), username: "new", displayname: "Newt", email: "", mode: "typed", password: "a long enough password", password2: "a long enough password" });
  assert.equal(added.headers.location, "/people/new");
  const page = await request(app.port, { path: "/people/new", headers: cookieFor(session) });
  assert.equal(page.status, 200);
  assert.match(page.body, /<h1[^>]*>Newt<\/h1>/);
  const edited = await postForm(app.port, "/people/new/edit", session, { version: await versionOf(), displayname: "Newton", email: "" });
  assert.equal(edited.status, 303);
  assert.equal((await app.users.read()).people.find((p) => p.username === "new")?.displayname, "Newton");
  const deleted = await postForm(app.port, "/people/new/delete", session, { version: await versionOf(), confirm: "new" });
  assert.equal(deleted.status, 303);
  assert.ok(!(await app.users.read()).people.some((p) => p.username === "new"));
});

test("an edit from a stale page is refused, and the page comes back with the current file", async () => {
  const session = app.signIn();
  const stale = await versionOf();
  writeFileSync(app.fixture.usersFile, readFileSync(app.fixture.usersFile, "utf8").replace("'Robin'", "'Robin Elsewhere'"));
  const response = await postForm(app.port, "/people/robin/edit", session, { version: stale, displayname: "Mine", email: "", group: "household" });
  assert.equal(response.status, 409);
  assert.match(response.body, /This changed while you were here/);
  assert.match(readFileSync(app.fixture.usersFile, "utf8"), /'Robin Elsewhere'/);
  assert.match(response.body, /value="Mine"/, "what was typed is kept");
  assert.match(response.body, new RegExp(`value="${(await versionOf()).replace(/[.]/g, "\\.")}"`), "against the current version");
});

test("the admin cannot be disabled or deleted through the app", async () => {
  const session = app.signIn();
  const disable = await postForm(app.port, "/people/alex/disable", session, { version: await versionOf() });
  assert.equal(disable.status, 303);
  const page = await request(app.port, { path: "/people/alex", headers: cookieFor(session) });
  assert.match(page.body, /You can’t disable your own\saccount\./);
  const del = await postForm(app.port, "/people/alex/delete", session, { version: await versionOf(), confirm: "alex" });
  assert.equal(del.status, 303);
  assert.equal((await app.users.read()).people.find((p) => p.username === "alex")?.disabled, false);
  assert.ok((await app.users.read()).people.some((p) => p.username === "alex"));
});

test("deleting a person needs their username typed, and takes their second factors too", async () => {
  const session = app.signIn();
  const name = "maximilian.alexander-longname_x";
  const wrong = await postForm(app.port, `/people/${name}/delete`, session, { version: await versionOf(), confirm: "maximilian" });
  assert.equal(wrong.status, 422);
  assert.ok((await app.users.read()).people.some((p) => p.username === name));
  const right = await postForm(app.port, `/people/${name}/delete`, session, { version: await versionOf(), confirm: name });
  assert.equal(right.status, 303);
  assert.ok(!(await app.users.read()).people.some((p) => p.username === name));
  assert.equal(app.db.factors().get(name), undefined);
  const audit = readFileSync(app.audit.path, "utf8");
  assert.match(audit, new RegExp(`"action":"delete","target":"${name.replace(/\./g, "\\.")}"`));
  const log = await request(app.port, { path: "/log", headers: cookieFor(session) });
  assert.match(log.body, /Deleted Maximilian Alexander Bartholomew Featherstonehaugh-Wolfenden/, "named as they were, though they are gone");
});

test("deleting a person takes everything Authelia keeps about them, so the username comes back as someone new", async () => {
  const own = await startApp();
  try {
    const session = own.signIn();
    const version = async () => (await own.users.read()).version;
    const identifier = "33333333-3333-4333-8333-333333333333";
    addPersonRecords(own.fixture.dbFile, "robin", identifier);
    const confirm = await request(own.port, { path: "/people/robin/delete", headers: cookieFor(session) });
    assert.match(confirm.body, /If you add this username again later, some apps will treat them as a new person\./);
    assert.match(confirm.body, /To keep their app accounts, disable this person\sinstead\./);

    const deleted = await postForm(own.port, "/people/robin/delete", session, { version: await version(), confirm: "robin" });
    assert.equal(deleted.status, 303);
    for (const [table, rows] of recordsOf(own.fixture.dbFile, "robin", identifier)) {
      if (!HISTORY_TABLES.includes(table)) assert.equal(rows, 0, table);
    }
    const audit = (await own.audit.recent(1))[0];
    assert.match(String(audit?.detail), /user_opaque_identifier 1/);

    const added = await postForm(own.port, "/add", session, { version: await version(), username: "robin", displayname: "Robin Again", email: "", mode: "typed", password: "a long enough password", password2: "a long enough password" });
    assert.equal(added.status, 303);
    // Authelia makes an identifier the first time a person signs in to an
    // app, unless one is on file. None is, so the new robin gets a new one.
    const db = new DatabaseSync(own.fixture.dbFile);
    try {
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM user_opaque_identifier WHERE username = 'robin' OR identifier = ?").get(identifier)?.n, 0);
    } finally {
      db.close();
    }
  } finally {
    await own.close();
  }
});

test("passkeys are deleted only by POST with the token, and the admin's last one stays", async () => {
  const session = app.signIn();
  const [bitwarden, yubikey] = app.db.passkeys("alex");
  const viaGet = await request(app.port, { path: `/people/alex/factors/${bitwarden!.id}/delete`, headers: cookieFor(session) });
  assert.equal(viaGet.status, 200, "GET only shows the confirm page");
  assert.equal(app.db.passkeys("alex").length, 2);
  assert.equal((await postForm(app.port, `/people/alex/factors/${bitwarden!.id}/delete`, session, {})).status, 303);
  assert.equal(app.db.passkeys("alex").length, 1);
  await postForm(app.port, `/people/alex/factors/${yubikey!.id}/delete`, session, {});
  assert.equal(app.db.passkeys("alex").length, 1, "the lockout guard kept it");
  const page = await request(app.port, { path: "/people/alex", headers: cookieFor(session) });
  assert.match(page.body, /This account must keep a second factor/);
});

test("setting a password needs it typed twice, refuses a stale page, and stores only a hash", async () => {
  const own = await startApp();
  try {
    const session = own.signIn();
    const version = async () => (await own.users.read()).version;
    const hashOf = () => /robin:[\s\S]*?password: '([^']+)'/.exec(readFileSync(own.fixture.usersFile, "utf8"))?.[1];
    const before = hashOf();

    const mismatch = await postForm(own.port, "/people/robin/password", session, { version: await version(), password: "a long enough password", password2: "a different password" });
    assert.equal(mismatch.status, 422);
    assert.match(mismatch.body, /The passwords didn’t match\. Type both\sagain\./);
    const stale = await postForm(own.port, "/people/robin/password", session, { version: "stale", password: "a long enough password", password2: "a long enough password" });
    assert.equal(stale.status, 409);
    assert.match(stale.body, /This changed while you were here/);
    assert.equal(hashOf(), before, "neither changed anything");

    const set = await postForm(own.port, "/people/robin/password", session, { version: await version(), password: "a long enough password", password2: "a long enough password" });
    assert.equal(set.status, 303);
    assert.equal(set.headers.location, "/people/robin");
    assert.match(String(hashOf()), /^\$argon2id\$v=19\$m=65536,t=3,p=4\$/);
    assert.notEqual(hashOf(), before);
    assert.doesNotMatch(readFileSync(own.fixture.usersFile, "utf8"), /a long enough password/);
    assert.match((await request(own.port, { path: "/people/robin", headers: cookieFor(session) })).body, /Password\sset\./);
  } finally {
    await own.close();
  }
});

test("the authenticator app is removed only by POST", async () => {
  const own = await startApp();
  try {
    const session = own.signIn();
    const name = "maximilian.alexander-longname_x";
    const confirm = await request(own.port, { path: `/people/${name}/factors/totp/delete`, headers: cookieFor(session) });
    assert.equal(confirm.status, 200);
    assert.ok(own.db.totp(name), "the confirm page changes nothing");
    const removed = await postForm(own.port, `/people/${name}/factors/totp/delete`, session, {});
    assert.equal(removed.status, 303);
    assert.equal(own.db.totp(name), undefined);
    assert.equal(own.db.passkeys(name).length, 2, "passkeys stay");
    await postForm(own.port, `/people/${name}/factors/totp/delete`, session, {});
    assert.match((await request(own.port, { path: `/people/${name}`, headers: cookieFor(session) })).body, /That second factor is already\sgone\./);
  } finally {
    await own.close();
  }
});

test("removing all passkeys takes every one, but never the admin's last factor", async () => {
  const own = await startApp();
  try {
    const session = own.signIn();
    const name = "maximilian.alexander-longname_x";
    const removed = await postForm(own.port, `/people/${name}/passkeys/delete`, session, {});
    assert.equal(removed.status, 303);
    assert.equal(own.db.passkeys(name).length, 0);
    assert.match((await request(own.port, { path: `/people/${name}`, headers: cookieFor(session) })).body, /Removed 2\spasskeys\./);

    assert.equal(own.db.passkeys("alex").length, 2);
    await postForm(own.port, "/people/alex/passkeys/delete", session, {});
    assert.equal(own.db.passkeys("alex").length, 2, "j has no authenticator, so these are the last factors");
    assert.match((await request(own.port, { path: "/people/alex", headers: cookieFor(session) })).body, /This account must keep a second factor/);
  } finally {
    await own.close();
  }
});

test("enabling a disabled person removes the flag", async () => {
  const own = await startApp();
  try {
    const session = own.signIn();
    assert.equal((await own.users.read()).people.find((p) => p.username === "guest")?.disabled, true);
    const enabled = await postForm(own.port, "/people/guest/enable", session, { version: (await own.users.read()).version });
    assert.equal(enabled.status, 303);
    assert.equal((await own.users.read()).people.find((p) => p.username === "guest")?.disabled, false);
    assert.doesNotMatch(readFileSync(own.fixture.usersFile, "utf8").split("guest:")[1]!, /disabled:/);
    assert.match((await request(own.port, { path: "/people/guest", headers: cookieFor(session) })).body, /Enabled Visiting\sGuest\./);
  } finally {
    await own.close();
  }
});

test("every change lands in the audit log, and the log page shows it", async () => {
  const own = await startApp();
  try {
    const version = async () => (await own.users.read()).version;
    const long = "maximilian.alexander-longname_x";
    const password = { password: "a long enough password", password2: "a long enough password" };

    const start = await request(own.port, { path: "/auth/login" });
    const callback = await request(own.port, { path: "/auth/callback?code=c&state=s", headers: { cookie: String(start.headers["set-cookie"]).split(";")[0]! } });
    assert.equal(callback.status, 200);
    const session = own.signIn();
    const steps: [string, Record<string, string | string[]>][] = [
      ["/add", { version: await version(), username: "lodger", displayname: "Summer Lodger", email: "", mode: "typed", ...password }],
      ["/people/lodger/edit", { displayname: "Summer Lodger", email: "lodger@example.com", app: ["nextcloud"] }],
      ["/people/lodger/password", password],
      ["/people/lodger/temporary-password", {}],
      ["/people/lodger/disable", {}],
      ["/people/lodger/enable", {}],
      [`/people/${long}/factors/${own.db.passkeys(long)[0]!.id}/delete`, {}],
      [`/people/${long}/passkeys/delete`, {}],
      [`/people/${long}/factors/totp/delete`, {}],
      ["/people/lodger/delete", { confirm: "lodger" }],
      [`/bans/user/${own.db.bans().find((b) => b.kind === "user")!.id}/lift`, {}],
    ];
    for (const [path, fields] of steps) {
      const response = await postForm(own.port, path, session, { version: await version(), ...fields });
      assert.ok(response.status === 303 || response.status === 200, `${path}: ${response.status}`);
    }
    const page = await request(own.port, { path: "/log", headers: cookieFor(session) });
    assert.equal((await postForm(own.port, "/auth/logout", session, {})).status, 303);

    const entries = await own.audit.recent(50);
    const expected = ["sign-in", "add", "edit", "apps", "set-password", "temporary-password", "disable", "enable", "delete-passkey", "delete-passkeys", "delete-totp", "delete", "lift-ban", "sign-out"];
    assert.deepEqual(entries.map((e) => e.action).reverse(), expected);
    for (const entry of entries) {
      assert.equal(entry.actor, "alex", entry.action);
      assert.ok(entry.target, entry.action);
      assert.ok(entry.ip, entry.action);
    }
    for (const line of [
      /Signed in/,
      /Added Summer\sLodger/,
      /Changed details for Summer\sLodger/,
      /Changed apps for Summer\sLodger: added Nextcloud/,
      /Set a password for Summer\sLodger/,
      /Generated a temporary password for Summer\sLodger/,
      /Disabled Summer\sLodger/,
      /Enabled Summer\sLodger/,
      /Removed passkey “Security key in the kitchen drawer, next to the spare car keys” for Maximilian/,
      /Removed all passkeys for Maximilian/,
      /Removed the authenticator app for Maximilian/,
      /Deleted Summer\sLodger/,
      /Lifted the ban on Visiting\sGuest/,
    ]) {
      assert.match(page.body, line);
    }
  } finally {
    await own.close();
  }
});

test("the log page lists the latest 20 changes and says when there are older ones", async () => {
  const session = app.signIn();
  for (let i = 0; i < 25; i++) await app.audit.record({ actor: "alex", action: "edit", target: "robin" });
  const page = await request(app.port, { path: "/log", headers: cookieFor(session) });
  assert.equal(page.body.match(/<li class="item">/g)?.length, 20);
  assert.match(page.body, /Showing the latest\s20\./);
});

test("a username this app would not create, written in by hand, still opens", async () => {
  const own = await startApp();
  try {
    const session = own.signIn();
    const { addPerson } = await import("../src/providers/authelia/users-file.ts");
    await own.users.change((await own.users.read()).version, addPerson({ username: "Guest.User", displayname: "Guest User", email: undefined, groups: [], passwordHash: "$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHQ$aGFzaA" }));
    for (const path of ["/people/Guest.User", "/people/Guest.User/edit", "/people/Guest.User/password", "/people/Guest.User/delete"]) {
      assert.equal((await request(own.port, { path, headers: cookieFor(session) })).status, 200, path);
    }
    const disabled = await postForm(own.port, "/people/Guest.User/disable", session, { version: (await own.users.read()).version });
    assert.equal(disabled.headers.location, "/people/Guest.User");
    assert.equal((await own.users.read()).people.find((p) => p.username === "Guest.User")?.disabled, true);
    assert.equal((await request(own.port, { path: "/people/guest.user", headers: cookieFor(session) })).status, 404, "matched exactly");
  } finally {
    await own.close();
  }
});

test("a users file the app can't read gets a page that says what is wrong and where the backups are", async () => {
  const own = await startApp();
  try {
    const session = own.signIn();
    writeFileSync(own.fixture.usersFile, "users:\n  alex: [unclosed\n");
    for (const path of ["/", "/people/alex", "/log"]) {
      const response = await request(own.port, { path, headers: cookieFor(session) });
      assert.equal(response.status, 503, path);
      assert.match(response.body, /The accounts file has a problem: the users file is not valid YAML/, path);
      assert.match(response.body, /are in\sdata\/backups\./, path);
      assert.doesNotMatch(response.body, /Something went wrong/, path);
    }
  } finally {
    await own.close();
  }
});

test("unknown people and paths are 404s", async () => {
  const session = app.signIn();
  for (const path of ["/people/nobody", "/people/..%2F..%2Fetc", "/people/J", "/people/alex/factors/abc/delete", "/nope"]) {
    assert.equal((await request(app.port, { path, headers: cookieFor(session) })).status, 404, path);
  }
});

test("an email someone else has is refused under its field, with what was typed still there", async () => {
  const own = await startApp();
  try {
    const session = own.signIn();
    const before = readFileSync(own.fixture.usersFile, "utf8");
    const { version } = await own.users.read();
    const fields = { version, displayname: "Typed Name", email: "Alex@Example.com" };
    for (const [path, more] of [["/add", { username: "kim", mode: "temporary" }], ["/people/robin/edit", { group: "household" }]] as const) {
      const refused = await postForm(own.port, path, session, { ...fields, ...more });
      assert.equal(refused.status, 422, path);
      assert.match(refused.body, /id="field-email-error">Someone else has that\semail\./, path);
      assert.match(refused.body, /value="Typed Name"/, path);
    }
    assert.equal(readFileSync(own.fixture.usersFile, "utf8"), before);
  } finally {
    await own.close();
  }
});

test("a form that comes back with a mistake in it is still refused if something changed since it was drawn", async () => {
  const own = await startApp();
  try {
    const session = own.signIn();
    const { version: drawn } = await own.users.read();
    await postForm(own.port, "/people/guest/enable", session, { version: drawn });
    for (const [path, mistake] of [["edit", { displayname: "" }], ["password", { password: "one", password2: "two" }], ["delete", { confirm: "someone" }]] as const) {
      const back = await postForm(own.port, `/people/robin/${path}`, session, { version: drawn, ...mistake });
      assert.equal(back.status, 422, path);
      assert.match(back.body, new RegExp(`name="version" value="${drawn.replaceAll(".", "\\.")}"`), path);
    }
  } finally {
    await own.close();
  }
});

test("the owl is in the header, and on its tile as the favicon, the README's icon and a home screen's", async () => {
  const { body } = await request(app.port, { path: "/", headers: cookieFor(app.signIn()) });
  assert.match(body, /<a class="brand" href="\/"><svg class="logo" [^]*?<\/svg>Hoozy<\/a>/);
  const [, theme, icon, touch] = body.match(/name="theme-color" content="([^"]+)"[^]*rel="icon" [^>]*href="([^"]+)"[^]*rel="apple-touch-icon" href="([^"]+)"/)!;
  assert.deepEqual([icon, touch], ["/icon.svg", "/icon.png"]);
  const svg = await request(app.port, { path: "/icon.svg" });
  assert.equal(svg.headers["content-type"], "image/svg+xml");
  assert.equal(readFileSync(new URL("../docs/icon.svg", import.meta.url), "utf8").trim(), svg.body, "run pnpm icon");
  const png = await request(app.port, { path: "/icon.png" });
  assert.deepEqual([png.status, png.headers["content-type"]], [200, "image/png"]);
  const { body: css } = await request(app.port, { path: "/style.css" });
  assert.ok(css.includes(`--bar: ${theme};`) && svg.body.includes(`fill="${theme}"`), "one violet for the header, the tile and the browser's bar");
});

test("every page with the header has the strip that keeps iOS from fading its top", async () => {
  const cookie = cookieFor(app.signIn());
  for (const [path, headers] of [["/", cookie], ["/setup", cookie], ["/nothing-here", cookie], ["/", {}]] as const) {
    const { body } = await request(app.port, { path, headers });
    if (body.includes('<header class="bar">')) assert.match(body, /<body>\n<div class="top-edge"><\/div>\n<header class="bar">/, path);
    else assert.equal(body, "", path);
  }
  const { body: css } = await request(app.port, { path: "/style.css" });
  const [, height] = css.match(/\.top-edge \{[^}]*position: fixed;[^}]*height: (\d+)px;/)!;
  assert.ok(Number(height) > 10, "WebKit takes no notice of a shorter one");
});

test("the add form suits a phone: capitals in the name only, and what went wrong said at the top", async () => {
  const session = app.signIn();
  const { body: form } = await request(app.port, { path: "/add", headers: cookieFor(session) });
  assert.doesNotMatch(form, /Not saved/);
  assert.match(form, /<meta name="viewport" content="[^"]*viewport-fit=cover">/, "or an iPhone reports no safe areas");
  assert.match(form, /name="username"[^>]* autocapitalize="off"/);
  assert.match(form, /name="displayname"[^>]* autocapitalize="words"/, "a phone's keyboard starts a name with a capital");
  const version = form.match(/name="version" value="([^"]*)"/)![1]!;
  const { status, body } = await postForm(app.port, "/add", session, { version, username: "Bad Name", displayname: "Somebody", mode: "temporary" });
  assert.equal(status, 422);
  assert.match(body, /<h1>Add person<\/h1>\s*<p class="notice error" role="alert">[^]*?Not saved\. Fix what’s marked\u00a0below\.[^]*<form/);
});

test("a page can be refreshed from its header, unless it answers a form", async () => {
  const session = app.signIn();
  const button = /<a class="button quiet" href="" aria-label="Refresh">/;
  for (const path of ["/", "/?q=alex", "/people/robin", "/setup"]) assert.match((await request(app.port, { path, headers: cookieFor(session) })).body, button, path);
  const refused = await postForm(app.port, "/add", session, { version: "old" });
  assert.match(refused.body, /<h1>Add person<\/h1>/);
  assert.doesNotMatch(refused.body, /aria-label="Refresh"/);
});

test("the refresh button shows a turn only on a page that was just refreshed", async () => {
  const session = app.signIn();
  const turned = async (path: string, referer?: string) => /<a class="button quiet refreshed" href="" aria-label="Refresh">/.test((await request(app.port, { path, headers: { ...cookieFor(session), ...(referer && { referer }) } })).body);
  assert.equal(await turned("/?q=alex", `${ORIGIN}/?q=alex`), true);
  assert.equal(await turned("/?q=alex", `${ORIGIN}/`), false, "a search is not a refresh");
  assert.equal(await turned("/setup", `${ORIGIN}/`), false);
  assert.equal(await turned("/setup"), false);
  session.flash = { kind: "good", text: "Saved." };
  assert.equal(await turned("/setup", `${ORIGIN}/setup`), false, "a saved form goes back to its page with a message");
});

test("the list gives each person’s passkeys, authenticator app and apps as numbers, and the rest a line each", async () => {
  const own = await startApp();
  try {
    const page = (await request(own.port, { path: "/", headers: cookieFor(own.signIn()) })).body;
    const row = page.slice(page.indexOf('href="/people/maximilian')).split("</a>")[0]!;
    assert.deepEqual([...row.matchAll(/class="count[^"]*" role="img" aria-label="([^"]+)"[^]*?<\/svg>(\d+)</g)].map(([, words, number]) => [words, number]), [
      ["2 passkeys", "2"],
      ["1 authenticator app", "1"],
      ["1 app", "1"],
    ]);
    const facts = row.split('<span class="meta fact').slice(1).map((fact) => fact.replaceAll(/<[^>]+>|\s+/g, " "));
    assert.match(facts[0]!, /Signed in /);
    assert.match(facts[1]!, /3 failed sign/);
    assert.equal(facts.length, 2);
    const guest = page.slice(page.indexOf('href="/people/guest"')).split("</a>")[0]!;
    assert.match(guest, /aria-label="0 passkeys"/);
    assert.doesNotMatch(guest, /warn">(?!Disabled)|No second factor/, "a disabled account can't sign in, so it needs no warning");
  } finally {
    await own.close();
  }
});

test("the people page says when no one-time code is waiting, and nothing of codes where they don't show here", async () => {
  const own = await startApp();
  try {
    const home = async () => (await request(own.port, { path: "/", headers: cookieFor(own.signIn()) })).body;
    assert.match(await home(), /<p class="code">K7P4QX2M<\/p>/);
    assert.match(await home(), /Enter this code in/);
    writeFileSync(own.fixture.notificationFile, readFileSync(own.fixture.notificationFile, "utf8").replaceAll("K7P4QX2M", ""));
    assert.doesNotMatch(await home(), /Enter this code in/, "a message may hold no code");
    writeFileSync(own.fixture.notificationFile, "");
    assert.match(await home(), /<h2 id="code">[^]*?<p>No code waiting\.<\/p>/);
    rmSync(own.fixture.notificationFile);
    assert.doesNotMatch(await home(), /id="code"/);
  } finally {
    await own.close();
  }
});
