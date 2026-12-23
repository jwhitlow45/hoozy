import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { MemoryProvider } from "../fixtures/memory-provider.ts";
import { AppList } from "../src/apps.ts";
import { ProviderError } from "../src/provider.ts";
import { cookieFor, postForm, request, startApp } from "./helpers.ts";

/** Who can log in to an app, seen and changed from the app's own page. */

const LONG = "maximilian.alexander-longname_x";

test("the apps are listed with how many people can log in to each, and each page has who", async () => {
  const own = await startApp();
  try {
    const session = own.signIn();
    const list = await request(own.port, { path: "/apps", headers: cookieFor(session) });
    assert.equal(list.status, 200);
    assert.match(list.body, /href="\/apps\/sonarr"[\s\S]*?Sonarr[\s\S]*?2 people/);
    assert.match(list.body, /href="\/apps\/radarr"[\s\S]*?Radarr[\s\S]*?1 person</);
    assert.match(list.body, /<a href="\/apps" aria-current="page"><svg [^]*?<\/svg>Apps<\/a>/);
    const page = await request(own.port, { path: "/apps/sonarr", headers: cookieFor(session) });
    const ticked = [...page.body.matchAll(/name="person" value="([^"]+)" checked/g)].map((m) => m[1]);
    assert.deepEqual(ticked, ["alex", "robin"]);
    assert.equal(page.body.match(/name="person"/g)?.length, 4);
    assert.match(page.body, /<span class="name">Alex<\/span> <span class="meta">\(<span class="token">alex<\/span>\)<\/span><\/span> <span class="badges"><span class="badge">You<\/span><\/span>/);
    for (const path of ["/apps/nope", "/apps/..%2f", "/apps/app-sonarr"]) assert.equal((await request(own.port, { path, headers: cookieFor(session) })).status, 404, path);
  } finally {
    await own.close();
  }
});

test("saving changes only whose tick changed, in one edit of the users file, with a line in the log for each", async () => {
  const own = await startApp();
  try {
    const session = own.signIn();
    const before = await own.users.read();
    const saved = await postForm(own.port, "/apps/sonarr", session, { had: ["alex", "robin"], person: ["alex", LONG, "guest"] });
    assert.equal(saved.headers.location, "/apps/sonarr");
    const after = await own.users.read();
    const groups = (snapshot: typeof after, username: string) => snapshot.people.find((p) => p.username === username)!.groups;
    assert.deepEqual(groups(after, "alex"), groups(before, "alex"));
    assert.deepEqual(groups(after, "robin"), groups(before, "robin").filter((group) => group !== "app-sonarr"));
    assert.deepEqual(groups(after, LONG), [...groups(before, LONG), "app-sonarr"], "the rest of their groups stay, in order");
    assert.deepEqual(groups(after, "guest"), ["app-sonarr"]);
    assert.equal(readdirSync(join(own.fixture.dataDir, "backups")).length, 1);
    const entries = await own.audit.recent(10);
    assert.deepEqual(entries.map(({ action, target, detail }) => [action, target, detail]).sort(), [["apps", "guest", "added Sonarr"], ["apps", LONG, "added Sonarr"], ["apps", "robin", "removed Sonarr"]].sort());
    const page = await request(own.port, { path: "/apps/sonarr", headers: cookieFor(session) });
    assert.match(page.body, /Added Maximilian Alexander Bartholomew Featherstonehaugh-Wolfenden and Visiting Guest\. Removed\sRobin\./);
  } finally {
    await own.close();
  }
});

test("a page drawn before someone else's change doesn't undo it", async () => {
  const own = await startApp();
  try {
    const session = own.signIn();
    // Meanwhile robin lost the app and guest got it. The page still showed robin with it and guest without.
    await postForm(own.port, "/apps/sonarr", session, { had: ["alex", "robin"], person: ["alex", "guest"] });
    await postForm(own.port, "/apps/sonarr", session, { had: ["alex", "robin"], person: ["alex", "robin", LONG] });
    const has = (await own.users.read()).people.filter((p) => p.groups.includes("app-sonarr")).map((p) => p.username);
    assert.deepEqual(has, ["alex", LONG, "guest"]);
    const same = await postForm(own.port, "/apps/sonarr", session, { had: ["alex", "robin"], person: ["alex"] });
    assert.equal(same.status, 303);
    assert.match((await request(own.port, { path: "/apps/sonarr", headers: cookieFor(session) })).body, /Nothing to\schange\./);
    await postForm(own.port, "/apps/sonarr", session, { had: ["alex"], person: ["alex", "someone-gone"] });
    assert.match((await request(own.port, { path: "/apps/sonarr", headers: cookieFor(session) })).body, /This changed while you were here/);
  } finally {
    await own.close();
  }
});

test("a provider that takes people one at a time keeps what was saved before it failed, and says so", async () => {
  const provider = new MemoryProvider("alex");
  for (const username of ["kim", "sam"]) await provider.add({ username, displayname: username, email: undefined, groups: [], password: undefined, temporary: false });
  const own = await startApp({ provider });
  try {
    const session = own.signIn();
    const update = provider.update.bind(provider);
    provider.update = async (person, details, version) => {
      if (person.username === "kim") throw new ProviderError("Example ID is busy.");
      return update(person, details, version);
    };
    await postForm(own.port, "/apps/sonarr", session, { had: ["alex"], person: ["alex", "robin", "kim", "sam"] });
    const page = await request(own.port, { path: "/apps/sonarr", headers: cookieFor(session) });
    assert.match(page.body, /Only 1 of 3 were saved\. Example ID is\sbusy\./);
    const { people } = await provider.directory();
    assert.deepEqual(people.filter((p) => p.groups.includes("app-sonarr")).map((p) => p.username), ["alex", "robin"]);
    assert.deepEqual((await own.audit.recent(5)).map((entry) => entry.target), ["robin"]);
  } finally {
    await own.close();
  }
});

test("with no apps listed there is no apps page and no link to one", async () => {
  const own = await startApp({ apps: new AppList() });
  try {
    const session = own.signIn();
    assert.equal((await request(own.port, { path: "/apps", headers: cookieFor(session) })).status, 404);
    assert.doesNotMatch((await request(own.port, { path: "/", headers: cookieFor(session) })).body, /href="\/apps/);
  } finally {
    await own.close();
  }
});
