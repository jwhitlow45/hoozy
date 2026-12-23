import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { after, beforeEach, test } from "node:test";
import { LockoutError } from "../../src/guard.ts";
import { ConflictError, NotFoundError, type Person, ProviderError, TakenError } from "../../src/provider.ts";
import { PocketId } from "../../src/providers/pocket-id.ts";
import { listen } from "../helpers.ts";
import { checkProvider } from "../provider-contract.ts";

/** Pocket ID, as far as the adapter sees it. The answers are copied from Pocket ID 3.3.0. */

const TOKEN = "the-api-key";

interface Group {
  id: string;
  name: string;
  friendlyName: string;
  ldapId: string | null;
}

interface User {
  id: string;
  username: string;
  email: string | null;
  emailVerified: boolean;
  firstName: string;
  lastName: string;
  displayName: string;
  isAdmin: boolean;
  locale: string | null;
  customClaims: { key: string; value: string }[];
  userGroups: Group[];
  ldapId: string | null;
  disabled: boolean;
}

interface SignIn {
  id: string;
  createdAt: string;
  event: string;
  ipAddress: string;
  userID: string;
}

let users: User[];
let groups: Group[];
let passkeys: { id: string; userId: string; name: string; createdAt: string }[];
let signIns: SignIn[];
let settings: Record<string, string>;
let defaultGroups: string[];
/** Every request, as "METHOD /path". */
let asked: string[];
/** Answers given in place of the real ones, by "METHOD /path". */
let refusals: Record<string, [status: number, body: object]>;
let logged: string[];

const { server, port } = await listen((req, res) => void answer(req, res));
after(() => server.close());
const provider = new PocketId({ url: `http://127.0.0.1:${port}`, token: TOKEN, log: (message) => logged.push(message) });

beforeEach(() => {
  groups = [group("family")];
  users = [user("boss", { firstName: "Ada", lastName: "Admin", displayName: "Ada Admin", isAdmin: true })];
  passkeys = [];
  signIns = [];
  settings = { ldapEnabled: "false", requireUserEmail: "false" };
  defaultGroups = [];
  asked = [];
  refusals = {};
  logged = [];
});

function group(name: string, ldapId: string | null = null): Group {
  return { id: randomUUID(), name, friendlyName: name, ldapId };
}

function user(username: string, more: Partial<User> = {}): User {
  return { id: randomUUID(), username, email: `${username}@example.com`, emailVerified: false, firstName: username, lastName: "", displayName: username, isAdmin: false, locale: null, customClaims: [], userGroups: [], ldapId: null, disabled: false, ...more };
}

function passkey(owner: User, name: string): string {
  const id = randomUUID();
  passkeys.push({ id, userId: owner.id, name, createdAt: "2026-12-20T09:30:00Z" });
  return id;
}

/** The newest goes first, as the adapter asks for them. */
function signIn(owner: User, createdAt: string, event = "SIGN_IN"): void {
  signIns.push({ id: randomUUID(), createdAt, event, ipAddress: "203.0.113.7", userID: owner.id });
  signIns.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

const taken = (property: string): [number, object] => [409, { title: "Conflict", status: 409, detail: "Already in use", code: "already_in_use", details: { property } }];
const invalid = (field: string, code: string): [number, object] => [400, { title: "Bad Request", status: 400, code: "validation_failed", errors: [{ field, code, message: "is wrong" }] }];
const missing: [number, object] = [404, { title: "Not Found", status: 404, detail: "User not found", code: "user_not_found" }];

async function answer(req: IncomingMessage, res: ServerResponse): Promise<void> {
  let text = "";
  for await (const chunk of req) text += chunk;
  const url = new URL(req.url ?? "", "http://pocket-id");
  const asking = `${req.method} ${url.pathname}`;
  asked.push(asking);
  const [status, body] = refusals[asking] ?? respond(req, url, text ? JSON.parse(text) : {});
  res.writeHead(status, { "content-type": "application/json" }).end(body === undefined ? "" : JSON.stringify(body));
}

function page<T>(items: T[], { searchParams }: URL): [number, object] {
  const limit = Math.min(Number(searchParams.get("pagination[limit]") ?? 20), 100);
  const totalPages = Math.max(1, Math.ceil(items.length / limit));
  // A page after the last is the last again.
  const currentPage = Math.min(Number(searchParams.get("pagination[page]") ?? 1), totalPages);
  return [200, { data: items.slice((currentPage - 1) * limit, currentPage * limit), pagination: { totalPages, totalItems: items.length, currentPage, itemsPerPage: limit } }];
}

function respond(req: IncomingMessage, url: URL, body: any): [status: number, body?: unknown] {
  if (url.pathname === "/.well-known/openid-configuration") return [200, { issuer: "https://id.example.com" }];
  if (url.pathname === "/api/application-configuration") return [200, Object.entries(settings).map(([key, value]) => ({ key, type: "", value }))];
  if (req.headers["x-api-key"] !== TOKEN) return [401, { title: "Unauthorized", status: 401, detail: "You are not signed in", code: "not_signed_in" }];
  const [, id, what, factor] = /^\/api\/admin\/users(?:\/([^/]+))?(?:\/([^/]+))?(?:\/([^/]+))?$/.exec(url.pathname) ?? [];
  const person = users.find((other) => other.id === id);
  if (id && !person) return missing;
  const asking = `${req.method} ${url.pathname.replace(`/${id}`, "/:id").replace(`/${factor}`, "/:passkey")}`;
  switch (asking) {
    case "GET /api/admin/users":
      return page([...users].sort((a, b) => a.username.localeCompare(b.username)), url);
    case "GET /api/admin/user-groups":
      return page([...groups].sort((a, b) => a.name.localeCompare(b.name)), url);
    case "GET /api/admin/audit-logs": {
      const wanted = url.searchParams.get("filters[userID]");
      return page(signIns.filter((entry) => !wanted || entry.userID === wanted), url);
    }
    case "POST /api/admin/user-groups": {
      if (body.name.length < 2) return invalid("friendlyName", "too_short");
      if (groups.some((other) => other.name === body.name)) return taken("name");
      groups.push(group(body.name));
      return [201, groups.at(-1)];
    }
    case "POST /api/admin/users": {
      const refused = check(body);
      if (refused) return refused;
      const { userGroupIds, ...fields } = body;
      const joined = userGroupIds.length > 0 ? userGroupIds : defaultGroups;
      users.push(user(body.username, { ...fields, userGroups: groups.filter((other) => joined.includes(other.id)) }));
      return [201, users.at(-1)];
    }
    case "GET /api/admin/users/:id":
      return [200, person];
    case "PATCH /api/admin/users/:id": {
      const refused = check(body, person);
      if (refused) return refused;
      // Someone from LDAP stays as they are, and the answer doesn't say so.
      if (!person!.ldapId || settings.ldapEnabled !== "true") Object.assign(person!, body);
      return [200, person];
    }
    case "DELETE /api/admin/users/:id":
      users = users.filter((other) => other !== person);
      return [204];
    case "PUT /api/admin/users/:id/user-groups":
      person!.userGroups = groups.filter((other) => body.userGroupIds.includes(other.id));
      return [200, person];
    case "POST /api/admin/users/:id/one-time-access-token":
      return [201, { token: randomUUID().slice(0, 12) }];
    case "GET /api/admin/users/:id/webauthn-credentials":
      return [200, passkeys.filter((other) => other.userId === id).map(({ userId: _, ...shown }) => shown)];
    case "DELETE /api/admin/users/:id/webauthn-credentials/:passkey":
      passkeys = passkeys.filter((other) => other.id !== factor);
      return [204];
  }
  throw new Error(`nothing here answers ${asking}`);
}

/** Pocket ID looks at the email before the username. */
function check(body: Partial<User>, self?: User): [number, object] | undefined {
  const others = users.filter((other) => other !== self);
  if (settings.requireUserEmail === "true" && "email" in body && body.email === null) return invalid("email", "required");
  if (body.email && others.some((other) => other.email === body.email)) return taken("email");
  if (others.some((other) => other.username === body.username)) return taken("username");
  return undefined;
}

async function find(username: string): Promise<Person> {
  return (await provider.directory()).people.find((person) => person.username === username)!;
}

const guest = { username: "guest", displayname: "Guest", email: undefined, groups: [] as string[], password: undefined, temporary: true };

test("the adapter does what every provider must", () => checkProvider(provider, { adminUser: "boss" }));

test("a list longer than a page is read whole, or not at all", async () => {
  for (let i = 0; i < 250; i++) users.push(user(`many-${i}`));
  const directory = await provider.directory();
  assert.equal(directory.people.length, 251);
  asked = [];
  signIn(users[3]!, "2026-12-21T10:00:00Z");
  const { summaries, problem } = await provider.overview(directory);
  assert.deepEqual(asked, ["GET /api/admin/audit-logs"], "and nobody is asked about one by one");
  assert.deepEqual([problem, summaries.get("many-2")?.lastSignIn, summaries.get("many-2")?.passkeys], [undefined, new Date("2026-12-21T10:00:00Z"), undefined]);

  // One person sits on two pages, as when another was removed in between, so someone is missing.
  users[250] = users[0]!;
  await assert.rejects(provider.directory(), /changed while it was being read/);
});

test("the home page asks about few people one by one", async () => {
  const [busy, quiet, never] = ["busy", "quiet", "never"].map((username) => user(username)) as [User, User, User];
  users.push(busy, quiet, never);
  signIn(quiet, "2026-11-01T10:00:00Z", "TOKEN_SIGN_IN");
  for (let i = 10; i < 60; i++) for (const second of ["10", "20", "30"]) signIn(busy, `2026-12-21T10:${i}:${second}Z`);
  passkey(busy, "Phone");
  passkey(busy, "Laptop");
  const directory = await provider.directory();
  asked = [];
  const { summaries, knowsSignIns } = await provider.overview(directory);
  assert.deepEqual(summaries.get("busy"), { passkeys: 2, totp: undefined, others: undefined, lastSignIn: new Date("2026-12-21T10:59:30Z"), failuresToday: 0 });
  assert.deepEqual(summaries.get("quiet")?.lastSignIn, new Date("2026-11-01T10:00:00Z"));
  assert.equal(summaries.get("never")?.lastSignIn, undefined);
  assert.equal(knowsSignIns, false, "Pocket ID forgets, so nobody is said to have never signed in");
  assert.equal(asked.filter((path) => path.endsWith("/audit-logs")).length, 4, "one for everyone, and one for each of the three it says nothing about");
});

test("what can't be read is said, and the rest is shown", async () => {
  const boss = users[0]!;
  passkey(boss, "Phone");
  refusals["GET /api/admin/audit-logs"] = [403, { code: "forbidden", details: { required_scope: "audit-logs:read" } }];
  const overview = await provider.overview(await provider.directory());
  assert.equal(overview.problem, "Can’t read sign\u2011ins from Pocket ID right now.");
  assert.equal(overview.summaries.get("boss")?.passkeys, 1);
  const details = await provider.details(await find("boss"));
  assert.equal(details.problem, "Can’t read sign\u2011ins from Pocket ID right now.");
  assert.deepEqual([details.factors?.length, details.signIns], [1, undefined]);
  assert.deepEqual(new Set(logged), new Set(["Pocket ID: GET /api/admin/audit-logs answered 403"]));
  refusals["GET /api/admin/users"] = [429, { code: "rate_limited" }];
  await assert.rejects(provider.directory(), /too many requests/);
});

test("a key that expired says so as well as it can, and is in no message", async () => {
  const expired = new PocketId({ url: `http://127.0.0.1:${port}`, token: "an-old-key", log: () => {} });
  await assert.rejects(expired.directory(), (error) => {
    assert.ok(error instanceof ProviderError);
    assert.match(error.message, /may have expired/);
    assert.doesNotMatch(`${error.message} ${error.log} ${error.stack}`, /an-old-key/);
    return true;
  });
});

test("sign-ins and passkeys are shown as Pocket ID has them", async () => {
  const boss = users[0]!;
  const id = passkey(boss, "Phone");
  signIn(boss, "2026-12-21T10:00:00Z");
  signIn(boss, "2026-12-20T10:00:00Z", "TOKEN_SIGN_IN");
  signIn(boss, "2026-12-19T10:00:00Z", "REMOTE_SIGN_IN");
  const { factors, signIns: shown } = await provider.details(await find("boss"));
  assert.deepEqual(factors, [{ id, kind: "passkey", name: "Phone", createdAt: new Date("2026-12-20T09:30:00Z"), lastUsedAt: undefined }]);
  assert.equal(shown?.more, false);
  assert.deepEqual(shown.signIns.map(({ method }) => method), ["Passkey", "Sign\u2011in link or code", "Another device"]);
  assert.deepEqual(shown.signIns[0], { time: new Date("2026-12-21T10:00:00Z"), successful: true, banned: false, method: "Passkey", ip: "203.0.113.7" });
});

test("a long history comes a page at a time", async () => {
  const boss = users[0]!;
  for (let i = 0; i < 30; i++) signIn(boss, new Date(Date.UTC(2026, 11, 1) - i * 1000).toISOString());
  const person = await find("boss");
  const newest = (await provider.details(person)).signIns;
  assert.deepEqual([newest?.signIns.length, newest?.more], [5, true]);
  const pages = [await provider.signIns(person, 1), await provider.signIns(person, 2), await provider.signIns(person, 3)];
  assert.deepEqual(pages.map((page) => [page?.signIns.length, page?.more]), [[25, true], [5, false], [0, false]]);
});

test("someone is added with the groups that were picked and no others", async () => {
  defaultGroups = [groups[0]!.id];
  await provider.add(guest);
  assert.deepEqual((await find("guest")).groups, []);
  await provider.add({ ...guest, username: "lodger", displayname: "Lodger van Dyk", groups: ["app-books"] });
  const lodger = users.at(-1)!;
  assert.deepEqual(lodger.userGroups.map(({ name }) => name), ["app-books"]);
  assert.deepEqual([lodger.displayName, lodger.firstName, lodger.lastName], ["Lodger van Dyk", "Lodger", "van Dyk"]);
});

test("adding is refused in words", async () => {
  await assert.rejects(provider.add({ ...guest, username: "boss", email: "boss@example.com" }), TakenError);
  await assert.rejects(provider.add({ ...guest, email: "boss@example.com" }), /Someone else already has that email address/);
  await assert.rejects(provider.add({ ...guest, groups: ["x"] }), /at least 2 characters/);
  settings.requireUserEmail = "true";
  await assert.rejects(provider.add(guest), /wants an email address for everyone/);
  refusals["POST /api/admin/users"] = taken("username");
  await assert.rejects(provider.add(guest), TakenError, "taken since the list was read");
  refusals["POST /api/admin/users"] = invalid("username", "invalid_format");
  await assert.rejects(provider.add(guest), /doesn’t take that username/);
  assert.equal(users.length, 1);
});

test("an edit sends only what changed", async () => {
  const kept = user("guest", { firstName: "Augusta", lastName: "van Dyk", displayName: "Gus", locale: "nl", emailVerified: true, customClaims: [{ key: "shoe", value: "42" }], userGroups: [groups[0]!] });
  users.push(kept);
  const before = structuredClone(kept);
  let person = await find("guest");
  asked = [];
  await provider.update(person, person, person.version);
  assert.deepEqual(asked, [`GET /api/admin/users/${kept.id}`], "nothing, when nothing did");

  await provider.update(person, { ...person, groups: [] }, person.version);
  assert.deepEqual(kept, { ...before, userGroups: [] });
  person = await find("guest");
  await provider.update(person, { ...person, email: "gus@example.com" }, person.version);
  assert.deepEqual(kept, { ...before, userGroups: [], email: "gus@example.com", emailVerified: false }, "a new address is one nobody has verified");
  person = await find("guest");
  await provider.update(person, { ...person, displayname: "Zoë" }, person.version);
  assert.deepEqual([kept.displayName, kept.firstName, kept.lastName, kept.locale], ["Zoë", "Zoë", "", "nl"]);
});

test("a change that stops half way says where", async () => {
  users.push(user("guest"));
  const { id } = users.at(-1)!;
  const person = await find("guest");
  refusals[`PUT /api/admin/users/${id}/user-groups`] = [500, { code: "internal" }];
  await assert.rejects(provider.update(person, { displayname: "Gus", email: person.email, groups: ["family"] }, person.version), /name and email were saved, but their groups and apps are still as they were/);
  assert.equal(users.at(-1)!.displayName, "Gus");

  passkey(users.at(-1)!, "Phone");
  const second = passkey(users.at(-1)!, "Laptop");
  refusals[`DELETE /api/admin/users/${id}/webauthn-credentials/${second}`] = [500, { code: "internal" }];
  await assert.rejects(provider.removePasskeys(person, false), /Only 1 of 2 passkeys were removed/);
  assert.deepEqual(passkeys.map(({ name }) => name), ["Laptop"]);
});

test("people and groups from LDAP are changed there, for as long as Pocket ID reads it", async () => {
  settings.ldapEnabled = "true";
  groups.push(group("staff", "ldap-staff"));
  const lena = user("lena", { ldapId: "ldap-lena", userGroups: [groups[1]!] });
  users.push(lena, user("guest"));
  let person = await find("lena");
  const before = structuredClone(lena);
  await assert.rejects(provider.update(person, { ...person, displayname: "Lena" }, person.version), /comes from LDAP/);
  await assert.rejects(provider.update(person, { ...person, groups: [] }, person.version), /“staff” comes from LDAP/);
  await assert.rejects(provider.setDisabled(person, true, person.version), /comes from LDAP/);
  await assert.rejects(provider.remove(person, person.version), /comes from LDAP/);
  assert.deepEqual(lena, before);
  const other = await find("guest");
  await assert.rejects(provider.update(other, { ...other, groups: ["staff"] }, other.version), /“staff” comes from LDAP/);
  await provider.update(person, { ...person, groups: ["staff", "family"] }, person.version);
  assert.deepEqual((await find("lena")).groups, ["family", "staff"]);

  settings.ldapEnabled = "false";
  person = await find("lena");
  await provider.setDisabled(person, true, person.version);
  assert.equal(lena.disabled, true);
});

test("Pocket ID's own admins need a key with admin access, and the page says so", async () => {
  const boss = await find("boss");
  const forbidden: [number, object] = [403, { code: "forbidden", details: { required_scope: "admin-access:write" } }];
  refusals[`PATCH /api/admin/users/${boss.id}`] = forbidden;
  refusals[`POST /api/admin/users/${boss.id}/one-time-access-token`] = forbidden;
  await assert.rejects(provider.update(boss, { ...boss, displayname: "Ada" }, boss.version), /only an API key with admin access/);
  await assert.rejects(provider.signInLink(boss), /only an API key with admin access/);
  delete refusals[`PATCH /api/admin/users/${boss.id}`];
  users.push(user("guest"));
  await assert.rejects(provider.update(boss, { ...boss, email: "guest@example.com" }, boss.version), /already has that email address\.$/, "and not when that isn't why");
});

test("a sign-in link is at the address browsers use, for an hour, and only for someone it would let in", async () => {
  users.push(user("guest"));
  let person = await find("guest");
  const { url, expires } = await provider.signInLink(person);
  assert.match(url, /^https:\/\/id\.example\.com\/lc\/[\w-]{12}$/);
  assert.ok(Math.abs(expires!.getTime() - Date.now() - 3_600_000) < 5_000);
  await provider.setDisabled(person, true, person.version);
  person = await find("guest");
  asked = [];
  await assert.rejects(provider.signInLink(person), /Enable them first/);
  assert.ok(!asked.some((path) => path.startsWith("POST")));
  users.pop();
  await assert.rejects(provider.signInLink(person), NotFoundError);
});

test("a passkey is removed only from its owner, and the admin's last one stays", async () => {
  const boss = users[0]!;
  users.push(user("guest"));
  const [phone, laptop, theirs] = [passkey(boss, "Phone"), passkey(boss, "Laptop"), passkey(users[1]!, "Phone")];
  const [admin, person] = [await find("boss"), await find("guest")];
  await assert.rejects(provider.removeFactor(person, phone, false), NotFoundError);
  await assert.rejects(provider.removeFactor(admin, "../../users", true), NotFoundError);
  await assert.rejects(provider.removePasskeys(admin, true), LockoutError);
  assert.equal((await provider.removeFactor(admin, phone, true)).name, "Phone");
  await assert.rejects(provider.removeFactor(admin, laptop, true), LockoutError);
  await assert.rejects(provider.removePasskeys(admin, true), LockoutError);
  assert.equal(await provider.removePasskeys(person, false), 1);
  await assert.rejects(provider.removeFactor(person, theirs, false), NotFoundError);
  await assert.rejects(provider.removePasskeys(person, false), NotFoundError);
  assert.deepEqual(passkeys.map(({ id }) => id), [laptop]);
});

test("someone who is gone counts as changed", async () => {
  users.push(user("guest"));
  const person = await find("guest");
  users.pop();
  await assert.rejects(provider.update(person, person, person.version), ConflictError);
  await assert.rejects(provider.remove(person, person.version), ConflictError);
});
