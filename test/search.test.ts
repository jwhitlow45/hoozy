import assert from "node:assert/strict";
import { test } from "node:test";
import { APPS } from "../fixtures/build.ts";
import { MemoryProvider } from "../fixtures/memory-provider.ts";
import type { Person } from "../src/provider.ts";
import { cleanQuery, search } from "../src/search.ts";
import { cookieFor, request, startApp } from "./helpers.ts";

const person = (username: string, displayname: string, email: string | undefined, groups: string[]): Person => ({ id: username, username, displayname, email, groups, disabled: false, version: "" });
const PEOPLE = [person("zoe", "Zoë Ångström", "zoe@example.com", ["household"]), person("robin", "Robin Reyes", undefined, ["household", "app-sonarr"]), person("guest", "Visiting Guest", "guest@example.org", [])];
const found = (query: string) => search(cleanQuery(query), PEOPLE, APPS).map(({ username }) => username);

test("a search looks at names, usernames, emails, groups and apps, and every word must match", () => {
  assert.deepEqual(found("zoe angstrom"), ["zoe"], "case and accents don't matter");
  assert.deepEqual(found("ZOË"), ["zoe"]);
  assert.deepEqual(found("example.org"), ["guest"]);
  assert.deepEqual(found("household"), ["zoe", "robin"]);
  assert.deepEqual(found("household sonarr"), ["robin"]);
  assert.deepEqual(found("app-sonarr"), [], "an app goes by its name, not its group");
  assert.deepEqual(found("robin zoe"), []);
  assert.deepEqual(found("  "), ["zoe", "robin", "guest"]);
  assert.equal(cleanQuery(`  a \n\t b${"x".repeat(200)}`).length, 100);
});

test("the people page shows what was searched for, and the way back", async () => {
  const own = await startApp();
  try {
    const headers = cookieFor(own.signIn());
    const plain = await request(own.port, { path: "/", headers });
    assert.doesNotMatch(plain.body, /type="search"/, "a short list has no search");
    const one = await request(own.port, { path: "/?q=robin", headers });
    assert.match(one.body, /href="\/people\/robin"/);
    assert.doesNotMatch(one.body, /href="\/people\/guest"/);
    assert.match(one.body, /<input name="q" type="search" value="robin"/);
    assert.match(one.body, /href="\/">Clear</);
    const none = await request(own.port, { path: `/?q=${encodeURIComponent('"><b>nobody')}`, headers });
    assert.match(none.body, /Nobody matches\./);
    assert.match(none.body, /value="&quot;&gt;&lt;b&gt;nobody"/);
  } finally {
    await own.close();
  }
});

test("the search field comes with a list long enough to need one", async () => {
  const provider = new MemoryProvider("alex");
  const own = await startApp({ provider });
  try {
    const headers = cookieFor(own.signIn());
    const has = async () => /type="search"/.test((await request(own.port, { path: "/", headers })).body);
    while ((await provider.directory()).people.length < 5) await add(provider);
    assert.equal(await has(), false);
    await add(provider);
    assert.equal(await has(), true);
  } finally {
    await own.close();
  }
});

async function add(provider: MemoryProvider): Promise<void> {
  const username = `extra-${(await provider.directory()).people.length}`;
  await provider.add({ username, displayname: username, email: undefined, groups: [], password: undefined, temporary: false });
}
