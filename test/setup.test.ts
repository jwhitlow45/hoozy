import assert from "node:assert/strict";
import { chmodSync, rmSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import { APPS } from "../fixtures/build.ts";
import { MemoryProvider } from "../fixtures/memory-provider.ts";
import { Admins } from "../src/admins.ts";
import { Alerts } from "../src/alerts.ts";
import { AppList } from "../src/apps.ts";
import { ProviderError } from "../src/provider.ts";
import { cookieFor, postForm, request, startApp, type TestApp } from "./helpers.ts";

/** Each card of the setup page, by its title, with the text of its checks. */
async function cards(own: TestApp, headers: Record<string, string> = {}): Promise<Record<string, string[]>> {
  const { status, body } = await request(own.port, { path: "/setup", headers: { ...cookieFor(own.signIn()), ...headers } });
  assert.equal(status, 200);
  const text = (html: string) => html.replaceAll("<wbr>", "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  return Object.fromEntries([...body.matchAll(/<h2 id="\w+">([^<]+)<\/h2>([\s\S]*?)<\/section>/g)].map((match) => [match[1]!, match[2]!.split('<li class="item">').slice(1).map(text)]));
}

test("a sound setup has nothing to fix", async () => {
  const own = await startApp();
  try {
    const found = await cards(own, { "x-forwarded-for": "203.0.113.7" });
    assert.equal(found["To fix"], undefined);
    for (const line of ["Signing in here needs a second factor", "The admin is Alex", "You have 2 second factors", "The accounts file can be changed", "Authelia’s database can be read and changed", "One\u2011time codes show here", "The log shows where changes come from", `${APPS.all.length} apps listed`]) {
      assert.ok(found.Working?.includes(line), line);
    }
    assert.ok(found["Worth a look"]?.some((line) => /^Robin has no second factor Authelia asks for one when an app needs it\./.test(line)), String(found["Worth a look"]));
    assert.ok(found["Worth a look"]?.some((line) => line.startsWith("Alerts are off")));
  } finally {
    await own.close();
  }
});

test("one-time codes show here once Authelia has made the file for them, even an empty one", async () => {
  const own = await startApp();
  try {
    writeFileSync(own.fixture.notificationFile, "");
    assert.ok((await cards(own)).Working?.includes("One\u2011time codes show here"));
    rmSync(own.fixture.notificationFile);
    const found = await cards(own);
    assert.ok(!found.Working?.includes("One\u2011time codes show here"));
    assert.ok(found["Worth a look"]?.some((line) => line.startsWith("One\u2011time codes don’t show here")), String(found["Worth a look"]));
  } finally {
    await own.close();
  }
});

test("what is wrong comes with what to do", async () => {
  const own = await startApp({ admins: new Admins({ user: "alec", group: "admins" }), checksSecondFactor: false, apps: new AppList() });
  try {
    chmodSync(own.fixture.usersFile, 0o444);
    writeFileSync(own.fixture.dbFile, "not a database");
    const found = await cards(own);
    const fix = found["To fix"]?.join("\n") ?? "";
    for (const line of [/The main admin, alec, can’t sign in There is no such account\. Check the spelling of ADMIN_USER\./, /Authelia’s database can’t be fully used/, /The log can’t show where changes come from/]) assert.match(fix, line);
    assert.doesNotMatch(fix, /no second factor/, "unread is not the same as none");
    // Root can write to a file whatever its mode.
    if (process.getuid?.() !== 0) assert.match(fix, /The accounts file can’t be changed Let this container’s user write/);
    const note = found["Worth a look"]?.join("\n") ?? "";
    for (const line of [/doesn’t check for a second factor SECOND_FACTOR_AMR is unchecked/, /No apps are listed/]) assert.match(note, line);
  } finally {
    chmodSync(own.fixture.usersFile, 0o600);
    await own.close();
  }
});

test("a provider that says less gets fewer checks, and one part that fails leaves the rest", async () => {
  const provider = new MemoryProvider("alex");
  const own = await startApp({ provider });
  try {
    let found = await cards(own);
    assert.ok(found.Working?.includes("You have 2 passkeys"));
    assert.ok(!JSON.stringify(found).includes("no second factor"), "one it can't say is not said to be missing");
    provider.details = async () => {
      throw new ProviderError("Example ID isn’t answering. Try again in a minute.");
    };
    found = await cards(own);
    assert.ok(found["To fix"]?.includes("Part of Example ID can’t be read Example ID isn’t answering. Try again in a minute."));
    assert.ok(found.Working?.includes("Signing in here needs a second factor"));
  } finally {
    await own.close();
  }
});

test("a test alert says how it went", async () => {
  const answers = [200, 404];
  const alerts = new Alerts({ url: "https://ntfy.example.com/secret-topic", format: "ntfy", token: undefined }, { publicOrigin: "https://accounts.test", log: () => {}, fetch: async () => new Response("", { status: answers.shift()! }) });
  const own = await startApp({ alerts });
  try {
    const session = own.signIn();
    const show = async () => (await request(own.port, { path: "/setup", headers: cookieFor(session) })).body.replaceAll("\u00a0", " ");
    assert.match(await show(), /Send a test to check that alerts reach ntfy\./);
    assert.equal((await postForm(own.port, "/setup/test-alert", session, {})).headers.location, "/setup");
    const good = await show();
    assert.match(good, /Sent a test to ntfy\./);
    assert.match(good, /Last sent <time/);
    await postForm(own.port, "/setup/test-alert", session, {});
    const bad = await show();
    assert.match(bad, /ntfy didn’t get the test: it answered 404\./);
    assert.match(bad, /Alerts aren’t getting through[\s\S]*The last one failed: ntfy says it answered 404\./);
    assert.doesNotMatch(bad, /secret-topic/);
  } finally {
    await own.close();
  }
  const off = await startApp();
  try {
    assert.equal((await postForm(off.port, "/setup/test-alert", off.signIn(), {})).status, 404);
  } finally {
    await off.close();
  }
});
