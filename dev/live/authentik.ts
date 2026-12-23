import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { type BrowserContext, chromium, type Page } from "playwright-core";
import type { Person } from "../../src/provider.ts";
import { checkProvider } from "../../test/provider-contract.ts";
import { closeAll, httpsInFrontOf, secretFile, startApp } from "./shared.ts";

/**
 * authentik, set up with the blueprint in docs/authentik.md, so what people
 * copy from there is what is checked here.
 */

const APP_PORT = 19312;
const APP = `https://localhost:${APP_PORT}`;
const ADMIN = "alex";
const PASSWORD = "correct horse battery staple 9";
/** From the compose file. Used only to set things up, never by the app. */
const BOOTSTRAP_TOKEN = "throwaway-bootstrap-token";

const started = Date.now();
const say = (message: string) => console.log(`${((Date.now() - started) / 1000).toFixed(1).padStart(5)}s  ${message}`);

/** Every ID token this app is given, to see what authentik put in it. */
const idTokens: { alg: unknown; amr: unknown }[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = async (...args) => {
  const response = await realFetch(...args);
  if (String(args[0]).endsWith("/application/o/token/")) {
    const { id_token: token = "" } = (await response.clone().json()) as { id_token?: string };
    const [header, claims] = token.split(".").slice(0, 2).map((part) => JSON.parse(Buffer.from(part, "base64url").toString()));
    if (header) idTokens.push({ alg: header.alg, amr: claims.amr });
  }
  return response;
};

// The port authentik was told is its own, in the compose file.
const AUTHENTIK = await httpsInFrontOf(19310, 19311);
const browser = await chromium.launch();

/** authentik's API as its first admin. */
async function setup<T>(method: string, path: string, body?: unknown): Promise<T> {
  const response = await realFetch(`${AUTHENTIK}/api/v3${path}`, {
    method,
    headers: { authorization: `Bearer ${BOOTSTRAP_TOKEN}`, ...(body !== undefined && !(body instanceof FormData) && { "content-type": "application/json" }) },
    ...(body !== undefined && { body: body instanceof FormData ? body : JSON.stringify(body) }),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`setup: ${method} ${path} answered ${response.status} ${text.slice(0, 500)}`);
  return (text ? JSON.parse(text) : undefined) as T;
}

// ------------------------------------------------------------- the browser

interface Challenge {
  component: string;
  to?: string;
  config_url?: string;
  registration?: unknown;
  device_challenges?: { device_class: string; challenge: unknown }[];
  response_errors?: unknown;
}

interface Device {
  context: BrowserContext;
  page: Page;
  /** Swaps in an authenticator with no passkeys on it. */
  newAuthenticator(): Promise<void>;
}

async function newDevice(): Promise<Device> {
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  // The script goes through authentik's sign-in itself. Its page would do the same behind the script's back, and authentik mixes the two up.
  await context.route(`${AUTHENTIK}/static/**`, (route) => route.abort());
  const page = await context.newPage();
  const devtools = await context.newCDPSession(page);
  await devtools.send("WebAuthn.enable");
  let authenticatorId: string | undefined;
  const newAuthenticator = async () => {
    if (authenticatorId) await devtools.send("WebAuthn.removeVirtualAuthenticator", { authenticatorId });
    ({ authenticatorId } = await devtools.send("WebAuthn.addVirtualAuthenticator", { options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } }));
  };
  await newAuthenticator();
  return { context, page, newAuthenticator };
}

/** One step of a flow, as authentik's own pages take it. The `query` is the one on the page the flow is on. */
async function step({ context, page }: Device, flow: string, answer?: Record<string, unknown>): Promise<Challenge> {
  const query = page.url().startsWith(`${AUTHENTIK}/if/flow/`) ? new URL(page.url()).search.slice(1) : "";
  const csrf = (await context.cookies(AUTHENTIK)).find((cookie) => cookie.name === "authentik_csrf")?.value ?? "";
  const url = `${AUTHENTIK}/api/v3/flows/executor/${flow}/?query=${encodeURIComponent(query)}`;
  const response = await (answer ? page.request.post(url, { data: answer, headers: { "x-authentik-csrf": csrf, referer: AUTHENTIK } }) : page.request.get(url));
  const challenge = (await response.json()) as Challenge;
  assert.equal(challenge.response_errors, undefined, JSON.stringify(challenge.response_errors));
  return challenge;
}

/** Runs a WebAuthn ceremony in the page, with the browser's own code on both ends. */
function ceremony({ page }: Device, kind: "create" | "get", options: unknown): Promise<unknown> {
  const parse = kind === "create" ? "parseCreationOptionsFromJSON" : "parseRequestOptionsFromJSON";
  return page.evaluate(`navigator.credentials.${kind}({ publicKey: PublicKeyCredential.${parse}(${JSON.stringify(options)}) }).then((credential) => credential.toJSON())`);
}

/** Answers the sign-in the device is at, with a passkey if it is asked for a second factor. Returns where to go next. */
async function answerSignIn(device: Device, username: string, password: string): Promise<string> {
  const flow = "default-authentication-flow";
  await step(device, flow);
  await step(device, flow, { component: "ak-stage-identification", uid_field: username });
  let next = await step(device, flow, { component: "ak-stage-password", password });
  if (next.component === "ak-stage-authenticator-validate") {
    const passkey = next.device_challenges?.find((challenge) => challenge.device_class === "webauthn");
    next = await step(device, flow, { component: next.component, webauthn: await ceremony(device, "get", passkey?.challenge) });
  }
  assert.equal(next.component, "xak-flow-redirect");
  return new URL(next.to!, AUTHENTIK).href;
}

async function addPasskey(device: Device): Promise<void> {
  const flow = "default-authenticator-webauthn-setup";
  const { registration } = await step(device, flow);
  const next = await step(device, flow, { component: "ak-stage-authenticator-webauthn", response: await ceremony(device, "create", registration) });
  assert.equal(next.component, "xak-flow-redirect");
}

async function addAuthenticatorApp(device: Device): Promise<void> {
  const flow = "default-authenticator-totp-setup";
  const secret = new URL((await step(device, flow)).config_url!).searchParams.get("secret")!;
  const next = await step(device, flow, { component: "ak-stage-authenticator-totp", code: totp(secret) });
  assert.equal(next.component, "xak-flow-redirect");
}

/** Changes authentik's database, for what only a paid authentik does by itself. */
function sql(statement: string): void {
  execFileSync("docker", ["exec", "sso-accounts-live-authentik-postgresql-1", "psql", "-U", "authentik", "-v", "ON_ERROR_STOP=1", "-c", statement], { stdio: ["ignore", "ignore", "inherit"] });
}

/** The code an authenticator app shows now for a base32 secret (RFC 6238). */
function totp(secret: string): string {
  const bits = [...secret].map((letter) => "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".indexOf(letter).toString(2).padStart(5, "0")).join("");
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)));
  const digest = createHmac("sha1", Buffer.from(bits.match(/.{8}/g)!.map((byte) => Number.parseInt(byte, 2)))).update(counter).digest();
  return String((digest.readUInt32BE(digest[19]! & 15) & 0x7fffffff) % 1e6).padStart(6, "0");
}

/** Opens this app, signs in at authentik, and returns the heading of the page it ends on. */
async function openApp(device: Device): Promise<string> {
  await device.page.goto(APP);
  if (device.page.url().startsWith(AUTHENTIK)) await device.page.goto(await answerSignIn(device, ADMIN, PASSWORD));
  assert.ok(device.page.url().startsWith(APP), device.page.url());
  return (await device.page.locator("h1").textContent()) ?? "";
}

try {
  // ------------------------------------------------------------ setting up
  // authentik answers before its worker has applied the blueprints that make the default flows.
  for (const giveUp = Date.now() + 180_000; ; await sleep(500)) {
    const { results } = await setup<{ results: { path: string; status: string }[] }>("GET", "/managed/blueprints/?page_size=100");
    const waiting = results.filter((blueprint) => blueprint.status !== "successful");
    if (results.length > 0 && waiting.length === 0) break;
    assert.ok(Date.now() < giveUp, `authentik's own blueprints are not ready: ${waiting.map(({ path, status }) => `${path} ${status}`).join(", ")}`);
  }
  say("authentik is ready");

  const { results: [admins] } = await setup<{ results: { pk: string }[] }>("GET", "/core/groups/?name=authentik%20Admins");
  const { pk: adminPk } = await setup<{ pk: number }>("POST", "/core/users/", { username: ADMIN, name: "Alex", email: "alex@example.com", groups: [admins!.pk] });
  await setup("POST", `/core/users/${adminPk}/set_password/`, { password: PASSWORD });

  const blueprint = /```yaml\n(.*?)```/s.exec(readFileSync(new URL("../../docs/authentik.md", import.meta.url), "utf8"))![1]!;
  const upload = new FormData();
  upload.set("file", new Blob([blueprint.replace("https://accounts.example.com", APP)]), "accounts.yaml");
  const imported = await setup<{ success: boolean; imported: boolean; logs: { log_level: string; event: string }[] }>("POST", "/managed/blueprints/import/", upload);
  assert.ok(imported.success && imported.imported, JSON.stringify(imported.logs.filter((line) => line.log_level !== "info")));
  const { key } = await setup<{ key: string }>("GET", "/core/tokens/accounts-page/view_key/");
  const { results: [client] } = await setup<{ results: { client_secret: string }[] }>("GET", "/providers/oauth2/?name=Accounts%20page");

  const { provider } = await startApp(APP_PORT, {
    PROVIDER: "authentik",
    PROVIDER_TOKEN_FILE: secretFile("token", key),
    OIDC_ISSUER: `${AUTHENTIK}/application/o/accounts/`,
    OIDC_CLIENT_SECRET_FILE: secretFile("client-secret", client!.client_secret),
    ADMIN_USER: ADMIN,
  });
  say("the blueprint from docs/authentik.md is in place");

  // --------------------------------------------------- without a second factor
  const alex = await newDevice();
  assert.equal(await openApp(alex), "Can’t sign in");
  assert.match(await alex.page.locator("body").innerText(), /second factor/);
  assert.deepEqual(idTokens.at(-1), { alg: "RS256", amr: ["pwd"] });
  say(`password alone: refused, with ${JSON.stringify(idTokens.at(-1))}`);

  // ------------------------------------------------------------ the contract
  await checkProvider(provider, {
    adminUser: ADMIN,
    password: PASSWORD,
    // As they would themselves: signed in, on authentik's own setup flows.
    async enroll({ username }, { passkeys, totp }) {
      const device = username === ADMIN ? alex : await newDevice();
      await device.context.clearCookies();
      // The contract gave everyone else a temporary password last.
      await device.page.goto(`${AUTHENTIK}/if/flow/default-authentication-flow/`);
      await answerSignIn(device, username, username === ADMIN ? PASSWORD : `${PASSWORD} temporary`);
      for (let i = 0; i < passkeys; i++) {
        // An authenticator holds one passkey for each account.
        if (i > 0) await device.newAuthenticator();
        await addPasskey(device);
      }
      if (totp) await addAuthenticatorApp(device);
    },
  });
  say("the contract holds, with the service account's token");

  // ------------------------------------------------------ with a second factor
  await alex.context.clearCookies();
  assert.equal(await openApp(alex), "People");
  assert.deepEqual(idTokens.at(-1), { alg: "RS256", amr: ["pwd", "mfa"] });
  say(`password and passkey: signed in, with ${JSON.stringify(idTokens.at(-1))}`);

  // ------------------------------------------------------- the rest of a page
  const find = async (username: string): Promise<Person> => (await provider.directory()).people.find((person) => person.username === username)!;
  const add = async (username: string, groups: string[] = []) => {
    await provider.add({ username, displayname: username, email: undefined, groups, password: PASSWORD, temporary: false }, "");
    return find(username);
  };
  const summary = async (username: string) => (await provider.overview(await provider.directory())).summaries.get(username);

  let sam = await add("sam");
  assert.deepEqual(await summary("sam"), { passkeys: 0, totp: false, others: false, lastSignIn: undefined, failuresToday: 0 });
  const phone = await newDevice();
  await phone.page.goto(`${AUTHENTIK}/if/flow/default-authentication-flow/`);
  await assert.rejects(answerSignIn(phone, "sam", "not the password"), /Invalid password/);
  await phone.context.clearCookies();
  await answerSignIn(phone, "sam", PASSWORD);
  const { signIns } = await provider.details(sam);
  assert.deepEqual(signIns?.signIns.map(({ successful, method, ip }) => [successful, method, ip]), [[true, "Password", "203.0.113.7"], [false, "Password", "203.0.113.7"]]);
  assert.equal((await provider.details(await find(ADMIN))).signIns?.signIns[0]?.method, "Password and passkey");
  assert.deepEqual(await provider.signIns(sam, 1), signIns);
  assert.deepEqual(await provider.signIns(sam, 2), { signIns: [], more: false });
  const { failuresToday, lastSignIn } = (await summary("sam"))!;
  assert.equal(failuresToday, 1);
  assert.ok(lastSignIn && Date.now() - lastSignIn.getTime() < 60_000);
  say("sign-ins and failures show");

  const signedIn = async () => (await phone.page.request.get(`${AUTHENTIK}/api/v3/core/users/me/`)).ok();
  await provider.setPassword(sam, PASSWORD, false, sam.version);
  assert.ok(await signedIn(), "a new password leaves them signed in, as the docs say");
  await provider.setDisabled(sam, true, sam.version);
  sam = await find("sam");
  await provider.setDisabled(sam, false, sam.version);
  assert.ok(!(await signedIn()), "disabling signs them out");

  const { results: [lockable] } = await setup<{ results: { password_device: number }[] }>("GET", "/core/users/?username=sam");
  sql(`UPDATE authentik_stages_password_passworddevice SET locked_at = now() WHERE id = ${lockable!.password_device}`);
  const { bans: [ban] } = await provider.overview(await provider.directory());
  assert.deepEqual([ban?.kind, ban?.target], ["user", "sam"]);
  assert.equal(await provider.liftBan("user", ban!.id), "sam");
  assert.deepEqual((await provider.overview(await provider.directory())).bans, []);
  say("disabling signs someone out, and a locked password can be unlocked");

  // ----------------------------------------------------------------- groups
  sam = await find("sam");
  await assert.rejects(provider.update(sam, { ...sam, groups: ["authentik Admins"] }, sam.version), /superuser rights/);
  assert.deepEqual((await find("sam")).groups, []);
  // Someone who is in one already can still be edited.
  const admin = await find(ADMIN);
  await provider.update(admin, { ...admin, displayname: "Alex A.", groups: [...admin.groups, "app-wiki"] }, admin.version);
  assert.deepEqual((await find(ADMIN)).groups, ["app-wiki", "authentik Admins"]);

  // An app that asks for its group, as the docs tell people to set up.
  const wiki = await setup<{ pk: string }>("POST", "/core/applications/", { name: "Wiki", slug: "wiki" });
  const { results: [group] } = await setup<{ results: { pk: string }[] }>("GET", "/core/groups/?name=app-wiki");
  const mayOpen = async ({ id }: Person) => (await setup<{ passing: boolean }>("GET", `/core/applications/wiki/check_access/?for_user=${id}`)).passing;
  assert.ok(await mayOpen(sam), "an app that asks for nothing lets everyone in");
  await setup("POST", "/policies/bindings/", { target: wiki.pk, group: group!.pk, order: 0 });
  assert.ok(!(await mayOpen(sam)));
  await provider.update(sam, { ...sam, groups: ["app-wiki"] }, sam.version);
  assert.ok(await mayOpen(sam));
  say("superuser groups are out of reach, and app-wiki lets someone into the wiki");

  // ------------------------------------------------- long lists, fewer rights
  // More than authentik gives out in one page. One by one, as all at once is more than its database takes.
  for (let i = 0; i < 100; i++) await setup("POST", "/core/users/", { username: `many-${i}`, name: "", email: "" });
  const names = (await provider.directory()).people.map((person) => person.username);
  assert.deepEqual(names.filter((name) => !name.startsWith("many-")).sort(), ["akadmin", ADMIN, "sam"], "no service accounts");
  assert.equal(new Set(names).size, 103);

  const { results: [role] } = await setup<{ results: { pk: string }[] }>("GET", "/rbac/roles/?name=Accounts%20page");
  await setup("PATCH", `/rbac/permissions/assigned_by_roles/${role!.pk}/unassign/`, { permissions: ["authentik_events.view_event", "authentik_stages_authenticator_totp.view_totpdevice"] });
  const less = await provider.details(await find(ADMIN));
  assert.deepEqual([less.signIns, less.factors], [undefined, undefined], "what the token may not read is unknown, not empty");
  assert.deepEqual([(await summary(ADMIN))?.passkeys, (await summary(ADMIN))?.totp], [1, undefined]);
  say("lists are read to the end, and a token with fewer rights leaves parts out");
} finally {
  await browser.close();
  closeAll();
}
// The front keeps connections to authentik open, which would hold this up.
process.exit(0);
