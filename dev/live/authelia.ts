import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { type BrowserContext, chromium, type Locator, type Page } from "playwright-core";

/**
 * Authelia from nothing, with this app from its image beside it: signing in,
 * and that Authelia does at once what the page says. The contract runs on
 * Authelia's own files in the tests, and needs no server.
 */

const HTTPS = "127.0.0.1:21441";
const ALERTS = "http://127.0.0.1:21442/accounts/json?poll=1";
const APP = "https://accounts.example.com";
const AUTH = "https://auth.example.com";
const SONARR = "https://sonarr.example.com";
const PROJECT = "sso-accounts-live-authelia";
const PASSWORD = "correct horse battery";

const step = (text: string) => console.log(`- ${text}`);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function inContainer(service: string, ...command: string[]): string {
  return execFileSync("docker", ["compose", "-p", PROJECT, "exec", "-T", service, ...command], { encoding: "utf8" });
}

const users = () => inContainer("authelia", "cat", "/config/users.yml");

/** The code an authenticator app shows now for a base32 secret (RFC 6238). */
function totp(secret: string): string {
  const bits = [...secret].map((letter) => "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".indexOf(letter).toString(2).padStart(5, "0")).join("");
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)));
  const digest = createHmac("sha1", Buffer.from(bits.match(/.{8}/g)!.map((byte) => Number.parseInt(byte, 2)))).update(counter).digest();
  return String((digest.readUInt32BE(digest[19]! & 15) & 0x7fffffff) % 1e6).padStart(6, "0");
}

const browser = await chromium.launch({ args: [`--host-resolver-rules=MAP *.example.com ${HTTPS}`] });

async function device(): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ ignoreHTTPSErrors: true, locale: "en-US" });
  context.setDefaultTimeout(5_000);
  return { context, page: await context.newPage() };
}

const heading = async (page: Page) => ((await page.locator("h1").first().textContent()) ?? "").trim();
/** With plain spaces for the ones that keep words together. */
const textOf = async (part: Locator) => (await part.innerText()).replaceAll("\u00a0", " ");
const press = (page: Page, name: string) => page.locator("main").getByRole("button", { name, exact: true }).click();
const card = (page: Page, title: string) => page.locator("section", { has: page.getByRole("heading", { name: title, exact: true }) });

async function password(page: Page, username: string, typed: string): Promise<void> {
  await page.locator("#username-textfield").fill(username);
  await page.locator("#password-textfield").fill(typed);
  await page.locator("#sign-in-button").click();
}

/** Authelia waits half a second after its users file changes before it reads it. */
const applied = () => sleep(800);

/** What Sonarr's address answers someone: its page, or the status Authelia refuses with. */
async function sonarr(page: Page): Promise<string> {
  const response = await page.goto(SONARR);
  if (page.url().startsWith(AUTH)) return "sign in";
  return response!.ok() ? response!.text() : String(response!.status());
}

try {
  // ------------------------------------------------------------- signing in
  const mine = await device();
  step("a password alone stops at Authelia");
  await mine.page.goto(APP);
  await password(mine.page, "alex", PASSWORD);
  await mine.page.waitForURL(`${AUTH}/**/2fa/**`);
  await mine.page.goto(`${APP}/healthz`);
  assert.ok(mine.page.url().startsWith(AUTH));

  step("with a code from an authenticator app it gets in");
  const secret = /secret=([A-Z2-7]+)/.exec(inContainer("authelia", "authelia", "storage", "user", "totp", "generate", "alex", "--force", "--config", "/etc/authelia.yml"))![1]!;
  await mine.context.clearCookies();
  await mine.page.goto(APP);
  await password(mine.page, "alex", PASSWORD);
  await mine.page.locator("#otp-input input").first().click();
  await mine.page.keyboard.type(totp(secret));
  await mine.page.waitForURL(`${APP}/**`);
  assert.equal(await heading(mine.page), "People");

  step("the setup page finds one thing to fix");
  const toFix = async () => {
    await mine.page.goto(`${APP}/setup`);
    return Promise.all((await card(mine.page, "To fix").locator("li, dt").all()).map(textOf));
  };
  assert.deepEqual((await toFix()).map((text) => text.split("\n")[0]), ["You have only one second factor"]);
  await press(mine.page, "Send a test");

  // ----------------------------------------------------------------- people
  step("someone added here can sign in at once, to their apps only");
  await mine.page.goto(`${APP}/add`);
  await mine.page.getByLabel("Username").fill("robin");
  await mine.page.getByLabel("Name", { exact: true }).fill("Robin");
  await mine.page.locator("summary", { hasText: "Choose apps" }).click();
  await mine.page.getByRole("checkbox", { name: "Sonarr" }).check();
  await press(mine.page, "Add person");
  const temporary = (await mine.page.locator("main .code").first().innerText()).trim();
  const robin = await device();
  assert.equal(await sonarr(robin.page), "sign in");
  await password(robin.page, "robin", temporary);
  await robin.page.waitForURL(`${SONARR}/**`);
  assert.equal(await sonarr(robin.page), "This is Sonarr");
  assert.equal((await robin.page.goto(APP))!.status(), 403, "but not to this page");

  step("the app's page takes it away and gives it back, on the same session");
  for (const open of [false, true]) {
    await mine.page.goto(`${APP}/apps/sonarr`);
    await mine.page.getByRole("checkbox", { name: "Robin" }).setChecked(open);
    await press(mine.page, "Save");
    await applied();
    assert.equal(await sonarr(robin.page), open ? "This is Sonarr" : "403");
  }

  step("the page shows the code Authelia asks for before someone adds a passkey");
  const keys = await robin.context.newCDPSession(robin.page);
  await keys.send("WebAuthn.enable");
  await keys.send("WebAuthn.addVirtualAuthenticator", { options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
  await robin.page.goto(`${AUTH}/settings/two-factor-authentication`);
  await robin.page.locator("#webauthn-credential-add").click();
  await robin.page.locator("#one-time-code").waitFor();
  await mine.page.goto(APP);
  const code = card(mine.page, "One\u2011time code");
  assert.match(await textOf(code), /Sent to Robin/);
  await robin.page.locator("#one-time-code").fill((await code.locator(".code").innerText()).trim());
  await robin.page.locator("#dialog-verify").click();
  await robin.page.locator("#webauthn-credential-description").fill("Robin’s phone");
  await robin.page.locator("#dialog-next").click();
  await robin.page.getByText("Robin’s phone").waitFor();
  await mine.page.goto(`${APP}/people/robin`);
  assert.match(await textOf(card(mine.page, "Second factors")), /Robin’s phone/);

  step("an admin by group gets in with that passkey, and is out once the group is taken away");
  const inAdmins = async (yes: boolean) => {
    await mine.page.goto(`${APP}/people/robin/edit`);
    await mine.page.locator("summary", { hasText: "Choose groups" }).click();
    await mine.page.getByRole("checkbox", { name: "admins" }).setChecked(yes);
    await press(mine.page, "Save");
    await applied();
  };
  await inAdmins(true);
  await robin.page.goto(APP);
  await robin.page.locator("#methods-button").click();
  await robin.page.locator("#webauthn-option").click();
  await robin.page.waitForURL(`${APP}/**`);
  assert.equal(await heading(robin.page), "People");
  await inAdmins(false);
  assert.equal((await robin.page.goto(APP))!.status(), 403);

  step("three wrong passwords ban someone, and lifting that here lets them in");
  const other = await device();
  await other.page.goto(SONARR);
  const attempt = async (typed: string) => {
    const answer = other.page.waitForResponse(`${AUTH}/api/firstfactor`);
    await password(other.page, "robin", typed);
    return (await answer).status();
  };
  for (let i = 0; i < 3; i++) assert.equal(await attempt("not the password"), 401);
  assert.equal(await attempt(temporary), 401, "not even with the right one");
  await mine.page.goto(APP);
  assert.match(await textOf(card(mine.page, "Bans")), /Robin/);
  await press(mine.page, "Lift ban");
  assert.equal(await attempt(temporary), 200);
  await other.page.waitForURL(`${SONARR}/**`);

  step("a passkey removed here is gone from Authelia");
  await mine.page.goto(`${APP}/people/robin`);
  await card(mine.page, "Second factors").getByRole("link", { name: "Remove" }).click();
  await press(mine.page, "Remove passkey");
  await robin.page.goto(`${AUTH}/settings/two-factor-authentication`);
  await robin.page.getByText("No WebAuthn Credentials have been registered").waitFor();

  step("disabling signs them out, and so does deleting");
  await mine.page.goto(`${APP}/people/robin`);
  await press(mine.page, "Disable");
  await applied();
  assert.equal(await sonarr(robin.page), "sign in");
  await press(mine.page, "Enable");
  await applied();
  assert.equal(await sonarr(other.page), "This is Sonarr", "someone who didn't come by in between stays signed in");
  await mine.page.goto(`${APP}/people/robin/delete`);
  await mine.page.locator("input[name=confirm]").fill("robin");
  await press(mine.page, "Delete person");
  await applied();
  assert.equal(await sonarr(other.page), "sign in");
  assert.doesNotMatch(users(), /robin/);

  step("the backup from before brings them back, and leaves the rest of the file as it was");
  await mine.page.goto(`${APP}/backups`);
  await mine.page.getByRole("link", { name: "Restore" }).first().click();
  assert.match(await textOf(mine.page.locator("main")), /Robin\s+Comes back/);
  await press(mine.page, "Restore");
  await applied();
  assert.equal(await sonarr(other.page), "sign in");
  await password(other.page, "robin", temporary);
  await other.page.waitForURL(`${SONARR}/**`);
  assert.match(users(), /^users:\n  # The one who runs this\n  alex:/);

  step("alerts reach ntfy, with no secret in them");
  await sleep(1500);
  const alerts = (await (await fetch(ALERTS)).text()).trim().split("\n").map((line) => (JSON.parse(line) as { message: string }).message).join("\n");
  for (const said of ["This is a test", "alex: Added Robin", "alex: Lifted the ban on Robin", "alex: Restored the accounts"]) assert.ok(alerts.includes(said), said);
  assert.ok(!alerts.includes(temporary));

  step("nothing went wrong in the app's log");
  assert.equal(execFileSync("docker", ["compose", "-p", PROJECT, "logs", "--no-log-prefix", "accounts"], { encoding: "utf8" }).trim(), `listening on 0.0.0.0:3000 for ${APP}`);
} catch (error) {
  for (const context of browser.contexts()) for (const page of context.pages()) console.error(page.url(), (await page.locator("body").innerText()).slice(0, 800));
  throw error;
} finally {
  await browser.close();
}
