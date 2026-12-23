import assert from "node:assert/strict";
import type { IncomingMessage } from "node:http";
import { test } from "node:test";
import { LockoutError } from "../../src/guard.ts";
import { ConflictError, type NewPerson, NotFoundError, type Person, ProviderError, TakenError } from "../../src/provider.ts";
import { Keycloak } from "../../src/providers/keycloak.ts";
import { listen } from "../helpers.ts";
import { checkProvider } from "../provider-contract.ts";

const SECRET = "the-client-secret";
const PASSWORD = "correct horse battery";

interface User {
  id: string;
  username: string;
  firstName?: string;
  lastName?: string;
  email?: string;
  emailVerified: boolean;
  enabled: boolean;
  attributes: Record<string, string[]>;
  groups: Set<string>;
  credentials: { id: string; type: string; userLabel?: string; createdDate: number }[];
  password: { value: string; temporary: boolean };
  lockout?: { disabled: boolean; lastFailure: number; failedLoginNotBefore: number };
}

interface Reply {
  status: number;
  body?: unknown;
}

const ok = (body?: unknown): Reply => ({ status: body === undefined ? 204 : 200, body });
const no = (status: number, body: unknown = { error: "HTTP 404 Not Found" }): Reply => ({ status, body });

/** Keycloak 26.8.4, as far as the adapter asks it anything. Its answers are the ones the real one gave. */
class StandIn {
  readonly users: User[] = [];
  /** Paths by ID. */
  readonly groups = new Map<string, string>();
  events: object[] = [];
  eventsEnabled = true;
  bruteForceProtected = true;
  expiresIn = 300;
  /** Requests it answers 403, as it does when a role is missing. */
  refuse = /^$/;
  /** What happens just before a request is answered. */
  before: (line: string) => void = () => {};
  /** Every request to the admin API, and the body of each change. */
  readonly seen: string[] = [];
  readonly sent: unknown[] = [];
  tokens = 0;
  #ids = 0;

  addUser(username: string, more: Partial<User> = {}): User {
    const user: User = { id: `user-${++this.#ids}`, username, firstName: username, emailVerified: false, enabled: true, attributes: {}, groups: new Set(), credentials: [], password: { value: PASSWORD, temporary: false }, ...more };
    this.users.push(user);
    return user;
  }

  addGroup(path: string): string {
    const id = `group-${++this.#ids}`;
    this.groups.set(id, path);
    return id;
  }

  enroll(user: User, type: string, userLabel?: string): string {
    const id = `credential-${++this.#ids}`;
    user.credentials.push({ id, type, createdDate: 1_790_000_000_000, ...(userLabel && { userLabel }) });
    return id;
  }

  async answer(req: IncomingMessage): Promise<Reply> {
    let text = "";
    for await (const chunk of req) text += String(chunk);
    const { pathname, searchParams } = new URL(req.url ?? "", "http://keycloak");
    if (pathname === "/realms/home/protocol/openid-connect/token") return this.#token(new URLSearchParams(text));
    if (pathname.startsWith("/realms/")) return no(404, { error: "Realm does not exist" });
    if (req.headers.authorization !== `Bearer token-${this.tokens}`) return no(401, { error: "HTTP 401 Unauthorized" });
    const line = `${req.method} ${pathname.replace("/admin/realms/home", "")}`;
    this.before(line);
    this.seen.push(line);
    if (text) this.sent.push(JSON.parse(text));
    if (this.refuse.test(line)) return no(403, { error: "HTTP 403 Forbidden" });
    return this.#admin(line, searchParams, text ? JSON.parse(text) : undefined);
  }

  #token(form: URLSearchParams): Reply {
    if (form.get("client_id") !== "accounts" || form.get("client_secret") !== SECRET) return no(401, { error: "unauthorized_client", error_description: "Invalid client or Invalid client credentials" });
    if (form.get("scope") !== "kc-admin-api") return no(400, { error: "invalid_scope" });
    return ok({ access_token: `token-${++this.tokens}`, expires_in: this.expiresIn });
  }

  #admin(line: string, query: URLSearchParams, body: any): Reply {
    const [method, path = ""] = line.split(" ") as [string, string];
    const [, kind, id, part, partId] = path.split("/").map(decodeURIComponent);
    const user = this.users.find((u) => u.id === id);
    if (path === "") return ok({ realm: "home", bruteForceProtected: this.bruteForceProtected });
    if (path === "/events/config") return ok({ eventsEnabled: this.eventsEnabled });
    if (kind === "events") {
      const first = Number(query.get("first") ?? 0);
      return ok(this.events.filter((event) => !query.has("user") || (event as { userId: string }).userId === query.get("user")).slice(first, first + Number(query.get("max"))));
    }
    if (kind === "attack-detection") {
      const locked = this.users.find((u) => path.endsWith(`/users/${u.id}`));
      if (!locked) return no(404);
      if (method === "DELETE") delete locked.lockout;
      return method === "DELETE" ? ok() : ok(locked.lockout ?? { disabled: false, lastFailure: 0, failedLoginNotBefore: 0, numFailures: 0 });
    }
    if (kind === "groups") {
      if (method === "GET") return ok([...this.groups].filter(([, p]) => query.get("search") === "*" || p.lastIndexOf("/") === 0).map(([groupId, p]) => ({ id: groupId, name: p.split("/").pop(), path: p, subGroups: [] })));
      if ([...this.groups.values()].includes(`/${body.name}`)) return no(409, { errorMessage: `Top level group named '${body.name}' already exists.` });
      this.addGroup(`/${body.name}`);
      return { status: 201 };
    }
    if (path === "/users" && method === "GET") {
      const listed = this.users.filter((u) => !query.has("username") || u.username === query.get("username")).sort((a, b) => (a.username < b.username ? -1 : 1));
      const first = Number(query.get("first") ?? 0);
      return ok(listed.slice(first, first + Number(query.get("max") ?? 100)).map((u) => this.#shown(u)));
    }
    if (path === "/users") {
      const refused = this.#refusal(body);
      if (refused) return refused;
      const { groups = [], credentials, ...fields } = body;
      const ids = groups.map((p: string) => [...this.groups].find(([, known]) => known === p)?.[0]);
      if (ids.includes(undefined)) return no(500, { error: "unknown_error" });
      this.addUser(body.username, { ...fields, groups: new Set(ids), password: credentials[0] });
      return { status: 201 };
    }
    if (!user) return no(404, { error: "User not found" });
    if (!part) {
      if (method === "GET") return ok(this.#shown(user));
      if (method === "DELETE") this.users.splice(this.users.indexOf(user), 1);
      const refused = method === "PUT" ? this.#refusal(body, user) : undefined;
      if (!refused && method === "PUT") Object.assign(user, body);
      return refused ?? ok();
    }
    if (part === "reset-password") {
      const refused = this.#policy(body.value);
      if (!refused) user.password = body;
      return refused ?? ok();
    }
    if (part === "credentials") {
      if (method === "GET") return ok([{ id: "password", type: "password", createdDate: 1 }, ...user.credentials]);
      const index = user.credentials.findIndex((credential) => credential.id === partId);
      if (index === -1) return no(404, { error: "Credential not found" });
      user.credentials.splice(index, 1);
      return ok();
    }
    if (method === "GET") return ok([...user.groups].map((groupId) => ({ id: groupId, path: this.groups.get(groupId) })));
    user.groups[method === "PUT" ? "add" : "delete"](partId!);
    return ok();
  }

  #shown({ id, username, firstName, lastName, email, emailVerified, enabled }: User) {
    // Keycloak leaves out what is empty.
    return { id, username, ...(firstName && { firstName }), ...(lastName && { lastName }), ...(email && { email }), emailVerified, enabled };
  }

  #policy(password: string): Reply | undefined {
    return password.length < 12 ? no(400, { error: "invalidPasswordMinLengthMessage", error_description: "Invalid password: minimum length 12." }) : undefined;
  }

  #refusal(body: any, self?: User): Reply | undefined {
    const others = this.users.filter((u) => u !== self);
    if (body.email && others.some((u) => u.email === body.email)) return no(409, { errorMessage: "User exists with same email" });
    if (body.username && others.some((u) => u.username === body.username)) return no(409, { errorMessage: "User exists with same username" });
    if (body.username && body.username.length < 3) return no(400, { field: "username", errorMessage: "error-invalid-length", params: ["username", 3, 255] });
    const wrong = ["firstName", "lastName"].filter((field) => /[<>&"$%!#?;*~/\\|^=[\]{}()]/.test(body[field] ?? "")).map((field) => ({ field, errorMessage: "error-person-name-invalid-character", params: [field] }));
    if (wrong.length > 0) return no(400, wrong.length > 1 ? { errors: wrong } : wrong[0]);
    return body.credentials && this.#policy(body.credentials[0].value);
  }
}

interface Started {
  keycloak: StandIn;
  provider: Keycloak;
  logged: string[];
  another(settings: Partial<ConstructorParameters<typeof Keycloak>[0]>): Keycloak;
  find(username: string): Promise<Person>;
}

/** A test with a Keycloak of its own, which has the admin in it. */
function withKeycloak(name: string, run: (started: Started) => Promise<void>): void {
  test(name, async () => {
    const keycloak = new StandIn();
    keycloak.addUser("alex", { firstName: "Alex", lastName: "Morgan", email: "alex@example.com" });
    const { server, port } = await listen(async (req, res) => {
      const { status, body } = await keycloak.answer(req);
      res.writeHead(status, { "content-type": "application/json" }).end(body === undefined ? undefined : JSON.stringify(body));
    });
    const logged: string[] = [];
    const another: Started["another"] = (settings) => new Keycloak({ url: `http://127.0.0.1:${port}`, realm: "home", clientId: "accounts", clientSecret: SECRET, log: (message) => logged.push(message), ...settings });
    const provider = another({});
    try {
      await run({ keycloak, provider, logged, another, find: async (username) => (await provider.directory()).people.find((person) => person.username === username)! });
    } finally {
      server.close();
      server.closeAllConnections();
    }
  });
}

const guest = (more: Partial<NewPerson> = {}): NewPerson => ({ username: "guest", displayname: "Guest", email: undefined, groups: [], password: PASSWORD, temporary: false, ...more });
const says = (message: RegExp) => (error: unknown) => error instanceof ProviderError && message.test(error.message);

withKeycloak("Keycloak does what every provider must", async ({ keycloak, provider, logged }) => {
  // Keycloak refuses markup in a name, so the contract's own name is no use here.
  await checkProvider(provider, {
    adminUser: "alex",
    displayname: "Zoë O’Brien van D'yk",
    async enroll({ id }, { passkeys, totp }) {
      const user = keycloak.users.find((u) => u.id === id)!;
      for (let i = 0; i < passkeys; i++) keycloak.enroll(user, i === 0 ? "webauthn-passwordless" : "webauthn");
      if (totp) keycloak.enroll(user, "otp");
    },
  });
  assert.deepEqual(logged, []);
});

withKeycloak("everyone is listed, however many there are, and whoever is deleted meanwhile is left out", async ({ keycloak, provider }) => {
  for (let i = 0; i < 1100; i++) keycloak.addUser(`many-${i}`);
  const gone = keycloak.users[600]!;
  keycloak.before = (line) => {
    if (line === `GET /users/${gone.id}/groups` && keycloak.users.includes(gone)) keycloak.users.splice(keycloak.users.indexOf(gone), 1);
  };
  const { people } = await provider.directory();
  assert.equal(new Set(people.map(({ id }) => id)).size, 1100);
  assert.ok(!people.some(({ id }) => id === gone.id));
});

withKeycloak("a group inside another goes by its path, and only top-level groups are made", async ({ keycloak, provider, find }) => {
  keycloak.addGroup("/family");
  keycloak.addGroup("/kids");
  const kids = keycloak.addGroup("/family/kids");
  const robin = keycloak.addUser("robin");
  let person = await find("robin");
  await provider.update(person, { ...person, groups: ["family/kids", "app-books"] }, person.version);
  person = await find("robin");
  assert.deepEqual(person.groups, ["app-books", "family/kids"]);
  assert.ok(robin.groups.has(kids));
  assert.deepEqual((await provider.directory()).groups, ["family", "kids", "family/kids", "app-books"]);
  await assert.rejects(provider.update(person, { ...person, groups: ["family/pets"] }, person.version), says(/no group “family\/pets”/));
  assert.ok(![...keycloak.groups.values()].includes("/family/pets"));

  keycloak.addGroup("/app-books/x");
  keycloak.addGroup("/app-books/x");
  await assert.rejects(provider.add(guest({ groups: ["app-books/x"] })), says(/two groups that both read/));
  assert.ok(!keycloak.users.some(({ username }) => username === "guest"));
});

withKeycloak("an edit sends only what changed", async ({ keycloak, provider, find }) => {
  keycloak.addUser("robin", { firstName: "Robin  Lee", lastName: "Example", email: "robin@example.com", emailVerified: true, attributes: { phone: ["555"] } });
  let person = await find("robin");
  assert.equal(person.displayname, "Robin Lee Example");
  await provider.update(person, { ...person, groups: ["family"] }, person.version);
  assert.deepEqual(keycloak.sent, [{ name: "family" }], "no name or email");
  person = await find("robin");
  await provider.update(person, { ...person, email: "lee@example.com" }, person.version);
  assert.deepEqual(keycloak.sent.pop(), { email: "lee@example.com", emailVerified: false });
  person = await find("robin");
  await provider.setDisabled(person, true, person.version);
  assert.deepEqual(keycloak.sent.pop(), { enabled: false });
});

withKeycloak("a name is one field here and two there", async ({ keycloak, provider, find }) => {
  const robin = keycloak.addUser("robin", { firstName: "Mary Ann", lastName: "Example" });
  const rename = async (displayname: string) => {
    const person = await find("robin");
    await provider.update(person, { ...person, displayname }, person.version);
    assert.equal((await find("robin")).displayname, displayname);
    return [robin.firstName, robin.lastName];
  };
  assert.deepEqual(await rename("Mary Ann van Dyk"), ["Mary Ann", "van Dyk"], "a first name of two words stays whole");
  assert.deepEqual(await rename("Mary Annette Dyk"), ["Mary", "Annette Dyk"]);
  assert.deepEqual(await rename("Mary"), ["Mary", ""]);
  assert.deepEqual(await rename("Ann de la Cruz"), ["Ann", "de la Cruz"]);
  robin.firstName = "";
  robin.lastName = "";
  assert.equal((await find("robin")).displayname, "robin", "nobody goes without a name");
});

withKeycloak("what Keycloak refuses is said in words, and changes nothing", async ({ keycloak, provider, find }) => {
  keycloak.addUser("robin", { email: "robin@example.com" });
  const people = keycloak.users.length;
  await assert.rejects(provider.add(guest({ username: "robin" })), TakenError);
  await assert.rejects(provider.add(guest({ username: "robin", email: "robin@example.com" })), TakenError, "Keycloak names only the email");
  await assert.rejects(provider.add(guest({ email: "robin@example.com" })), says(/Someone else has that email/));
  await assert.rejects(provider.add(guest({ username: "g" })), says(/username of 3 to 255 characters/));
  await assert.rejects(provider.add(guest({ displayname: "Guest <b>One</b>" })), says(/doesn’t allow a character in that name/));
  await assert.rejects(provider.add(guest({ displayname: "<i>Guest</i> <b>One</b>" })), says(/doesn’t allow a character in that name/));
  await assert.rejects(provider.add(guest({ password: "short" })), (error) => says(/refused that password: minimum length 12/)(error) && !(error as Error).message.includes("short"));
  assert.equal(keycloak.users.length, people);
  const person = await find("robin");
  await assert.rejects(provider.setPassword(person, "short", true, person.version), says(/minimum length 12/));
  await assert.rejects(provider.update(person, { ...person, email: "alex@example.com", groups: ["family"] }, person.version), says(/has that email/));
  assert.deepEqual(await find("robin"), person);
});

withKeycloak("a password given out as temporary has to be replaced", async ({ keycloak, provider, find }) => {
  await provider.add(guest({ temporary: true }));
  const user = keycloak.users.at(-1)!;
  assert.deepEqual([user.password.value, user.password.temporary], [PASSWORD, true]);
  const person = await find("guest");
  await provider.setPassword(person, `${PASSWORD} 2`, false, person.version);
  assert.deepEqual([user.password.value, user.password.temporary], [`${PASSWORD} 2`, false]);
});

withKeycloak("a change that stops half way says so, and takes access away before it gives any", async ({ keycloak, provider, find }) => {
  const robin = keycloak.addUser("robin", { groups: new Set([keycloak.addGroup("/app-books")]) });
  const music = keycloak.addGroup("/app-music");
  keycloak.refuse = new RegExp(`^PUT .*/groups/${music}$`);
  const person = await find("robin");
  await assert.rejects(provider.update(person, { ...person, displayname: "Robin Lee", groups: ["app-music"] }, person.version), says(/^Their name and email are saved, but not every change of groups and apps is\..*refused this app’s access/));
  assert.deepEqual([robin.lastName, robin.groups.size], ["Lee", 0]);

  const [first, second] = [keycloak.enroll(robin, "webauthn"), keycloak.enroll(robin, "webauthn-passwordless")];
  keycloak.refuse = new RegExp(`credentials/${second}$`);
  await assert.rejects(provider.removePasskeys(person, false), says(/^Only 1 of 2 were removed\./));
  assert.ok(!robin.credentials.some(({ id }) => id === first));
});

withKeycloak("the admin is checked against what they have now, and recovery codes are not enough", async ({ keycloak, provider, find }) => {
  const alex = keycloak.users[0]!;
  const app = keycloak.enroll(alex, "otp");
  const key = keycloak.enroll(alex, "webauthn", "Blue key");
  const codes = keycloak.enroll(alex, "recovery-authn-codes");
  const admin = await find("alex");
  assert.deepEqual((await provider.details(admin)).factors?.map(({ kind, name }) => [kind, name]), [["totp", "Authenticator app"], ["passkey", "Blue key"], ["other", "Recovery codes"]]);
  await provider.removeFactor(admin, app, true);
  await assert.rejects(provider.removeFactor(admin, key, true), LockoutError);
  await assert.rejects(provider.removePasskeys(admin, true), LockoutError);
  await provider.removeFactor(admin, codes, true);
  await assert.rejects(provider.removeFactor(admin, "password", true), NotFoundError, "a password is not a second factor");
  assert.deepEqual(alex.credentials.map(({ id }) => id), [key]);
  await assert.rejects(provider.setDisabled(admin, true, "old"), ConflictError);
});

withKeycloak("sign-ins come from the events Keycloak saves", async ({ keycloak, provider, logged, find }) => {
  const now = Date.now();
  const robin = keycloak.addUser("robin");
  const event = (type: string, ago: number, more: object = {}) => ({ time: now - ago, type, clientId: "sonarr", userId: robin.id, ipAddress: "203.0.113.7", details: { username: "robin" }, ...more });
  keycloak.events = [event("LOGIN_ERROR", 1000, { error: "user_temporarily_disabled" }), event("LOGIN", 2000), event("LOGIN_ERROR", 90_000_000, { error: "invalid_user_credentials", clientId: undefined })];
  const person = await find("robin");
  const { signIns, more } = (await provider.details(person)).signIns!;
  assert.equal(more, false);
  assert.deepEqual(signIns, [
    { time: new Date(now - 1000), successful: false, banned: true, method: "Sign\u2011in to sonarr", ip: "203.0.113.7" },
    { time: new Date(now - 2000), successful: true, banned: false, method: "Sign\u2011in to sonarr", ip: "203.0.113.7" },
    { time: new Date(now - 90_000_000), successful: false, banned: false, method: "Sign\u2011in", ip: "203.0.113.7" },
  ]);
  const overview = await provider.overview(await provider.directory());
  assert.deepEqual(overview.summaries.get("robin"), { passkeys: 0, totp: false, others: false, lastSignIn: new Date(now - 2000), failuresToday: 1 });
  assert.equal(overview.knowsSignIns, false, "older ones may be gone");

  assert.equal((await provider.details(await find("alex"))).signIns, undefined, "none saved is not none made");
  keycloak.eventsEnabled = false;
  assert.deepEqual([(await provider.details(person)).signIns, (await provider.details(person)).problem], [undefined, undefined]);
  assert.deepEqual(logged, []);

  keycloak.refuse = /^GET \/events/;
  const { problem, factors } = await provider.details(person);
  assert.match(problem ?? "", /^Sign\u2011ins are missing\. Keycloak refused/);
  assert.deepEqual(factors, []);
  assert.match((await provider.overview(await provider.directory())).problem ?? "", /^Sign\u2011ins are missing/);
  assert.match(logged[0] ?? "", /events\/config answered 403/);
});

withKeycloak("a long history comes a page at a time", async ({ keycloak, provider, find }) => {
  const robin = keycloak.addUser("robin");
  keycloak.events = Array.from({ length: 30 }, (_, i) => ({ time: 1_790_000_000_000 - i, type: "LOGIN", userId: robin.id }));
  const person = await find("robin");
  const newest = (await provider.details(person)).signIns;
  assert.deepEqual([newest?.signIns.length, newest?.more], [5, true]);
  const pages = [await provider.signIns(person, 1), await provider.signIns(person, 2), await provider.signIns(person, 3)];
  assert.deepEqual(pages.map((page) => [page?.signIns.length, page?.more]), [[25, true], [5, false], [0, false]]);
  assert.equal(pages[1]?.signIns[0]?.time?.getTime(), 1_790_000_000_000 - 25);
});

withKeycloak("a lockout shows as a ban until it is lifted", async ({ keycloak, provider }) => {
  const robin = keycloak.addUser("robin", { lockout: { disabled: true, lastFailure: 1_790_000_000_000, failedLoginNotBefore: 1_790_000_060 } });
  const bans = async () => (await provider.overview(await provider.directory())).bans;
  assert.deepEqual(await bans(), [{ id: robin.id, kind: "user", target: "robin", time: new Date(1_790_000_000_000), expires: new Date(1_790_000_060_000), reason: "Too many failed sign\u2011ins" }]);
  assert.equal(await provider.liftBan("user", robin.id), "robin");
  assert.deepEqual(await bans(), []);
  await assert.rejects(provider.liftBan("user", robin.id), NotFoundError);
  await assert.rejects(provider.liftBan("ip", robin.id), NotFoundError);

  keycloak.bruteForceProtected = false;
  keycloak.seen.length = 0;
  await bans();
  assert.ok(!keycloak.seen.some((line) => line.includes("attack-detection")), "nobody is asked about when there are no lockouts");
});

withKeycloak("the setup page hears about the realm settings this app relies on", async ({ keycloak, provider }) => {
  assert.deepEqual((await provider.checks()).map(({ state }) => state), ["good", "good"]);
  keycloak.bruteForceProtected = false;
  keycloak.eventsEnabled = false;
  assert.deepEqual((await provider.checks()).map(({ state }) => state), ["fix", "note"]);
  keycloak.refuse = /^GET \/events/;
  assert.match((await provider.checks())[1]?.help ?? "", /Keycloak refused/);
});

withKeycloak("one token serves until shortly before it expires", async ({ keycloak, provider, another }) => {
  for (let i = 0; i < 20; i++) keycloak.addUser(`many-${i}`);
  await provider.overview(await provider.directory());
  await provider.directory();
  assert.equal(keycloak.tokens, 1);
  keycloak.refuse = /^GET \/groups$/;
  await assert.rejects(provider.directory(), says(/refused this app’s access/));
  keycloak.refuse = /^$/;
  await provider.directory();
  assert.equal(keycloak.tokens, 2, "a refusal gets a new one, which may have the role that was missing");
  keycloak.expiresIn = 30;
  const short = another({});
  await short.directory();
  const { tokens } = keycloak;
  await short.directory();
  assert.ok(keycloak.tokens > tokens, "one with less than half a minute left is not used again");
});

withKeycloak("a sign-in Keycloak refuses is explained without the secret, and tried again", async ({ keycloak, another }) => {
  const settings = { clientSecret: "not-the-secret" };
  for (const [provider, message] of [
    [another(settings), /gave this app no access token\. Check the realm, the client and its secret/],
    [another({ realm: "other" }), /gave this app no access token/],
    [another({ url: "http://127.0.0.1:9" }), /isn’t answering/],
  ] as const) {
    await assert.rejects(provider.directory(), (error) => says(message)(error) && !JSON.stringify([(error as Error).message, (error as ProviderError).log]).includes(settings.clientSecret));
  }
  const provider = another({});
  const token = keycloak.answer;
  keycloak.answer = async () => ({ status: 503 });
  await assert.rejects(provider.directory());
  keycloak.answer = token;
  assert.equal((await provider.directory()).people.length, 1);
});
