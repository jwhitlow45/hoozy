import assert from "node:assert/strict";
import type { IncomingMessage } from "node:http";
import { test } from "node:test";
import { LockoutError } from "../../src/guard.ts";
import { ConflictError, type NewPerson, NotFoundError, type Person, ProviderError } from "../../src/provider.ts";
import { Authentik } from "../../src/providers/authentik.ts";
import { listen } from "../helpers.ts";
import { checkProvider } from "../provider-contract.ts";

const TOKEN = "the-service-account-token";
const PASSWORD = "correct horse battery";
const HOUR_MS = 60 * 60 * 1000;

interface User {
  pk: number;
  username: string;
  name: string;
  email: string;
  is_active: boolean;
  type: string;
  last_login: string | null;
  groups: string[];
  attributes: Record<string, unknown>;
  password: string | undefined;
  password_locked: boolean;
}

interface Device {
  pk: number;
  kind: string;
  user: number;
  name: string;
  confirmed: boolean;
  last_used: string | null;
}

interface Reply {
  status: number;
  body?: unknown;
}

const ok = (body?: unknown): Reply => ({ status: body === undefined ? 204 : 200, body });
const no = (status: number, body: unknown = { detail: "Not found." }): Reply => ({ status, body });

/** authentik 2026.11.1, as far as the adapter asks it anything. Its answers are the ones the real one gave. */
class StandIn {
  readonly users: User[] = [];
  readonly groups: { pk: string; name: string; is_superuser: boolean }[] = [];
  readonly devices: Device[] = [];
  /** Newest first. */
  events: { action: string; user: object; client_ip: string | null; created: string; context: object }[] = [];
  /** Its setting for the longest page it gives out. */
  maxPageSize = 100;
  /** Requests it answers 403, as it does when a permission is missing. */
  refuse = /^$/;
  /** What happens just before a request is answered. A reply takes the place of its own. */
  before: (line: string) => Reply | void = () => {};
  /** Every request, and the body of each change. */
  readonly seen: string[] = [];
  readonly sent: unknown[] = [];
  #ids = 0;

  addUser(username: string, more: Partial<User> = {}): User {
    const user: User = { pk: ++this.#ids, username, name: username, email: "", is_active: true, type: "internal", last_login: null, groups: [], attributes: {}, password: PASSWORD, password_locked: false, ...more };
    this.users.push(user);
    return user;
  }

  addGroup(name: string, is_superuser = false): string {
    const pk = `group-${++this.#ids}`;
    this.groups.push({ pk, name, is_superuser });
    return pk;
  }

  enroll(user: number, kind: string, more: Partial<Device> = {}): Device {
    // Each kind counts from 1.
    const device = { pk: 1 + Math.max(0, ...this.devices.filter((d) => d.kind === kind).map((d) => d.pk)), kind, user, name: `My ${kind}`, confirmed: true, last_used: null, ...more };
    this.devices.push(device);
    return device;
  }

  signIn(action: string, user: User, context: object, ago = 0): void {
    this.events.push({ action, user: { pk: user.pk, username: user.username }, client_ip: "203.0.113.7", created: new Date(Date.now() - ago).toISOString(), context });
  }

  async answer(req: IncomingMessage): Promise<Reply> {
    let text = "";
    for await (const chunk of req) text += String(chunk);
    const { pathname, searchParams } = new URL(req.url ?? "", "http://authentik");
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return no(403, { detail: "Token invalid/expired" });
    const line = `${req.method} ${pathname.replace("/api/v3", "")}`;
    const instead = this.before(line);
    this.seen.push(line);
    if (text) this.sent.push(JSON.parse(text));
    if (instead) return instead;
    if (this.refuse.test(line)) return no(403, { detail: "You do not have permission to perform this action." });
    return this.#api(line, searchParams, text ? JSON.parse(text) : undefined);
  }

  #api(line: string, query: URLSearchParams, body: any): Reply {
    const [method, path = ""] = line.split(" ") as [string, string];
    const [, area, kind, ...rest] = path.split("/").slice(0, -1).map(decodeURIComponent);
    if (area === "events") {
      const wanted = this.events.filter(({ action, user, context }) => query.getAll("actions").includes(action) && (!query.has("username") || [user, context].some((where) => (where as { username?: string }).username === query.get("username"))));
      return this.#page(wanted, query);
    }
    if (area === "authenticators" && kind === "password") {
      const user = this.users.find((u) => u.pk * 10 === Number(rest[0]));
      if (!user) return no(404);
      user.password_locked = false;
      return ok();
    }
    if (area === "authenticators") {
      const [type, id] = rest;
      if (type === "all") {
        const visible = this.devices.filter((d) => String(d.user) === query.get("user") && !this.refuse.test(`GET /authenticators/admin/${d.kind}/`));
        return ok(visible.map((d) => ({ pk: String(d.pk), meta_model_name: `authentik_stages_authenticator_${d.kind}.${d.kind}device`, verbose_name: `${d.kind} Device`, name: d.name, confirmed: d.confirmed, created: "2026-12-23T02:46:50.498702Z", last_used: d.last_used })));
      }
      const mine = this.devices.filter((d) => d.kind === type);
      if (!id) return this.#page(mine.map((d) => ({ pk: d.pk, name: d.name, user: { pk: d.user } })), query);
      const device = mine.find((d) => String(d.pk) === id);
      if (!device) return no(404);
      this.devices.splice(this.devices.indexOf(device), 1);
      return ok();
    }
    if (kind === "groups") {
      if (method === "GET") return this.#page(this.groups, query);
      if (this.groups.some((group) => group.name === body.name)) return no(400, { name: ["Group with this name already exists."] });
      return { status: 201, body: { pk: this.addGroup(body.name) } };
    }
    if (rest.length === 0 && method === "GET") return this.#page(this.users.filter((u) => query.getAll("type").includes(u.type)).sort((a, b) => (a.username < b.username ? -1 : 1)).map((u) => this.#shown(u)), query);
    if (rest.length === 0) {
      const refused = this.#refusal(body);
      return refused ?? { status: 201, body: this.#shown(this.addUser(body.username, { ...body, password: undefined })) };
    }
    const user = this.users.find((u) => String(u.pk) === rest[0]);
    if (!user) return no(404, { detail: "No User matches the given query." });
    if (rest[1] === "set_password") {
      user.password = body.password;
      return ok();
    }
    if (method === "DELETE") {
      this.users.splice(this.users.indexOf(user), 1);
      for (const device of this.devices.filter((d) => d.user === user.pk)) this.devices.splice(this.devices.indexOf(device), 1);
      return ok();
    }
    if (method === "PATCH") {
      const refused = this.#refusal(body, user);
      if (refused) return refused;
      Object.assign(user, body);
    }
    return ok(this.#shown(user));
  }

  #page(all: unknown[], query: URLSearchParams): Reply {
    const size = Math.min(Number(query.get("page_size")), this.maxPageSize);
    const page = Number(query.get("page") ?? 1);
    if (page > 1 && (page - 1) * size >= all.length) return no(404, { detail: "Invalid page." });
    return ok({ pagination: { next: page * size < all.length ? page + 1 : 0, count: all.length }, results: all.slice((page - 1) * size, page * size) });
  }

  #shown({ password, ...user }: User) {
    return { ...user, groups_obj: user.groups.map((pk) => this.groups.find((group) => group.pk === pk)), password_device: password === undefined ? null : user.pk * 10 };
  }

  #refusal(body: any, self?: User): Reply | undefined {
    const refused: Record<string, string[]> = {};
    if (body.username && this.users.some((u) => u.username === body.username)) refused.username = ["This field must be unique."];
    if (body.email && !/^[a-z0-9.@-]+$/.test(body.email)) refused.email = ["Enter a valid email address."];
    if (body.groups?.some((pk: string) => !self?.groups.includes(pk) && this.groups.find((group) => group.pk === pk)?.is_superuser)) refused.groups = ["User does not have permission to add members to a superuser group."];
    return Object.keys(refused).length > 0 ? no(400, refused) : undefined;
  }
}

interface Started {
  authentik: StandIn;
  provider: Authentik;
  logged: string[];
  find(username: string): Promise<Person>;
}

/** A test with an authentik of its own, as one is after the setup in the docs. */
function withAuthentik(name: string, run: (started: Started) => Promise<void>): void {
  test(name, async () => {
    const authentik = new StandIn();
    authentik.addUser("alex", { name: "Alex", email: "alex@example.com", groups: [authentik.addGroup("authentik Admins", true)] });
    authentik.addUser("accounts-page", { type: "service_account" });
    authentik.addUser("ak-outpost-1", { type: "internal_service_account" });
    const { server, port } = await listen(async (req, res) => {
      const { status, body } = await authentik.answer(req);
      res.writeHead(status, { "content-type": "application/json" }).end(body === undefined ? undefined : JSON.stringify(body));
    });
    const logged: string[] = [];
    const provider = new Authentik({ url: `http://127.0.0.1:${port}`, token: TOKEN, log: (message) => logged.push(message) });
    try {
      await run({ authentik, provider, logged, find: async (username) => (await provider.directory()).people.find((person) => person.username === username)! });
    } finally {
      server.close();
      server.closeAllConnections();
    }
  });
}

const guest = (more: Partial<NewPerson> = {}): NewPerson => ({ username: "guest", displayname: "Guest", email: undefined, groups: [], password: PASSWORD, temporary: false, ...more });
const says = (message: RegExp) => (error: unknown) => error instanceof ProviderError && message.test(error.message);

withAuthentik("authentik does what every provider must", async ({ authentik, provider, logged }) => {
  await checkProvider(provider, {
    adminUser: "alex",
    async enroll({ id }, { passkeys, totp }) {
      for (let i = 0; i < passkeys; i++) authentik.enroll(Number(id), "webauthn");
      if (totp) authentik.enroll(Number(id), "totp");
    },
  });
  assert.deepEqual(logged, []);
});

withAuthentik("every page of a list is read, and only people are in it", async ({ authentik, provider }) => {
  authentik.maxPageSize = 2;
  for (let i = 0; i < 9; i++) {
    authentik.addUser(`many-${i}`, i === 0 ? { type: "external" } : {});
    authentik.addGroup(`group ${i}`);
  }
  const { people, groups } = await provider.directory();
  assert.deepEqual(people.map((person) => person.username), ["alex", ...Array.from({ length: 9 }, (_, i) => `many-${i}`)]);
  assert.equal(groups.length, 10);
});

withAuthentik("a list that shrinks between two pages is not passed off as whole", async ({ authentik, provider }) => {
  authentik.maxPageSize = 2;
  for (const name of ["ben", "cleo", "dan", "eve"]) authentik.addUser(name);
  let reads = 0;
  authentik.before = (line) => {
    if (line === "GET /core/users/" && ++reads === 2) authentik.users.splice(authentik.users.findIndex((user) => user.username === "ben"), 1);
  };
  await assert.rejects(provider.directory(), says(/changed while this page read it/));

  // Down to four, and then to two, so the second page is gone.
  reads = 0;
  authentik.before = (line) => {
    if (line === "GET /core/users/" && ++reads === 2) authentik.users.splice(-2);
  };
  await assert.rejects(provider.directory(), says(/changed while this page read it/));
});

withAuthentik("an update sends only what changed", async ({ authentik, provider, find }) => {
  authentik.addUser("guest", { name: "", email: "guest@example.com", groups: [authentik.addGroup("family")], attributes: { locale: "nl" } });
  const person = await find("guest");
  assert.equal(person.displayname, "guest", "someone without a name goes by their username");
  await provider.update(person, { ...person, email: "new@example.com" }, person.version);
  assert.deepEqual(authentik.sent, [{ email: "new@example.com" }]);
});

withAuthentik("a service account can't be changed, even by its ID", async ({ authentik, provider, find }) => {
  const { pk } = authentik.users.find((user) => user.username === "accounts-page")!;
  const alex = await find("alex");
  await assert.rejects(provider.setPassword({ ...alex, id: String(pk) }, PASSWORD, false, alex.version), ConflictError);
  await assert.rejects(provider.setPassword({ ...alex, id: "../groups" }, PASSWORD, false, alex.version), ConflictError);
  assert.deepEqual(authentik.sent, []);
  assert.equal(authentik.seen.at(-1), "GET /core/users/..%2Fgroups/");
});

withAuthentik("refusals are put in words", async ({ authentik, provider, find }) => {
  await assert.rejects(provider.add(guest({ email: "gäst@example.com" })), says(/doesn’t accept that email/));
  await assert.rejects(provider.add(guest({ groups: ["authentik Admins"] })), says(/superuser rights/));
  assert.equal(await find("guest"), undefined);
  // The admin is in that group already, which must not get in the way.
  const alex = await find("alex");
  await provider.update(alex, { ...alex, displayname: "Alexandra", groups: ["authentik Admins", "family"] }, alex.version);
  assert.deepEqual((await find("alex")).groups, ["authentik Admins", "family"]);

  authentik.before = (line) => (line.endsWith("/set_password/") ? no(400, undefined) : undefined);
  const now = await find("alex");
  await assert.rejects(provider.setPassword(now, PASSWORD, false, now.version), says(/^authentik doesn’t accept that password\.$/));
  authentik.before = () => {};
  authentik.refuse = /^PATCH/;
  await assert.rejects(provider.setDisabled(alex, false, now.version), says(/may not be allowed/));
});

withAuthentik("someone whose password can't be set is not left behind", async ({ authentik, provider, find }) => {
  authentik.refuse = /set_password/;
  await assert.rejects(provider.add(guest()), says(/may not be allowed to do this\. Nobody was added\.$/));
  assert.equal(await find("guest"), undefined);

  authentik.refuse = /set_password|^DELETE/;
  await assert.rejects(provider.add(guest()), says(/guest was added, but maybe without this password/));
  assert.ok(await find("guest"));
});

withAuthentik("kinds of second factor that share an ID are told apart", async ({ authentik, provider, find }) => {
  const { pk } = authentik.addUser("guest");
  for (const kind of ["webauthn", "totp", "static", "duo", "sms", "email", "carrier_pigeon"]) authentik.enroll(pk, kind);
  authentik.enroll(pk, "totp", { confirmed: false });
  authentik.enroll(pk, "webauthn", { name: "", last_used: "2026-12-23T02:52:54.655863Z" });
  const person = await find("guest");
  const { factors = [] } = await provider.details(person);
  assert.deepEqual(factors.map(({ kind, name }) => `${kind} ${name}`), ["passkey My webauthn", "totp My totp", "other My static", "other My duo", "other My sms", "other My email", "other My carrier_pigeon", "passkey webauthn Device"]);
  assert.deepEqual([factors[0]!.lastUsedAt, factors.at(-1)!.lastUsedAt], [null, new Date("2026-12-23T02:52:54.655Z")]);

  assert.equal((await provider.removeFactor(person, factors[3]!.id, false)).name, "My duo");
  assert.equal(authentik.seen.at(-1), "DELETE /authenticators/admin/duo/1/");
  await assert.rejects(provider.removeFactor(person, factors[6]!.id, false), says(/Remove it in authentik/));
  await assert.rejects(provider.removeFactor(person, "1", false), NotFoundError);
});

withAuthentik("recovery codes are not enough for the admin to get back in with", async ({ authentik, provider, find }) => {
  const alex = await find("alex");
  authentik.enroll(Number(alex.id), "webauthn");
  authentik.enroll(Number(alex.id), "static");
  await assert.rejects(provider.removePasskeys(alex, true), LockoutError);
  authentik.enroll(Number(alex.id), "totp");
  assert.equal(await provider.removePasskeys(alex, true), 1);
});

withAuthentik("someone with only a text message code has a second factor", async ({ authentik, provider }) => {
  const { pk } = authentik.addUser("guest");
  authentik.enroll(pk, "sms");
  const read = async () => (await provider.overview(await provider.directory())).summaries.get("guest");
  assert.deepEqual([(await read())?.passkeys, (await read())?.totp, (await read())?.others], [0, false, true]);
  authentik.refuse = /admin\/duo/;
  assert.equal((await read())?.others, undefined, "unknown when one kind can't be read");
});

withAuthentik("a removal that stops halfway says so", async ({ authentik, provider, find, logged }) => {
  const { pk } = authentik.addUser("guest");
  for (let i = 0; i < 3; i++) authentik.enroll(pk, "webauthn");
  authentik.before = (line) => (line === "DELETE /authenticators/admin/webauthn/2/" ? no(500) : undefined);
  await assert.rejects(provider.removePasskeys(await find("guest"), false), says(/^Only 1 of 3 were removed/));
  assert.deepEqual(logged, []);
});

withAuthentik("sign-ins are described, and are theirs alone", async ({ authentik, provider, find }) => {
  const guestUser = authentik.addUser("guest", { last_login: "2026-12-23T02:46:50.398522Z" });
  const earlier = { ...guestUser, pk: 999 };
  const device = (kind: string) => ({ auth_method: "password", auth_method_args: { mfa_devices: [{ model_name: `${kind}device`, name: "x" }] } });
  authentik.signIn("login", guestUser, device("webauthn"));
  authentik.signIn("login", guestUser, device("static"));
  authentik.signIn("login", guestUser, { auth_method: "password", auth_method_args: { known_device: true } });
  authentik.signIn("login", guestUser, { auth_method: "auth_webauthn_pwl", auth_method_args: { mfa_devices: [{ model_name: "webauthndevice" }] } });
  authentik.signIn("login", guestUser, { source: { name: "GitHub" } });
  authentik.signIn("login", guestUser, {});
  authentik.signIn("login_failed", guestUser, { username: "guest", stage: { model_name: "passwordstage" } });
  authentik.signIn("login_failed", guestUser, { username: "guest", auth_method_args: { device_class: "totp" }, stage: { model_name: "authenticatorvalidatestage" } });
  authentik.signIn("login_failed", earlier, { username: "guest" });
  authentik.signIn("login_failed", guestUser, { username: "guest" }, 25 * HOUR_MS);

  const guest = await find("guest");
  const { signIns = [], more } = (await provider.signIns(guest, 1)) ?? {};
  assert.deepEqual(signIns.map(({ method, successful }) => [method, successful]), [["Password and passkey", true], ["Password and recovery code", true], ["Password", true], ["Passkey", true], ["GitHub", true], ["Other", true], ["Password", false], ["Code", false], ["Other", false]]);
  assert.equal(more, false);
  assert.deepEqual((await provider.details(guest)).signIns, { signIns: signIns.slice(0, 5), more: true });
  const { summaries, knowsSignIns } = await provider.overview(await provider.directory());
  assert.equal(knowsSignIns, true);
  assert.deepEqual(summaries.get("guest"), { passkeys: 0, totp: false, others: false, lastSignIn: new Date("2026-12-23T02:46:50.398Z"), failuresToday: 2 });
});

withAuthentik("a long history comes a page at a time", async ({ authentik, provider, find }) => {
  const guestUser = authentik.addUser("guest");
  for (let i = 0; i < 30; i++) authentik.signIn("login", guestUser, { auth_method: "password" }, i * 1000);
  const guest = await find("guest");
  const pages = [await provider.signIns(guest, 1), await provider.signIns(guest, 2), await provider.signIns(guest, 3)];
  assert.deepEqual(pages.map((page) => [page?.signIns.length, page?.more]), [[25, true], [5, false], [0, false]]);
});

withAuthentik("the setup page hears what the token may read", async ({ authentik, provider }) => {
  assert.deepEqual((await provider.checks()).map(({ state }) => state), ["good", "good", "good"]);
  authentik.refuse = /^GET \/events\//;
  assert.deepEqual((await provider.checks()).map(({ state, title }) => [state, title]).at(-1), ["note", "The token can’t read sign\u2011ins"]);
});

withAuthentik("a flood of failed sign-ins is not read to its end", async ({ authentik, provider, find }) => {
  const alex = authentik.users[0]!;
  for (let i = 0; i < 2500; i++) authentik.signIn("login_failed", alex, { username: "alex" });
  const { summaries } = await provider.overview({ people: [await find("alex")], groups: [], version: "" });
  assert.equal(summaries.get("alex")?.failuresToday, 1000);
  assert.equal(authentik.seen.filter((line) => line === "GET /events/events/").length, 10);
});

withAuthentik("what the token may not read is unknown, not empty", async ({ authentik, provider, find, logged }) => {
  authentik.refuse = /^GET \/(events|authenticators\/admin\/totp)\//;
  const alex = await find("alex");
  authentik.enroll(Number(alex.id), "totp");
  authentik.enroll(Number(alex.id), "webauthn");
  assert.deepEqual(await provider.details(alex), { writable: true, factors: undefined, signIns: undefined });
  const { summaries, problem } = await provider.overview(await provider.directory());
  assert.deepEqual([problem, summaries.get("alex")], [undefined, { passkeys: 1, totp: undefined, others: false, lastSignIn: undefined, failuresToday: undefined }]);
  assert.deepEqual(logged, []);

  authentik.refuse = /^$/;
  authentik.before = (line) => (line.startsWith("GET /events/") ? no(500) : undefined);
  assert.equal((await provider.details(alex)).signIns, undefined);
  assert.deepEqual(logged, ["GET /events/events/ answered 500"]);
});

withAuthentik("a locked password is a ban that can be lifted", async ({ authentik, provider }) => {
  const { pk } = authentik.addUser("guest", { password_locked: true });
  const { bans } = await provider.overview(await provider.directory());
  assert.deepEqual(bans, [{ id: String(pk * 10), kind: "user", target: "guest", time: undefined, expires: undefined, reason: "Password locked" }]);
  await assert.rejects(provider.liftBan("ip", bans[0]!.id), NotFoundError);
  assert.equal(await provider.liftBan("user", bans[0]!.id), "guest");
  await assert.rejects(provider.liftBan("user", bans[0]!.id), NotFoundError);
});

withAuthentik("no secret gets into an error or the log", async ({ authentik, provider, find, logged }) => {
  const errors: ProviderError[] = [];
  const keep = (error: ProviderError) => void errors.push(error);
  const secret = "a password nobody should see";
  authentik.before = (line) => (line.endsWith("/set_password/") ? no(400, { password: [`${secret} is bad`] }) : undefined);
  await provider.add(guest({ password: secret })).catch(keep);
  const alex = await find("alex");
  await provider.setPassword(alex, secret, false, alex.version).catch(keep);
  authentik.refuse = /./;
  await provider.directory().catch(keep);
  assert.equal(errors.length, 3);
  for (const text of [...errors.flatMap((error) => [error.message, error.log ?? "", error.stack ?? ""]), ...logged]) {
    assert.ok(!text.includes(secret) && !text.includes(TOKEN), text);
  }
});
