import assert from "node:assert/strict";
import { mkdirSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { type FileHandle, open } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import { makeFixtureDir } from "../../../fixtures/build.ts";
import { ConflictError, EmailTakenError, TakenError } from "../../../src/provider.ts";
import { addPerson, BACKUPS_KEPT, setDisabled, setPasswordHash, updateDetails, UsersFile, UsersFileError } from "../../../src/providers/authelia/users-file.ts";

function setup() {
  const fixture = makeFixtureDir();
  let clock = Date.parse("2026-12-22T12:00:00Z");
  const file = new UsersFile(fixture.usersFile, join(fixture.dataDir, "backups"), { now: () => new Date((clock += 1000)), quietMs: 0 });
  return { fixture, file };
}

const HASH = "$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHRzb21lc2FsdA$aGFzaGhhc2hoYXNoaGFzaGhhc2hoYXNoaGFzaGhhc2g";

test("reads every person with their fields", async () => {
  const { file } = setup();
  const { people } = await file.read();
  assert.deepEqual(
    people.map((p) => p.username),
    ["alex", "robin", "maximilian.alexander-longname_x", "guest"],
  );
  assert.deepEqual(people[0], { username: "alex", displayname: "Alex", email: "alex@example.com", groups: ["household", "admins", "app-home-assistant", "app-nextcloud", "app-sonarr", "app-radarr", "app-navidrome", "app-audiobookshelf", "app-searxng", "app-transmission", "app-traccar", "app-icecast"], disabled: false });
  assert.equal(people[3]?.disabled, true);
});

test("an edit keeps comments and quoting, and writes through the same inode", async () => {
  const { fixture, file } = setup();
  const before = statSync(fixture.usersFile);
  const { version } = await file.read();
  await file.change(version, updateDetails("robin", { displayname: "Robin B", email: "robin@example.com", groups: ["household", "media"] }));
  const after = statSync(fixture.usersFile);
  const text = readFileSync(fixture.usersFile, "utf8");

  assert.equal(after.ino, before.ino, "same inode, so Authelia's single-file bind mount sees the change");
  assert.ok(text.startsWith("# Sample accounts."), "file comment kept");
  assert.match(text, /displayname: 'Robin B' +# keeps this comment/, "inline comment kept on the edited value");
  assert.match(text, /robin:\n {4}displayname: .*\n {4}password: .*\n {4}email: 'robin@example.com'\n {4}groups:/, "a new email goes after the password, as Authelia's docs order it");
  assert.match(text, /email: 'robin@example.com'/);
  assert.match(text, / {6}- 'media'/);
  // The entry nobody touched is byte for byte the same.
  const adminBlock = (t: string) => t.slice(t.indexOf("  alex:"), t.indexOf("  robin:"));
  assert.equal(adminBlock(text), adminBlock(readFileSync(new URL("../../../fixtures/users.yml", import.meta.url), "utf8")));
});

test("an edit from a stale version is refused and the file is left alone", async () => {
  const { fixture, file } = setup();
  const { version } = await file.read();
  // Someone else, such as Authelia's own password reset, writes the file.
  writeFileSync(fixture.usersFile, readFileSync(fixture.usersFile, "utf8").replace("'Robin'", "'Robin Changed'"));
  const changed = readFileSync(fixture.usersFile, "utf8");
  await assert.rejects(file.change(version, setPasswordHash("robin", HASH)), ConflictError);
  assert.equal(readFileSync(fixture.usersFile, "utf8"), changed);
});

test("a write that lands while the backup is taken is caught before the truncate", async () => {
  const fixture = makeFixtureDir();
  let written = "";
  // The clock is read to name the backup, so this writes the file at that moment, as Authelia might.
  const file = new UsersFile(fixture.usersFile, join(fixture.dataDir, "backups"), {
    now: () => {
      if (!written) {
        written = readFileSync(fixture.usersFile, "utf8").replace("'Robin'", "'Robin From Authelia'");
        writeFileSync(fixture.usersFile, written);
      }
      return new Date();
    },
    quietMs: 0,
  });
  const { version } = await file.read();
  await assert.rejects(file.change(version, setPasswordHash("robin", HASH)), ConflictError);
  assert.equal(readFileSync(fixture.usersFile, "utf8"), written, "Authelia's write stands");
});

type Write = (real: FileHandle, buffer: Buffer, offset: number, length: number, position: number) => Promise<{ bytesWritten: number; buffer: Buffer }>;

/** Opens the file as the app does, with `write`, and `truncate` if given, swapped for ones a test controls. `beforeRead` runs ahead of each read of the file. */
function openWith(write: Write, { truncate, beforeRead }: { truncate?: () => Promise<void>; beforeRead?: () => void } = {}): (path: string, flags: "r+") => Promise<FileHandle> {
  return async (path, flags) => {
    const real = await open(path, flags);
    return new Proxy(real, {
      get(target, key) {
        if (key === "write") return (buffer: Buffer, offset: number, length: number, position: number) => write(target, buffer, offset, length, position);
        if (key === "truncate" && truncate) return truncate;
        // The app stats the file at the start of every read, to size its buffer.
        if (key === "stat" && beforeRead) {
          return async (options: { bigint: true }) => {
            beforeRead();
            return target.stat(options);
          };
        }
        const value: unknown = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  };
}

test("a short write goes on until every byte is in", async () => {
  const fixture = makeFixtureDir();
  let calls = 0;
  const file = new UsersFile(fixture.usersFile, join(fixture.dataDir, "backups"), {
    quietMs: 0,
    open: openWith((real, buffer, offset, length, position) => {
      calls++;
      return real.write(buffer, offset, Math.min(length, 100), position);
    }),
  });
  const { version } = await file.read();
  await file.change(version, updateDetails("robin", { displayname: "Robin Written In Pieces", email: undefined, groups: ["household"] }));
  assert.ok(calls > 3, "written 100 bytes at a time");
  assert.equal(parse(readFileSync(fixture.usersFile, "utf8")).users.robin.displayname, "Robin Written In Pieces");
  assert.equal((await file.read()).people.length, 4, "the whole file is there");
});

test("a write that fails after the truncate puts the old text back and still fails", async () => {
  for (const failure of ["no progress", "an error"] as const) {
    const fixture = makeFixtureDir();
    const original = readFileSync(fixture.usersFile, "utf8");
    const inode = statSync(fixture.usersFile).ino;
    let failed = false;
    const file = new UsersFile(fixture.usersFile, join(fixture.dataDir, "backups"), {
      quietMs: 0,
      open: openWith(async (real, buffer, offset, length, position) => {
        if (failed) return real.write(buffer, offset, length, position);
        failed = true;
        if (failure === "an error") throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
        return { bytesWritten: 0, buffer };
      }),
    });
    const { version } = await file.read();
    await assert.rejects(file.change(version, setPasswordHash("robin", HASH)), UsersFileError, failure);
    assert.equal(readFileSync(fixture.usersFile, "utf8"), original, failure);
    assert.equal(statSync(fixture.usersFile).ino, inode, failure);
  }
});

test("a write that breaks off inside a character is still known as the app's own and undone", async () => {
  const fixture = makeFixtureDir();
  const original = readFileSync(fixture.usersFile, "utf8");
  let failed = false;
  const file = new UsersFile(fixture.usersFile, join(fixture.dataDir, "backups"), {
    quietMs: 0,
    open: openWith(async (real, buffer, offset, length, position) => {
      if (failed) return real.write(buffer, offset, length, position);
      failed = true;
      await real.write(buffer, offset, buffer.indexOf("ë") + 1 - offset, position);
      throw new Error("EIO: i/o error, write");
    }),
  });
  const { version } = await file.read();
  await assert.rejects(file.change(version, updateDetails("robin", { displayname: "Zoë", email: undefined, groups: [] })), UsersFileError);
  assert.equal(readFileSync(fixture.usersFile, "utf8"), original);
});

test("a truncate that fails reports that failure, with nothing written", async () => {
  const fixture = makeFixtureDir();
  const original = readFileSync(fixture.usersFile, "utf8");
  let writes = 0;
  const file = new UsersFile(fixture.usersFile, join(fixture.dataDir, "backups"), {
    quietMs: 0,
    open: openWith(async (real, buffer, offset, length, position) => {
      writes++;
      return real.write(buffer, offset, length, position);
    }, {
      truncate: async () => {
        throw new Error("EIO: i/o error, ftruncate");
      },
    }),
  });
  const { version } = await file.read();
  await assert.rejects(file.change(version, setPasswordHash("robin", HASH)), (error) => error instanceof UsersFileError && error.message.includes("ftruncate"));
  assert.equal(writes, 0);
  assert.equal(readFileSync(fixture.usersFile, "utf8"), original);
});

test("a save by another writer during the write stands, and is never put back to the old text", async () => {
  for (const moment of ["after the write", "after the write, half done", "as the write breaks off"] as const) {
    const fixture = makeFixtureDir();
    const theirs = moment === "after the write, half done" ? "" : readFileSync(fixture.usersFile, "utf8").replace("'Robin'", "'Robin From Authelia'");
    const file = new UsersFile(fixture.usersFile, join(fixture.dataDir, "backups"), {
      quietMs: 0,
      open: openWith(async (real, buffer, offset, length, position) => {
        const result = await real.write(buffer, offset, length, position);
        writeFileSync(fixture.usersFile, theirs);
        if (moment === "as the write breaks off") throw new Error("EIO: i/o error, write");
        return result;
      }),
    });
    const { version } = await file.read();
    await assert.rejects(file.change(version, setPasswordHash("robin", HASH)), ConflictError, moment);
    assert.equal(readFileSync(fixture.usersFile, "utf8"), theirs, moment);
  }
});

test("a save that lands before any read after a write breaks off stands", async () => {
  for (const nth of [1, 2]) {
    const fixture = makeFixtureDir();
    const theirs = readFileSync(fixture.usersFile, "utf8").replace("'Robin'", "'Robin From Authelia'");
    let failed = false;
    let reads = 0;
    const file = new UsersFile(fixture.usersFile, join(fixture.dataDir, "backups"), {
      quietMs: 0,
      open: openWith(async (real, buffer, offset, length, position) => {
        if (failed) return real.write(buffer, offset, length, position);
        failed = true;
        await real.write(buffer, offset, 50, position);
        throw new Error("EIO: i/o error, write");
      }, {
        beforeRead: () => {
          if (failed && ++reads === nth) writeFileSync(fixture.usersFile, theirs);
        },
      }),
    });
    const { version } = await file.read();
    await assert.rejects(file.change(version, setPasswordHash("robin", HASH)), ConflictError, `read ${nth}`);
    assert.equal(readFileSync(fixture.usersFile, "utf8"), theirs, `read ${nth}`);
  }
});

test("the old text goes back even when the file can't be read after a write breaks off", async () => {
  for (const reading of ["fails once", "keeps failing"] as const) {
    const fixture = makeFixtureDir();
    const original = readFileSync(fixture.usersFile, "utf8");
    let failed = false;
    let reads = 0;
    const file = new UsersFile(fixture.usersFile, join(fixture.dataDir, "backups"), {
      quietMs: 0,
      open: openWith(async (real, buffer, offset, length, position) => {
        if (failed) return real.write(buffer, offset, length, position);
        failed = true;
        await real.write(buffer, offset, 50, position);
        throw new Error("EIO: i/o error, write");
      }, {
        beforeRead: () => {
          if (failed && (++reads === 1 || reading === "keeps failing")) throw new Error("EIO: i/o error, fstat");
        },
      }),
    });
    const { version } = await file.read();
    // While reads keep failing, nothing can confirm the old text is back, so the error says to check.
    const expected = reading === "fails once" ? /writing it failed, so the file is as it was before \(EIO: i\/o error, write\)/ : /writing failed \(EIO: i\/o error, write\), and so did putting the old text back .*Check the file/;
    await assert.rejects(file.change(version, setPasswordHash("robin", HASH)), expected, reading);
    assert.equal(readFileSync(fixture.usersFile, "utf8"), original, reading);
  }
});

test("a save that lands while beforeWrite runs is caught before the truncate", async () => {
  const fixture = makeFixtureDir();
  const file = new UsersFile(fixture.usersFile, join(fixture.dataDir, "backups"), { quietMs: 0 });
  const theirs = readFileSync(fixture.usersFile, "utf8").replace("'Robin'", "'Robin From Authelia'");
  const { version } = await file.read();
  await assert.rejects(file.change(version, setPasswordHash("robin", HASH), () => writeFileSync(fixture.usersFile, theirs)), ConflictError);
  assert.equal(readFileSync(fixture.usersFile, "utf8"), theirs);
});

test("beforeWrite runs only when the edit is going ahead, and the file is untouched if it throws", async () => {
  const fixture = makeFixtureDir();
  const file = new UsersFile(fixture.usersFile, join(fixture.dataDir, "backups"), { quietMs: 0 });
  const before = readFileSync(fixture.usersFile, "utf8");
  const { version } = await file.read();
  let runs = 0;
  const count = () => void runs++;
  await assert.rejects(file.change("stale", setPasswordHash("robin", HASH), count), ConflictError);
  await assert.rejects(file.change(version, addPerson({ username: "robin", displayname: "Again", email: undefined, groups: [], passwordHash: HASH }), count));
  assert.equal(runs, 0, "refused edits never get that far");
  await assert.rejects(file.change(version, setPasswordHash("robin", HASH), () => { throw new Error("no database"); }), /no database/);
  assert.equal(readFileSync(fixture.usersFile, "utf8"), before);
  await file.change(version, setPasswordHash("robin", HASH), count);
  assert.equal(runs, 1);
});

test("an edit waits until a second has passed since the file last changed, so Authelia reloads it", async () => {
  const fixture = makeFixtureDir();
  const changedAt = Date.parse("2026-12-22T12:00:00Z");
  let now = changedAt + 300;
  const waits: number[] = [];
  const file = new UsersFile(fixture.usersFile, join(fixture.dataDir, "backups"), {
    now: () => new Date(now),
    sleep: async (ms) => {
      waits.push(ms);
      now += ms;
    },
  });

  utimesSync(fixture.usersFile, changedAt / 1000, changedAt / 1000);
  await file.change((await file.read()).version, setPasswordHash("robin", HASH));
  assert.deepEqual(waits, [700], "300 ms after the last change, so 700 more");

  utimesSync(fixture.usersFile, changedAt / 1000, changedAt / 1000);
  now = changedAt + 1500;
  await file.change((await file.read()).version, setPasswordHash("guest", HASH));
  assert.deepEqual(waits, [700], "no wait once a second has passed");
});

test("each edit keeps a backup of the file before it, newest 20 only", async () => {
  const { fixture, file } = setup();
  const original = readFileSync(fixture.usersFile, "utf8");
  let { version } = await file.read();
  for (let i = 0; i < BACKUPS_KEPT + 5; i++) {
    ({ version } = await file.change(version, updateDetails("robin", { displayname: `Robin ${i}`, email: undefined, groups: ["household"] })));
  }
  const backups = readdirSync(join(fixture.dataDir, "backups")).sort();
  assert.equal(backups.length, BACKUPS_KEPT);
  assert.notEqual(readFileSync(join(fixture.dataDir, "backups", backups[0]!), "utf8"), original, "the oldest were pruned");
  assert.match(readFileSync(join(fixture.dataDir, "backups", backups.at(-1)!), "utf8"), /'Robin 23'/);
  assert.equal(statSync(join(fixture.dataDir, "backups", backups[0]!)).mode & 0o777, 0o600);
});

test("edits run one at a time, so two at once cannot both win", async () => {
  const { file } = setup();
  const { version } = await file.read();
  const results = await Promise.allSettled([
    file.change(version, setPasswordHash("robin", HASH)),
    file.change(version, updateDetails("robin", { displayname: "Other", email: undefined, groups: [] })),
  ]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  assert.ok(results.some((r) => r.status === "rejected" && r.reason instanceof ConflictError));
});

test("adding a person writes a complete, quoted entry that parses back", async () => {
  const { fixture, file } = setup();
  const { version } = await file.read();
  await file.change(version, addPerson({ username: "new.person", displayname: "yes", email: undefined, groups: ["household"], passwordHash: HASH }));
  const parsed = parse(readFileSync(fixture.usersFile, "utf8")) as { users: Record<string, Record<string, unknown>> };
  // Quoted, so YAML 1.1 readers do not turn "yes" into true.
  assert.match(readFileSync(fixture.usersFile, "utf8"), /displayname: 'yes'/);
  assert.deepEqual(parsed.users["new.person"], { displayname: "yes", password: HASH, groups: ["household"] });
});

test("adding a name that is taken is refused", async () => {
  const { file } = setup();
  const { version } = await file.read();
  await assert.rejects(file.change(version, addPerson({ username: "robin", displayname: "B", email: undefined, groups: [], passwordHash: HASH })), TakenError);
});

test("disabling writes true, and enabling removes the key", async () => {
  const { fixture, file } = setup();
  let { version } = await file.read();
  ({ version } = await file.change(version, setDisabled("robin", true)));
  assert.match(readFileSync(fixture.usersFile, "utf8"), /robin:\n(?:.*\n)*? {4}disabled: true/);
  await file.change(version, setDisabled("guest", false));
  assert.doesNotMatch(readFileSync(fixture.usersFile, "utf8"), /guest:\n(?:(?! {2}\S).*\n)*? {4}disabled/);
});

test("a file that is not valid YAML is never written over", async () => {
  const { fixture, file } = setup();
  writeFileSync(fixture.usersFile, "users:\n  alex:\n    displayname: 'Alex\n");
  await assert.rejects(file.read(), UsersFileError);
  await assert.rejects(file.change("anything", setPasswordHash("alex", HASH)), (error: Error) => error instanceof UsersFileError || error instanceof ConflictError);
  assert.equal(readFileSync(fixture.usersFile, "utf8"), "users:\n  alex:\n    displayname: 'Alex\n");
});

test("an edit that would leave an entry Authelia rejects is refused", async () => {
  const { fixture, file } = setup();
  const original = readFileSync(fixture.usersFile, "utf8");
  const { version } = await file.read();
  await assert.rejects(file.change(version, setPasswordHash("robin", "")), UsersFileError);
  await assert.rejects(file.change(version, updateDetails("robin", { displayname: "", email: undefined, groups: [] })), UsersFileError);
  assert.equal(readFileSync(fixture.usersFile, "utf8"), original);
});

test("duplicate keys make the file unreadable rather than silently picking one", async () => {
  const { fixture, file } = setup();
  writeFileSync(fixture.usersFile, "users:\n  alex:\n    displayname: 'Alex'\n    password: 'x'\n  alex:\n    displayname: 'K'\n    password: 'y'\n");
  await assert.rejects(file.read(), UsersFileError);
});

test("an email that is someone else's, or their username, is refused, and one that is there already may stay", async () => {
  const { fixture, file } = setup();
  const text = readFileSync(fixture.usersFile, "utf8").replace("  guest:\n", "  kim@example.com:\n    displayname: 'Kim'\n    password: 'x'\n    email: 'Alex@example.com'\n  guest:\n");
  writeFileSync(fixture.usersFile, text);
  const { version } = await file.read();
  const details = { displayname: "Someone", groups: [] };
  for (const email of ["ALEX@example.com", "kim@Example.com", "\u212aim@example.com", "k\u0130m@example.com"]) {
    await assert.rejects(file.change(version, addPerson({ ...details, username: "new", email, passwordHash: HASH })), EmailTakenError, email);
    await assert.rejects(file.change(version, updateDetails("robin", { ...details, email })), EmailTakenError, email);
  }
  assert.equal(readFileSync(fixture.usersFile, "utf8"), text);
  let snapshot = await file.change(version, updateDetails("alex", { ...details, email: "alex@example.com" }));
  assert.equal(snapshot.people[0]?.displayname, "Someone");
  // Go, and so Authelia, takes both for a sigma. A dot is only a dot.
  snapshot = await file.change(snapshot.version, updateDetails("robin", { ...details, email: "\u03c3.a@example.com" }));
  await assert.rejects(file.change(snapshot.version, updateDetails("guest", { ...details, email: "\u03c2.a@example.com" })), EmailTakenError);
  await file.change(snapshot.version, updateDetails("guest", { ...details, email: "\u03c3xa@example.com" }));
});

test("a character Authelia's YAML reader refuses never gets into the file, not even from a backup", async () => {
  const { fixture, file } = setup();
  const text = readFileSync(fixture.usersFile, "utf8");
  const { version } = await file.read();
  const named = (displayname: string) => updateDetails("robin", { displayname, email: undefined, groups: [] });
  for (const bad of ["\ufffe", "\uffff"]) await assert.rejects(file.change(version, named(`Ro${bad}bin`)), UsersFileError);
  const id = "users-2026-12-01T10-00-00-000Z.yml";
  mkdirSync(file.backupDir, { recursive: true });
  writeFileSync(join(file.backupDir, id), text.replace("Robin", "Ro\uffffbin"));
  await assert.rejects(file.restore(version, id), UsersFileError);
  assert.equal(readFileSync(fixture.usersFile, "utf8"), text);
  const { people } = await file.change(version, named("Zoë \u{1f600} \ufffd \u{1ffff}"));
  assert.equal(people[1]?.displayname, "Zoë \u{1f600} \ufffd \u{1ffff}");
});
