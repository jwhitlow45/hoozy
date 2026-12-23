/**
 * What this app needs from an auth provider. Each provider has an adapter in
 * providers/ that speaks its files or its API, and the rest of the app knows
 * only what is here. Signing in to this app is not part of it: that is plain
 * OpenID Connect, the same for all of them (see oidc.ts).
 */

export interface Person {
  /** The provider's own ID for them, which paths and forms never carry. */
  id: string;
  username: string;
  displayname: string;
  email: string | undefined;
  groups: string[];
  disabled: boolean;
  /** Changes whenever they do. Forms send it back, so a change made from a stale page is refused. */
  version: string;
}

export interface Directory {
  people: Person[];
  /** Every group there is, including any with nobody in it where the provider keeps those. */
  groups: string[];
  /** What the form that adds someone sends back. Empty when adding can't conflict. */
  version: string;
}

/** Something a person signs in with besides a password. */
export interface Factor {
  id: string;
  kind: "passkey" | "totp" | "other";
  /** What the person called it, or what it is. */
  name: string;
  createdAt: Date | undefined;
  /** Null when it was never used, undefined where the provider doesn't say. */
  lastUsedAt: Date | null | undefined;
}

export interface SignIn {
  time: Date | undefined;
  successful: boolean;
  banned: boolean;
  /** How they signed in, such as Password or Passkey, or to what where the provider says only that. */
  method: string;
  ip: string;
}

export interface Ban {
  id: string;
  kind: "user" | "ip";
  /** A username or an address. */
  target: string;
  time: Date | undefined;
  expires: Date | undefined;
  reason: string;
}

/** A one-time code the provider would have mailed, for the admin to pass on. */
export interface Code {
  code: string | undefined;
  subject: string;
  recipient: string;
  date: Date | undefined;
  /** As the provider wrote it, for when the time can't be read. */
  dateText: string;
  ip: string | undefined;
}

export interface Summary {
  /** Undefined where the provider doesn't say. */
  passkeys: number | undefined;
  /** How many authenticator apps. */
  totp: number | undefined;
  /** Whether they have a second factor of any other kind. */
  others: boolean | undefined;
  lastSignIn: Date | undefined;
  failuresToday: number | undefined;
}

/** What the home page shows beside the people. Any part the provider doesn't have is left out. */
export interface Overview {
  /** Why something is missing or can't be changed right now, in words for the page. */
  problem?: string | undefined;
  /** By username. */
  summaries: Map<string, Summary>;
  /** Undefined when sign-in times are unknown for everyone, so nobody is said to have never signed in. */
  knowsSignIns: boolean;
  bans: Ban[];
  /** Null when codes show here and none is waiting. Undefined when they don't show here. */
  code?: Code | null | undefined;
  /** Whether factors and bans can be removed right now. */
  writable: boolean;
}

/** How many sign-ins a person's own page shows, and how many a page of their history does. */
export const NEWEST_SIGN_INS = 5;
export const SIGN_INS_PER_PAGE = 25;

/** What a person's own page shows beside their details. */
export interface PersonDetails {
  problem?: string | undefined;
  writable: boolean;
  /** Undefined where the provider doesn't show an admin someone's factors. */
  factors: Factor[] | undefined;
  /** The newest few. Undefined where the provider keeps no history this app can read. */
  signIns: SignInPage | undefined;
}

export interface SignInPage {
  signIns: SignIn[];
  /** Whether there are older ones. */
  more: boolean;
}

export interface Features {
  /** How someone first gets in: a password set here, or a one-time link from a provider that has no passwords. */
  credential: "password" | "link";
  /** Whether a temporary password must be changed at the next sign-in. */
  temporaryExpires: boolean;
  /** Whether the provider asks for a second factor at the next sign-in from someone who has none. */
  asksForFactor: boolean;
  /** What deleting someone does beyond removing the account, in words for the page that confirms it. */
  deleteWarning: string;
}

export interface NewPerson {
  username: string;
  displayname: string;
  email: string | undefined;
  groups: string[];
  /** Undefined for a provider that gives out links. */
  password: string | undefined;
  /** The password was made here and is to be changed. */
  temporary: boolean;
}

export interface Details {
  displayname: string;
  email: string | undefined;
  groups: string[];
}

/** What a change did besides the obvious. */
export interface Outcome {
  /** For the person at the page, as the rest of a sentence. */
  note?: string | undefined;
  /** For the audit log. */
  detail?: string | undefined;
}

export interface Link {
  url: string;
  expires: Date | undefined;
}

/** One thing the setup page looks at. */
export interface Check {
  /** `fix` needs something done. `note` can be fine as it is. */
  state: "good" | "note" | "fix";
  title: string;
  /** What to do about it, in whole sentences. */
  help?: string;
}

export interface Backup {
  id: string;
  time: Date;
}

export interface BackupContents {
  people: Omit<Person, "version">[];
  /** The usernames of those who would get an earlier password back. */
  passwords: string[];
  /** The usernames of those for whom something this app doesn't show would change. */
  others: string[];
}

export interface Backups {
  /** What restoring one leaves as it is, and what someone who comes back is missing, in words for the page that confirms it. */
  readonly leaves: string;
  readonly missing: string;
  /** Newest first. */
  list(): Promise<Backup[]>;
  /** Undefined when there is no such backup. */
  read(id: string): Promise<BackupContents | undefined>;
  /** Replaces every account with those in a backup. Takes the directory's version. */
  restore(id: string, version: string): Promise<void>;
}

/**
 * An adapter. Reads throw ProviderError when the provider can't be read at
 * all. Every change to a person is given the version its page was drawn
 * from and throws ConflictError when that is stale. The app makes one change
 * at a time.
 */
export interface Provider {
  /** As the pages call it, such as Authelia. */
  readonly name: string;
  readonly features: Features;
  directory(): Promise<Directory>;
  overview(directory: Directory): Promise<Overview>;
  /**
   * Bans, and any code waiting to be passed on, for alerts. Asked for every
   * minute, so it is left out where it takes more than a glance. Throws when
   * they can't be read, so nothing old passes for new afterwards.
   */
  news?(): Promise<Pick<Overview, "bans" | "code">>;
  details(person: Person): Promise<PersonDetails>;
  /** One page of someone's sign-ins, newest first, counted from 1. Undefined where the provider keeps no history this app can read. */
  signIns(person: Person, page: number): Promise<SignInPage | undefined>;
  add(person: NewPerson, version: string): Promise<Outcome>;
  update(person: Person, details: Details, version: string): Promise<void>;
  /** What to know about this app's access to the provider, and about settings there it relies on. */
  checks?(): Promise<Check[]>;
  /** The accounts as they were before earlier changes, to go back to. Left out where the provider's own backups are the way back. */
  readonly backups?: Backups;
  /** Changes the groups of several people at once, all or nothing. Left out where the provider takes them one at a time. */
  updateGroups?(changes: { person: Person; groups: string[] }[], version: string): Promise<void>;
  setPassword(person: Person, password: string, temporary: boolean, version: string): Promise<void>;
  /** Only for a provider whose credential is a link. */
  signInLink?(person: Person): Promise<Link>;
  setDisabled(person: Person, disabled: boolean, version: string): Promise<void>;
  remove(person: Person, version: string): Promise<Outcome>;
  /** Removes one factor and returns it, for the audit log. With `keepOne`, throws LockoutError rather than leave them with none that lasts. */
  removeFactor(person: Person, id: string, keepOne: boolean): Promise<Factor>;
  /** Removes every passkey and returns how many there were. `keepOne` as above. */
  removePasskeys(person: Person, keepOne: boolean): Promise<number>;
  /** Lifts a ban and returns the username or address it was on. */
  liftBan(kind: Ban["kind"], id: string): Promise<string>;
}

/** The person, or the file they are in, changed since the page the request came from was drawn. */
export class ConflictError extends Error {
  constructor() {
    super("changed since it was read");
    this.name = "ConflictError";
  }
}

/** The username is taken. */
export class TakenError extends Error {
  constructor() {
    super("That username is taken.");
    this.name = "TakenError";
  }
}

/** The thing to change is already gone. The message is for the page. */
export class NotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NotFoundError";
  }
}

/**
 * The provider can't be read, or refused a change, for a reason the admin
 * can act on. The message is whole sentences for the page, and holds nothing
 * secret. `log` is more for the log alone.
 */
export class ProviderError extends Error {
  readonly log: string | undefined;
  constructor(message: string, log?: string) {
    super(message);
    this.name = "ProviderError";
    this.log = log;
  }
}

/** Someone else has the email, where the provider lets only one person have it. Nothing changed. */
export class EmailTakenError extends ProviderError {
  constructor(log?: string) {
    super("Someone else has that email.", log);
    this.name = "EmailTakenError";
  }
}
