import assert from "node:assert/strict";
import { type BrowserContext, chromium, type Page } from "playwright-core";
import { LockoutError } from "../../src/guard.ts";
import { NotFoundError, ProviderError } from "../../src/provider.ts";
import { PocketId } from "../../src/providers/pocket-id.ts";
import { SESSION_COOKIE } from "../../src/session.ts";
import { checkProvider } from "../../test/provider-contract.ts";
import { closeAll, httpsInFrontOf, secretFile, startApp } from "./shared.ts";

/** Pocket ID from nothing: the least a key needs, the contract, passkeys, LDAP, and signing in to this app. */

/** The first three match pocket-id.compose.yml, as Pocket ID must know its own address before it starts. */
const API = "http://127.0.0.1:21411";
const HTTPS_PORT = 21412;
const SETUP_KEY = "only-for-this-throwaway-container";
const APP_PORT = 21413;
const ADMIN = "boss";

/** What docs/pocket-id.md asks for. */
const SCOPES = ["users:read", "users:write", "users:login-codes", "groups:read", "groups:write", "audit-logs:read"];

const logged = (message: string) => console.log(`  log: ${message}`);
const step = (text: string) => console.log(`- ${text}`);

async function call<T>(headers: Record<string, string>, method: string, path: string, body?: unknown): Promise<{ data: T; response: Response }> {
  const response = await fetch(API + path, { method, headers: { ...headers, ...(body === undefined ? {} : { "content-type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await response.text();
  assert.ok(response.ok, `${method} ${path} answered ${response.status}`);
  return { data: (text ? JSON.parse(text) : undefined) as T, response };
}

const setUp = async <T>(method: string, path: string, body?: unknown): Promise<T> => (await call<T>({ "X-API-Key": SETUP_KEY }, method, path, body)).data;
const setting = (values: Record<string, string>) => setUp("PATCH", "/api/admin/application-configuration", values);

interface RawUser {
  id: string;
  username: string;
  [field: string]: unknown;
}
const rawUser = async (username: string) => (await setUp<{ data: RawUser[] }>("GET", `/api/admin/users?search=${username}`)).data.find((user) => user.username === username)!;

/** Ten at a time with a rest between, as Pocket ID limits how fast it is asked. */
async function inTens<T>(items: T[], work: (item: T) => Promise<unknown>): Promise<void> {
  for (let i = 0; i < items.length; i += 10) {
    await Promise.all(items.slice(i, i + 10).map(work));
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/** The message of a refusal the page would show. */
async function refusal(work: Promise<unknown>): Promise<string> {
  let message = "";
  await assert.rejects(work, (error) => {
    assert.ok(error instanceof ProviderError, String(error));
    message = error.message;
    return true;
  });
  return message;
}

/** Every ID token this app is given, to see what Pocket ID put in it. */
const idTokens: { alg: string; amr: unknown }[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = async (...args) => {
  const response = await realFetch(...args);
  if (String(args[0]).endsWith("/api/oidc/token")) {
    const { id_token: token = "" } = (await response.clone().json()) as { id_token?: string };
    const [header, claims] = token.split(".").slice(0, 2).map((part) => JSON.parse(Buffer.from(part, "base64url").toString()));
    if (header) idTokens.push({ alg: header.alg, amr: claims.amr });
  }
  return response;
};

const issuer = await httpsInFrontOf(Number(new URL(API).port), HTTPS_PORT);
const browser = await chromium.launch();

/** A browser of someone's own, on a device that can hold passkeys, and a way to swap it for another device. */
async function person(): Promise<{ context: BrowserContext; page: Page; newDevice(): Promise<void> }> {
  const context = await browser.newContext({ ignoreHTTPSErrors: true, locale: "en-US" });
  context.setDefaultTimeout(15_000);
  // Pocket ID asks once per browser whether to stay signed in.
  await context.addInitScript({ content: 'try { localStorage.setItem("keep-signed-in", "true"); } catch {}' });
  const page = await context.newPage();
  const devtools = await context.newCDPSession(page);
  await devtools.send("WebAuthn.enable");
  let device: string | undefined;
  const newDevice = async () => {
    if (device) await devtools.send("WebAuthn.removeVirtualAuthenticator", { authenticatorId: device });
    const options = { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } as const;
    device = (await devtools.send("WebAuthn.addVirtualAuthenticator", { options })).authenticatorId;
  };
  await newDevice();
  return { context, page, newDevice };
}

/** Uses a one-time link the way the person it was made for would. Someone without a passkey is asked to add one. */
async function followLink(page: Page, url: string): Promise<void> {
  await page.goto(url);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.waitForURL(`${issuer}/signup/add-passkey`);
}

async function addFirstPasskey(page: Page): Promise<void> {
  await page.goto(`${issuer}/signup/add-passkey`);
  await page.getByRole("button", { name: "Add passkey" }).click();
  await page.waitForURL(`${issuer}/settings/account`);
}

async function addAnotherPasskey(page: Page, name: string): Promise<void> {
  await page.getByRole("button", { name: "Add passkey" }).first().click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Name").fill(name);
  await dialog.getByRole("button", { name: "Save" }).click();
  await dialog.waitFor({ state: "hidden" });
}

/** Opens this app and goes through Pocket ID to it. Returns the heading of the page it ends on. */
async function openApp(page: Page, origin: string, clicks: RegExp[]): Promise<string> {
  await page.goto(origin);
  for (const name of clicks) await page.getByRole("button", { name }).click();
  await page.waitForURL((url) => url.origin === origin);
  await page.waitForLoadState();
  return (await page.locator("h1").textContent()) ?? "";
}

try {
  // ------------------------------------------------------------ setting up
  const { data: boss, response } = await call<RawUser>({}, "POST", "/api/signup/setup", { username: ADMIN, firstName: "Ada", lastName: "Admin", email: "ada@example.com" });
  const cookie = response.headers.getSetCookie().map((line) => line.split(";")[0]).join("; ");
  let keys = 0;
  const makeKey = async (scopes: string[], seconds = 3600) =>
    (await call<{ token: string }>({ cookie }, "POST", "/api/api-keys", { name: `key ${++keys}`, expiresAt: new Date(Date.now() + seconds * 1000).toISOString(), scopes })).data.token;
  const adapter = (token: string, log = logged) => new PocketId({ url: API, token, log });
  const token = await makeKey(SCOPES);
  // Used at the end, long after it has expired.
  const shortLived = await makeKey(SCOPES, 5);
  const provider = adapter(token);
  const find = async (username: string) => (await provider.directory()).people.find((someone) => someone.username === username)!;
  const add = async (username: string, displayname: string, groups: string[] = []) => {
    await provider.add({ username, displayname, email: `${username}@example.com`, groups, password: undefined, temporary: true });
    return find(username);
  };

  step("an email address is required until that is turned off");
  assert.match(await refusal(provider.add({ username: "guest", displayname: "Guest", email: undefined, groups: [], password: undefined, temporary: true })), /wants an email address/);
  await setting({ requireUserEmail: "false" });

  step("the contract, with only the permissions in the docs");
  await checkProvider(provider, { adminUser: ADMIN });

  let guest = await add("guest", "Guest van Dyk", ["family"]);
  step("each of those permissions is needed");
  const without = async (scope: string) => adapter(await makeKey(SCOPES.filter((other) => other !== scope)), () => {});
  assert.match(await refusal((await without("users:read")).directory()), /refused this app’s access/);
  assert.match(await refusal((await without("groups:read")).directory()), /refused this app’s access/);
  assert.match(await refusal((await without("users:write")).setDisabled(guest, true, guest.version)), /refused this app’s access/);
  assert.match(await refusal((await without("users:login-codes")).signInLink(guest)), /refused this app’s access/);
  assert.match(await refusal((await without("groups:write")).update(guest, { ...guest, groups: ["family", "app-books"] }, guest.version)), /refused this app’s access/);
  const noLog = await without("audit-logs:read");
  assert.equal((await noLog.details(guest)).signIns, undefined);
  assert.match((await noLog.overview(await noLog.directory())).problem ?? "", /sign\u2011ins/);

  // --------------------------------------------------------------- editing
  step("what this app doesn't show stays as it was");
  await setUp("PATCH", `/api/admin/users/${guest.id}`, { firstName: "Augusta", lastName: "van Dyk", displayName: "Gus", locale: "en", emailVerified: true });
  await setUp("PUT", `/api/admin/custom-claims/user/${guest.id}`, [{ key: "shoe", value: "42" }]);
  const { firstName, lastName, locale, customClaims, isAdmin } = await rawUser("guest");
  guest = await find("guest");
  await provider.setDisabled(guest, true, guest.version);
  guest = await find("guest");
  assert.match(await refusal(provider.signInLink(guest)), /Enable them first/);
  await provider.setDisabled(guest, false, guest.version);
  guest = await find("guest");
  await provider.update(guest, { displayname: "Gus", email: "gus@example.com", groups: ["family", "app-books"] }, guest.version);
  const kept = await rawUser("guest");
  assert.deepEqual([kept.firstName, kept.lastName, kept.locale, kept.customClaims, kept.isAdmin], [firstName, lastName, locale, customClaims, isAdmin]);
  assert.deepEqual([firstName, locale, customClaims], ["Augusta", "en", [{ key: "shoe", value: "42" }]]);
  assert.equal(kept.emailVerified, false, "a new address is not verified yet");

  step("an edited name goes into all three names");
  guest = await find("guest");
  await provider.update(guest, { ...guest, displayname: "Gus van Dyk" }, guest.version);
  const renamed = await rawUser("guest");
  assert.deepEqual([renamed.displayName, renamed.firstName, renamed.lastName, renamed.locale], ["Gus van Dyk", "Gus", "van Dyk", "en"]);

  step("refusals in words");
  guest = await find("guest");
  assert.match(await refusal(provider.update(guest, { ...guest, email: "ada@example.com" }, guest.version)), /already has that email/);
  assert.match(await refusal(provider.update(guest, { ...guest, groups: ["x"] }, guest.version)), /at least 2 characters/);
  assert.match(await refusal(provider.add({ username: "bob-", displayname: "Bob", email: undefined, groups: [], password: undefined, temporary: true })), /doesn’t take that username/);
  assert.deepEqual(await find("guest"), guest, "none of those changed anything");

  step("someone added without groups gets none, whatever the default for sign-up is");
  const { data: groups } = await setUp<{ data: { id: string; name: string }[] }>("GET", "/api/admin/user-groups");
  await setting({ signupDefaultUserGroupIDs: JSON.stringify([groups.find((group) => group.name === "family")!.id]) });
  assert.deepEqual((await add("nogroups", "No Groups")).groups, []);
  await setting({ signupDefaultUserGroupIDs: "[]" });

  step("a long list is read whole");
  await inTens(Array.from({ length: 120 }, (_, i) => `many-${i}`), (username) => setUp("POST", "/api/admin/users", { username, displayName: username }));
  const directory = await provider.directory();
  assert.equal(directory.people.length, 123);
  const overview = await provider.overview(directory);
  assert.deepEqual([overview.problem, overview.summaries.get("guest")?.passkeys], [undefined, undefined]);
  await inTens(directory.people.filter(({ username }) => username.startsWith("many-")), ({ id }) => setUp("DELETE", `/api/admin/users/${id}`));

  // ------------------------------------------------- Pocket ID's own admins
  step("an admin of Pocket ID can be changed only with admin access");
  let ada = await find(ADMIN);
  assert.match(await refusal(provider.update(ada, { ...ada, displayname: "Ada A. Admin" }, ada.version)), /only an API key with admin access/);
  assert.match(await refusal(provider.signInLink(ada)), /only an API key with admin access/);
  await provider.update(ada, { ...ada, groups: ["accounts-admin"] }, ada.version);
  ada = await find(ADMIN);
  assert.deepEqual(ada.groups, ["accounts-admin"], "their groups need no more than anyone's");
  const withAdminAccess = adapter(SETUP_KEY);
  await withAdminAccess.update(ada, { ...ada, displayname: "Ada A. Admin" }, ada.version);
  assert.equal((await rawUser(ADMIN)).isAdmin, true);

  // ------------------------------------------------------------------ LDAP
  step("people and groups from LDAP are changed there");
  await setting({ ldapEnabled: "true", ldapUrl: "ldap://ldap:3890", ldapBindDn: "uid=lena,ou=people,dc=example,dc=com", ldapBindPassword: SETUP_KEY, ldapBase: "dc=example,dc=com", ldapAttributeUserUniqueIdentifier: "entryuuid", ldapAttributeUserUsername: "uid", ldapAttributeUserEmail: "mail", ldapAttributeUserFirstName: "givenname", ldapAttributeUserLastName: "sn", ldapAttributeGroupUniqueIdentifier: "entryuuid", ldapAttributeGroupName: "cn" });
  await setUp("POST", "/api/admin/application-configuration/sync-ldap");
  let lena = await find("lena");
  assert.deepEqual(lena.groups, ["lldap_admin"]);
  // What Pocket ID does by itself: it says yes and changes nothing.
  assert.equal((await setUp<RawUser>("PATCH", `/api/admin/users/${lena.id}`, { disabled: true })).disabled, false);
  assert.match(await refusal(provider.setDisabled(lena, true, lena.version)), /comes from LDAP/);
  assert.match(await refusal(provider.update(lena, { ...lena, displayname: "Lena" }, lena.version)), /comes from LDAP/);
  assert.match(await refusal(provider.update(lena, { ...lena, groups: [] }, lena.version)), /“lldap_admin” comes from LDAP/);
  assert.match(await refusal(provider.remove(lena, lena.version)), /comes from LDAP/);
  await provider.update(lena, { ...lena, groups: ["lldap_admin", "app-books"] }, lena.version);
  await setUp("POST", "/api/admin/application-configuration/sync-ldap");
  lena = await find("lena");
  assert.deepEqual(lena.groups, ["app-books", "lldap_admin"], "a group made here stays theirs after LDAP is read again");
  // Gone from LDAP, as far as Pocket ID can see. It keeps the account and disables it.
  await setting({ ldapUserSearchFilter: "(uid=nobody)" });
  await setUp("POST", "/api/admin/application-configuration/sync-ldap");
  lena = await find("lena");
  assert.equal(lena.disabled, true);
  await provider.remove(lena, lena.version);
  await setting({ ldapEnabled: "false" });

  // -------------------------------------------------------------- passkeys
  step("a one-time link gets someone in to add passkeys, which can be seen and removed here");
  const theirs = await person();
  guest = await find("guest");
  const link = await provider.signInLink(guest);
  assert.ok(link.url.startsWith(`${issuer}/lc/`));
  await followLink(theirs.page, link.url);
  await addFirstPasskey(theirs.page);
  await theirs.newDevice();
  await addAnotherPasskey(theirs.page, "Laptop");
  let details = await provider.details(guest);
  assert.equal(details.factors?.length, 2);
  assert.ok(details.factors.some(({ name }) => name === "Laptop"));
  assert.ok(details.factors.every(({ createdAt }) => createdAt && Math.abs(Date.now() - createdAt.getTime()) < 60_000));
  assert.deepEqual(details.signIns?.signIns.map(({ method, successful, ip }) => [method, successful, ip]), [["Sign\u2011in link or code", true, "203.0.113.7"]]);
  const summary = (await provider.overview(await provider.directory())).summaries.get("guest");
  assert.equal(summary?.passkeys, 2);
  assert.ok(summary.lastSignIn && Math.abs(Date.now() - summary.lastSignIn.getTime()) < 60_000);
  const [first, second] = details.factors;
  await assert.rejects(provider.removeFactor(await find("nogroups"), first!.id, false), NotFoundError, "only from the person it belongs to");
  assert.equal((await provider.removeFactor(guest, first!.id, false)).name, first!.name);
  await assert.rejects(provider.removeFactor(guest, first!.id, false), NotFoundError);
  assert.deepEqual((await provider.details(guest)).factors?.map(({ id }) => id), [second!.id]);
  assert.equal(await provider.removePasskeys(guest, false), 1);
  await assert.rejects(provider.removePasskeys(guest, false), NotFoundError);

  // -------------------------------------------------- signing in to this app
  const app = `https://localhost:${APP_PORT}`;
  const client = await setUp<{ createdSecret: { secret: string } }>("POST", "/api/admin/clients", { id: "accounts", name: "Accounts", callbackURLs: [`${app}/auth/callback`], pkceEnabled: true, isGroupRestricted: true });
  const groupId = async (name: string) => (await setUp<{ data: { id: string; name: string }[] }>("GET", "/api/admin/user-groups")).data.find((group) => group.name === name)!.id;
  await setUp("PUT", "/api/admin/clients/accounts/allowed-user-groups", { userGroupIds: [await groupId("accounts-admin")] });
  await startApp(APP_PORT, {
    PROVIDER: "pocket-id",
    ADMIN_USER: ADMIN,
    ADMIN_SUB: boss.id,
    OIDC_ISSUER: issuer,
    OIDC_CLIENT_SECRET_FILE: secretFile("client-secret", client.createdSecret.secret),
    PROVIDER_URL: API,
    PROVIDER_TOKEN_FILE: secretFile("token", token),
  });

  step("a sign-in with a one-time link is refused, as it proves no second factor");
  const mine = await person();
  await followLink(mine.page, (await withAdminAccess.signInLink(await find(ADMIN))).url);
  assert.equal(await openApp(mine.page, app, [/^Continue to/]), "Can’t sign in");
  assert.match((await mine.page.textContent("body")) ?? "", /second factor/);
  assert.deepEqual(idTokens.at(-1), { alg: "RS256", amr: ["otp"] });

  step("a sign-in with a passkey gets in");
  await addFirstPasskey(mine.page);
  await mine.context.clearCookies();
  assert.equal(await openApp(mine.page, app, [/^Sign in with passkey/]), "People");
  assert.deepEqual(idTokens.at(-1), { alg: "RS256", amr: ["phr"] });

  step("Pocket ID can ask for the passkey at every sign-in");
  await setUp("PATCH", "/api/admin/clients/accounts", { requiresReauthentication: true });
  await mine.context.clearCookies({ name: SESSION_COOKIE });
  assert.equal(await openApp(mine.page, app, [/^Continue with passkey/]), "People");
  assert.deepEqual(idTokens.at(-1), { alg: "RS256", amr: ["phr"] });
  await setUp("PATCH", "/api/admin/clients/accounts", { requiresReauthentication: false });

  step("the admin's only passkey stays, even with admin access");
  ada = await find(ADMIN);
  details = await withAdminAccess.details(ada);
  assert.equal(details.factors?.length, 1);
  await assert.rejects(withAdminAccess.removeFactor(ada, details.factors[0]!.id, true), LockoutError);
  await assert.rejects(withAdminAccess.removePasskeys(ada, true), LockoutError);
  assert.equal(details.signIns?.signIns[0]?.method, "Passkey");
  assert.deepEqual(await provider.signIns(ada, 1), details.signIns);
  assert.deepEqual(await provider.signIns(ada, 2), { signIns: [], more: false });

  step("a link made on the page");
  await mine.page.goto(`${app}/people/guest`);
  await mine.page.getByRole("button", { name: "Make sign\u2011in link" }).click();
  const shown = (await mine.page.locator(".link").textContent()) ?? "";
  assert.ok(shown.startsWith(`${issuer}/lc/`));

  step("Pocket ID lets someone into an app once they are in its group, and only then");
  await theirs.context.clearCookies();
  await followLink(theirs.page, shown);
  await theirs.page.goto(app);
  await theirs.page.getByText("not allowed to access").waitFor();
  guest = await find("guest");
  await provider.update(guest, { ...guest, groups: [...guest.groups, "accounts-admin"] }, guest.version);
  // Back at this app, which has rules of its own.
  assert.equal(await openApp(theirs.page, app, [/^Continue to/]), "Can’t sign in");

  step("an expired key");
  assert.match(await refusal(adapter(shortLived).directory()), /refused this app’s access/);
} finally {
  await browser.close();
  closeAll();
}
