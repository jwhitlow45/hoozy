import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Admins } from "../src/admins.ts";
import { EndDates, EndDatesError } from "../src/end-dates.ts";
import { day, dayOf } from "../src/format.ts";
import { ProviderError } from "../src/provider.ts";
import { lastDay } from "../src/validate.ts";
import { APPS } from "../fixtures/build.ts";
import { MemoryProvider } from "../fixtures/memory-provider.ts";
import { cookieFor, postForm, request, startApp } from "./helpers.ts";

const NOW = new Date(2026, 11, 22, 15, 0);

test("a last day is a real date, today or later", () => {
  const ok = (raw: string) => lastDay(raw, NOW);
  assert.deepEqual(ok(""), { ok: true, value: undefined });
  assert.deepEqual(ok("2026-12-22"), { ok: true, value: "2026-12-22" });
  assert.deepEqual(ok("2028-02-29"), { ok: true, value: "2028-02-29" });
  for (const bad of ["2026-12-21", "2027-02-29", "2027-13-01", "12/31/2026", "tomorrow", "2026-12-31T10:00", "92026-12-31"]) assert.equal(ok(bad).ok, false, bad);
  assert.equal(day("2026-12-22", NOW), "today");
  assert.equal(day("2026-12-31", NOW), "Dec 31");
  assert.equal(day("2027-01-03", NOW), "Jan 3, 2027");
});

test("last days are kept across a restart, and a broken file stops the start", async () => {
  const dir = mkdtempSync(join(tmpdir(), "end-dates-"));
  const days = new EndDates(dir);
  await days.set("7", "2026-12-31");
  await days.set("__proto__", "2027-01-01");
  await days.set("8", "2027-01-01");
  await days.set("8", undefined);
  const again = new EndDates(dir);
  assert.deepEqual([again.of("7"), again.of("__proto__"), again.of("8")], ["2026-12-31", "2027-01-01", undefined]);
  assert.deepEqual(again.due("2026-12-31"), [], "the day itself still counts");
  assert.deepEqual(again.due("2027-01-01"), ["7"]);
  assert.equal(statSync(days.path).mode & 0o777, 0o600);
  for (const bad of ["{", "[]", "null", '{"7":"soon"}', '{"7":20261231}', ""]) {
    writeFileSync(days.path, bad);
    assert.throws(() => new EndDates(dir), EndDatesError, bad);
  }
});

test("an account is disabled once its last day is over, and only then", async () => {
  let now = NOW.getTime();
  const own = await startApp({ now: () => now });
  try {
    const session = own.signIn();
    const person = async (username: string) => (await own.users.read()).people.find((p) => p.username === username);
    const before = readFileSync(own.fixture.usersFile, "utf8");
    const { displayname, email = "", groups } = (await person("robin"))!;
    await postForm(own.port, "/people/robin/edit", session, { version: (await own.users.read()).version, displayname, email, group: APPS.others(groups), app: APPS.of(groups).map((app) => app.id), until: "2026-12-23" });
    assert.equal(own.endDates.of("robin"), "2026-12-23");
    assert.equal(readFileSync(own.fixture.usersFile, "utf8"), before, "only the last day changed, so the users file is left alone");
    assert.deepEqual((await own.audit.recent(5)).map((entry) => [entry.action, entry.detail]), [["last-day", "Dec 23"]]);
    const page = await request(own.port, { path: "/people/robin", headers: cookieFor(session) });
    assert.match(page.body, /<dt>Last day<\/dt><dd>Dec 23<\/dd>/);
    assert.match((await request(own.port, { path: "/", headers: cookieFor(session) })).body, /Last day Dec 23/);
    assert.match((await request(own.port, { path: "/people/robin/edit", headers: cookieFor(session) })).body, /name="until" type="date" value="2026-12-23"/);

    now = new Date(2026, 11, 23, 23, 59).getTime();
    await own.tick();
    assert.equal((await person("robin"))?.disabled, false);
    now = new Date(2026, 11, 24, 0, 0, 30).getTime();
    await own.tick();
    assert.equal((await person("robin"))?.disabled, true);
    assert.equal(own.endDates.of("robin"), undefined);
    const [entry] = await own.audit.recent(1);
    assert.deepEqual([entry?.actor, entry?.action, entry?.target], ["", "ended", "robin"]);
    assert.match((await request(own.port, { path: "/log", headers: cookieFor(own.signIn()) })).body, /Disabled Robin, whose last day is over[\s\S]*?Automatic/);
    // Enabled again, they stay enabled.
    await postForm(own.port, "/people/robin/enable", own.signIn(), { version: (await own.users.read()).version });
    await own.tick();
    assert.equal((await person("robin"))?.disabled, false);
  } finally {
    await own.close();
  }
});

test("someone can be added with a last day, and an old one goes with the account", async () => {
  const own = await startApp();
  try {
    const session = own.signIn();
    const later = dayOf(new Date(Date.now() + 40 * 24 * 60 * 60 * 1000));
    const add = async (until: string) => postForm(own.port, "/add", session, { version: (await own.users.read()).version, username: "lodger", displayname: "Summer Lodger", mode: "temporary", until });
    assert.equal((await add(later)).status, 200);
    assert.equal(own.endDates.of("lodger"), later);
    await postForm(own.port, "/people/lodger/delete", session, { version: (await own.users.read()).version, confirm: "lodger" });
    assert.equal(own.endDates.of("lodger"), undefined);
    // Removed by hand in users.yml, so this app never heard of it.
    await own.endDates.set("lodger", later);
    await add("");
    assert.equal(own.endDates.of("lodger"), undefined, "whoever comes next with the username doesn't get the last one's day");
    const refused = await postForm(own.port, "/add", session, { version: "", username: "other", displayname: "Other", mode: "temporary", until: "2020-01-01" });
    assert.equal(refused.status, 422);
    assert.match(refused.body, /Pick today or a later\sday\./);
  } finally {
    await own.close();
  }
});

test("a last day that couldn't be saved for someone new is said, and they are still added", async () => {
  const provider = new MemoryProvider("alex");
  const own = await startApp({ provider });
  try {
    const session = own.signIn();
    const directory = provider.directory.bind(provider);
    const add = async (username: string, after: typeof directory) => {
      const { version } = await directory();
      const inner = provider.add.bind(provider);
      provider.add = async (...args) => {
        provider.directory = after;
        provider.add = inner;
        return inner(...args);
      };
      const { headers } = await postForm(own.port, "/add", session, { version, username, displayname: username, email: "", mode: "temporary", until: "2099-01-01" });
      provider.directory = directory;
      return (await request(own.port, { path: headers.location!, headers: cookieFor(session) })).body.replaceAll("\u00a0", " ");
    };
    const said = /but their last day couldn’t be saved\. Set it again from Edit/;
    assert.match(await add("kim", async () => ({ ...(await directory()), people: [] })), said);
    assert.match(await add("lou", async () => Promise.reject(new ProviderError("Example ID isn’t answering."))), said);
    assert.equal((await directory()).people.length, 4);
  } finally {
    await own.close();
  }
});

test("a form drawn before someone else set a last day doesn't take it away", async () => {
  const own = await startApp();
  try {
    const session = own.signIn();
    const later = dayOf(new Date(Date.now() + 40 * 24 * 60 * 60 * 1000));
    const { version } = await own.users.read();
    const save = async (fields: Record<string, string>) => postForm(own.port, "/people/robin/edit", session, { version, displayname: "Robin", email: "", group: "household", ...fields });
    const stale = { displayname: "Robin R.", until: "", "had-until": "" };
    assert.equal((await save({ until: later, "had-until": "" })).status, 303);
    const refused = await save(stale);
    assert.equal(refused.status, 409);
    assert.match(refused.body, new RegExp(`name="had-until" value="${later}"`), "the form comes back knowing of it");
    assert.equal(own.endDates.of("robin"), later);
    const invalid = await save({ ...stale, displayname: "" });
    assert.match(invalid.body, new RegExp(`name="version" value="${version}">\\s*<input type="hidden" name="had-until" value="">`), "and one with a mistake in it stays as old as it was");
  } finally {
    await own.close();
  }
});

test("an admin has no last day, and someone made one since is kept", async () => {
  let now = NOW.getTime();
  const own = await startApp({ admins: new Admins({ user: "alex", group: "admins" }), now: () => now });
  try {
    const session = own.signIn();
    const version = async () => (await own.users.read()).version;
    assert.doesNotMatch((await request(own.port, { path: "/people/alex/edit", headers: cookieFor(session) })).body, /name="until"/);
    const refused = await postForm(own.port, "/people/robin/edit", session, { version: await version(), displayname: "Robin", newgroups: "admins", until: "2026-12-31" });
    assert.equal(refused.status, 422);
    assert.match(refused.body, /An admin can’t have a last\sday\./);
    for (const username of ["alex", "robin"]) await own.endDates.set(username, "2026-12-01");
    now += 1000;
    await own.tick();
    const people = (await own.users.read()).people;
    assert.deepEqual(["alex", "robin"].map((username) => people.find((p) => p.username === username)?.disabled), [false, true]);
    assert.equal(own.endDates.of("alex"), undefined);
    assert.deepEqual((await own.audit.recent(5)).map((entry) => [entry.action, entry.target]), [["ended", "robin"], ["not-ended", "alex"]]);
  } finally {
    await own.close();
  }
});

test("one that can't be disabled is tried again, and doesn't hold up the rest", async () => {
  const provider = new MemoryProvider("alex");
  await provider.add({ username: "kim", displayname: "Kim", email: undefined, groups: [], password: undefined, temporary: false });
  const own = await startApp({ provider });
  try {
    for (const username of ["robin", "kim"]) await own.endDates.set(provider.idOf(username), "2020-01-01");
    await own.endDates.set("id-gone", "2020-01-01");
    const setDisabled = provider.setDisabled.bind(provider);
    let broken = true;
    provider.setDisabled = async (person, disabled, version) => {
      if (broken && person.username === "robin") throw new ProviderError("Example ID is busy.");
      return setDisabled(person, disabled, version);
    };
    const disabled = async () => (await provider.directory()).people.filter((p) => p.disabled).map((p) => p.username);
    await own.tick();
    assert.deepEqual(await disabled(), ["kim"]);
    assert.equal(own.endDates.of("id-gone"), "2020-01-01", "someone left out of one list may only have slipped between two pages of it");
    assert.equal(own.endDates.of(provider.idOf("robin")), "2020-01-01");
    broken = false;
    await own.tick();
    assert.equal(own.endDates.of("id-gone"), undefined);
    assert.deepEqual(await disabled(), ["robin", "kim"]);
    provider.directory = async () => {
      throw new ProviderError("Example ID isn’t answering.");
    };
    await own.endDates.set("x", "2020-01-01");
    await own.tick();
  } finally {
    await own.close();
  }
});
