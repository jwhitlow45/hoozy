import type { ProviderSettings } from "../config.ts";
import { lasts, refuseLastFactor } from "../guard.ts";
import type { Ban, Check, Details, Directory, Factor, Features, NewPerson, Outcome, Overview, Person, PersonDetails, Provider, SignIn, SignInPage, Summary } from "../provider.ts";
import { NEWEST_SIGN_INS, NotFoundError, ProviderError, SIGN_INS_PER_PAGE, TakenError } from "../provider.ts";
import { Api, ApiError, type Query, RefusedError, refuseStale, segment, versionOf } from "./api.ts";

/**
 * Keycloak, through its admin REST API. This app signs in to it as itself,
 * with the client and secret it also signs the admin in with, so there is
 * one credential to look after. docs/keycloak.md has the roles it needs.
 */

export type KeycloakSettings = Omit<Extract<ProviderSettings, { kind: "keycloak" }>, "kind"> & { log: (message: string) => void };

interface User {
  id: string;
  username: string;
  firstName?: string;
  lastName?: string;
  email?: string;
  enabled: boolean;
}

interface Group {
  id: string;
  path: string;
}

interface SignInEvent {
  time: number;
  type: string;
  clientId?: string;
  userId?: string;
  ipAddress?: string;
  error?: string;
  details?: Record<string, string>;
}

interface Lockout {
  disabled: boolean;
  /** In milliseconds. */
  lastFailure: number;
  /** In seconds. */
  failedLoginNotBefore: number;
}

/** A person as they are now, with what the pages don't get to see. */
interface Current {
  user: User;
  memberships: Group[];
  person: Person;
}

/** The credentials that are second factors, and what each is called when the person gave it no name. */
const FACTORS: Record<string, Pick<Factor, "kind" | "name">> = {
  otp: { kind: "totp", name: "Authenticator app" },
  webauthn: { kind: "passkey", name: "Security key" },
  "webauthn-passwordless": { kind: "passkey", name: "Passkey" },
  "recovery-authn-codes": { kind: "other", name: "Recovery codes" },
};

/** The admin API takes only a token that asked for this scope, so the ones the admin gets by signing in here can't be used on it. */
const API_SCOPE = "kc-admin-api";

const PAGE = 500;
/** How far back the home page looks for sign-ins, in events. */
const EVENTS = 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
/** Requests at once when there is one per person. */
const AT_ONCE = 8;

export class Keycloak implements Provider {
  readonly name = "Keycloak";
  readonly features: Features = {
    credential: "password",
    temporaryExpires: true,
    asksForFactor: false,
    deleteWarning: "Apps know people by their Keycloak ID, so anyone added later with this username is someone new to them. To keep their app accounts, disable this person instead.",
  };
  readonly #settings: KeycloakSettings;
  readonly #tokens: Api;
  readonly #api: Api;
  #token: Promise<Record<string, string>> | undefined;
  #renewAt = 0;

  constructor(settings: KeycloakSettings) {
    this.#settings = settings;
    const { url, realm } = settings;
    this.#tokens = new Api({ name: this.name, url: `${url}/realms/${segment(realm)}`, authorize: () => ({}) });
    this.#api = new Api({ name: this.name, url: `${url}/admin/realms/${segment(realm)}`, authorize: () => this.#authorize() });
  }

  async directory(): Promise<Directory> {
    const [groups, users] = await Promise.all([this.#groups(), this.#users()]);
    // Someone deleted since the list was read is left out.
    const people = (await eachOf(users, (user) => this.#withGroups(user))).flatMap((current) => (current ? [current.person] : []));
    // Keycloak refuses a username that is taken as it adds someone, so the form has nothing to be stale against.
    return { people, groups: [...new Set(groups.map(groupName))], version: "" };
  }

  async overview({ people }: Directory): Promise<Overview> {
    const [{ bruteForceProtected }, { events = [], problem }] = await Promise.all([this.#get<{ bruteForceProtected?: boolean }>(""), this.#events(`max=${EVENTS}`)]);
    const since = Date.now() - DAY_MS;
    const summaries = new Map<string, Summary>();
    const bans = await eachOf(people, async (person) => {
      const [factors, ban] = await Promise.all([this.#factors(person), bruteForceProtected ? this.#ban(person) : undefined]);
      const theirs = events.filter((event) => event.userId === person.id);
      const last = theirs.find(succeeded);
      summaries.set(person.username, {
        passkeys: factors.filter((factor) => factor.kind === "passkey").length,
        totp: factors.some((factor) => factor.kind === "totp"),
        others: factors.some((factor) => factor.kind === "other"),
        lastSignIn: last && new Date(last.time),
        failuresToday: theirs.filter((event) => !succeeded(event) && event.time >= since).length,
      });
      return ban;
    });
    // Events go back only so far, so someone without one may still have signed in before.
    return { problem, writable: true, summaries, knowsSignIns: false, bans: bans.filter((ban) => ban !== undefined) };
  }

  async details(person: Person): Promise<PersonDetails> {
    const [factors, { events = [], problem }] = await Promise.all([this.#factors(person), this.#events(`max=${NEWEST_SIGN_INS + 1}&user=${segment(person.id)}`)]);
    // None is left out rather than shown as none, as Keycloak may have dropped or never saved the ones there were.
    return { problem, writable: true, factors, signIns: events.length > 0 ? pageOf(events, NEWEST_SIGN_INS) : undefined };
  }

  async checks(): Promise<Check[]> {
    const [{ bruteForceProtected }, { events, problem }] = await Promise.all([this.#get<{ bruteForceProtected?: boolean }>(""), this.#events("max=1")]);
    return [
      bruteForceProtected
        ? { state: "good", title: "Keycloak slows down password guessing" }
        : { state: "fix", title: "Keycloak lets anyone guess passwords without end", help: "Turn on brute force detection, under Realm settings, Security defenses." },
      events
        ? { state: "good", title: "Keycloak saves sign\u2011ins" }
        : { state: problem ? "fix" : "note", title: problem ? "Sign\u2011ins can’t be read" : "Keycloak doesn’t save sign\u2011ins", help: problem ?? "To show them here, turn on Save events, under Realm settings, Events, User events settings." },
    ];
  }

  async signIns(person: Person, page: number): Promise<SignInPage | undefined> {
    const { events } = await this.#events(`first=${(page - 1) * SIGN_INS_PER_PAGE}&max=${SIGN_INS_PER_PAGE + 1}&user=${segment(person.id)}`);
    return events && pageOf(events, SIGN_INS_PER_PAGE);
  }

  /** One request adds them whole or not at all, so nobody is left without a password or a group. */
  async add({ username, displayname, email, groups, password, temporary }: NewPerson): Promise<Outcome> {
    if (password === undefined) throw new Error("Keycloak needs a password");
    await this.#groupIds(groups);
    try {
      await this.#change("POST", "/users", {
        username,
        ...splitName(displayname),
        email,
        enabled: true,
        groups: groups.map((group) => `/${group}`),
        credentials: [{ type: "password", value: password, temporary }],
      });
    } catch (error) {
      // When both are taken Keycloak may name only the email.
      if (error instanceof EmailTakenError && (await this.#get<User[]>("/users", { username, exact: true })).length > 0) throw new TakenError();
      throw error;
    }
    return {};
  }

  /**
   * Keycloak leaves a field alone when the request doesn't have it, and
   * every attribute alone when the request has none. So only what changed is
   * sent, and what this page doesn't show can't be lost.
   */
  async update({ id }: Person, { displayname, email, groups }: Details, version: string): Promise<void> {
    const { user, memberships, person } = await this.#current(id, version);
    const changes = {
      ...(displayname !== person.displayname && splitName(displayname, user.firstName)),
      // They proved the old address is theirs, not this one.
      ...(email !== person.email && { email: email ?? "", emailVerified: false }),
    };
    // First, as it is the part Keycloak is likely to refuse, and then nothing has changed yet.
    if (Object.keys(changes).length > 0) await this.#change("PUT", userPath(id), changes);
    try {
      for (const group of memberships) if (!groups.includes(groupName(group))) await this.#change("DELETE", `${userPath(id)}/groups/${segment(group.id)}`);
      for (const group of await this.#groupIds(groups.filter((name) => !person.groups.includes(name)))) await this.#change("PUT", `${userPath(id)}/groups/${segment(group)}`);
    } catch (error) {
      throw partly("Their name and email are saved, but not every change of groups and apps is. Check them and try again.", error);
    }
  }

  async setPassword({ id }: Person, password: string, temporary: boolean, version: string): Promise<void> {
    await this.#current(id, version);
    await this.#change("PUT", `${userPath(id)}/reset-password`, { type: "password", value: password, temporary });
  }

  /** Enabling someone also lifts a lockout, as Keycloak disables people for good after too many failed sign-ins when told to. */
  async setDisabled({ id }: Person, disabled: boolean, version: string): Promise<void> {
    await this.#current(id, version);
    await this.#change("PUT", userPath(id), { enabled: !disabled });
  }

  async remove({ id }: Person, version: string): Promise<Outcome> {
    await this.#current(id, version);
    await this.#change("DELETE", userPath(id));
    return {};
  }

  async removeFactor(person: Person, id: string, keepOne: boolean): Promise<Factor> {
    const factors = await this.#factors(person);
    const factor = factors.find((f) => f.id === id);
    if (!factor) throw new NotFoundError("That second factor is already gone.");
    await this.#removeFactors(person, factors, [factor], keepOne);
    return factor;
  }

  async removePasskeys(person: Person, keepOne: boolean): Promise<number> {
    const factors = await this.#factors(person);
    const passkeys = factors.filter((factor) => factor.kind === "passkey");
    if (passkeys.length === 0) throw new NotFoundError("There are no passkeys to remove.");
    await this.#removeFactors(person, factors, passkeys, keepOne);
    return passkeys.length;
  }

  /** A lockout has no ID of its own, so the ban goes by the person's. */
  async liftBan(kind: Ban["kind"], id: string): Promise<string> {
    const user = kind === "user" ? (await this.#users()).find((u) => u.id === id) : undefined;
    const ban = user && (await this.#ban(user));
    if (!ban) throw new NotFoundError("That ban is already over.");
    await this.#change("DELETE", lockoutPath(ban.id));
    return ban.target;
  }

  // ------------------------------------------------------------- reading

  /** Everyone, by username. Keycloak leaves service accounts out of a list that asks for nobody in particular. */
  async #users(): Promise<User[]> {
    const users: User[] = [];
    for (;;) {
      const page = await this.#get<User[]>("/users", { briefRepresentation: true, first: users.length, max: PAGE });
      users.push(...page);
      if (page.length < PAGE) return users;
    }
  }

  /**
   * Groups at every level, in one request. Without a search Keycloak gives
   * the top level alone, and in pages it could repeat one of two groups with
   * the same name and skip the other.
   */
  #groups(): Promise<Group[]> {
    return this.#get("/groups", { search: "*", populateHierarchy: false, subGroupsCount: false });
  }

  async #withGroups(user: User): Promise<Current | undefined> {
    const memberships = await orGone(this.#get<Group[]>(`${userPath(user.id)}/groups`));
    if (!memberships) return undefined;
    const { id, username, email, enabled } = user;
    const shown = { id, username, displayname: fullName(user), email: email || undefined, groups: memberships.map(groupName).sort(), disabled: !enabled };
    return { user, memberships, person: { ...shown, version: versionOf(shown) } };
  }

  /** The person just before a change, which is refused if they are no longer as the page showed them. */
  async #current(id: string, version: string): Promise<Current> {
    const user = await orGone(this.#get<User>(userPath(id)));
    const current = user && (await this.#withGroups(user));
    refuseStale(current?.person, version);
    return current!;
  }

  async #factors({ id }: Person): Promise<Factor[]> {
    const credentials = (await orGone(this.#get<{ id: string; type: string; userLabel?: string; createdDate?: number }[]>(`${userPath(id)}/credentials`))) ?? [];
    return credentials.flatMap(({ id, type, userLabel, createdDate }) => {
      const factor = FACTORS[type];
      return factor ? [{ id, kind: factor.kind, name: userLabel || factor.name, createdAt: createdDate ? new Date(createdDate) : undefined, lastUsedAt: undefined }] : [];
    });
  }

  /** A lockout with an end. One without disables the person, and shows as that. */
  async #ban({ id, username }: Pick<Person, "id" | "username">): Promise<Ban | undefined> {
    const lockout = await this.#get<Lockout>(lockoutPath(id));
    const expires = new Date(lockout.failedLoginNotBefore * 1000);
    if (!lockout.disabled || Number.isNaN(expires.getTime())) return undefined;
    return { id, kind: "user", target: username, time: new Date(lockout.lastFailure), expires, reason: "Too many failed sign\u2011ins" };
  }

  /** Sign-ins, newest first. None when the realm doesn't save them, and a problem for the page when this app can't read them. */
  async #events(query: string): Promise<{ events?: SignInEvent[]; problem?: string }> {
    try {
      const { eventsEnabled } = await this.#get<{ eventsEnabled: boolean }>("/events/config");
      return eventsEnabled ? { events: await this.#get(`/events?type=LOGIN&type=LOGIN_ERROR&direction=desc&${query}`) } : {};
    } catch (error) {
      if (!(error instanceof ProviderError)) throw error;
      if (error.log) this.#settings.log(error.log);
      return { problem: `Sign\u2011ins are missing. ${error.message}` };
    }
  }

  // ------------------------------------------------------------- writing

  /** The IDs of the groups with these names, each made first if there is none. */
  async #groupIds(names: string[]): Promise<string[]> {
    if (names.length === 0) return [];
    let groups = await this.#groups();
    const missing = names.filter((name) => !groups.some((group) => groupName(group) === name));
    for (const name of missing) {
      if (name.includes("/")) throw new ProviderError(`There is no group “${name}” in Keycloak any more.`);
      await this.#change("POST", "/groups", { name });
    }
    if (missing.length > 0) groups = await this.#groups();
    return names.map((name) => {
      const [group, other] = groups.filter((g) => groupName(g) === name);
      // A slash in a group's own name can make it read like a group inside another.
      if (!group || other) throw new ProviderError(`Keycloak has two groups that both read “${name}”. Rename one of them there first.`);
      return group.id;
    });
  }

  async #removeFactors(person: Person, factors: Factor[], leaving: Factor[], keepOne: boolean): Promise<void> {
    refuseLastFactor(keepOne, factors.filter((factor) => lasts(factor) && !leaving.includes(factor)).length);
    let removed = 0;
    try {
      for (const { id } of leaving) {
        await orGone(this.#change("DELETE", `${userPath(person.id)}/credentials/${segment(id)}`));
        removed++;
      }
    } catch (error) {
      throw removed > 0 ? partly(`Only ${removed} of ${leaving.length} were removed.`, error) : error;
    }
  }

  // ------------------------------------------------------------- requests

  #get<T>(path: string, query?: Query): Promise<T> {
    return this.#refusable(this.#api.get<T>(path, query));
  }

  async #change(method: "POST" | "PUT" | "DELETE", path: string, body?: unknown): Promise<void> {
    try {
      await this.#refusable(this.#api.request(method, path, body));
    } catch (error) {
      throw error instanceof ApiError ? inWords(error) : error;
    }
  }

  /** The roles are in the token, so after a refusal the next try gets a new one, and a role given meanwhile counts at once. */
  async #refusable<T>(request: Promise<T>): Promise<T> {
    try {
      return await request;
    } catch (error) {
      if (error instanceof RefusedError) this.#renewAt = 0;
      throw error;
    }
  }

  /** One token serves every request until shortly before it expires. */
  #authorize(): Promise<Record<string, string>> {
    if (!this.#token || Date.now() >= this.#renewAt) {
      // Requests that come while this one is under way share it.
      this.#renewAt = Infinity;
      this.#token = this.#signIn();
    }
    return this.#token;
  }

  async #signIn(): Promise<Record<string, string>> {
    const { clientId, clientSecret } = this.#settings;
    const asked = Date.now();
    try {
      const form = new URLSearchParams({ grant_type: "client_credentials", client_id: clientId, client_secret: clientSecret, scope: API_SCOPE });
      const { access_token, expires_in } = await this.#tokens.request<{ access_token: string; expires_in: number }>("POST", "/protocol/openid-connect/token", form);
      this.#renewAt = asked + (expires_in - 30) * 1000;
      return { authorization: `Bearer ${access_token}` };
    } catch (error) {
      this.#renewAt = 0;
      if (!(error instanceof ApiError || error instanceof RefusedError)) throw error;
      throw new ProviderError(`Keycloak gave this app no access token. Check the realm, the client and its secret, and that the client has service account roles turned on and the ${API_SCOPE} scope.`, `Keycloak: no access token, answered ${error.status}`);
    }
  }
}

/** The email is taken, and perhaps the username with it. */
class EmailTakenError extends ProviderError {}

function userPath(id: string): string {
  return `/users/${segment(id)}`;
}

function lockoutPath(id: string): string {
  return `/attack-detection/brute-force/users/${segment(id)}`;
}

/** A group's path without the slash in front, so a group inside another reads parent/child. */
function groupName({ path }: Group): string {
  return path.slice(1);
}

function fullName({ firstName, lastName, username }: User): string {
  return `${firstName ?? ""} ${lastName ?? ""}`.replace(/\s+/g, " ").trim() || username;
}

/** A name as Keycloak's two: the first word and the rest. A first name of several words that they have already stays whole. */
function splitName(name: string, had?: string): { firstName: string; lastName: string } {
  const firstName = had && `${name} `.startsWith(`${had} `) ? had : name.split(" ")[0]!;
  return { firstName, lastName: name.slice(firstName.length + 1) };
}

function succeeded(event: SignInEvent): boolean {
  return event.type === "LOGIN";
}

/** Events asked for with one more than are shown, to know whether there are older ones. */
function pageOf(events: SignInEvent[], shown: number): SignInPage {
  return { signIns: events.slice(0, shown).map(signIn), more: events.length > shown };
}

/** Keycloak saves which app someone signed in to, one after another in the same session too, but seldom how. */
function signIn(event: SignInEvent): SignIn {
  const method = event.clientId ? `Sign\u2011in to ${event.clientId}` : "Sign\u2011in";
  return { time: new Date(event.time), successful: succeeded(event), banned: event.error === "user_temporarily_disabled", method, ip: event.ipAddress ?? "" };
}

/** Undefined when Keycloak no longer has what the request was for. */
async function orGone<T>(request: Promise<T>): Promise<T | undefined> {
  try {
    return await request;
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return undefined;
    throw error;
  }
}

/** Does the work for each item, a few at a time, and keeps their order. */
async function eachOf<T, R>(items: T[], work: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await work(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: AT_ONCE }, worker));
  return results;
}

/** A change that failed part way: where that leaves things, then why. */
function partly(state: string, error: unknown): ProviderError {
  const known = error instanceof ProviderError ? error : undefined;
  return new ProviderError(known ? `${state} ${known.message}` : state, known?.log ?? (error as Error).message);
}

interface Refusal {
  errorMessage?: string;
  field?: string;
  params?: unknown[];
  errors?: Refusal[];
  error?: string;
  error_description?: string;
}

/** Keycloak's refusals of what someone typed, in words. Anything else is a bug and stays as it is. */
function inWords(error: ApiError): Error {
  const body = error.body as Refusal | undefined;
  const { errorMessage, field, params = [], error: code, error_description: description } = body?.errors?.[0] ?? body ?? {};
  const say = (message: string) => new ProviderError(message, error.message);
  if (error.status === 409 && errorMessage?.includes("email")) return new EmailTakenError("Someone else has that email.", error.message);
  if (error.status === 409 && errorMessage?.includes("username")) return new TakenError();
  if (error.status !== 400 && error.status !== 409) return error;
  // These say which rule of the realm's password policy was broken, and never hold the password.
  if (code?.startsWith("invalidPassword")) return say(`Keycloak refused that password: ${(description ?? code).replace(/^Invalid password: /, "")}`);
  const what = field === "firstName" || field === "lastName" ? "name" : field;
  if (errorMessage === "error-person-name-invalid-character") return say("Keycloak doesn’t allow a character in that name. Leave out signs such as < > & / ( ) and quotation marks like \".");
  if (errorMessage === "error-invalid-length") return say(`Keycloak wants a ${what} of ${params[1]} to ${params[2]} characters.`);
  return say(`Keycloak refused ${what ? `the ${what}` : "that"}: ${errorMessage ?? description ?? code ?? "it didn’t say why"}`);
}
