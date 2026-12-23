import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { addPersonRecords, makeFixtureDir } from "../../../fixtures/build.ts";
import { AutheliaDb, formatSqlTime, parseSqlTime, SchemaError } from "../../../src/providers/authelia/db.ts";
import { LockoutError } from "../../../src/guard.ts";
import { NotFoundError } from "../../../src/provider.ts";
import { HISTORY_TABLES, recordsOf } from "../../helpers.ts";

const LONG = "maximilian.alexander-longname_x";

function setup(version?: number) {
  const now = new Date();
  const fixture = makeFixtureDir({ samples: true, now, ...(version === undefined ? {} : { version }) });
  return { fixture, db: new AutheliaDb(fixture.dbFile, () => now), now };
}

function count(path: string, sql: string): number {
  const db = new DatabaseSync(path);
  try {
    return Number(db.prepare(sql).get()?.n);
  } finally {
    db.close();
  }
}

test("reads Authelia's times with nine fraction digits and any offset", () => {
  assert.equal(parseSqlTime("2026-12-22 12:59:16.63995188-08:00")?.toISOString(), "2026-12-22T20:59:16.639Z");
  assert.equal(parseSqlTime("2026-12-22 21:53:22.121021849+00:00")?.toISOString(), "2026-12-22T21:53:22.121Z");
  assert.equal(parseSqlTime("2026-12-22 21:53:22")?.toISOString(), "2026-12-22T21:53:22.000Z", "SQLite's CURRENT_TIMESTAMP is UTC");
  assert.equal(parseSqlTime(null), undefined);
  assert.equal(parseSqlTime("yesterday"), undefined);
  assert.equal(formatSqlTime(new Date("2026-12-22T21:53:22.121Z")), "2026-12-22 21:53:22.121+00:00");
});

test("counts passkeys and TOTP, and reads sign-in activity", () => {
  const { db } = setup();
  assert.equal(db.schemaVersion(), 29);
  const factors = db.factors();
  assert.deepEqual(factors.get("alex"), { passkeys: 2, totp: false });
  assert.deepEqual(factors.get(LONG), { passkeys: 2, totp: true });
  assert.equal(factors.get("robin"), undefined);
  const activity = db.activity();
  assert.ok(activity.get("alex")?.lastSignIn);
  assert.equal(activity.get(LONG)?.failuresToday, 3);
  assert.equal(db.passkeys("alex").map((p) => p.description).join(), "Bitwarden,YubiKey 5C NFC");
  assert.equal(db.signIns("alex", 10).length, 2);
});

test("lists bans in force, not lifted or ended ones", () => {
  const { fixture, db, now } = setup();
  const raw = new DatabaseSync(fixture.dbFile);
  raw.prepare("INSERT INTO banned_user (time, expires, username, source) VALUES (?, ?, 'ended', 'regulation')").run(formatSqlTime(now), formatSqlTime(new Date(now.getTime() - 1000)));
  raw.prepare("INSERT INTO banned_user (time, expires, revoked, username, source) VALUES (?, NULL, TRUE, 'revoked', 'cli')").run(formatSqlTime(now));
  raw.close();
  assert.deepEqual(
    db.bans().map((b) => `${b.kind}:${b.target}`),
    ["user:guest", "ip:2001:db8:85a3:1234:5678:8a2e:370:7334"],
  );
});

test("a permanent ban still shows behind 250 newer ones that ended", () => {
  const { fixture, db, now } = setup();
  const raw = new DatabaseSync(fixture.dbFile);
  raw.prepare("INSERT INTO banned_user (time, expires, username, source, reason) VALUES (?, NULL, 'lodger', 'cli', 'For good')").run(formatSqlTime(now));
  const ended = raw.prepare("INSERT INTO banned_ip (time, expires, ip, source) VALUES (?, ?, ?, 'regulation')");
  const endedUser = raw.prepare("INSERT INTO banned_user (time, expires, username, source) VALUES (?, ?, ?, 'regulation')");
  for (let i = 0; i < 250; i++) {
    ended.run(formatSqlTime(now), formatSqlTime(new Date(now.getTime() - 1000)), `100.64.1.${i}`);
    endedUser.run(formatSqlTime(now), formatSqlTime(new Date(now.getTime() - 1000)), `tried-${i}`);
  }
  raw.close();
  const bans = db.bans().map((b) => `${b.kind}:${b.target}`);
  assert.ok(bans.includes("user:lodger"), "the permanent user ban");
  assert.ok(bans.includes("ip:2001:db8:85a3:1234:5678:8a2e:370:7334"), "the permanent address ban");
  assert.ok(bans.includes("user:guest"), "a ban that ends later");
  assert.equal(bans.length, 3);
});

test("lifting a ban marks it revoked and expired, as Authelia's CLI does", () => {
  const { fixture, db } = setup();
  const [ban] = db.bans();
  assert.equal(db.liftBan("user", ban!.id), "guest");
  assert.equal(count(fixture.dbFile, "SELECT COUNT(*) AS n FROM banned_user WHERE revoked = TRUE AND expired IS NOT NULL"), 1);
  assert.equal(db.bans().length, 1);
  assert.throws(() => db.liftBan("user", ban!.id), NotFoundError);
});

test("deletes one passkey, all passkeys, or TOTP", () => {
  const { fixture, db } = setup();
  const [first] = db.passkeys(LONG);
  assert.equal(db.deletePasskey(LONG, first!.id, "alex"), "Security key in the kitchen drawer, next to the spare car keys");
  assert.throws(() => db.deletePasskey(LONG, first!.id, "alex"), NotFoundError);
  assert.throws(() => db.deletePasskey("robin", db.passkeys(LONG)[0]!.id, "alex"), NotFoundError, "a passkey is deleted only for its own user");
  assert.equal(db.deleteAllPasskeys(LONG, "alex"), 1);
  db.deleteTotp(LONG, "alex");
  assert.equal(count(fixture.dbFile, `SELECT COUNT(*) AS n FROM webauthn_credentials WHERE username = '${LONG}'`), 0);
  assert.equal(count(fixture.dbFile, `SELECT COUNT(*) AS n FROM totp_configurations WHERE username = '${LONG}'`), 0);
});

test("the lockout guard keeps the admin's last second factor", () => {
  const { fixture, db } = setup();
  const [bitwarden, yubikey] = db.passkeys("alex");
  assert.throws(() => db.deleteAllPasskeys("alex", "alex"), LockoutError, "all passkeys and no TOTP");
  db.deletePasskey("alex", bitwarden!.id, "alex");
  assert.throws(() => db.deletePasskey("alex", yubikey!.id, "alex"), LockoutError, "the last one");
  assert.throws(() => db.forgetPerson("alex", "alex"), LockoutError);
  assert.equal(count(fixture.dbFile, "SELECT COUNT(*) AS n FROM webauthn_credentials WHERE username = 'alex'"), 1);
  // With TOTP set up, the last passkey may go, but then TOTP may not.
  const raw = new DatabaseSync(fixture.dbFile);
  raw.prepare("INSERT INTO totp_configurations (username, secret) VALUES ('alex', X'00')").run();
  raw.close();
  db.deletePasskey("alex", yubikey!.id, "alex");
  assert.throws(() => db.deleteTotp("alex", "alex"), LockoutError);
});

test("forgetting a person empties every table Authelia keeps about them, but not their history", () => {
  const { fixture, db } = setup();
  addPersonRecords(fixture.dbFile, "robin", "11111111-1111-4111-8111-111111111111");
  addPersonRecords(fixture.dbFile, "guest", "22222222-2222-4222-8222-222222222222");
  const before = recordsOf(fixture.dbFile, "robin", "11111111-1111-4111-8111-111111111111");
  for (const [table, rows] of before) assert.ok(rows > 0, `the fixture fills ${table}`);

  const removed = db.forgetPerson("robin", "alex");
  assert.equal(removed.get("user_opaque_identifier"), 1);
  assert.equal(removed.get("webauthn_credentials"), 1);
  for (const [table, rows] of recordsOf(fixture.dbFile, "robin", "11111111-1111-4111-8111-111111111111")) {
    assert.equal(rows, HISTORY_TABLES.includes(table) ? before.get(table) : 0, table);
  }
  for (const [table, rows] of recordsOf(fixture.dbFile, "guest", "22222222-2222-4222-8222-222222222222")) {
    assert.ok(rows > 0, `someone else's ${table} rows stay`);
  }
});

test("refuses every write when the schema is not version 29, and changes nothing", () => {
  const { fixture, db } = setup(30);
  assert.equal(db.schemaVersion(), 30);
  const before = count(fixture.dbFile, "SELECT COUNT(*) AS n FROM webauthn_credentials");
  const [passkey] = db.passkeys(LONG);
  assert.throws(() => db.deletePasskey(LONG, passkey!.id, "alex"), (e: unknown) => e instanceof SchemaError && e.version === 30);
  assert.throws(() => db.deleteAllPasskeys(LONG, "alex"), SchemaError);
  assert.throws(() => db.deleteTotp(LONG, "alex"), SchemaError);
  assert.throws(() => db.forgetPerson(LONG, "alex"), SchemaError);
  assert.throws(() => db.liftBan("user", db.bans()[0]!.id), SchemaError);
  assert.equal(count(fixture.dbFile, "SELECT COUNT(*) AS n FROM webauthn_credentials"), before);
  assert.equal(count(fixture.dbFile, "SELECT COUNT(*) AS n FROM banned_user WHERE revoked = TRUE"), 0);
});

test("an older schema is refused the same way", () => {
  const { db } = setup(28);
  assert.throws(() => db.deleteTotp(LONG, "alex"), SchemaError);
});

test("a missing database file is an error, not a new empty database", () => {
  const db = new AutheliaDb("/nonexistent/db.sqlite3");
  assert.throws(() => db.factors(), /missing/);
  assert.throws(() => db.schemaVersion(), /missing/);
});
