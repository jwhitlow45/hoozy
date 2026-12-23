import { createHash } from "node:crypto";
import { type FileHandle, mkdir, open, readdir, readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isMap, isScalar, isSeq, parse, parseDocument, Scalar, YAMLMap, YAMLSeq, type Document } from "yaml";
import { ConflictError, type Details, EmailTakenError, NotFoundError, TakenError } from "../../provider.ts";

/**
 * Authelia's file user backend: one YAML file with a top-level `users` map.
 *
 * Edits go through the yaml package's Document API so the comments and
 * quoting in the file survive, and only the keys this app knows are touched.
 * Anything else in an entry, such as Authelia 4.39's extra profile fields,
 * is left as it was.
 */

/** Someone as the file has them. */
export interface FilePerson {
  username: string;
  displayname: string;
  email: string | undefined;
  groups: string[];
  disabled: boolean;
}

export interface UsersSnapshot {
  /** Changes whenever the file does. Forms send it back, so an edit made from a stale page is refused. */
  version: string;
  people: FilePerson[];
}

/** The file, or the result of an edit, is not something Authelia would accept. */
export class UsersFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsersFileError";
  }
}

/** What Authelia's YAML reader refuses the whole file for, and this app's would let through. */
const UNREADABLE = /[^\t\n\r\u0020-\u007e\u0085\u00a0-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/u;

export const BACKUPS_KEPT = 20;
/** Twice Authelia's 500 ms reload cooldown. */
export const QUIET_MS = 1000;

const YAML_OPTIONS = { uniqueKeys: true, strict: true, prettyErrors: false } as const;
/** No folding: a long display name stays on one line, as Authelia's own writer leaves it. */
const STRINGIFY_OPTIONS = { lineWidth: 0 } as const;

type Edit = (doc: Document.Parsed, people: Map<string, FilePerson>) => void;

export interface UsersFileOptions {
  now?: () => Date;
  /** How long after the file last changed an edit waits before it writes. */
  quietMs?: number;
  sleep?: (ms: number) => Promise<void>;
  /** Opens the file for an edit. Tests pass one whose handle fails on purpose. */
  open?: (path: string, flags: "r+") => Promise<FileHandle>;
}

export class UsersFile {
  readonly path: string;
  readonly backupDir: string;
  readonly #now: () => Date;
  readonly #open: (path: string, flags: "r+") => Promise<FileHandle>;
  readonly #quietMs: number;
  readonly #sleep: (ms: number) => Promise<void>;
  #lock: Promise<unknown> = Promise.resolve();

  constructor(path: string, backupDir: string, options: UsersFileOptions = {}) {
    this.path = path;
    this.backupDir = backupDir;
    this.#now = options.now ?? (() => new Date());
    this.#open = options.open ?? open;
    this.#quietMs = options.quietMs ?? QUIET_MS;
    this.#sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  async read(): Promise<UsersSnapshot> {
    const handle = await open(this.path, "r");
    try {
      const { text, version } = await readWithVersion(handle);
      return { version, people: [...peopleOf(parseUsers(text)).values()] };
    } finally {
      await handle.close();
    }
  }

  /**
   * Applies one edit and writes the file, refusing if it changed since
   * `expectedVersion` was read.
   *
   * The file is rewritten in place, truncated and written through the same
   * descriptor, never renamed over. This app's container bind-mounts
   * users.yml as a single file, which pins the inode: after a rename, this
   * app would go on reading and writing the old inode while Authelia, which
   * mounts the whole folder, read the new one. The cost is that a crash
   * mid-write could leave a short file, which is what the backup taken just
   * before is for.
   *
   * `beforeWrite` runs once nothing but the write itself is left to fail:
   * the edit is allowed and the file is still the expected version. If it
   * throws, the file is not touched. The version is checked once more after
   * it, as it can take a while.
   */
  change(expectedVersion: string, edit: Edit, beforeWrite?: () => void): Promise<UsersSnapshot> {
    return this.#replace(
      expectedVersion,
      async (text) => {
        const doc = parseUsers(text);
        edit(doc, peopleOf(doc));
        return doc.toString(STRINGIFY_OPTIONS);
      },
      beforeWrite,
    );
  }

  /** Whether the file can be opened for a change. */
  async writable(): Promise<boolean> {
    try {
      await (await open(this.path, "r+")).close();
      return true;
    } catch {
      return false;
    }
  }

  /** The backups there are, newest first. */
  async backups(): Promise<{ id: string; time: Date }[]> {
    const names = await readdir(this.backupDir).catch((error: NodeJS.ErrnoException): string[] => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    return names
      .flatMap((id) => {
        const time = backupTime(id);
        return time ? [{ id, time }] : [];
      })
      // Of two from the same millisecond, the one with the longer name came second.
      .sort((a, b) => b.time.getTime() - a.time.getTime() || b.id.length - a.id.length);
  }

  /**
   * Who is in a backup, and in whose entry the password or anything this app
   * doesn't know differs from the file as it is now. Undefined when there is
   * no such backup.
   */
  async compare(id: string): Promise<{ people: FilePerson[]; passwords: string[]; others: string[] } | undefined> {
    const text = await this.#backupText(id);
    if (text === undefined) return undefined;
    const now = await open(this.path, "r");
    let current: Document.Parsed;
    try {
      current = parseUsers((await readWithVersion(now)).text);
    } finally {
      await now.close();
    }
    const old = parseUsers(text);
    const [people, before] = [peopleOf(old), peopleOf(current)];
    const both = [...people.keys()].filter((username) => before.has(username));
    const rest = (doc: Document.Parsed, username: string) => JSON.stringify(entryOf(doc, username).items.filter((pair) => !KEY_ORDER.includes(keyName(pair.key))).map((pair) => [keyName(pair.key), pair.value]));
    return {
      people: [...people.values()],
      passwords: both.filter((username) => entryOf(old, username).get("password") !== entryOf(current, username).get("password")),
      others: both.filter((username) => rest(old, username) !== rest(current, username)),
    };
  }

  /** Puts a backup back, word for word, keeping a backup of what it replaces like any other change. */
  restore(expectedVersion: string, id: string): Promise<UsersSnapshot> {
    return this.#replace(expectedVersion, async () => {
      const text = await this.#backupText(id);
      if (text === undefined) throw new NotFoundError("That backup is gone.");
      return text;
    });
  }

  /** Reads one of the backups, and nothing else, whatever the ID holds. */
  async #backupText(id: string): Promise<string | undefined> {
    if (!backupTime(id)) return undefined;
    try {
      return await readFile(join(this.backupDir, id), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }

  /** Runs in turn, as `change` describes. `make` returns the new text, given the old. */
  #replace(expectedVersion: string, make: (text: string) => Promise<string>, beforeWrite?: () => void): Promise<UsersSnapshot> {
    const run = this.#lock.then(() => this.#write(expectedVersion, make, beforeWrite));
    this.#lock = run.catch(() => undefined);
    return run;
  }

  async #write(expectedVersion: string, make: (text: string) => Promise<string>, beforeWrite?: () => void): Promise<UsersSnapshot> {
    const handle = await this.#open(this.path, "r+");
    try {
      const { text, bytes, version, mtimeMs } = await readWithVersion(handle);
      if (version !== expectedVersion) throw new ConflictError();

      const next = await make(text);
      if (UNREADABLE.test(next)) throw new UsersFileError("it would hold a character YAML doesn't allow");
      // Parsed again from text, so what is checked is exactly what Authelia will read.
      const people = peopleOf(parseUsers(next));

      await this.#backup(text);
      await this.#waitForQuiet(mtimeMs);
      // Authelia can save the file during the backup or the wait, after a
      // password change in its portal, say. It shares no lock with this app,
      // so this check only narrows that window to the moment before the
      // truncate. It cannot close it.
      const refuseIfChanged = async () => {
        if ((await readWithVersion(handle)).version !== version) throw new ConflictError();
      };
      await refuseIfChanged();
      if (beforeWrite) {
        beforeWrite();
        await refuseIfChanged();
      }
      try {
        return { version: await overwrite(handle, Buffer.from(next, "utf8")), people: [...people.values()] };
      } catch (error) {
        // Another writer's text is in the file now, and it stays.
        if (error instanceof ConflictError) throw error;
        try {
          await undo(handle, bytes, Buffer.from(next, "utf8"));
        } catch (undoError) {
          if (undoError instanceof ConflictError) throw undoError;
          throw new Error(`users file: writing failed (${messageOf(error)}), and so did putting the old text back (${messageOf(undoError)}). Check the file, and if it is broken restore it from the newest backup in ${this.backupDir}.`, { cause: error });
        }
        throw new UsersFileError(`writing it failed, so the file is as it was before (${messageOf(error)})`);
      }
    } finally {
      await handle.close();
    }
  }

  /**
   * Authelia skips a change to the file that comes within 500 ms of its own
   * last reload or save (ErrWatcherCooldown in FileUserProvider.Reload, as of
   * 4.39.28). Its next save would then write its stale copy over this edit.
   * Waiting until a second has passed since the file last changed keeps
   * clear of that. It runs inside the lock, so edits in a row space out too.
   */
  async #waitForQuiet(mtimeMs: number): Promise<void> {
    const wait = Math.min(this.#quietMs, this.#quietMs - (this.#now().getTime() - mtimeMs));
    if (wait > 0) await this.#sleep(wait);
  }

  /** Keeps a copy of the file as it was before each edit, newest 20 only. */
  async #backup(text: string): Promise<void> {
    await mkdir(this.backupDir, { recursive: true, mode: 0o700 });
    const stamp = this.#now().toISOString().replace(/[:.]/g, "-");
    await writeFile(join(this.backupDir, `users-${stamp}.yml`), text, { mode: 0o600, flag: "wx" }).catch(async (error: NodeJS.ErrnoException) => {
      // Two edits within one millisecond: keep both.
      if (error.code !== "EEXIST") throw error;
      await writeFile(join(this.backupDir, `users-${stamp}-${process.hrtime.bigint()}.yml`), text, { mode: 0o600, flag: "wx" });
    });
    const backups = (await readdir(this.backupDir)).filter((name) => /^users-.*\.yml$/.test(name)).sort();
    for (const name of backups.slice(0, Math.max(0, backups.length - BACKUPS_KEPT))) {
      await unlink(join(this.backupDir, name));
    }
  }
}

/** When a backup was made, by its file's name. Undefined for the name of any other file. */
function backupTime(name: string): Date | undefined {
  const parts = /^users-(\d{4}-\d{2}-\d{2}T\d{2})-(\d{2})-(\d{2})-(\d{3}Z)(?:-\d+)?\.yml$/.exec(name);
  const time = parts && new Date(`${parts[1]}:${parts[2]}:${parts[3]}.${parts[4]}`);
  return time && !Number.isNaN(time.getTime()) ? time : undefined;
}

/**
 * Replaces the file's contents through the handle and reads them back.
 * Returns the new version. A write may take fewer bytes than it was given,
 * so it goes on until every byte is in.
 *
 * Throws ConflictError when every byte went in and the file reads back as
 * anything else, even empty. That is another writer's save, or the start of
 * one, so the caller must not put its own text over it.
 */
async function overwrite(handle: FileHandle, bytes: Buffer): Promise<string> {
  await handle.truncate(0);
  let offset = 0;
  while (offset < bytes.length) {
    const { bytesWritten } = await handle.write(bytes, offset, bytes.length - offset, offset);
    if (bytesWritten <= 0) throw new Error(`the write stopped after ${offset} of ${bytes.length} bytes`);
    offset += bytesWritten;
  }
  await handle.sync();
  const after = await readWithVersion(handle);
  if (!after.bytes.equals(bytes)) throw new ConflictError();
  return after.version;
}

/**
 * Puts the old text back after a write that broke off, because the file may
 * be short or empty now and Authelia reads whatever is there. It goes through
 * the same handle, for the same reason the edit did.
 *
 * One read decides, so a save by another writer can't slip in between two.
 * It can still land between that read and the truncate, which nothing here
 * can close. A file that can't be read is taken as this app's broken write,
 * since leaving that in place would lock everyone out.
 */
async function undo(handle: FileHandle, old: Buffer, attempted: Buffer): Promise<void> {
  const left = await readWithVersion(handle).then(({ bytes }) => bytes, () => undefined);
  // The truncate itself failed, so there is nothing to put back.
  if (left?.equals(old)) return;
  if (left && !attempted.subarray(0, left.length).equals(left)) throw new ConflictError();
  await overwrite(handle, old);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function readWithVersion(handle: FileHandle): Promise<{ text: string; bytes: Buffer; version: string; mtimeMs: number }> {
  const stat = await handle.stat({ bigint: true });
  const buffer = Buffer.alloc(Number(stat.size));
  let offset = 0;
  while (offset < buffer.length) {
    const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
    if (bytesRead === 0) break;
    offset += bytesRead;
  }
  // The modification time is what the edit check is about. The hash is
  // there too because a filesystem with coarse timestamps could show two
  // writes within one tick as the same time.
  const hash = createHash("sha256").update(buffer).digest("base64url").slice(0, 16);
  return { text: buffer.toString("utf8"), bytes: buffer, version: `${stat.mtimeNs}.${stat.size}.${hash}`, mtimeMs: Number(stat.mtimeNs / 1_000_000n) };
}

function parseUsers(text: string): Document.Parsed {
  const doc = parseDocument(text, YAML_OPTIONS);
  if (doc.errors.length > 0) throw new UsersFileError(`the users file is not valid YAML: ${doc.errors[0]?.message ?? "unknown error"}`);
  // A second, independent parse into plain values catches anything the
  // Document model would keep but Authelia's parser would reject.
  parse(text, YAML_OPTIONS);
  return doc;
}

/** The people in a parsed file, after checking every entry has the shape Authelia requires. */
function peopleOf(doc: Document.Parsed): Map<string, FilePerson> {
  const users = doc.get("users", true);
  if (!isMap(users)) throw new UsersFileError("the users file has no users map");
  const people = new Map<string, FilePerson>();
  for (const pair of users.items) {
    const username = isScalar(pair.key) ? pair.key.value : pair.key;
    if (typeof username !== "string" || username === "") throw new UsersFileError("a user has a name that is not text");
    const entry = pair.value;
    if (!isMap(entry)) throw new UsersFileError(`user ${username} is not a map`);
    const displayname = entry.get("displayname");
    const password = entry.get("password");
    const email = entry.get("email");
    const groups = entry.get("groups", true);
    const disabled = entry.get("disabled");
    if (typeof displayname !== "string" || displayname === "") throw new UsersFileError(`user ${username} has no display name`);
    if (typeof password !== "string" || password === "") throw new UsersFileError(`user ${username} has no password hash`);
    if (email !== undefined && email !== null && typeof email !== "string") throw new UsersFileError(`user ${username} has an email that is not text`);
    if (disabled !== undefined && disabled !== null && typeof disabled !== "boolean") throw new UsersFileError(`user ${username} has a disabled flag that is not true or false`);
    const groupNames: string[] = [];
    if (groups !== undefined && groups !== null) {
      if (!isSeq(groups)) throw new UsersFileError(`user ${username} has groups that are not a list`);
      for (const item of groups.items) {
        const value = isScalar(item) ? item.value : item;
        if (typeof value !== "string") throw new UsersFileError(`user ${username} has a group that is not text`);
        groupNames.push(value);
      }
    }
    people.set(username, {
      username,
      displayname,
      email: typeof email === "string" && email !== "" ? email : undefined,
      groups: groupNames,
      disabled: disabled === true,
    });
  }
  return people;
}

// ------------------------------------------------------------------ edits
// Each takes the parsed document and changes it in place. They throw
// UsersFileError for a request that does not fit the file, such as adding a
// name that is taken, and the caller turns that into a message.

function usersMap(doc: Document.Parsed): YAMLMap {
  const users = doc.get("users", true);
  if (!isMap(users)) throw new UsersFileError("the users file has no users map");
  return users;
}

function entryOf(doc: Document.Parsed, username: string): YAMLMap {
  const entry = usersMap(doc).get(username, true);
  if (!isMap(entry)) throw new UsersFileError(`there is no user ${username}`);
  return entry;
}

/** Single quotes, as the rest of the file uses, so `yes` or `0123` stay text. */
function quoted(value: string): Scalar<string> {
  const scalar = new Scalar(value);
  scalar.type = Scalar.QUOTE_SINGLE;
  return scalar;
}

/** The order Authelia's documentation writes an entry in. A new key goes into its place among these. */
const KEY_ORDER = ["disabled", "displayname", "password", "email", "groups"];

/** Sets a text value, changing the existing node where there is one so a comment beside it stays. */
function setText(entry: YAMLMap, key: string, value: string): void {
  const node = entry.get(key, true);
  if (isScalar(node)) {
    node.value = value;
    return;
  }
  entry.set(key, quoted(value));
  placeKey(entry, key);
}

/** A key as text. Keys read from the file are Scalar nodes, and keys set here are plain strings. */
function keyName(key: unknown): string {
  const value = isScalar(key) ? key.value : key;
  return typeof value === "string" ? value : "";
}

/** Moves a just-added key from the end of the entry to just after the last key that comes before it. */
function placeKey(entry: YAMLMap, key: string): void {
  const rank = KEY_ORDER.indexOf(key);
  const index = entry.items.findIndex((pair) => keyName(pair.key) === key);
  if (rank < 0 || index < 0) return;
  const [pair] = entry.items.splice(index, 1);
  let at = 0;
  entry.items.forEach((other, i) => {
    const otherRank = KEY_ORDER.indexOf(keyName(other.key));
    if (otherRank >= 0 && otherRank < rank) at = i + 1;
  });
  entry.items.splice(at, 0, pair!);
}

function setGroups(entry: YAMLMap, groups: string[]): void {
  if (groups.length === 0) {
    entry.delete("groups");
    return;
  }
  const existing = entry.get("groups", true);
  const seq = new YAMLSeq<Scalar<string>>();
  seq.items = groups.map(quoted);
  entry.set("groups", seq);
  if (!isSeq(existing)) placeKey(entry, "groups");
}

export interface NewFilePerson {
  username: string;
  displayname: string;
  email: string | undefined;
  groups: string[];
  passwordHash: string;
}

/**
 * Authelia doesn't start on a file where an email is also someone else's, or
 * their username, once it is set to search by email. This app can't see that
 * setting, so it never writes one. What is in the file already may stay.
 */
function refuseSharedEmail(people: ReadonlyMap<string, FilePerson>, username: string, email: string | undefined): void {
  if (email === undefined || email === people.get(username)?.email) return;
  for (const other of people.values()) {
    if (other.username !== username && [other.email, other.username].some((name) => name !== undefined && sameEmail(name, email))) throw new EmailTakenError();
  }
}

/**
 * Whether two emails are the same to Authelia, which compares them letter by
 * letter whatever their case, with Go's rules: ς is σ, and İ is i. Those are
 * the rules of a Unicode regular expression too, but for the İ.
 */
function sameEmail(a: string, b: string): boolean {
  const [one, other] = [a, b].map((email) => email.replaceAll("İ", "i"));
  return new RegExp(`^${RegExp.escape(one!)}$`, "iu").test(other!);
}

export function addPerson(person: NewFilePerson): Edit {
  return (doc, people) => {
    if (people.has(person.username)) throw new TakenError();
    refuseSharedEmail(people, person.username, person.email);
    const entry = new YAMLMap<string, unknown>();
    entry.set("displayname", quoted(person.displayname));
    entry.set("password", quoted(person.passwordHash));
    if (person.email) entry.set("email", quoted(person.email));
    setGroups(entry, person.groups);
    usersMap(doc).set(person.username, entry);
  };
}

export function updateDetails(username: string, details: Details): Edit {
  return (doc, people) => {
    const entry = entryOf(doc, username);
    refuseSharedEmail(people, username, details.email);
    setText(entry, "displayname", details.displayname);
    if (details.email) setText(entry, "email", details.email);
    else entry.delete("email");
    setGroups(entry, details.groups);
  };
}

export function updateGroups(changes: { username: string; groups: string[] }[]): Edit {
  return (doc) => {
    for (const { username, groups } of changes) setGroups(entryOf(doc, username), groups);
  };
}

export function setPasswordHash(username: string, passwordHash: string): Edit {
  return (doc) => setText(entryOf(doc, username), "password", passwordHash);
}

/** Authelia reads a missing `disabled` as false, so enabling removes the key rather than writing false. */
export function setDisabled(username: string, disabled: boolean): Edit {
  return (doc) => {
    const entry = entryOf(doc, username);
    if (disabled) {
      entry.set("disabled", true);
      placeKey(entry, "disabled");
    } else {
      entry.delete("disabled");
    }
  };
}

export function removePerson(username: string): Edit {
  return (doc) => {
    entryOf(doc, username);
    usersMap(doc).delete(username);
  };
}
