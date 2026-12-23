import assert from "node:assert/strict";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { MemoryProvider } from "../fixtures/memory-provider.ts";
import { Admins } from "../src/admins.ts";
import { cookieFor, postForm, request, startApp, type TestApp } from "./helpers.ts";

/** Going back to the accounts as they were before a change. */

const version = async (own: TestApp) => (await own.users.read()).version;
const page = async (own: TestApp, path: string) => (await request(own.port, { path, headers: cookieFor(own.signIn()) })).body.replaceAll("<wbr>", "");

test("a backup shows what would change, and restoring it puts the file back word for word", async () => {
  const own = await startApp();
  try {
    const session = own.signIn();
    const before = readFileSync(own.fixture.usersFile, "utf8");
    assert.match(await page(own, "/log"), /href="\/backups"/);
    await postForm(own.port, "/people/guest/delete", session, { version: await version(own), confirm: "guest" });
    await postForm(own.port, "/people/robin/password", session, { version: await version(own), password: "a long enough password", password2: "a long enough password" });
    await postForm(own.port, "/people/robin/edit", session, { version: await version(own), displayname: "Robin Reyes", email: "robin@example.net", group: [], app: ["radarr"], until: "2099-01-01" });
    await postForm(own.port, "/add", session, { version: await version(own), username: "lodger", displayname: "Summer Lodger", mode: "temporary", until: "2099-01-01" });

    const list = await page(own, "/backups");
    const ids = [...list.matchAll(/href="\/backups\/([^"]+)"/g)].map((match) => match[1]!);
    assert.equal(ids.length, 4);
    assert.match(list, /Before: Added Summer Lodger[\s\S]*Before: Changed details for Robin Reyes[\s\S]*Before: Set a password for Robin Reyes[\s\S]*Before: Deleted Visiting Guest/);

    const first = ids.at(-1)!;
    const preview = await page(own, `/backups/${first}`);
    const people = [...preview.matchAll(/<span class="item-title">([^<]+)<\/span>\s*<span class="meta dots">(.*?)<\/span><\/span>/gs)].map((match) => [match[1], match[2]!.replace(/<[^>]+>/g, "|")]);
    assert.deepEqual(people.map(([name]) => name), ["Robin Reyes", "Visiting Guest", "Summer Lodger"]);
    for (const fact of ["Goes back to an earlier password", "Name goes back to Robin", "Email is removed", "Gets apps Home Assistant, Nextcloud and Sonarr", "Loses app Radarr", "Gets group household"]) assert.ok(people[0]![1]!.includes(fact), fact);
    assert.match(people[1]![1]!, /Comes back, disabled/);
    assert.match(people[2]![1]!, /Is deleted/);
    assert.match(preview, /Anyone who comes back will have no second factor/);
    assert.doesNotMatch(preview, /argon2/);

    const restored = await postForm(own.port, `/backups/${first}`, session, { version: await version(own) });
    assert.equal(restored.headers.location, "/backups");
    assert.equal(readFileSync(own.fixture.usersFile, "utf8"), before);
    assert.equal(readdirSync(join(own.fixture.dataDir, "backups")).length, 5, "the accounts it replaced are backed up too");
    assert.equal(own.endDates.of("lodger"), undefined, "the lodger is gone, and their last day with them");
    const [entry] = await own.audit.recent(1);
    assert.deepEqual([entry?.action, entry?.actor, entry?.target], ["restore", "alex", first]);
    assert.match(await page(own, "/log"), /Restored the accounts from [A-Z][a-z]{2} \d+, \d{4} at /);
    assert.match(await page(own, `/backups/${first}`), /Nothing will change/);
  } finally {
    await own.close();
  }
});

test("a restore from a page drawn before another change is refused", async () => {
  const own = await startApp();
  try {
    const session = own.signIn();
    const stale = await version(own);
    await postForm(own.port, "/people/robin/disable", session, { version: stale });
    const [id = ""] = readdirSync(join(own.fixture.dataDir, "backups"));
    await postForm(own.port, `/backups/${id}`, session, { version: stale });
    assert.match(await requestAs(own, session, "/backups"), /This changed while you were here/);
    assert.equal((await own.users.read()).people.find((p) => p.username === "robin")?.disabled, true);
  } finally {
    await own.close();
  }
});

test("a backup that would lock an admin out, or that Authelia could not read, is refused", async () => {
  const own = await startApp({ admins: new Admins({ user: "alex", group: "admins" }) });
  try {
    const dir = join(own.fixture.dataDir, "backups");
    mkdirSync(dir, { recursive: true });
    const text = readFileSync(own.fixture.usersFile, "utf8");
    const robin = text.replace("      - 'household'\n      - 'app-home-assistant'", "      - 'admins'\n      - 'app-home-assistant'");
    assert.notEqual(robin, text);
    writeFileSync(own.fixture.usersFile, robin);
    const cases = {
      "users-2026-12-01T10-00-00-000Z.yml": [text, /That backup could lock you out: your account or groups were different/],
      "users-2026-12-01T10-00-01-000Z.yml": [robin.replace("  alex:\n", "  alex:\n    disabled: true\n"), /That backup could lock the main admin out/],
      "users-2026-12-01T10-00-02-000Z.yml": ["users:\n  alex: 1\n", /That backup can’t be used: user alex is not a map/],
      "users-2026-12-01T10-00-03-000Z.yml": ["", /That backup can’t be used/],
    } as const;
    for (const [id, [contents, message]] of Object.entries(cases)) {
      writeFileSync(join(dir, id), contents);
      const session = own.signIn("robin");
      const preview = await request(own.port, { path: `/backups/${id}`, headers: cookieFor(session) });
      assert.equal(preview.headers.location, "/backups");
      assert.match(await requestAs(own, session, "/backups"), message);
      await postForm(own.port, `/backups/${id}`, session, { version: await version(own) });
      assert.match(await requestAs(own, session, "/backups"), message);
    }
    assert.equal(readFileSync(own.fixture.usersFile, "utf8"), robin);
  } finally {
    await own.close();
  }
});

test("only the app's own backups can be named", async () => {
  const own = await startApp();
  try {
    const dir = join(own.fixture.dataDir, "backups");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "notes.yml"), readFileSync(own.fixture.usersFile));
    assert.doesNotMatch(await page(own, "/backups"), /notes\.yml/);
    for (const id of ["notes.yml", "..%2F..%2Fusers.yml", "users-2026-12-01T10-00-00-000Z.yml", "users-..%2F2026.yml", "%E0%A4%A"]) {
      assert.equal((await request(own.port, { path: `/backups/${id}`, headers: cookieFor(own.signIn()) })).status, 404, id);
      assert.equal((await postForm(own.port, `/backups/${id}`, own.signIn(), { version: await version(own) })).status, 404, id);
    }
  } finally {
    await own.close();
  }
});

test("a provider with no backups here has no page for them", async () => {
  const own = await startApp({ provider: new MemoryProvider("alex") });
  try {
    assert.equal((await request(own.port, { path: "/backups", headers: cookieFor(own.signIn()) })).status, 404);
    assert.doesNotMatch(await page(own, "/log"), /href="\/backups"/);
  } finally {
    await own.close();
  }
});

async function requestAs(own: TestApp, session: ReturnType<TestApp["signIn"]>, path: string): Promise<string> {
  return (await request(own.port, { path, headers: cookieFor(session) })).body.replaceAll("\u00a0", " ");
}

test("a restore says who comes back without a last day, and that your own password goes back", async () => {
  const own = await startApp();
  try {
    const session = own.signIn();
    const newest = async () => /href="\/backups\/([^"]+)"/.exec(await page(own, "/backups"))![1]!;
    const words = async (backup: string) => (await page(own, `/backups/${backup}`)).replaceAll("\u00a0", " ");
    const [noDay, password] = [/anyone who comes back or is enabled again won’t have one/, /Your own password will go back to an earlier one/];

    await own.endDates.set("robin", "2020-01-01");
    await own.tick();
    const beforeEnd = await newest();
    assert.match(await words(beforeEnd), noDay);
    assert.doesNotMatch(await words(beforeEnd), password);
    await own.endDates.set("robin", "2099-01-01");
    assert.doesNotMatch(await words(beforeEnd), noDay, "someone disabled early still has their day");

    await postForm(own.port, "/people/robin/delete", session, { version: await version(own), confirm: "robin" });
    assert.doesNotMatch(await words(await newest()), noDay, "they come back disabled");
    assert.match(await words(beforeEnd), noDay);

    await postForm(own.port, "/people/alex/password", session, { version: await version(own), password: "a long enough password", password2: "a long enough password" });
    assert.match(await words(await newest()), password);
  } finally {
    await own.close();
  }
});
