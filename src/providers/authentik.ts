import type { ProviderSettings } from "../config.ts";
import { refuseLastFactor } from "../guard.ts";
import type { Ban, Check, Details, Directory, Factor, Features, NewPerson, Outcome, Overview, Person, PersonDetails, Provider, SignIn, SignInPage, Summary } from "../provider.ts";
import { NEWEST_SIGN_INS, NotFoundError, ProviderError, SIGN_INS_PER_PAGE, TakenError } from "../provider.ts";
import { Api, ApiError, RefusedError, refuseStale, segment, versionOf } from "./api.ts";

/**
 * authentik, through its API, with the token of a service account made for
 * this app. docs/authentik.md has the permissions it needs.
 */

export type AuthentikSettings = Omit<Extract<ProviderSettings, { kind: "authentik" | "pocket-id" }>, "kind"> & { log: (message: string) => void };

interface Page<T> {
  /** `next` is 0 on the last page. */
  pagination: { next: number; count: number };
  results: T[];
}

interface User {
  pk: number;
  username: string;
  name: string;
  email: string;
  is_active: boolean;
  last_login: string | null;
  type: string;
  groups_obj: { name: string }[];
  /** The ID of what holds their password, and whether it is locked. */
  password_device: number | null;
  password_locked: boolean;
}

interface Device {
  pk: string;
  /** Such as authentik_stages_authenticator_totp.totpdevice. */
  meta_model_name: string;
  verbose_name: string;
  name: string;
  confirmed: boolean;
  created: string;
  last_used: string | null;
}

interface Enrolled {
  factor: Factor;
  /** Undefined for a kind this app doesn't know. */
  path: string | undefined;
  pk: string;
}

interface SignInEvent {
  user: { pk?: number };
  action: string;
  client_ip: string | null;
  created: string;
  context: {
    auth_method?: string;
    auth_method_args?: { mfa_devices?: { model_name: string }[]; device_class?: string };
    source?: { name: string };
    stage?: { model_name: string };
  };
}

/** Everyone else is a service account, such as this app's own or an outpost's. */
const PEOPLE = ["internal", "external"];

/** The devices this app knows, by their name in the API's paths, as what someone signs in with. */
const DEVICES: Record<string, string> = { webauthn: "passkey", totp: "authenticator code", static: "recovery code", duo: "Duo", sms: "text message code", email: "email code" };
const KINDS: Record<string, Factor["kind"]> = { webauthn: "passkey", totp: "totp" };

/** What a refused field means. A username is refused only when it is taken, as every other rule here is stricter than authentik's. */
const REFUSED: Record<string, string> = {
  email: "authentik doesn’t accept that email address.",
  name: "authentik doesn’t accept that name.",
  groups: "authentik refused one of those groups. This page can’t put anyone in a group with superuser rights.",
};

const DAY_MS = 24 * 60 * 60 * 1000;
/** Enough for any household, and an end to it when someone hammers the sign-in page. */
const RECENT_FAILURES = 1000;

export class Authentik implements Provider {
  readonly name = "authentik";
  readonly features: Features = {
    credential: "password",
    temporaryExpires: false,
    asksForFactor: false,
    deleteWarning: "Apps that know people by their authentik ID will treat anyone added later with this username as someone new. To keep their app accounts, disable this person instead.",
  };
  readonly #api: Api;
  readonly #log: (message: string) => void;

  constructor({ url, token, log }: AuthentikSettings) {
    this.#api = new Api({ name: this.name, url: `${url}/api/v3`, authorize: () => ({ authorization: `Bearer ${token}` }) });
    this.#log = log;
  }

  async directory(): Promise<Directory> {
    const [users, groups] = await Promise.all([this.#users(), this.#groups()]);
    return { people: users.map(personFrom), groups: groups.map((group) => group.name), version: "" };
  }

  async overview({ people }: Directory): Promise<Overview> {
    const since = Date.now() - DAY_MS;
    const [users, passkeys, totp, others, failures] = await Promise.all([
      this.#users(),
      this.#ifReadable(this.#owners("webauthn")),
      this.#ifReadable(this.#owners("totp")),
      this.#ifReadable(Promise.all(Object.keys(DEVICES).filter((kind) => !(kind in KINDS)).map((kind) => this.#owners(kind)))),
      this.#ifReadable(this.#list<SignInEvent>("/events/events/?actions=login_failed&ordering=-created", (event) => Date.parse(event.created) >= since, RECENT_FAILURES)),
    ]);
    const lastLogins = new Map(users.map((user) => [String(user.pk), user.last_login]));
    const summaries = new Map<string, Summary>();
    for (const { id, username } of people) {
      const theirs = (owners: string[]) => owners.filter((owner) => owner === id).length;
      summaries.set(username, {
        passkeys: passkeys && theirs(passkeys),
        totp: totp && theirs(totp) > 0,
        others: others && theirs(others.flat()) > 0,
        lastSignIn: date(lastLogins.get(id)),
        failuresToday: failures && theirs(failures.map((event) => String(event.user.pk))),
      });
    }
    return { summaries, knowsSignIns: true, bans: locks(users), writable: true };
  }

  async details({ id, username }: Person): Promise<PersonDetails> {
    const [enrolled, passkeys, totp, signIns] = await Promise.all([
      this.#enrolled(id),
      // The list of someone's devices leaves out the kinds the token may not see, and says nothing. These two would be refused.
      this.#ifReadable(this.#owners("webauthn")),
      this.#ifReadable(this.#owners("totp")),
      this.#signIns({ id, username }, NEWEST_SIGN_INS, 1),
    ]);
    return {
      writable: true,
      factors: passkeys && totp && enrolled.map(({ factor }) => factor),
      signIns,
    };
  }

  async checks(): Promise<Check[]> {
    const parts = [
      ["passkeys", "/authenticators/admin/webauthn/?page_size=1"],
      ["authenticator apps", "/authenticators/admin/totp/?page_size=1"],
      ["sign\u2011ins", "/events/events/?page_size=1"],
    ] as const;
    return Promise.all(
      parts.map(async ([what, path]): Promise<Check> =>
        (await this.#ifReadable(this.#api.get(path)))
          ? { state: "good", title: `The token can read ${what}` }
          : { state: "note", title: `The token can’t read ${what}`, help: "To show them here, give its role the permission in authentik." },
      ),
    );
  }

  signIns(person: Person, page: number): Promise<SignInPage | undefined> {
    return this.#signIns(person, SIGN_INS_PER_PAGE, page);
  }

  add(person: NewPerson): Promise<Outcome> {
    const { username, displayname, email, password } = person;
    return this.#change(async () => {
      if (password === undefined) throw new Error("authentik needs a password");
      const groups = await this.#groupIds(person.groups);
      const { pk } = await this.#api.request<User>("POST", "/core/users/", { username, name: displayname, email: email ?? "", groups });
      try {
        await this.#setPassword(pk, password);
      } catch (error) {
        const gone = await this.#api.request("DELETE", `/core/users/${segment(pk)}/`).then(() => true, () => false);
        const why = error instanceof ProviderError ? error.message : "authentik couldn’t set the password.";
        throw new ProviderError(`${why} ${gone ? "Nobody was added." : `${username} was added, but maybe without this password. Set it again from their page.`}`, logOf(error));
      }
      return {};
    });
  }

  update(person: Person, { displayname, email, groups }: Details, version: string): Promise<void> {
    return this.#change(async () => {
      const current = await this.#current(person, version);
      const sameGroups = groups.length === current.groups.length && groups.every((group) => current.groups.includes(group));
      await this.#patch(person, {
        ...(displayname !== current.displayname && { name: displayname }),
        ...(email !== current.email && { email: email ?? "" }),
        ...(!sameGroups && { groups: await this.#groupIds(groups) }),
      });
    });
  }

  setPassword(person: Person, password: string, _temporary: boolean, version: string): Promise<void> {
    return this.#change(async () => {
      await this.#current(person, version);
      await this.#setPassword(person.id, password);
    });
  }

  setDisabled(person: Person, disabled: boolean, version: string): Promise<void> {
    return this.#change(async () => {
      await this.#current(person, version);
      await this.#patch(person, { is_active: !disabled });
    });
  }

  remove(person: Person, version: string): Promise<Outcome> {
    return this.#change(async () => {
      await this.#current(person, version);
      await this.#api.request("DELETE", `/core/users/${segment(person.id)}/`);
      return {};
    });
  }

  removeFactor(person: Person, id: string, keepOne: boolean): Promise<Factor> {
    return this.#change(async () => {
      const [going] = await this.#removeEnrolled(person, ({ factor }) => factor.id === id, keepOne);
      if (!going) throw new NotFoundError("That second factor is already gone.");
      return going;
    });
  }

  removePasskeys(person: Person, keepOne: boolean): Promise<number> {
    return this.#change(async () => {
      const { length } = await this.#removeEnrolled(person, ({ factor }) => factor.kind === "passkey", keepOne);
      if (length === 0) throw new NotFoundError("There are no passkeys to remove.");
      return length;
    });
  }

  liftBan(kind: Ban["kind"], id: string): Promise<string> {
    return this.#change(async () => {
      const lock = locks(await this.#users()).find((ban) => ban.kind === kind && ban.id === id);
      if (!lock) throw new NotFoundError("There is no such ban.");
      await this.#api.request("POST", `/authenticators/password/${segment(lock.id)}/unlock/`);
      return lock.target;
    });
  }

  // ------------------------------------------------------------- helpers

  async #signIns({ id, username }: Pick<Person, "id" | "username">, size: number, page: number): Promise<SignInPage | undefined> {
    const events = await this.#ifReadable(
      this.#api.get<Page<SignInEvent>>(`/events/events/?actions=login&actions=login_failed&ordering=-created&page_size=${size}&page=${page}&username=${encodeURIComponent(username)}`).catch((error: unknown) => {
        // authentik has no page past the last one.
        if (error instanceof ApiError && error.status === 404) return { pagination: { next: 0, count: 0 }, results: [] };
        throw error;
      }),
    );
    // The name could have been someone else's before, or typed by anyone.
    return events && { signIns: events.results.filter((event) => String(event.user.pk) === id).map(signInFrom), more: events.pagination.next > 0 };
  }

  #users(): Promise<User[]> {
    return this.#list<User>(`/core/users/?${PEOPLE.map((type) => `type=${type}`).join("&")}&include_roles=false`);
  }

  #groups(): Promise<{ pk: string; name: string }[]> {
    return this.#list("/core/groups/?include_users=false");
  }

  /** Who has a kind of device, once for each they have. */
  async #owners(kind: string): Promise<string[]> {
    return (await this.#list<{ user: { pk: number } }>(`/authenticators/admin/${kind}/?ordering=pk`)).map((device) => String(device.user.pk));
  }

  /** A whole list, page by page, or its start: the items up to the first that `wanted` turns down, and about `most` of them. */
  async #list<T>(path: string, wanted?: (item: T) => boolean, most = Infinity): Promise<T[]> {
    const items: T[] = [];
    let count: number | undefined;
    for (let page = 1; ; ) {
      const { pagination, results } = await this.#api.get<Page<T>>(`${path}&page_size=100&page=${page}`).catch((error: unknown) => {
        // A page that was there a moment ago.
        throw page > 1 && error instanceof ApiError && error.status === 404 ? listChanged() : error;
      });
      items.push(...results);
      count ??= pagination.count;
      const end = wanted ? items.findIndex((item) => !wanted(item)) : -1;
      if (end >= 0) return items.slice(0, end);
      if (items.length >= most) return items;
      // Someone deleted meanwhile moves everyone after them up a place, and one of them onto a page already read.
      if (!wanted && pagination.count !== count) throw listChanged();
      page = pagination.next;
      if (!page) return items;
    }
  }

  /** A part of a page that can't be read is left out. A token that may not read it was made that way, so that is no news for the log. */
  async #ifReadable<T>(read: Promise<T>): Promise<T | undefined> {
    try {
      return await read;
    } catch (error) {
      if (!(error instanceof ProviderError || error instanceof ApiError)) throw error;
      if (!(error instanceof RefusedError)) this.#log(logOf(error));
      return undefined;
    }
  }

  /** Someone's devices as factors, each with where the API keeps it. */
  async #enrolled(id: string): Promise<Enrolled[]> {
    const devices = await this.#api.get<Device[]>("/authenticators/admin/all/", { user: id });
    return devices
      .filter((device) => device.confirmed)
      .map((device) => {
        const path = Object.keys(DEVICES).find((known) => device.meta_model_name === `authentik_stages_authenticator_${known}.${known}device`);
        // IDs count up from 1 in each kind, so one alone names several devices.
        const factor: Factor = {
          id: `${device.meta_model_name}-${device.pk}`,
          kind: KINDS[path ?? ""] ?? "other",
          name: device.name || device.verbose_name,
          createdAt: date(device.created),
          lastUsedAt: device.last_used === null ? null : date(device.last_used),
        };
        return { path, pk: device.pk, factor };
      });
  }

  async #removeEnrolled({ id }: Person, chosen: (one: Enrolled) => boolean, keepOne: boolean): Promise<Factor[]> {
    const enrolled = await this.#enrolled(id);
    const going = enrolled.filter(chosen);
    // Recovery codes run out, and a kind this app doesn't know may not count at sign-in. Neither is sure to let an admin back in.
    if (going.length > 0) refuseLastFactor(keepOne, enrolled.filter((one) => !going.includes(one) && one.path && one.path !== "static").length);
    for (const [removed, { path, pk }] of going.entries()) {
      if (!path) throw new ProviderError("This page can’t remove that kind of second factor. Remove it in authentik.");
      try {
        await this.#api.request("DELETE", `/authenticators/admin/${path}/${segment(pk)}/`);
      } catch (error) {
        if (removed === 0) throw error;
        throw new ProviderError(`Only ${removed} of ${going.length} were removed. Try again.`, logOf(error));
      }
    }
    return going.map(({ factor }) => factor);
  }

  async #change<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      throw inWords(error);
    }
  }

  /** Them as they are now, if that is still what the page showed. */
  async #current({ id }: Person, version: string): Promise<Person> {
    let current: Person | undefined;
    try {
      const user = await this.#api.get<User>(`/core/users/${segment(id)}/`);
      if (PEOPLE.includes(user.type)) current = personFrom(user);
    } catch (error) {
      if (!(error instanceof ApiError && error.status === 404)) throw error;
    }
    refuseStale(current, version);
    return current!;
  }

  /** authentik says no more than that when a directory it copies passwords to won't take one. */
  async #setPassword(id: string | number, password: string): Promise<void> {
    try {
      await this.#api.request("POST", `/core/users/${segment(id)}/set_password/`, { password });
    } catch (error) {
      if (!(error instanceof ApiError && error.status === 400)) throw error;
      throw new ProviderError("authentik doesn’t accept that password.", error.message);
    }
  }

  #patch({ id }: Person, changes: Record<string, unknown>): Promise<void> {
    return this.#api.request("PATCH", `/core/users/${segment(id)}/`, changes);
  }

  /** The IDs of groups, making the ones that aren't there. */
  async #groupIds(names: string[]): Promise<string[]> {
    if (names.length === 0) return [];
    const ids = new Map((await this.#groups()).map((group) => [group.name, group.pk]));
    for (const name of names) if (!ids.has(name)) ids.set(name, (await this.#api.request<{ pk: string }>("POST", "/core/groups/", { name })).pk);
    return names.map((name) => ids.get(name)!);
  }
}

function listChanged(): ProviderError {
  return new ProviderError("authentik’s list changed while this page read it. Try again.");
}

function logOf(error: unknown): string {
  return (error instanceof ProviderError && error.log) || (error as Error).message;
}

function date(text: string | null | undefined): Date | undefined {
  const time = new Date(text ?? NaN);
  return Number.isNaN(time.getTime()) ? undefined : time;
}

function personFrom(user: User): Person {
  const shown = {
    username: user.username,
    displayname: user.name || user.username,
    email: user.email || undefined,
    groups: user.groups_obj.map((group) => group.name).sort(),
    disabled: !user.is_active,
  };
  return { id: String(user.pk), ...shown, version: versionOf(user.pk, shown) };
}

/** Passwords that authentik locked, which it can do after too many wrong ones. It doesn't say when. */
function locks(users: User[]): Ban[] {
  return users
    .filter((user) => user.password_locked && user.password_device !== null)
    .map((user) => ({ id: String(user.password_device), kind: "user", target: user.username, time: undefined, expires: undefined, reason: "Password locked" }));
}

function signInFrom({ action, client_ip, created, context }: SignInEvent): SignIn {
  const { mfa_devices = [], device_class } = context.auth_method_args ?? {};
  const used = [
    (context.auth_method === "password" || context.stage?.model_name === "passwordstage") && "password",
    context.auth_method === "auth_webauthn_pwl" && "passkey",
    context.source?.name,
    ...mfa_devices.map((device) => DEVICES[device.model_name.replace(/device$/, "")]),
    // Whichever kind of code was wrong, authentik calls it totp.
    device_class && (device_class === "totp" ? "code" : DEVICES[device_class]),
  ].filter((part) => typeof part === "string");
  const method = [...new Set(used)].join(" and ") || "other";
  return { time: date(created), successful: action === "login", banned: false, method: method[0]!.toUpperCase() + method.slice(1), ip: client_ip ?? "" };
}

/** What a change was refused for, in words for the page. Any other error stays as it is. */
function inWords(error: unknown): unknown {
  if (!(error instanceof ApiError)) return error;
  if (error.status === 404) return new NotFoundError("That’s already gone.");
  if (error.status !== 400) return error;
  const fields = Object.keys(error.body ?? {});
  if (fields.includes("username")) return new TakenError();
  const field = fields.find((name) => name in REFUSED);
  return field ? new ProviderError(REFUSED[field]!, error.message) : error;
}
