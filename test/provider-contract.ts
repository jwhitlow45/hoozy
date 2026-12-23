import assert from "node:assert/strict";
import { LockoutError } from "../src/guard.ts";
import { ConflictError, NotFoundError, type Person, type Provider, TakenError } from "../src/provider.ts";

/**
 * What every adapter must do, whatever it speaks to. The tests run it
 * against each adapter with a stand-in for the provider, and the scripts in
 * dev/live run it against the real one.
 */

export interface ContractOptions {
  adminUser: string;
  /** Gives someone second factors behind the adapter's back, as they would by enrolling. Left out where an adapter can't see them. */
  enroll?: (person: Person, factors: { passkeys: number; totp: boolean }) => Promise<void>;
  /** Passwords the provider would refuse are no use to it. */
  password?: string;
  /** For a provider that refuses markup in a name. It should be as hard on the adapter otherwise. */
  displayname?: string;
}

/** A name that has to survive the trip: accents, an apostrophe, markup, and more than two words. */
const NAME = "Zoë <b>O’Brien</b> van Dyk";

export async function checkProvider(provider: Provider, options: ContractOptions): Promise<void> {
  const password = provider.features.credential === "password" ? (options.password ?? "correct horse battery staple 9") : undefined;
  const { displayname = NAME } = options;
  const find = async (username: string) => (await provider.directory()).people.find((person) => person.username === username);
  const one = async (username: string) => {
    const person = await find(username);
    assert.ok(person, `${username} is there`);
    return person;
  };
  const add = async (username: string, groups: string[] = []) => {
    const { version } = await provider.directory();
    await provider.add({ username, displayname, email: `${username}@example.com`, groups, password, temporary: false }, version);
    return one(username);
  };

  // ---------------------------------------------------------------- reading
  const start = await provider.directory();
  assert.ok(start.people.some((person) => person.username === options.adminUser), "the admin is listed");
  for (const person of start.people) {
    assert.ok(person.id && person.username && person.displayname && person.version, `${person.username} is complete`);
    for (const group of person.groups) assert.ok(start.groups.includes(group), `${group} is among the groups`);
  }
  assert.deepEqual((await provider.directory()).people, start.people, "reading twice gives the same people, versions included");
  assert.equal(await find("contract-one"), undefined, "a clean start");

  // ----------------------------------------------------------------- adding
  let person = await add("contract-one", ["contract-new", "contract-other"]);
  assert.equal(person.displayname, displayname);
  assert.equal(person.email, "contract-one@example.com");
  assert.deepEqual([...person.groups].sort(), ["contract-new", "contract-other"], "groups nobody was in yet are made");
  assert.equal(person.disabled, false);
  await assert.rejects(add("contract-one"), TakenError);

  const overview = await provider.overview(await provider.directory());
  assert.equal(overview.problem, undefined);
  assert.equal(overview.writable, true);
  const details = await provider.details(person);
  assert.equal(details.problem, undefined);
  if (details.factors) assert.deepEqual(details.factors, []);

  // ---------------------------------------------------------------- editing
  const stale = person.version;
  await provider.update(person, { displayname: "Zoë", email: undefined, groups: ["contract-other", "contract-third"] }, person.version);
  person = await one("contract-one");
  assert.equal(person.displayname, "Zoë");
  assert.equal(person.email, undefined, "an email can be taken away");
  assert.deepEqual([...person.groups].sort(), ["contract-other", "contract-third"]);
  assert.notEqual(person.version, stale, "a change gives a new version");

  const before = person;
  await assert.rejects(provider.update(person, { displayname: "Late", email: undefined, groups: [] }, stale), ConflictError);
  await assert.rejects(provider.setDisabled(person, true, stale), ConflictError);
  await assert.rejects(provider.remove(person, stale), ConflictError);
  if (password !== undefined) await assert.rejects(provider.setPassword(person, password, false, stale), ConflictError);
  assert.deepEqual(await one("contract-one"), before, "a stale change changes nothing");

  // ------------------------------------------------------- getting them in
  if (password !== undefined) {
    await provider.setPassword(person, `${password} again`, false, person.version);
    person = await one("contract-one");
    await provider.setPassword(person, `${password} temporary`, true, person.version);
    assert.equal(provider.signInLink, undefined);
  } else {
    assert.ok(provider.signInLink);
    const link = await provider.signInLink(person);
    assert.match(link.url, /^https?:\/\//);
    assert.notEqual((await provider.signInLink(person)).url, link.url, "a new link each time");
    assert.ok(!link.expires || link.expires.getTime() > Date.now());
  }

  // -------------------------------------------------- disabling and enabling
  person = await one("contract-one");
  await provider.setDisabled(person, true, person.version);
  person = await one("contract-one");
  assert.equal(person.disabled, true);
  assert.deepEqual([person.displayname, [...person.groups].sort()], ["Zoë", ["contract-other", "contract-third"]], "disabling leaves the rest alone");
  await provider.setDisabled(person, false, person.version);
  assert.equal((await one("contract-one")).disabled, false);

  // --------------------------------------------------------- second factors
  if (options.enroll) {
    person = await one("contract-one");
    await options.enroll(person, { passkeys: 2, totp: true });
    const factors = (await provider.details(person)).factors ?? [];
    assert.deepEqual(factors.map((factor) => factor.kind).sort(), ["passkey", "passkey", "totp"]);
    assert.ok(factors.every((factor) => factor.name));
    const summary = (await provider.overview(await provider.directory())).summaries.get("contract-one");
    if (summary?.passkeys !== undefined) assert.equal(summary.passkeys, 2);
    if (summary?.totp !== undefined) assert.equal(summary.totp, true);
    const totp = factors.find((factor) => factor.kind === "totp")!;
    assert.equal((await provider.removeFactor(person, totp.id)).id, totp.id);
    await assert.rejects(provider.removeFactor(person, totp.id), NotFoundError);
    const other = await add("contract-two");
    await assert.rejects(provider.removeFactor(other, factors.find((factor) => factor.kind === "passkey")!.id), NotFoundError, "only from the person it belongs to");
    assert.equal(await provider.removePasskeys(person), 2);
    await assert.rejects(provider.removePasskeys(person), NotFoundError);
    assert.deepEqual((await provider.details(person)).factors, []);

    const admin = await one(options.adminUser);
    if ((await provider.details(admin)).factors?.length === 0) await options.enroll(admin, { passkeys: 1, totp: false });
    const kept = (await provider.details(admin)).factors ?? [];
    if (kept.every((factor) => factor.kind === "passkey")) await assert.rejects(provider.removePasskeys(admin), LockoutError);
    if (kept.length === 1) await assert.rejects(provider.removeFactor(admin, kept[0]!.id), LockoutError);
    assert.equal((await provider.details(admin)).factors?.length, kept.length, "the admin's last way in stays");
  }

  // --------------------------------------------------------- the admin, bans
  const admin = await one(options.adminUser);
  await assert.rejects(provider.setDisabled(admin, true, admin.version), LockoutError);
  await assert.rejects(provider.remove(admin, admin.version), LockoutError);
  await assert.rejects(provider.liftBan("user", "999999"), NotFoundError);

  // --------------------------------------------------------------- deleting
  for (const username of ["contract-one", "contract-two"]) {
    const leaving = await find(username);
    if (leaving) await provider.remove(leaving, leaving.version);
    assert.equal(await find(username), undefined);
  }
  const back = await add("contract-one");
  assert.deepEqual(back.groups, [], "someone added again under the same username starts fresh");
  await provider.remove(back, back.version);
  assert.deepEqual((await provider.directory()).people.map((p) => p.username).sort(), start.people.map((p) => p.username).sort());
}
