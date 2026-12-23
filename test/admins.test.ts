import assert from "node:assert/strict";
import { test } from "node:test";
import { MemoryProvider } from "../fixtures/memory-provider.ts";
import { describe } from "../src/actions.ts";
import { Admins } from "../src/admins.ts";
import type { Person } from "../src/provider.ts";
import { SESSION_COOKIE } from "../src/session.ts";
import { cookieFor, postForm, request, startApp, type TestApp } from "./helpers.ts";

/** More than one admin: who gets in, who is put out, and who can't be locked out. */

const alone = new Admins({ user: "alex", sub: "sub-alex" });
const both = new Admins({ user: "alex", group: "admins" });
const group = new Admins({ group: "admins" });

test("an admin is the one named, anyone in the group, or either", () => {
  const person = (username: string, ...groups: string[]) => ({ username, groups });
  assert.deepEqual([person("alex"), person("robin", "admins"), person("robin", "Admins", "app-admins"), person("Alex")].map((p) => [alone, both, group].map((admins) => admins.includes(p))), [
    [true, true, false],
    [false, true, true],
    [false, false, false],
    [false, false, false],
  ]);
  assert.equal(alone.matches("alex", "sub-alex"), true);
  assert.equal(alone.matches("alex", "someone-else"), false);
  assert.throws(() => new Admins({}));
});

/** A provider with two admins by group and the main one, and an app where `username` signs in. */
async function start(username: string, { admins = both, sub = `sub-${username}` } = {}): Promise<{ app: TestApp; provider: MemoryProvider; find: (username: string) => Promise<Person> }> {
  const provider = new MemoryProvider("alex");
  for (const name of ["robin", "kim"]) {
    if (name === "kim") await provider.add({ username: name, displayname: "Kim", email: undefined, groups: [], password: undefined, temporary: false });
    provider.enroll(name, "Phone");
    provider.enroll(name, "Laptop");
  }
  const find = async (name: string) => (await provider.directory()).people.find((p) => p.username === name)!;
  for (const name of ["robin", "kim"]) {
    const person = await find(name);
    await provider.update(person, { ...person, groups: ["admins"] }, person.version);
  }
  const app = await startApp({
    provider,
    admins,
    login: {
      async begin() {
        return { url: new URL("https://auth.test/authorize"), state: "s", nonce: "n", codeVerifier: "v" };
      },
      async finish() {
        return { sub, username };
      },
    },
  });
  return { app, provider, find };
}

async function signIn({ port }: TestApp): Promise<{ status: number; body: string; cookie: string | undefined }> {
  const begun = await request(port, { path: "/auth/login" });
  const done = await request(port, { path: "/auth/callback?code=c&state=s", headers: { cookie: String(begun.headers["set-cookie"]).split(";")[0]! } });
  return { status: done.status, body: done.body, cookie: (done.headers["set-cookie"] ?? []).find((c) => c.startsWith(`${SESSION_COOKIE}=`) && !c.includes("Max-Age=0"))?.split(";")[0] };
}

test("someone in the group signs in, and someone who isn't in it gets no session and a line in the log", async () => {
  const { app, provider, find } = await start("robin");
  try {
    const good = await signIn(app);
    assert.equal(good.status, 200);
    assert.equal((await request(app.port, { path: "/", headers: { cookie: good.cookie! } })).status, 200);

    const robin = await find("robin");
    await provider.update(robin, { ...robin, groups: ["household"] }, robin.version);
    const refused = await signIn(app);
    assert.equal(refused.status, 403);
    assert.match(refused.body, /Only an admin can use this\spage/);
    assert.equal(refused.cookie, undefined);
    const [last] = await app.audit.recent(1);
    assert.deepEqual([last?.action, last?.actor], ["sign-in-refused", "robin"]);
  } finally {
    await app.close();
  }
});

test("a disabled admin, an unknown username and a wrong ADMIN_SUB don't get in", async () => {
  for (const [username, admins, sub, disable] of [["robin", both, "sub-robin", true], ["nobody", both, "sub-nobody", false], ["alex", new Admins({ user: "alex", sub: "pinned", group: "household" }), "another", false]] as const) {
    const { app, provider, find } = await start(username, { admins, sub });
    try {
      if (disable) {
        const person = await find(username);
        await provider.setDisabled(person, true, person.version);
      }
      assert.deepEqual([(await signIn(app)).status, app.sessions.size], [403, 0], username);
    } finally {
      await app.close();
    }
  }
});

test("whoever stops being an admin is out at the next request, and that request changes nothing", async () => {
  for (const change of ["group", "disabled", "gone", "renamed"] as const) {
    const { app, provider, find } = await start("robin");
    try {
      const session = app.signIn("robin");
      const robin = await find("robin");
      if (change === "group") await provider.update(robin, { ...robin, groups: [] }, robin.version);
      if (change === "disabled") await provider.setDisabled(robin, true, robin.version);
      if (change === "gone" || change === "renamed") await provider.remove(robin, robin.version);
      // Someone else who is an admin, under the username the session is for.
      if (change === "renamed") await provider.add({ username: "robin", displayname: "Another Robin", email: undefined, groups: ["admins"], password: undefined, temporary: false });
      const kim = await find("kim");
      const answer = await postForm(app.port, "/people/kim/disable", session, { version: kim.version });
      assert.equal(answer.status, 403, change);
      assert.match(answer.body, /isn’t an admin any\smore/, change);
      assert.equal((await find("kim")).disabled, false, change);
      assert.equal(app.sessions.get(session.id), undefined, change);
    } finally {
      await app.close();
    }
  }
});

test("no admin can lock out the main one or themselves, but can lock out another", async () => {
  const { app, provider, find } = await start("robin");
  try {
    const session = app.signIn("robin");
    for (const username of ["alex", "robin"]) {
      const { version } = await find(username);
      await postForm(app.port, `/people/${username}/disable`, session, { version });
      await postForm(app.port, `/people/${username}/delete`, session, { version, confirm: username });
      await postForm(app.port, `/people/${username}/passkeys/delete`, session, {});
      const person = await find(username);
      assert.equal(person?.disabled, false, username);
      assert.equal((await provider.details(person)).factors?.length, 2, username);
      const page = await request(app.port, { path: `/people/${username}`, headers: cookieFor(session) });
      assert.doesNotMatch(page.body, /Delete person|>Disable</, username);
      assert.equal((await request(app.port, { path: `/people/${username}/delete`, headers: cookieFor(session) })).status, 303, username);
    }
    const kim = await find("kim");
    await postForm(app.port, "/people/kim/passkeys/delete", session, {});
    assert.equal((await provider.details(kim)).factors?.length, 0);
    await postForm(app.port, "/people/kim/disable", session, { version: kim.version });
    assert.equal((await find("kim")).disabled, true);
  } finally {
    await app.close();
  }
});

test("an admin's sessions end when someone changes how they sign in", async () => {
  for (const path of ["disable", "delete", "factors/", "passkeys/delete"]) {
    const { app, provider, find } = await start("robin", { admins: group });
    try {
      const [robin, elsewhere, kim] = [app.signIn("robin"), app.signIn("robin"), app.signIn("kim")];
      const person = await find("kim");
      const factor = encodeURIComponent((await provider.details(person)).factors![0]!.id);
      const answer = await postForm(app.port, `/people/kim/${path === "factors/" ? `factors/${factor}/delete` : path}`, robin, { version: person.version, confirm: "kim" });
      assert.equal(answer.status, 303, path);
      assert.deepEqual([robin, elsewhere, kim].map(({ id }) => app.sessions.get(id) !== undefined), [true, true, false], path);
    } finally {
      await app.close();
    }
  }
});

test("so they do with a new password, and your own end everywhere but here", async () => {
  const app = await startApp({ admins: both });
  try {
    const password = "correct horse battery";
    for (const path of ["password", "temporary-password"]) {
      const [here, elsewhere, robin] = [app.signIn("alex"), app.signIn("alex"), app.signIn("robin")];
      const live = () => [here, elsewhere, robin].map(({ id }) => app.sessions.get(id) !== undefined);
      for (const [username, left] of [["robin", [true, true, false]], ["alex", [true, false, false]]] as const) {
        assert.ok((await postForm(app.port, `/people/${username}/${path}`, here, { version: (await app.users.read()).version, password, password2: password })).status < 400);
        assert.deepEqual(live(), left, `${username} ${path}`);
      }
    }
  } finally {
    await app.close();
  }
});

test("with Authelia, whose IDs are usernames, a deleted admin isn't let back in by someone new under their username", async () => {
  const app = await startApp({ admins: both });
  try {
    const [alex, robin] = [app.signIn("alex"), app.signIn("robin")];
    const version = async () => (await app.users.read()).version;
    assert.equal((await postForm(app.port, "/people/robin/delete", alex, { version: await version(), confirm: "robin" })).status, 303);
    const password = "correct horse battery";
    assert.equal((await postForm(app.port, "/add", alex, { version: await version(), username: "robin", displayname: "Another Robin", email: "", group: "admins", mode: "typed", password, password2: password })).status, 303);
    assert.equal((await request(app.port, { path: "/add", headers: cookieFor(robin) })).status, 303);
  } finally {
    await app.close();
  }
});

test("admins can't take themselves or the main admin out of the group", async () => {
  const { app, provider, find } = await start("robin");
  try {
    const edit = async (as: string, username: string, groups: string[]) => {
      const { version, displayname } = await find(username);
      return postForm(app.port, `/people/${username}/edit`, app.signIn(as), { version, displayname, email: "", group: groups });
    };
    const refused = await edit("robin", "robin", ["household"]);
    assert.equal(refused.status, 422);
    assert.match(refused.body, /You can’t take yourself out of admins\. Another admin\scan\./);
    assert.deepEqual((await find("robin")).groups, ["admins"]);
    assert.equal((await edit("robin", "kim", ["household"])).status, 303);
    assert.deepEqual((await find("kim")).groups, ["household"]);
    const alex = await find("alex");
    await provider.update(alex, { ...alex, groups: ["admins"] }, alex.version);
    for (const as of ["alex", "robin"]) {
      const kept = await edit(as, "alex", ["household"]);
      assert.equal(kept.status, 422);
      assert.match(kept.body, /The main admin stays in\sadmins\./);
    }
    assert.deepEqual((await find("alex")).groups, ["admins"]);
    assert.equal((await edit("alex", "robin", ["household"])).status, 303);
  } finally {
    await app.close();
  }
});

test("two admins who remove each other at once can't both go", async () => {
  const { app, find } = await start("robin", { admins: group });
  try {
    const [robin, kim] = [app.signIn("robin"), app.signIn("kim")];
    const versions = { robin: (await find("robin")).version, kim: (await find("kim")).version };
    const answers = await Promise.all([
      postForm(app.port, "/people/kim/disable", robin, { version: versions.kim }),
      postForm(app.port, "/people/robin/disable", kim, { version: versions.robin }),
    ]);
    assert.deepEqual(answers.map((answer) => answer.status), [303, 403]);
    assert.deepEqual([(await find("robin")).disabled, (await find("kim")).disabled], [false, true]);
  } finally {
    await app.close();
  }
});

test("other admins are marked, and forms say what the group means", async () => {
  const { app } = await start("robin");
  try {
    const session = app.signIn("robin");
    const home = await request(app.port, { path: "/", headers: cookieFor(session) });
    assert.equal(home.body.match(/<span class="badge">Admin<\/span>/g)?.length, 2);
    assert.equal(home.body.match(/<span class="badge">You<\/span>/g)?.length, 1);
    const form = await request(app.port, { path: "/add", headers: cookieFor(session) });
    assert.match(form.body, /Anyone in admins can use this\spage/);
  } finally {
    await app.close();
  }
});

test("the admins' group can be picked before anyone is in it", async () => {
  const app = await startApp({ admins: new Admins({ user: "alex", group: "keyholders" }) });
  try {
    const session = app.signIn();
    for (const path of ["/add", "/people/robin/edit"]) assert.match((await request(app.port, { path, headers: cookieFor(session) })).body, /<input type="checkbox" name="group" value="keyholders">/, path);
  } finally {
    await app.close();
  }
});

test("becoming an admin and stopping to be one are logged in words of their own", async () => {
  const app = await startApp({ admins: both });
  try {
    const session = app.signIn("alex");
    const version = async () => (await app.users.read()).version;
    const password = "correct horse battery";
    const edit = async (group: string[]) => postForm(app.port, "/people/robin/edit", session, { version: await version(), displayname: "Robin", email: "", group });
    await edit(["household", "admins"]);
    await edit(["household"]);
    await postForm(app.port, "/add", session, { version: await version(), username: "kim", displayname: "Kim", email: "", group: "admins", mode: "typed", password, password2: password });
    const [newest] = (await request(app.port, { path: "/backups", headers: cookieFor(session) })).body.match(/\/backups\/users-[^"]+/g)!.slice(1);
    await postForm(app.port, newest!, session, { version: await version() });
    const logged = (await app.audit.recent(20)).reverse().map((entry) => describe(entry, entry.name ?? entry.target).join(""));
    assert.deepEqual(logged.filter((line) => /admin|Restored/.test(line)).map((line) => line.replace(/ from .*/, "")), ["Made Robin an admin", "Took Robin out of the admins", "Made Kim an admin", "Restored the accounts", "Made Robin an admin"]);
  } finally {
    await app.close();
  }
});
