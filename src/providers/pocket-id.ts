import type { ProviderSettings } from "../config.ts";
import { refuseLastFactor } from "../guard.ts";
import type { Ban, Details, Directory, Factor, Features, Link, NewPerson, Outcome, Overview, Person, PersonDetails, Provider, SignIn, SignInPage, Summary } from "../provider.ts";
import { ConflictError, NEWEST_SIGN_INS, NotFoundError, ProviderError, SIGN_INS_PER_PAGE, TakenError } from "../provider.ts";
import { Api, ApiError, type Query, RefusedError, refuseStale, segment, versionOf } from "./api.ts";

/**
 * Pocket ID over its admin API, with an API key. Pocket ID has no
 * passwords: people sign in with passkeys, and a one-time link gets someone
 * in to add their first.
 */

export type PocketIdSettings = Omit<Extract<ProviderSettings, { kind: "pocket-id" | "authentik" }>, "kind"> & { log: (message: string) => void };

interface Group {
  id: string;
  name: string;
  ldapId: string | null;
}

interface User {
  id: string;
  username: string;
  email: string | null;
  firstName: string;
  lastName: string | null;
  displayName: string;
  isAdmin: boolean;
  disabled: boolean;
  ldapId: string | null;
  userGroups: Group[] | null;
}

interface Passkey {
  id: string;
  name: string;
  createdAt: string;
}

interface AuditLog {
  createdAt: string;
  event: string;
  ipAddress: string;
  userID: string;
}

interface Page<T> {
  data: T[] | null;
  pagination: { totalPages: number; totalItems: number };
}

/** What Pocket ID answers when it refuses something. */
interface Problem {
  code?: string;
  details?: { property?: string };
  errors?: { field: string; code: string }[];
}

/** The most Pocket ID gives at once, whatever is asked for. */
const PAGE_SIZE = 100;

/** Pocket ID's own default. A code that lives 15 minutes or less has 6 characters instead of 12, which is easier to guess. */
const LINK_SECONDS = 60 * 60;

/** Pocket ID counts passkeys one person at a time and limits how fast it is asked, so a longer list goes without. */
const COUNT_AT_MOST = 50;
const AT_ONCE = 5;

const SIGN_IN_METHODS: Record<string, string> = { SIGN_IN: "Passkey", TOKEN_SIGN_IN: "Sign\u2011in link or code", REMOTE_SIGN_IN: "Another device" };
const SIGN_IN_EVENTS = Object.fromEntries(Object.keys(SIGN_IN_METHODS).map((event, i) => [`filters[event][${i}]`, event]));

export class PocketId implements Provider {
  readonly name = "Pocket ID";
  readonly features: Features = {
    credential: "link",
    temporaryExpires: false,
    asksForFactor: false,
    deleteWarning: "Apps will treat anyone added later with this username as someone new. To keep their app accounts, disable this person instead.",
  };
  readonly #api: Api;
  readonly #log: (message: string) => void;

  constructor({ url, token, log }: PocketIdSettings) {
    this.#log = log;
    this.#api = new Api({ name: this.name, url, authorize: () => ({ "X-API-Key": token }) });
  }

  async directory(): Promise<Directory> {
    const [users, groups] = await Promise.all([this.#users(), this.#groups()]);
    // Pocket ID itself refuses a username that is taken, so adding needs no version.
    return { people: users.map(toPerson), groups: groups.map((group) => group.name), version: "" };
  }

  async overview({ people }: Directory): Promise<Overview> {
    const passkeys = people.length > COUNT_AT_MOST ? new Map<string, number>() : await this.#tryRead(() => this.#countPasskeys(people));
    const signIns = await this.#tryRead(() => this.#lastSignIns(people));
    const missing = [!passkeys && "passkeys", !signIns && "sign\u2011ins"].filter(Boolean).join(" and ");
    return {
      problem: missing ? `Can’t read ${missing} from Pocket ID right now.` : undefined,
      writable: true,
      summaries: new Map(people.map(({ id, username }): [string, Summary] => [username, { passkeys: passkeys?.get(id), totp: undefined, others: undefined, lastSignIn: signIns?.get(id), failuresToday: 0 }])),
      // Pocket ID forgets sign-ins after a while, 90 days unless changed, so nobody can be said to have never signed in.
      knowsSignIns: false,
      bans: [],
    };
  }

  async details(person: Person): Promise<PersonDetails> {
    const [factors, signIns] = await Promise.all([this.#passkeys(person.id), this.#tryRead(async () => pageOf(await this.#signIns(NEWEST_SIGN_INS, person.id)))]);
    return {
      problem: signIns ? undefined : "Can’t read sign\u2011ins from Pocket ID right now.",
      writable: true,
      factors,
      signIns,
    };
  }

  signIns(person: Person, page: number): Promise<SignInPage | undefined> {
    return this.#tryRead(async () => pageOf(await this.#signIns(SIGN_INS_PER_PAGE, person.id, page)));
  }

  async add({ username, displayname, email, groups }: NewPerson): Promise<Outcome> {
    // Checked first, as Pocket ID names only the email when both are taken.
    if ((await this.#users()).some((user) => user.username === username)) throw new TakenError();
    const userGroupIds = await this.#groupIds(groups, []);
    const user = await this.#change<User>("POST", "/api/admin/users", { username, ...names(displayname), email: email ?? null, userGroupIds });
    // Pocket ID puts someone added without groups in its default groups for sign-up, which nobody picked here.
    if ((user.userGroups ?? []).length > userGroupIds.length) {
      await orElse("They were added, but Pocket ID also put them in its default groups, and that couldn’t be undone. Check their groups.", () => this.#setGroups(user, userGroupIds));
    }
    return {};
  }

  /** Sends only what was edited. Pocket ID keeps the rest, such as the language, custom claims and whether they are an admin there. */
  async update(person: Person, { displayname, email, groups }: Details, version: string): Promise<void> {
    const user = await this.#current(person, version);
    const shown = toPerson(user);
    const edited = {
      ...(displayname === shown.displayname ? {} : names(displayname)),
      // Pocket ID would keep the old address's verified mark on the new one, and apps can match accounts by verified email.
      ...(email === shown.email ? {} : { email: email ?? null, emailVerified: false }),
    };
    const regrouped = groups.length !== shown.groups.length || groups.some((group) => !shown.groups.includes(group));
    const anyEdited = Object.keys(edited).length > 0;
    if (anyEdited) await this.#refuseLdap(user);
    const ids = regrouped ? await this.#groupIds(groups, user.userGroups ?? []) : [];
    if (anyEdited) await this.#changeUser(user, "PATCH", "", edited);
    if (regrouped) {
      const set = () => this.#setGroups(user, ids);
      await (anyEdited ? orElse("Their name and email were saved, but their groups and apps are still as they were. Try those again.", set) : set());
    }
  }

  async setPassword(): Promise<void> {
    throw new Error("Pocket ID has no passwords");
  }

  async signInLink(person: Person): Promise<Link> {
    const user = await this.#existing(person);
    if (user.disabled) throw new ProviderError("They’re disabled, so a link wouldn’t let them in. Enable them first.");
    // The link is for a browser, and this app may reach Pocket ID at an address only it can use.
    const { issuer } = await this.#get<{ issuer: string }>("/.well-known/openid-configuration");
    const expires = new Date(Date.now() + LINK_SECONDS * 1000);
    const { token } = await this.#changeUser<{ token: string }>(user, "POST", "/one-time-access-token", { ttl: LINK_SECONDS });
    return { url: `${issuer}/lc/${segment(token)}`, expires };
  }

  /** Disabling also ends every session they have at Pocket ID. */
  async setDisabled(person: Person, disabled: boolean, version: string): Promise<void> {
    const user = await this.#current(person, version);
    await this.#refuseLdap(user);
    await this.#changeUser(user, "PATCH", "", { disabled });
  }

  async remove(person: Person, version: string): Promise<Outcome> {
    const user = await this.#current(person, version);
    // Someone gone from LDAP stays here disabled, and can be deleted.
    if (!user.disabled) await this.#refuseLdap(user);
    await this.#changeUser(user, "DELETE", "");
    return {};
  }

  async removeFactor(person: Person, id: string, keepOne: boolean): Promise<Factor> {
    const user = await this.#existing(person);
    const passkeys = await this.#passkeys(user.id);
    const passkey = passkeys.find((factor) => factor.id === id);
    if (!passkey) throw new NotFoundError("That passkey is already gone.");
    refuseLastFactor(keepOne, passkeys.length - 1);
    await this.#deletePasskey(user, passkey);
    return passkey;
  }

  async removePasskeys(person: Person, keepOne: boolean): Promise<number> {
    const user = await this.#existing(person);
    const passkeys = await this.#passkeys(user.id);
    if (passkeys.length === 0) throw new NotFoundError("There are no passkeys to remove.");
    refuseLastFactor(keepOne, 0);
    for (const [done, passkey] of passkeys.entries()) {
      const remove = () => this.#deletePasskey(user, passkey);
      await (done > 0 ? orElse(`Only ${done} of ${passkeys.length} passkeys were removed. Try again for the rest.`, remove) : remove());
    }
    return passkeys.length;
  }

  async liftBan(_kind: Ban["kind"], _id: string): Promise<string> {
    throw new NotFoundError("Pocket ID has no bans.");
  }

  // ------------------------------------------------------------- reading

  #get<T>(path: string, query?: Query): Promise<T> {
    return this.#api.get<T>(path, query);
  }

  #users(): Promise<User[]> {
    return this.#all<User>("/api/admin/users", "username");
  }

  #groups(): Promise<Group[]> {
    return this.#all<Group>("/api/admin/user-groups", "name");
  }

  /** Every page of a list, in an order that stays the same from one page to the next. */
  async #all<T extends { id: string }>(path: string, order: string): Promise<T[]> {
    const items = new Map<string, T>();
    let total = 0;
    for (let page = 1, pages = 1; page <= pages; page++) {
      const { data, pagination } = await this.#get<Page<T>>(path, { "pagination[page]": page, "pagination[limit]": PAGE_SIZE, "sort[column]": order, "sort[direction]": "asc" });
      for (const item of data ?? []) items.set(item.id, item);
      pages = pagination.totalPages;
      total = pagination.totalItems;
    }
    // Something added or removed between two pages moves the rest along, and one could be missed.
    if (items.size !== total) throw new ProviderError("Pocket ID’s list changed while it was being read. Try again.");
    return [...items.values()];
  }

  /** The person as they are now. Gone counts as stale. */
  async #current(person: Person, version: string): Promise<User> {
    const user = await this.#find(person);
    refuseStale(user && toPerson(user), version);
    return user!;
  }

  async #existing(person: Person): Promise<User> {
    const user = await this.#find(person);
    if (!user) throw new NotFoundError("That person is already gone.");
    return user;
  }

  async #find(person: Person): Promise<User | undefined> {
    try {
      return await this.#get<User>(`/api/admin/users/${segment(person.id)}`);
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) return undefined;
      throw error;
    }
  }

  async #passkeys(userId: string): Promise<Factor[]> {
    const passkeys = await this.#get<Passkey[] | null>(`/api/admin/users/${segment(userId)}/webauthn-credentials`);
    return (passkeys ?? []).map(({ id, name, createdAt }) => ({ id, kind: "passkey", name: name || "Passkey", createdAt: toDate(createdAt), lastUsedAt: undefined }));
  }

  async #countPasskeys(people: Person[]): Promise<Map<string, number>> {
    return new Map(await eachOf(people, async ({ id }): Promise<[string, number]> => [id, (await this.#passkeys(id)).length]));
  }

  /** The newest sign-ins cover most people with one request. Only those not among them are asked about one by one. */
  async #lastSignIns(people: Person[]): Promise<Map<string, Date | undefined>> {
    const { entries, all } = await this.#signIns(PAGE_SIZE);
    const last = new Map<string, Date | undefined>();
    for (const { userID, createdAt } of entries) if (!last.has(userID)) last.set(userID, toDate(createdAt));
    const unseen = all || people.length > COUNT_AT_MOST ? [] : people.filter(({ id }) => !last.has(id));
    await eachOf(unseen, async ({ id }) => last.set(id, toDate((await this.#signIns(1, id)).entries[0]?.createdAt)));
    return last;
  }

  /** A page of sign-ins, newest first, and whether it is the last. */
  async #signIns(limit: number, userId?: string, page = 1): Promise<{ entries: AuditLog[]; all: boolean }> {
    const { data, pagination } = await this.#get<Page<AuditLog>>("/api/admin/audit-logs", {
      ...SIGN_IN_EVENTS,
      "filters[userID]": userId,
      "pagination[page]": page,
      "pagination[limit]": limit,
      "sort[column]": "createdAt",
      "sort[direction]": "desc",
    });
    // Asked for a page past the last one, Pocket ID gives the last one again.
    if (page > Math.max(1, pagination.totalPages)) return { entries: [], all: true };
    return { entries: data ?? [], all: page >= pagination.totalPages };
  }

  /** For parts a page can do without. */
  async #tryRead<T>(read: () => Promise<T>): Promise<T | undefined> {
    try {
      return await read();
    } catch (error) {
      if (!(error instanceof ProviderError || error instanceof ApiError)) throw error;
      this.#log(logOf(error));
      return undefined;
    }
  }

  // ------------------------------------------------------------- writing

  async #change<T = void>(method: "POST" | "PUT" | "PATCH" | "DELETE", path: string, body?: unknown): Promise<T> {
    try {
      return await this.#api.request<T>(method, path, body);
    } catch (error) {
      throw inWords(error);
    }
  }

  /** A change to one person. Pocket ID lets an API key change its admins only when the key has admin access, which is more than this app needs otherwise. */
  async #changeUser<T = void>(user: User, method: "POST" | "PUT" | "PATCH" | "DELETE", path: string, body?: unknown): Promise<T> {
    try {
      return await this.#change<T>(method, `/api/admin/users/${segment(user.id)}${path}`, body);
    } catch (error) {
      if (!user.isAdmin || !(error instanceof RefusedError && error.status === 403)) throw error;
      throw new ProviderError(`${error.message} They’re an admin in Pocket ID, and only an API key with admin access can change those.`, error.log);
    }
  }

  #setGroups(user: User, userGroupIds: string[]): Promise<void> {
    return this.#change("PUT", `/api/admin/users/${segment(user.id)}/user-groups`, { userGroupIds });
  }

  #deletePasskey(user: User, passkey: Factor): Promise<void> {
    return this.#changeUser(user, "DELETE", `/webauthn-credentials/${segment(passkey.id)}`);
  }

  /** The IDs of the groups someone is to be in, made where there is none of that name yet. */
  async #groupIds(wanted: string[], before: Group[]): Promise<string[]> {
    const groups = new Map((await this.#groups()).map((group) => [group.name, group]));
    const joined = wanted.filter((name) => !before.some((group) => group.name === name)).map((name) => groups.get(name));
    const left = before.filter((group) => !wanted.includes(group.name));
    // Pocket ID would take the change and undo it the next time it reads LDAP.
    const managed = [...joined, ...left].find((group) => group?.ldapId);
    if (managed && (await this.#usesLdap())) throw new ProviderError(`The group “${managed.name}” comes from LDAP, so change who is in it there.`);
    const ids: string[] = [];
    for (const name of wanted) ids.push((groups.get(name) ?? (await this.#change<Group>("POST", "/api/admin/user-groups", { name, friendlyName: name }))).id);
    return ids;
  }

  /** Pocket ID ignores a change to someone from LDAP without saying so, so it is refused here. */
  async #refuseLdap(user: User): Promise<void> {
    if (user.ldapId && (await this.#usesLdap())) throw new ProviderError("Their account comes from LDAP, so change it there. Nothing changed here.");
  }

  /** Accounts and groups that came from LDAP can be changed like any other once it is turned off. */
  async #usesLdap(): Promise<boolean> {
    const settings = await this.#get<{ key: string; value: string }[]>("/api/application-configuration");
    return settings.some(({ key, value }) => key === "ldapEnabled" && value === "true");
  }
}

function toPerson(user: User): Person {
  const shown = {
    id: user.id,
    username: user.username,
    // A display name is optional in Pocket ID.
    displayname: user.displayName || `${user.firstName} ${user.lastName ?? ""}`.trim() || user.username,
    email: user.email || undefined,
    groups: (user.userGroups ?? []).map((group) => group.name).sort(),
    disabled: user.disabled,
  };
  return { ...shown, version: versionOf(shown) };
}

/**
 * Pocket ID keeps a first and a last name beside the display name, and gives
 * apps those two as someone's name. So all three follow the one name this
 * app has: the first word, and the rest.
 */
function names(displayName: string): { displayName: string; firstName: string; lastName: string } {
  const [first = "", ...rest] = displayName.split(" ");
  // Pocket ID takes 50 characters for each.
  const fit = (name: string) => [...name].slice(0, 50).join("").trim();
  return { displayName, firstName: fit(first), lastName: fit(rest.join(" ")) };
}

function toDate(text: string | undefined): Date | undefined {
  const date = new Date(text ?? "");
  return Number.isNaN(date.getTime()) ? undefined : date;
}

function pageOf({ entries, all }: { entries: AuditLog[]; all: boolean }): SignInPage {
  return {
    signIns: entries.map(({ createdAt, event, ipAddress }): SignIn => ({ time: toDate(createdAt), successful: true, banned: false, method: SIGN_IN_METHODS[event] ?? event, ip: ipAddress })),
    more: !all,
  };
}

/** Runs work on every item, a few at a time, so a page doesn't flood Pocket ID. */
async function eachOf<T, R>(items: T[], work: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  for (let i = 0; i < items.length; i += AT_ONCE) results.push(...(await Promise.all(items.slice(i, i + AT_ONCE).map(work))));
  return results;
}

/** Runs the later part of a change, and says how things were left if it fails. */
async function orElse(message: string, work: () => Promise<void>): Promise<void> {
  try {
    await work();
  } catch (error) {
    throw new ProviderError(message, logOf(error as Error));
  }
}

function logOf(error: Error): string {
  return (error instanceof ProviderError && error.log) || `Pocket ID: ${error.message}`;
}

/** A refusal the admin can act on, as an error for the page. Any other is a bug and stays as it is. */
function inWords(error: unknown): unknown {
  if (!(error instanceof ApiError)) return error;
  const { code, details, errors } = (error.body ?? {}) as Problem;
  const log = `${logOf(error)} ${code ?? ""}`;
  // Whatever it was for went away since it was read.
  if (error.status === 404) return new ConflictError();
  if (code === "already_in_use") {
    if (details?.property === "username") return new TakenError();
    if (details?.property === "email") return new ProviderError("Someone else already has that email address.", log);
    // Someone made a group of that name since the groups were read.
    return new ConflictError();
  }
  if (code === "validation_failed") {
    const field = errors?.[0]?.field;
    if (field === "email" && errors?.[0]?.code === "required") return new ProviderError("Pocket ID wants an email address for everyone. Add one, or turn off “Require an email address” in its settings.", log);
    if (field === "email") return new ProviderError("Pocket ID doesn’t take that email address.", log);
    if (field === "username") return new ProviderError("Pocket ID doesn’t take that username. Start and end it with a letter or digit.", log);
    if (field === "name" || field === "friendlyName") return new ProviderError("Pocket ID doesn’t take a group name that short. Use at least 2 characters.", log);
  }
  return error;
}
