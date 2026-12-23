import type { Backups, Ban, Check, Code, Details, Directory, Factor, Features, NewPerson, Outcome, Overview, Person, PersonDetails, Provider, SignIn, SignInPage, Summary } from "../../provider.ts";
import { NEWEST_SIGN_INS, NotFoundError, ProviderError, SIGN_INS_PER_PAGE } from "../../provider.ts";
import { AutheliaDb, SCHEMA_VERSION, SchemaError } from "./db.ts";
import { hashPassword } from "./hash.ts";
import { readNotification } from "./notification.ts";
import { addPerson, removePerson, setDisabled, setPasswordHash, updateDetails, updateGroups, type UsersFile, UsersFileError } from "./users-file.ts";

/**
 * Authelia with its file user backend and SQLite storage. Authelia has no
 * API to manage people, so this works on the files it keeps: people in
 * users.yml, second factors, sign-ins and bans in its database, and one-time
 * codes in the text file of its filesystem notifier.
 */

export interface AutheliaSettings {
  users: UsersFile;
  db: AutheliaDb;
  notificationFile: string;
  log: (message: string) => void;
}

/** Authelia's words for how someone signed in, in this app's. */
const METHODS: Record<string, string> = { "1FA": "Password", WebAuthn: "Passkey", TOTP: "Authenticator code", Duo: "Duo" };

/** Authelia's reasons for a ban, in this app's words. Any other, such as one typed with the ban, shows as written. */
const BAN_REASONS: Record<string, string> = { "Exceeded Maximum Retries": "Too many failed sign\u2011ins" };

const TOTP_ID = "totp";

export class Authelia implements Provider {
  readonly name = "Authelia";
  readonly features: Features = {
    credential: "password",
    temporaryExpires: false,
    asksForFactor: true,
    deleteWarning: "Apps that know people by their Authelia ID will treat anyone added later with this username as someone new. To keep their app accounts, disable this person instead.",
  };
  readonly backups: Backups = {
    leaves: "Passkeys, authenticator apps and bans stay as they are.",
    missing: "Whoever comes back has no second factor any more, and apps that know people by their Authelia ID will treat them as someone new.",
    list: () => this.#users.backups(),
    read: async (id) => {
      const contents = await inWords(() => this.#users.compare(id), (error) => `That backup can’t be used: ${error.message}.`);
      return contents && { ...contents, people: contents.people.map((person) => ({ id: person.username, ...person })) };
    },
    restore: async (id, version) => {
      await inWords(() => this.#users.restore(version, id), (error) => `That backup can’t be used, so nothing changed: ${error.message}.`);
    },
  };
  readonly #users: UsersFile;
  readonly #db: AutheliaDb;
  readonly #notificationFile: string;
  readonly #log: (message: string) => void;

  constructor(settings: AutheliaSettings) {
    this.#users = settings.users;
    this.#db = settings.db;
    this.#notificationFile = settings.notificationFile;
    this.#log = settings.log;
  }

  async directory(): Promise<Directory> {
    const { version, people } = await inWords(() => this.#users.read(), (error) => `The accounts file has a problem: ${error.message}. Copies from before each change made here are in data/backups.`);
    return {
      version,
      people: people.map((person) => ({ id: person.username, ...person, version })),
      groups: [...new Set(people.flatMap((person) => person.groups))],
    };
  }

  async overview(directory: Directory): Promise<Overview> {
    const { problem, writable } = this.#database();
    const factors = this.#tryRead(() => this.#db.factors(), new Map());
    const activity = this.#tryRead(() => this.#db.activity(), undefined);
    const bans = this.#tryRead(() => this.#bans(), []);
    const summaries = new Map<string, Summary>();
    for (const { username } of directory.people) {
      const factor = factors.get(username);
      const seen = activity?.get(username);
      summaries.set(username, { passkeys: factor?.passkeys ?? 0, totp: factor?.totp ?? false, others: false, lastSignIn: seen?.lastSignIn, failuresToday: seen?.failuresToday ?? 0 });
    }
    return {
      problem,
      writable,
      summaries,
      knowsSignIns: activity !== undefined,
      bans,
      code: await this.#code().catch((error: Error) => {
        this.#log(`notification file: ${error.message}`);
        return undefined;
      }),
    };
  }

  async news(): Promise<Pick<Overview, "bans" | "code">> {
    return { bans: this.#bans(), code: await this.#code() };
  }

  async checks(): Promise<Check[]> {
    const { problem } = this.#database();
    return [
      (await this.#users.writable()) ? { state: "good", title: "The accounts file can be changed" } : { state: "fix", title: "The accounts file can’t be changed", help: "Let this container’s user write to users.yml, and mount it without :ro." },
      problem === undefined ? { state: "good", title: "Authelia’s database can be read and changed" } : { state: "fix", title: "Authelia’s database can’t be fully used", help: problem },
      await this.#codeCheck(),
    ];
  }

  async #codeCheck(): Promise<Check> {
    try {
      if ((await this.#code()) !== undefined) return { state: "good", title: "One\u2011time codes show here" };
      return { state: "note", title: "One\u2011time codes don’t show here", help: "They do when Authelia writes its messages to a file, in place of sending email, and that file is mounted." };
    } catch (error) {
      this.#log(`notification file: ${(error as Error).message}`);
      return { state: "fix", title: "One\u2011time codes can’t be read", help: "Let this container’s user read the file Authelia writes its messages to." };
    }
  }

  async details({ username }: Person): Promise<PersonDetails> {
    return {
      ...this.#database(),
      factors: this.#tryRead(() => this.#factors(username), []),
      signIns: this.#tryRead(() => this.#signIns(username, NEWEST_SIGN_INS, 0), { signIns: [], more: false }),
    };
  }

  async signIns({ username }: Person, page: number): Promise<SignInPage | undefined> {
    return this.#tryRead(() => this.#signIns(username, SIGN_INS_PER_PAGE, (page - 1) * SIGN_INS_PER_PAGE), undefined);
  }

  /**
   * Authelia may still hold records under this username from someone before,
   * such as after a delete made by hand in users.yml. They go first, so the
   * new person starts fresh, and nobody is added while the database can't be
   * changed. They go only once the add is certain that nobody holds the
   * username, or it would wipe that person's records.
   */
  async add(person: NewPerson, version: string): Promise<Outcome> {
    if (person.password === undefined) throw new Error("Authelia needs a password");
    const passwordHash = await hashPassword(person.password);
    const noDatabase = "Authelia’s database can’t be changed right now, so nobody was added.";
    if (!this.#database().writable) throw new ProviderError(noDatabase);
    let cleared = new Map<string, number>();
    let failed: Error | undefined;
    try {
      const { username, displayname, email, groups } = person;
      await this.#change(version, addPerson({ username, displayname, email, groups, passwordHash }), () => {
        try {
          cleared = this.#db.forgetPerson(username);
        } catch (error) {
          failed = error as Error;
          throw error;
        }
      });
    } catch (error) {
      if (failed) throw new ProviderError(noDatabase, `add ${person.username}: ${failed.message}`);
      if (cleared.size > 0) this.#log(`add ${person.username}: not added, after clearing ${rowsDetail(cleared)}`);
      throw error;
    }
    if (cleared.size === 0) return {};
    return { note: "cleared what Authelia still kept under this username from before", detail: `cleared ${rowsDetail(cleared)}` };
  }

  async update({ username }: Person, details: Details, version: string): Promise<void> {
    await this.#change(version, updateDetails(username, details));
  }

  /** One change to the file, however many people it is for, so it leaves one backup behind and not one for each. */
  async updateGroups(changes: { person: Person; groups: string[] }[], version: string): Promise<void> {
    await this.#change(version, updateGroups(changes.map(({ person, groups }) => ({ username: person.username, groups }))));
  }

  async setPassword({ username }: Person, password: string, _temporary: boolean, version: string): Promise<void> {
    const passwordHash = await hashPassword(password);
    await this.#change(version, setPasswordHash(username, passwordHash));
  }

  async setDisabled({ username }: Person, disabled: boolean, version: string): Promise<void> {
    await this.#change(version, setDisabled(username, disabled));
  }

  /** Authelia's records of them go too, so the database must be writable before the account is removed, or they would be left behind. */
  async remove({ username }: Person, version: string): Promise<Outcome> {
    if (!this.#database().writable) throw new ProviderError("Authelia’s database can’t be changed right now, so nothing was deleted.");
    await this.#change(version, removePerson(username));
    try {
      return { detail: rowsDetail(this.#db.forgetPerson(username)) };
    } catch (error) {
      this.#log(`delete ${username}: Authelia's records left behind: ${(error as Error).message}`);
      return { note: "but Authelia’s records of them could not be removed. Adding this username again clears them", detail: "Authelia's records left behind" };
    }
  }

  async removeFactor({ username }: Person, id: string, keepOne: boolean): Promise<Factor> {
    const factor = this.#factors(username).find((f) => f.id === id);
    if (!factor) throw new NotFoundError("That second factor is already gone.");
    this.#write(() => {
      if (factor.kind === "totp") this.#db.deleteTotp(username, keepOne);
      else this.#db.deletePasskey(username, Number(id), keepOne);
    });
    return factor;
  }

  async removePasskeys({ username }: Person, keepOne: boolean): Promise<number> {
    return this.#write(() => this.#db.deleteAllPasskeys(username, keepOne));
  }

  async liftBan(kind: Ban["kind"], id: string): Promise<string> {
    const row = /^[1-9][0-9]{0,14}$/.test(id) ? Number(id) : undefined;
    if (row === undefined) throw new NotFoundError("There is no such ban.");
    return this.#write(() => this.#db.liftBan(kind, row));
  }

  // ------------------------------------------------------------- helpers

  #signIns(username: string, limit: number, skip: number): SignInPage {
    // One more than is shown, to know whether there are older ones.
    const rows = this.#db.signIns(username, limit + 1, skip);
    return {
      signIns: rows.slice(0, limit).map(({ time, successful, banned, authType, remoteIp }): SignIn => ({ time, successful, banned, method: METHODS[authType] ?? authType, ip: remoteIp })),
      more: rows.length > limit,
    };
  }

  #factors(username: string): Factor[] {
    const factors = this.#db.passkeys(username).map(({ id, description, createdAt, lastUsedAt }): Factor => ({ id: String(id), kind: "passkey", name: description || "Passkey", createdAt, lastUsedAt }));
    const totp = this.#db.totp(username);
    if (totp) factors.push({ id: TOTP_ID, kind: "totp", name: "Authenticator app", ...totp });
    return factors;
  }

  #bans(): Ban[] {
    return this.#db.bans().map(({ id, kind, target, time, expires, reason }) => ({ id: String(id), kind, target, time, expires, reason: BAN_REASONS[reason] ?? reason }));
  }

  async #code(): Promise<Code | null | undefined> {
    const found = await readNotification(this.#notificationFile);
    return found && { code: found.code, subject: found.subject, recipient: found.recipientName || found.recipientAddress, date: found.date, dateText: found.dateText, ip: found.sourceIp };
  }

  /** Why the database parts of a page are missing or read-only, if they are. */
  #database(): { problem: string | undefined; writable: boolean } {
    let version: number | undefined;
    try {
      version = this.#db.schemaVersion();
    } catch (error) {
      this.#log(`authelia database: ${(error as Error).message}`);
      return { problem: "Can’t read Authelia’s database, so passkeys, sign\u2011ins and bans are missing.", writable: false };
    }
    if (version !== SCHEMA_VERSION) {
      return { problem: `Authelia’s database is at schema ${version ?? "unknown"}, and this page knows ${SCHEMA_VERSION}. Passkeys and bans are read\u2011only until it’s updated.`, writable: false };
    }
    return { problem: undefined, writable: true };
  }

  /** Database reads for a page. A failure leaves that part empty rather than failing the page. */
  #tryRead<T, F>(read: () => T, fallback: F): T | F {
    try {
      return read();
    } catch (error) {
      this.#log(`authelia database: ${(error as Error).message}`);
      return fallback;
    }
  }

  #write<T>(work: () => T): T {
    try {
      return work();
    } catch (error) {
      if (error instanceof SchemaError) throw new ProviderError(`Authelia’s database is at schema ${error.version ?? "unknown"}, and this page knows ${SCHEMA_VERSION}. Nothing changed.`);
      throw error;
    }
  }

  #change(...args: Parameters<UsersFile["change"]>): Promise<unknown> {
    return inWords(() => this.#users.change(...args), (error) => `The accounts file has a problem, so nothing changed: ${error.message}.`);
  }
}

/** Runs work on users.yml, and says what is wrong with the file in words for the page. */
async function inWords<T>(work: () => Promise<T>, words: (error: UsersFileError) => string): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof UsersFileError) throw new ProviderError(words(error), `users file: ${error.message}`);
    throw error;
  }
}

/** The rows taken out of Authelia's database, by table, for the audit log. */
function rowsDetail(removed: Map<string, number>): string {
  return removed.size === 0 ? "no rows in Authelia’s database" : [...removed].map(([table, rows]) => `${table} ${rows}`).join(", ");
}
