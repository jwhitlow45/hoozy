import { randomBytes, timingSafeEqual } from "node:crypto";

/**
 * Sessions live only in this process's memory. A restart signs everyone out,
 * which is fine for a few admins and means no session ever reaches a disk.
 */

export const SESSION_COOKIE = "__Host-accounts";
/**
 * The sign-in round trip has its own cookie, SameSite=Lax rather than Strict.
 * The trip back from the provider is a top-level navigation that may have started
 * on another site (a link in a chat app), and a Strict cookie would not come
 * back with it, so the state, nonce and PKCE verifier would be lost.
 */
export const LOGIN_COOKIE = "__Host-accounts-login";

export const IDLE_MS = 15 * 60 * 1000;
export const ABSOLUTE_MS = 8 * 60 * 60 * 1000;
export const LOGIN_MS = 10 * 60 * 1000;

/** Caps on how many entries memory holds, so a flood of requests cannot grow it without end. */
const MAX_SESSIONS = 200;
/** Anyone can start a sign-in by opening a page, and the oldest go first, so only a flood should push out one still under way. */
const MAX_LOGINS = 10_000;

/** Who the provider says signed in. */
export interface Identity {
  sub: string;
  username: string;
}

/** An admin, as found in the provider's directory when they signed in. */
export interface SignedInUser extends Identity {
  /** The provider's own ID for them, so someone else who takes over their username is not them. */
  id: string;
}

export interface Flash {
  kind: "good" | "error";
  text: string;
}

export interface Session {
  readonly id: string;
  readonly csrf: string;
  readonly createdAt: number;
  lastSeen: number;
  user: SignedInUser;
  flash: Flash | undefined;
}

export interface PendingLogin {
  readonly id: string;
  readonly createdAt: number;
  readonly state: string;
  readonly nonce: string;
  readonly codeVerifier: string;
}

/** 256 random bits, URL-safe. */
export function randomId(): string {
  return randomBytes(32).toString("base64url");
}

/** Compares two secrets in constant time, so a wrong guess does not show how much of it was right. */
export function sameSecret(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

export class SessionStore {
  readonly #sessions = new Map<string, Session>();
  readonly #logins = new Map<string, PendingLogin>();
  readonly #now: () => number;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  /**
   * A new session with a fresh ID and CSRF token. Called only after a
   * successful sign-in, so an ID planted before sign-in can never become a
   * signed-in one.
   */
  create(user: SignedInUser): Session {
    const now = this.#now();
    const session: Session = { id: randomId(), csrf: randomId(), createdAt: now, lastSeen: now, user, flash: undefined };
    this.#sessions.set(session.id, session);
    trim(this.#sessions, MAX_SESSIONS);
    return session;
  }

  /** The live session for an ID, which also counts as activity. Expired ones are removed on sight. */
  get(id: string | undefined): Session | undefined {
    if (!id) return undefined;
    const session = this.#sessions.get(id);
    if (!session) return undefined;
    const now = this.#now();
    if (now - session.lastSeen > IDLE_MS || now - session.createdAt > ABSOLUTE_MS) {
      this.#sessions.delete(id);
      return undefined;
    }
    session.lastSeen = now;
    return session;
  }

  destroy(id: string | undefined): void {
    if (id) this.#sessions.delete(id);
  }

  /** Ends every session but one: all of one person's, or everyone's when no ID is given. */
  destroyOthers(keep: Session, userId?: string): void {
    for (const [id, session] of this.#sessions) {
      if (id !== keep.id && (userId === undefined || session.user.id === userId)) this.#sessions.delete(id);
    }
  }

  startLogin(state: string, nonce: string, codeVerifier: string): PendingLogin {
    const login: PendingLogin = { id: randomId(), createdAt: this.#now(), state, nonce, codeVerifier };
    this.#logins.set(login.id, login);
    trim(this.#logins, MAX_LOGINS);
    return login;
  }

  /** The pending sign-in for an ID, removed as it is read so its code can be redeemed only once. */
  takeLogin(id: string | undefined): PendingLogin | undefined {
    if (!id) return undefined;
    const login = this.#logins.get(id);
    this.#logins.delete(id);
    if (!login || this.#now() - login.createdAt > LOGIN_MS) return undefined;
    return login;
  }

  /** Drops everything expired. Run on a timer so idle entries do not sit in memory until they are next asked for. */
  sweep(): void {
    const now = this.#now();
    for (const [id, session] of this.#sessions) {
      if (now - session.lastSeen > IDLE_MS || now - session.createdAt > ABSOLUTE_MS) this.#sessions.delete(id);
    }
    for (const [id, login] of this.#logins) {
      if (now - login.createdAt > LOGIN_MS) this.#logins.delete(id);
    }
  }

  get size(): number {
    return this.#sessions.size;
  }
}

/** Maps iterate in insertion order, so the first keys are the oldest. */
function trim(map: Map<string, unknown>, max: number): void {
  for (const key of map.keys()) {
    if (map.size <= max) return;
    map.delete(key);
  }
}
