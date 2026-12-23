import { lasts, refuseDeletingAdmin, refuseDisablingAdmin, refuseLastFactor } from "../src/guard.ts";
import { type Details, type Directory, type Factor, type Features, type Link, type NewPerson, NotFoundError, type Outcome, type Overview, type Person, type PersonDetails, type Provider, TakenError } from "../src/provider.ts";
import { refuseStale, versionOf } from "../src/providers/api.ts";

/**
 * A provider that lives in memory and has passkeys alone, no passwords, and
 * says less than Authelia does. It stands in for one of that kind in the
 * tests and the development server.
 */

type Entry = Omit<Person, "version"> & { factors: Factor[] };

export class MemoryProvider implements Provider {
  readonly name = "Example ID";
  readonly features: Features = {
    credential: "link",
    temporaryExpires: false,
    asksForFactor: false,
    deleteWarning: "Apps will treat anyone added later with this username as someone new.",
  };
  readonly #admin: string;
  #entries: Entry[] = [];
  #next = 1;

  constructor(adminUser: string) {
    this.#admin = adminUser;
    this.#entries.push(this.#entry({ username: adminUser, displayname: adminUser.toUpperCase(), email: `${adminUser}@example.com`, groups: ["household", "app-sonarr"] }));
    this.#entries.push(this.#entry({ username: "robin", displayname: "Robin", email: undefined, groups: ["household"] }));
    this.enroll(adminUser, "MacBook");
    this.enroll(adminUser, "iPhone");
  }

  #entry(person: Pick<NewPerson, "username" | "displayname" | "email" | "groups">): Entry {
    return { id: `id-${this.#next++}`, disabled: false, factors: [], ...person };
  }

  #person({ factors: _, ...person }: Entry): Person {
    return { ...person, version: versionOf(person) };
  }

  /** The entry as it is now, refused if it changed since `version`. */
  #current({ id }: Person, version?: string): Entry {
    const entry = this.#entries.find((e) => e.id === id);
    if (!entry) throw new NotFoundError("That person is already gone.");
    if (version !== undefined) refuseStale(this.#person(entry), version);
    return entry;
  }

  enroll(username: string, name: string, kind: Factor["kind"] = "passkey"): void {
    this.#entries.find((e) => e.username === username)?.factors.push({ id: `factor-${this.#next++}`, kind, name, createdAt: new Date(), lastUsedAt: undefined });
  }

  async directory(): Promise<Directory> {
    return { people: this.#entries.map((entry) => this.#person(entry)), groups: [...new Set(this.#entries.flatMap((entry) => entry.groups))], version: "" };
  }

  async overview(): Promise<Overview> {
    const summaries = new Map(this.#entries.map(({ username, factors }) => [username, { passkeys: factors.filter((f) => f.kind === "passkey").length, totp: undefined, others: undefined, lastSignIn: undefined, failuresToday: 0 }]));
    return { summaries, knowsSignIns: false, bans: [], writable: true };
  }

  async details(person: Person): Promise<PersonDetails> {
    return { writable: true, factors: [...this.#current(person).factors], signIns: undefined };
  }

  async add(person: NewPerson): Promise<Outcome> {
    if (this.#entries.some((entry) => entry.username === person.username)) throw new TakenError();
    const { username, displayname, email, groups } = person;
    this.#entries.push(this.#entry({ username, displayname, email, groups }));
    return {};
  }

  async update(person: Person, details: Details, version: string): Promise<void> {
    Object.assign(this.#current(person, version), details);
  }

  async setPassword(): Promise<void> {
    throw new Error("there are no passwords");
  }

  async signInLink(person: Person): Promise<Link> {
    return { url: `https://id.example.com/lc/${this.#current(person).id}-${this.#next++}`, expires: new Date(Date.now() + 15 * 60_000) };
  }

  async setDisabled(person: Person, disabled: boolean, version: string): Promise<void> {
    if (disabled) refuseDisablingAdmin(person.username, this.#admin);
    this.#current(person, version).disabled = disabled;
  }

  async remove(person: Person, version: string): Promise<Outcome> {
    refuseDeletingAdmin(person.username, this.#admin);
    const entry = this.#current(person, version);
    this.#entries = this.#entries.filter((e) => e !== entry);
    return {};
  }

  async removeFactor(person: Person, id: string): Promise<Factor> {
    const entry = this.#current(person);
    const factor = entry.factors.find((f) => f.id === id);
    if (!factor) throw new NotFoundError("That second factor is already gone.");
    refuseLastFactor(person.username, this.#admin, entry.factors.filter((f) => f !== factor && lasts(f)).length);
    entry.factors = entry.factors.filter((f) => f !== factor);
    return factor;
  }

  async removePasskeys(person: Person): Promise<number> {
    const entry = this.#current(person);
    const kept = entry.factors.filter((f) => f.kind !== "passkey");
    const count = entry.factors.length - kept.length;
    if (count === 0) throw new NotFoundError("There are no passkeys to remove.");
    refuseLastFactor(person.username, this.#admin, kept.filter(lasts).length);
    entry.factors = kept;
    return count;
  }

  async liftBan(): Promise<string> {
    throw new NotFoundError("There is no such ban.");
  }
}
