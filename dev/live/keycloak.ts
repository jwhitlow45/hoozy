import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { type BrowserContext, chromium, type Page } from "playwright-core";
import { LockoutError } from "../../src/guard.ts";
import { NotFoundError, type Person, ProviderError, TakenError } from "../../src/provider.ts";
import { Keycloak } from "../../src/providers/keycloak.ts";
import { checkProvider } from "../../test/provider-contract.ts";
import { closeAll, httpsInFrontOf, secretFile, startApp } from "./shared.ts";

/** Keycloak from nothing: the least its client needs, the contract, and signing in to this app and to one that asks for a group. */

/** These match keycloak.compose.yml, as Keycloak must know its own address before it starts. */
const API = "http://127.0.0.1:21421";
const HTTPS_PORT = 21422;
const SETUP = { grant_type: "password", client_id: "admin-cli", username: "setup", password: "only-for-this-throwaway-container" };
const APP_PORT = 21423;
const APP = `https://localhost:${APP_PORT}`;
/** An app with nothing behind it. Getting there with a code to sign in with is all that counts. */
const SONARR = `https://localhost:${HTTPS_PORT}/sonarr`;
const ADMIN = "alex";
const PASSWORD = "correct horse battery";

/** What docs/keycloak.md asks for. */
const ROLES = ["manage-users", "view-events"];
const SCOPE = "kc-admin-api";
/** As long as Keycloak lets a session last. */
const PROOF = { "default.reference.value": "mfa", "default.reference.maxAge": "36000" };

const step = (text: string) => console.log(`- ${text}`);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// ------------------------------------------------------ Keycloak's own admin

interface Answer {
  status: number;
  id: string;
  body: any;
}

async function send(token: string, method: string, path: string, body?: unknown): Promise<Answer> {
  const response = await fetch(`${API}/admin/realms${path}`, { method, headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await response.text();
  return { status: response.status, id: response.headers.get("location")?.split("/").pop() ?? "", body: text ? JSON.parse(text) : undefined };
}

async function tokenFor(realm: string, form: Record<string, string>): Promise<string> {
  const response = await fetch(`${API}/realms/${realm}/protocol/openid-connect/token`, { method: "POST", body: new URLSearchParams(form) });
  assert.equal(response.status, 200, "Keycloak gives a token");
  return ((await response.json()) as { access_token: string }).access_token;
}

let setupToken = { value: "", until: 0 };
async function setUp(method: string, path: string, body?: unknown): Promise<Answer> {
  // It lasts a minute.
  if (Date.now() > setupToken.until) setupToken = { value: await tokenFor("master", SETUP), until: Date.now() + 45_000 };
  const answer = await send(setupToken.value, method, `/home${path}`, body);
  assert.ok(answer.status < 300, `${method} ${path} answered ${answer.status}`);
  return answer;
}

const rawUser = async (username: string) => (await setUp("GET", `/users?exact=true&briefRepresentation=false&username=${username}`)).body[0];
const addUser = async (username: string, more: object = {}) => (await setUp("POST", "/users", { username, enabled: true, firstName: username, lastName: "Example", email: `${username}@example.com`, credentials: [{ type: "password", value: PASSWORD }], ...more })).id;

/** A client that signs in as itself, set up as docs/keycloak.md says, less whatever is left out. */
async function addClient(clientId: string, { roles = ROLES, scope = true, serviceAccountsEnabled = true } = {}): Promise<{ clientId: string; clientSecret: string }> {
  const clientSecret = randomBytes(24).toString("base64url");
  const { id } = await setUp("POST", "/clients", {
    clientId,
    secret: clientSecret,
    redirectUris: [`${APP}/auth/callback`],
    serviceAccountsEnabled,
    fullScopeAllowed: false,
    attributes: { "pkce.code.challenge.method": "S256" },
    protocolMappers: [{ name: "amr", protocol: "openid-connect", protocolMapper: "oidc-amr-mapper", config: { "id.token.claim": "true" } }],
  });
  if (scope) await setUp("PUT", `/clients/${id}/optional-client-scopes/${(await setUp("GET", "/client-scopes")).body.find((s: { name: string }) => s.name === SCOPE).id}`);
  if (serviceAccountsEnabled && roles.length > 0) {
    const management = (await setUp("GET", "/clients?clientId=realm-management")).body[0].id;
    const given = await Promise.all(roles.map(async (role) => (await setUp("GET", `/clients/${management}/roles/${role}`)).body));
    const account = (await setUp("GET", `/clients/${id}/service-account-user`)).body.id;
    await setUp("POST", `/users/${account}/role-mappings/clients/${management}`, given);
    await setUp("POST", `/clients/${id}/scope-mappings/clients/${management}`, given);
  }
  return { clientId, clientSecret };
}

type Step = { requirement: "REQUIRED" | "ALTERNATIVE" | "CONDITIONAL" } & ({ provider: string; config?: Record<string, string> } | { flow: string; steps: Step[] });

async function addSteps(parent: string, steps: Step[]): Promise<void> {
  const executions = `/authentication/flows/${encodeURIComponent(parent)}/executions`;
  for (const one of steps) {
    const { id } = "flow" in one ? await setUp("POST", `${executions}/flow`, { alias: one.flow, type: "basic-flow" }) : await setUp("POST", `${executions}/execution`, { provider: one.provider });
    const row = (await setUp("GET", executions)).body.find((r: { id: string; flowId?: string }) => r.id === id || r.flowId === id);
    await setUp("PUT", executions, { ...row, requirement: one.requirement });
    if ("flow" in one) await addSteps(one.flow, one.steps);
    else if (one.config) await setUp("POST", `/authentication/executions/${id}/config`, { alias: `${parent} ${one.provider}`, config: one.config });
  }
}

// ----------------------------------------------------------------- checking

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

/** The code an authenticator app would show. */
function codeFor(secret: string, at: number): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(at / 30_000)));
  const mac = createHmac("sha1", secret).update(counter).digest();
  return String((mac.readUInt32BE(mac.at(-1)! & 15) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}

const authenticatorApp = (secret: string) => ({ type: "otp", secretData: JSON.stringify({ value: secret }), credentialData: JSON.stringify({ subType: "totp", digits: 6, counter: 0, period: 30, algorithm: "HmacSHA1" }) });
const passkey = (type: string, credentialId: string) => ({ type, secretData: "{}", credentialData: JSON.stringify({ aaguid: "00000000-0000-0000-0000-000000000000", credentialId, counter: 0, credentialPublicKey: "pQECAyYgASFYIA" }) });

/** Second factors as an import would bring them. Keycloak takes them only from someone's own browser otherwise. */
async function enroll({ id }: Person, { passkeys, totp }: { passkeys: number; totp: boolean }): Promise<void> {
  const keys = Array.from({ length: passkeys }, (_, i) => passkey(i % 2 === 0 ? "webauthn-passwordless" : "webauthn", `${id}-${i}`));
  await setUp("PUT", `/users/${id}`, { credentials: [...keys, ...(totp ? [authenticatorApp("contract")] : [])] });
}

/** What Keycloak put in `amr` each time this app was given an ID token. */
const amr: unknown[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = async (...args) => {
  const response = await realFetch(...args);
  if (String(args[0]).endsWith("/protocol/openid-connect/token")) {
    const { id_token: token } = (await response.clone().json()) as { id_token?: string };
    if (token) amr.push(JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString()).amr);
  }
  return response;
};

const issuer = `${await httpsInFrontOf(Number(new URL(API).port), HTTPS_PORT)}/realms/home`;
const browser = await chromium.launch();

async function person(): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ ignoreHTTPSErrors: true, locale: "en-US" });
  context.setDefaultTimeout(15_000);
  return { context, page: await context.newPage() };
}

async function submit(page: Page, fields: Record<string, string>): Promise<void> {
  for (const [id, value] of Object.entries(fields)) await page.locator(`#${id}`).fill(value);
  await page.locator('[type="submit"]').first().click();
  await page.waitForLoadState();
}

const heading = async (page: Page) => ((await page.locator("h1").first().textContent()) ?? "").trim();
const signInAs = (page: Page, username: string, password = PASSWORD) => submit(page, { username, password });

try {
  // -------------------------------------------------------------- setting up
  await tokenFor("master", SETUP).then((token) => send(token, "POST", "", { realm: "home", enabled: true, eventsEnabled: true, bruteForceProtected: true, failureFactor: 3, webAuthnPolicyPasswordlessPasskeysEnabled: true }));
  const adminId = await addUser(ADMIN);
  await addUser("boss");
  const management = (await setUp("GET", "/clients?clientId=realm-management")).body[0].id;
  const realmAdmin = (await setUp("GET", `/clients/${management}/roles/realm-admin`)).body;
  await setUp("POST", `/users/${(await rawUser("boss")).id}/role-mappings/clients/${management}`, [realmAdmin]);
  const { id: admins } = await setUp("POST", "/groups", { name: "admins" });
  await setUp("POST", `/groups/${admins}/role-mappings/clients/${management}`, [realmAdmin]);

  const credential = await addClient("accounts");
  const logged: string[] = [];
  const adapter = (settings: { clientId: string; clientSecret: string }) => new Keycloak({ url: API, realm: "home", ...settings, log: (message) => logged.push(message) });
  const provider = adapter(credential);
  const find = async (username: string) => (await provider.directory()).people.find((someone) => someone.username === username)!;

  step(`the contract, with only ${ROLES.join(" and ")}`);
  // Keycloak refuses markup in a name, so the contract's own name is no use here.
  await checkProvider(provider, { adminUser: ADMIN, enroll, displayname: "Zoë O’Brien van D'yk" });

  // --------------------------------------------------------- the credential
  step("each part of that is needed");
  assert.match(await refusal(adapter(await addClient("no-roles", { roles: [] })).directory()), /refused this app’s access/);
  assert.match(await refusal(adapter(await addClient("only-events", { roles: ["view-events"] })).directory()), /refused this app’s access/);
  assert.match(await refusal(adapter(await addClient("no-scope", { scope: false })).directory()), /no access token/);
  assert.match(await refusal(adapter(await addClient("no-account", { serviceAccountsEnabled: false })).directory()), /no access token/);
  assert.match(await refusal(adapter({ ...credential, clientSecret: "wrong" }).directory()), /no access token/);
  const noEvents = adapter(await addClient("no-events", { roles: ["manage-users"] }));
  const without = await noEvents.overview(await noEvents.directory());
  assert.match(without.problem ?? "", /^Sign\u2011ins are missing/);
  assert.equal(without.summaries.get(ADMIN)?.passkeys, 1, "the rest is there");

  step("what the credential can and can’t do");
  const token = await tokenFor("home", { grant_type: "client_credentials", client_id: credential.clientId, client_secret: credential.clientSecret, scope: SCOPE });
  const boss = (await rawUser("boss")).id;
  const attempt = async (method: string, path: string, body?: unknown) => (await send(token, method, `/home${path}`, body)).status;
  assert.equal(await attempt("PUT", `/users/${boss}/reset-password`, { type: "password", value: PASSWORD, temporary: false }), 204, "even an admin of the realm");
  await setUp("PUT", `/users/${boss}`, { credentials: [authenticatorApp("boss")] });
  const theirApp = (await setUp("GET", `/users/${boss}/credentials`)).body.find(({ type }: { type: string }) => type === "otp").id;
  assert.equal(await attempt("DELETE", `/users/${boss}/credentials/${theirApp}`), 204, "and their second factor");
  assert.equal(await attempt("POST", `/users/${adminId}/role-mappings/clients/${management}`, [realmAdmin]), 403);
  assert.equal(await attempt("POST", `/users/${adminId}/impersonation`), 403);
  assert.equal(await attempt("PUT", `/users/${adminId}/groups/${admins}`), 403);
  assert.equal(await attempt("GET", "/clients"), 403);
  assert.equal(await attempt("PUT", "", { eventsEnabled: false }), 403);

  // --------------------------------------------------------------- editing
  step("what this app doesn’t show stays as it was");
  const profile = (await setUp("GET", "/users/profile")).body;
  await setUp("PUT", "/users/profile", { ...profile, attributes: [...profile.attributes, { name: "phone", permissions: { view: ["admin"], edit: ["admin"] } }] });
  const miaId = await addUser("mia", { firstName: "Mia Rose", lastName: "Example", emailVerified: true, attributes: { phone: ["555"] }, requiredActions: ["UPDATE_PASSWORD"] });
  let mia = await find("mia");
  await provider.update(mia, { ...mia, groups: ["family"] }, mia.version);
  await setUp("PUT", `/users/${miaId}`, { credentials: [authenticatorApp("kept")] });
  mia = await find("mia");
  await provider.setDisabled(mia, true, mia.version);
  mia = await find("mia");
  await provider.setDisabled(mia, false, mia.version);
  let raw = await rawUser("mia");
  assert.deepEqual([raw.firstName, raw.lastName, raw.emailVerified, raw.attributes, raw.requiredActions, raw.totp], ["Mia Rose", "Example", true, { phone: ["555"] }, ["UPDATE_PASSWORD"], true]);
  mia = await find("mia");
  await provider.update(mia, { ...mia, displayname: "Mia Rose van Dyk", email: "rose@example.com" }, mia.version);
  raw = await rawUser("mia");
  assert.deepEqual([raw.firstName, raw.lastName, raw.email, raw.emailVerified, raw.attributes, raw.requiredActions], ["Mia Rose", "van Dyk", "rose@example.com", false, { phone: ["555"] }, ["UPDATE_PASSWORD"]]);

  step("groups inside groups");
  const { id: family } = (await setUp("GET", "/groups?search=family&exact=true")).body[0];
  await setUp("POST", `/groups/${family}/children`, { name: "kids" });
  await setUp("POST", "/groups", { name: "kids" });
  mia = await find("mia");
  await provider.update(mia, { ...mia, groups: ["family/kids"] }, mia.version);
  mia = await find("mia");
  assert.deepEqual(mia.groups, ["family/kids"]);
  assert.deepEqual((await provider.directory()).groups.filter((name) => name.includes("kids")).sort(), ["family/kids", "kids"]);

  step("refusals in words, which change nothing");
  await setUp("PUT", "", { passwordPolicy: "length(12)" });
  const someone = { username: "guest", displayname: "Guest", email: undefined, groups: [], password: PASSWORD, temporary: false };
  assert.match(await refusal(provider.add({ ...someone, displayname: "Zoë <b>O’Brien</b>" })), /doesn’t allow a character in that name/);
  assert.match(await refusal(provider.add({ ...someone, username: "g" })), /username of 3 to 255 characters/);
  assert.match(await refusal(provider.add({ ...someone, password: "short" })), /refused that password: minimum length 12/);
  assert.match(await refusal(provider.add({ ...someone, email: "rose@example.com" })), /has that email/);
  assert.match(await refusal(provider.add({ ...someone, groups: ["admins"] })), /refused this app’s access/);
  await assert.rejects(provider.add({ ...someone, username: "mia", email: "rose@example.com" }), TakenError);
  await assert.rejects(provider.add({ ...someone, username: "mia" }), TakenError);
  assert.match(await refusal(provider.setPassword(mia, "short", false, mia.version)), /minimum length 12/);
  assert.match(await refusal(provider.update(mia, { ...mia, email: "alex@example.com", groups: [] }, mia.version)), /has that email/);
  assert.equal(await find("guest"), undefined);
  assert.deepEqual(await find("mia"), mia);
  const partly = await refusal(provider.update(mia, { displayname: "Mia", email: "rose@example.com", groups: ["admins"] }, mia.version));
  assert.match(partly, /^Their name and email are saved, but not every change of groups/);
  mia = await find("mia");
  assert.deepEqual([mia.displayname, mia.groups], ["Mia", []]);

  // ----------------------------------------------------- signing in to this app
  const { origin } = await startApp(APP_PORT, {
    PROVIDER: "keycloak",
    ADMIN_USER: ADMIN,
    ADMIN_SUB: adminId,
    OIDC_ISSUER: issuer,
    OIDC_CLIENT_ID: credential.clientId,
    OIDC_CLIENT_SECRET_FILE: secretFile("client-secret", credential.clientSecret),
    PROVIDER_URL: API,
  });
  const mine = await person();
  const dropFactors = async () => {
    for (const { id, type } of (await setUp("GET", `/users/${adminId}/credentials`)).body) if (type !== "password") await setUp("DELETE", `/users/${adminId}/credentials/${id}`);
  };
  /** With a new authenticator app each time, as a code works only once. Returns the heading of the page it ends on. */
  const signInWithCode = async () => {
    await dropFactors();
    const secret = randomBytes(10).toString("hex");
    await setUp("PUT", `/users/${adminId}`, { credentials: [authenticatorApp(secret)] });
    await mine.context.clearCookies();
    await mine.page.goto(origin);
    await signInAs(mine.page, ADMIN);
    await submit(mine.page, { otp: codeFor(secret, Date.now()) });
    return heading(mine.page);
  };

  step("Keycloak says nothing of a second factor until it is told to");
  assert.equal(await signInWithCode(), "Can’t sign in");
  assert.deepEqual(amr.at(-1), []);
  const otpForm = (await setUp("GET", "/authentication/flows/browser/executions")).body.find((row: { providerId: string }) => row.providerId === "auth-otp-form");
  await setUp("POST", `/authentication/executions/${otpForm.id}/config`, { alias: "second factor", config: PROOF });

  step("a sign-in with a code from an authenticator app gets in");
  assert.equal(await signInWithCode(), "People");
  assert.deepEqual(amr.at(-1), ["mfa"]);

  step("and again later on the same Keycloak session");
  await sleep(1500);
  await mine.context.clearCookies({ name: /^__Host-/ });
  const before = amr.length;
  await mine.page.goto(origin);
  assert.equal(await heading(mine.page), "People");
  assert.deepEqual(amr.slice(before), [["mfa"]]);

  step("a sign-in with a password alone is refused");
  await dropFactors();
  await mine.context.clearCookies();
  await mine.page.goto(origin);
  await signInAs(mine.page, ADMIN);
  assert.equal(await heading(mine.page), "Can’t sign in");
  assert.match((await mine.page.textContent("body")) ?? "", /second factor/);
  assert.deepEqual(amr.at(-1), []);

  // ----------------------------------------------- the flow in docs/keycloak.md
  step("a flow that also counts a passkey, and keeps people out of apps");
  await setUp("POST", "/authentication/flows", { alias: "home", providerId: "basic-flow", topLevel: true, builtIn: false });
  await addSteps("home", [
    {
      flow: "Sign in",
      requirement: "REQUIRED",
      steps: [
        { provider: "auth-cookie", requirement: "ALTERNATIVE" },
        {
          flow: "Forms",
          requirement: "ALTERNATIVE",
          steps: [
            { provider: "auth-username-password-form", requirement: "REQUIRED" },
            {
              flow: "Second factor",
              requirement: "CONDITIONAL",
              steps: [
                { provider: "conditional-user-configured", requirement: "REQUIRED" },
                { provider: "conditional-credential", requirement: "REQUIRED", config: { credentials: "webauthn-passwordless" } },
                { provider: "auth-otp-form", requirement: "ALTERNATIVE", config: PROOF },
              ],
            },
            {
              flow: "Passkey",
              requirement: "CONDITIONAL",
              steps: [
                { provider: "conditional-credential", requirement: "REQUIRED", config: { credentials: "webauthn-passwordless", included: "true" } },
                { provider: "allow-access-authenticator", requirement: "REQUIRED", config: PROOF },
              ],
            },
          ],
        },
      ],
    },
    {
      flow: "Sonarr",
      requirement: "CONDITIONAL",
      steps: [
        { provider: "conditional-client-scope", requirement: "REQUIRED", config: { client_scope: "app-sonarr" } },
        { provider: "conditional-user-role", requirement: "REQUIRED", config: { condUserRole: "app-sonarr", negate: "true" } },
        { provider: "deny-access-authenticator", requirement: "REQUIRED" },
      ],
    },
  ]);
  await setUp("PUT", "", { browserFlow: "home" });
  assert.equal(await signInWithCode(), "People");
  assert.deepEqual(amr.at(-1), ["mfa"]);

  await dropFactors();
  await mine.context.clearCookies();
  await mine.page.goto(origin);
  await signInAs(mine.page, ADMIN);
  assert.equal(await heading(mine.page), "Can’t sign in", "a password alone is still refused");
  const devtools = await mine.context.newCDPSession(mine.page);
  await devtools.send("WebAuthn.enable");
  await devtools.send("WebAuthn.addVirtualAuthenticator", { options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
  mine.page.on("dialog", (dialog) => void dialog.accept("Laptop"));
  await setUp("PUT", `/users/${adminId}`, { requiredActions: ["webauthn-register-passwordless"] });
  await mine.context.clearCookies();
  await mine.page.goto(origin);
  await signInAs(mine.page, ADMIN);
  await mine.page.locator("#registerWebAuthn").click();
  await mine.page.waitForURL((url) => url.origin === origin);
  assert.equal(await heading(mine.page), "Can’t sign in", "adding a passkey is not signing in with it");
  await mine.context.clearCookies();
  await mine.page.goto(origin);
  // The browser offers the passkey by itself.
  await mine.page.waitForURL((url) => url.origin === origin);
  assert.equal(await heading(mine.page), "People");
  assert.deepEqual(amr.at(-1), ["mfa"]);

  step("the passkey shows, and as the admin’s only second factor it stays");
  const admin = await find(ADMIN);
  const { factors = [], signIns: { signIns } = { signIns: [] } } = await provider.details(admin);
  assert.deepEqual(factors.map(({ kind, name }) => [kind, name]), [["passkey", "Laptop"]]);
  await assert.rejects(provider.removeFactor(admin, factors[0]!.id, true), LockoutError);
  await assert.rejects(provider.removePasskeys(admin, true), LockoutError);
  assert.deepEqual([signIns[0]?.method, signIns[0]?.successful, signIns[0]?.ip], ["Sign\u2011in to accounts", true, "203.0.113.7"]);
  assert.ok(Math.abs(Date.now() - signIns[0]!.time!.getTime()) < 60_000);
  assert.deepEqual((await provider.signIns(admin, 1))?.signIns.slice(0, signIns.length), signIns);
  assert.deepEqual(await provider.signIns(admin, 9), { signIns: [], more: false });

  // --------------------------------------------------------- an app's group
  step("an app lets in only the people in its group");
  await setUp("POST", "/roles", { name: "app-sonarr" });
  const { id: scopeId } = await setUp("POST", "/client-scopes", { name: "app-sonarr", protocol: "openid-connect" });
  const { id: sonarr } = await setUp("POST", "/clients", { clientId: "sonarr", redirectUris: [SONARR] });
  await setUp("PUT", `/clients/${sonarr}/default-client-scopes/${scopeId}`);
  const open = async (page: Page) => {
    await page.goto(`${issuer}/protocol/openid-connect/auth?client_id=sonarr&response_type=code&scope=openid&redirect_uri=${encodeURIComponent(SONARR)}`);
    await page.waitForLoadState();
  };
  await provider.add({ username: "theo", displayname: "Theo", email: undefined, groups: [], password: PASSWORD, temporary: true });
  const theirs = await person();
  await open(theirs.page);
  await signInAs(theirs.page, "theo");
  assert.match((await theirs.page.textContent("body")) ?? "", /Access denied/);

  step("a temporary password has to be replaced, and Keycloak asks for a missing last name and email unless told not to");
  await theirs.context.clearCookies();
  await theirs.page.goto(`${issuer}/account`);
  await signInAs(theirs.page, "theo");
  await submit(theirs.page, { "password-new": `${PASSWORD} mine`, "password-confirm": `${PASSWORD} mine` });
  await submit(theirs.page, { email: "theo@example.com", lastName: "Example" });
  await theirs.page.waitForURL((url) => url.pathname.startsWith("/realms/home/account"));
  const strict = (await setUp("GET", "/users/profile")).body;
  await setUp("PUT", "/users/profile", { ...strict, attributes: strict.attributes.map(({ required, ...attribute }: { name: string; required?: object }) => (["lastName", "email"].includes(attribute.name) ? attribute : { ...attribute, required })) });
  await provider.add({ username: "cher", displayname: "Cher", email: undefined, groups: [], password: PASSWORD, temporary: false });
  const another = await person();
  await another.page.goto(`${issuer}/account`);
  await signInAs(another.page, "cher");
  await another.page.waitForURL((url) => url.pathname.startsWith("/realms/home/account"));

  const setGroups = async (groups: string[]) => {
    const theo = await find("theo");
    await provider.update(theo, { ...theo, groups }, theo.version);
  };
  await open(theirs.page);
  assert.match((await theirs.page.textContent("body")) ?? "", /Access denied/, "on a session from elsewhere too");
  await setGroups(["app-sonarr"]);
  const appGroup = (await setUp("GET", "/groups?search=app-sonarr&exact=true")).body[0].id;
  await setUp("POST", `/groups/${appGroup}/role-mappings/realm`, [(await setUp("GET", "/roles/app-sonarr")).body]);
  await open(theirs.page);
  assert.ok(theirs.page.url().startsWith(`${SONARR}?`) && new URL(theirs.page.url()).searchParams.has("code"));

  step("or it can read the group in its own token");
  await setUp("POST", `/clients/${sonarr}/protocol-mappers/models`, { name: "groups", protocol: "openid-connect", protocolMapper: "oidc-group-membership-mapper", config: { "claim.name": "groups", "full.path": "true", "id.token.claim": "true" } });
  const claims = async () => (await setUp("GET", `/clients/${sonarr}/evaluate-scopes/generate-example-id-token?scope=openid&userId=${(await rawUser("theo")).id}`)).body;
  assert.deepEqual((await claims()).groups, ["/app-sonarr"]);

  step("and nobody else once the group is taken away, on the same session");
  await setGroups([]);
  assert.deepEqual((await claims()).groups ?? [], []);
  await open(theirs.page);
  assert.match((await theirs.page.textContent("body")) ?? "", /Access denied/);

  // --------------------------------------------------------------- lockouts
  step("a lockout shows, and lifting it lets them in");
  await theirs.context.clearCookies();
  await theirs.page.goto(`${issuer}/account`);
  for (let i = 0; i < 4; i++) await signInAs(theirs.page, "theo", "wrong");
  let overview = await provider.overview(await provider.directory());
  assert.deepEqual(overview.bans.map(({ target }) => target), ["theo"]);
  assert.ok(overview.bans[0]!.expires!.getTime() > Date.now());
  assert.ok(overview.summaries.get("theo")!.failuresToday! >= 3);
  assert.ok((await provider.details(await find("theo"))).signIns?.signIns.some(({ banned, successful }) => banned && !successful));
  await signInAs(theirs.page, "theo", `${PASSWORD} mine`);
  assert.equal(new URL(theirs.page.url()).pathname.includes("/login-actions/"), true, "even the right password is refused");
  assert.equal(await provider.liftBan("user", overview.bans[0]!.id), "theo");
  await assert.rejects(provider.liftBan("user", overview.bans[0]!.id), NotFoundError);
  await signInAs(theirs.page, "theo", `${PASSWORD} mine`);
  await theirs.page.waitForURL((url) => url.pathname.startsWith("/realms/home/account"));

  step("sign-ins are left out when Keycloak doesn’t save them");
  await setUp("PUT", "", { eventsEnabled: false });
  overview = await provider.overview(await provider.directory());
  assert.deepEqual([overview.problem, overview.summaries.get("theo")?.lastSignIn], [undefined, undefined]);
  assert.equal((await provider.details(await find("theo"))).signIns, undefined);

  step("a long list is read whole, without the accounts of clients");
  await setUp("POST", "/partialImport", { ifResourceExists: "FAIL", users: Array.from({ length: 1000 }, (_, i) => ({ username: `many-${i}`, enabled: true })) });
  const { people } = await provider.directory();
  assert.equal(new Set(people.map(({ id }) => id)).size, 1005);
  assert.ok(!people.some(({ username }) => username.startsWith("service-account-")));

  assert.ok(logged.length > 0 && !logged.some((line) => line.includes(credential.clientSecret) || line.includes(token)));
} finally {
  await browser.close();
  closeAll();
}
