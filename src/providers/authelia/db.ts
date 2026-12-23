import { existsSync } from "node:fs";
import { DatabaseSync, type SQLInputValue, type SQLOutputValue } from "node:sqlite";
import { refuseDeletingAdmin, refuseLastFactor } from "../../guard.ts";
import { NotFoundError } from "../../provider.ts";

/**
 * Authelia's SQLite storage, read and changed with plain SQL.
 *
 * Nothing here needs the storage encryption key: the encrypted columns (the
 * TOTP secret and the passkey public keys) are never read, only counted and
 * deleted. Every write first checks the schema version Authelia recorded,
 * inside the same transaction, and refuses on any version but the one these
 * queries were written against. An Authelia upgrade that moves the schema on
 * then turns the write buttons off instead of letting stale SQL loose on it.
 */

/**
 * The storage schema as Authelia 4.39.28 leaves it. The queries below match
 * its tables exactly. Patch releases can add migrations too, not only minor
 * ones. When one does, the database actions here turn off until this number
 * is checked against the new migration and raised.
 */
export const SCHEMA_VERSION = 29;

/** The schema is not the one these queries know. */
export class SchemaError extends Error {
  readonly version: number | undefined;
  constructor(version: number | undefined) {
    super(`Authelia's database is at schema ${version ?? "unknown"}, not ${SCHEMA_VERSION}`);
    this.name = "SchemaError";
    this.version = version;
  }
}

export interface Passkey {
  id: number;
  description: string;
  createdAt: Date | undefined;
  lastUsedAt: Date | null | undefined;
  attachment: string;
}

export interface Totp {
  createdAt: Date | undefined;
  lastUsedAt: Date | null | undefined;
}

export interface SignIn {
  time: Date | undefined;
  successful: boolean;
  banned: boolean;
  authType: string;
  remoteIp: string;
}

export interface Ban {
  id: number;
  kind: "user" | "ip";
  target: string;
  time: Date | undefined;
  expires: Date | undefined;
  source: string;
  reason: string;
}

export interface Factors {
  passkeys: number;
  totp: boolean;
}

export interface Activity {
  lastSignIn: Date | undefined;
  failuresToday: number;
}

/**
 * The tables where Authelia keeps something tied to a username: second
 * factors and their replay history, the passkey user handle, Duo, the
 * chosen second-factor method, and one-time codes and identity checks
 * still in flight, so a reset link sent to the old person can't reach a new
 * one. Sign-in history (authentication_logs) and bans stay: they are history.
 */
const USER_TABLES = ["webauthn_credentials", "webauthn_users", "totp_configurations", "totp_history", "duo_devices", "user_preferences", "one_time_code", "identity_verification"] as const;

/**
 * Tables that name a person by their opaque identifier, as `subject`: the
 * tokens issued to apps and the consents behind them. Their foreign keys
 * refuse to let the identifier go while a row still names it, so these go
 * first, the sessions before the consents they hang from.
 */
const SUBJECT_TABLES = [
  "oauth2_access_token_session",
  "oauth2_refresh_token_session",
  "oauth2_authorization_code_session",
  "oauth2_pkce_request_session",
  "oauth2_openid_connect_session",
  "oauth2_device_code_session",
  "oauth2_consent_session",
  "oauth2_consent_preconfiguration",
] as const;

const DAY_MS = 24 * 60 * 60 * 1000;
/** How many recent log rows are read to count failed sign-ins in the last day. */
const RECENT_LOG_ROWS = 2000;

type Row = Record<string, SQLOutputValue>;

function text(value: SQLOutputValue | undefined): string {
  return typeof value === "string" ? value : value === null || value === undefined ? "" : String(value);
}

function int(value: SQLOutputValue | undefined): number {
  return typeof value === "number" ? value : typeof value === "bigint" ? Number(value) : Number(text(value)) || 0;
}

function bool(value: SQLOutputValue | undefined): boolean {
  return int(value) !== 0;
}

/**
 * Authelia's times as Go's SQLite driver writes them, such as
 * `2026-12-22 12:59:16.63995188-08:00`, with up to nine fraction digits and
 * an offset that is local for some columns and UTC for others. A value with
 * no offset is SQLite's own CURRENT_TIMESTAMP, which is UTC.
 */
export function parseSqlTime(value: SQLOutputValue | undefined): Date | undefined {
  const match = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(?:\.(\d+))?\s*(Z|[+-]\d{2}:?\d{2})?$/.exec(text(value).trim());
  if (!match) return undefined;
  const [, date, time, fraction = "", zone = "Z"] = match;
  const millis = fraction.slice(0, 3).padEnd(3, "0");
  const offset = zone === "Z" ? "Z" : zone.includes(":") ? zone : `${zone.slice(0, 3)}:${zone.slice(3)}`;
  const parsed = new Date(`${date}T${time}.${millis}${offset}`);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed;
}

/** The format Go's driver writes, so Authelia reads the value back the same way. */
export function formatSqlTime(date: Date): string {
  return `${date.toISOString().replace("T", " ").replace("Z", "")}+00:00`;
}

export class AutheliaDb {
  readonly path: string;
  readonly #now: () => Date;

  constructor(path: string, now: () => Date = () => new Date()) {
    this.path = path;
    this.#now = now;
  }

  /**
   * Opens the database for one piece of work and closes it after, so this
   * app never holds a handle while Authelia migrates or restarts.
   */
  #with<T>(work: (db: DatabaseSync) => T): T {
    // DatabaseSync creates a missing file, and an empty database at the
    // wrong path would look like a server with no passkeys at all.
    if (!existsSync(this.path)) throw new Error("Authelia's database file is missing");
    const db = new DatabaseSync(this.path);
    try {
      // Authelia may be writing at the same moment. Wait for it instead of failing.
      db.exec("PRAGMA busy_timeout = 5000");
      return work(db);
    } finally {
      db.close();
    }
  }

  #write<T>(work: (db: DatabaseSync) => T): T {
    return this.#with((db) => {
      // IMMEDIATE takes the write lock now, so the version and guard checks
      // below see the same rows the delete will change.
      db.exec("BEGIN IMMEDIATE");
      try {
        const version = schemaVersion(db);
        if (version !== SCHEMA_VERSION) throw new SchemaError(version);
        const result = work(db);
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    });
  }

  schemaVersion(): number | undefined {
    return this.#with(schemaVersion);
  }

  /** Passkey count and TOTP presence for every user that has either. */
  factors(): Map<string, Factors> {
    return this.#with((db) => {
      const factors = new Map<string, Factors>();
      for (const row of all(db, "SELECT username, COUNT(*) AS n FROM webauthn_credentials GROUP BY username")) {
        factors.set(text(row.username), { passkeys: int(row.n), totp: false });
      }
      for (const row of all(db, "SELECT username FROM totp_configurations")) {
        const username = text(row.username);
        factors.set(username, { passkeys: factors.get(username)?.passkeys ?? 0, totp: true });
      }
      return factors;
    });
  }

  /** The last successful sign-in and the failures in the last 24 hours, per user. */
  activity(): Map<string, Activity> {
    return this.#with((db) => {
      const activity = new Map<string, Activity>();
      const entry = (username: string): Activity => {
        let found = activity.get(username);
        if (!found) activity.set(username, (found = { lastSignIn: undefined, failuresToday: 0 }));
        return found;
      };
      const lastIds = all(db, "SELECT username, MAX(id) AS id FROM authentication_logs WHERE successful = TRUE GROUP BY username");
      const timeById = db.prepare("SELECT time FROM authentication_logs WHERE id = ?");
      for (const row of lastIds) {
        entry(text(row.username)).lastSignIn = parseSqlTime(timeById.get(int(row.id))?.time);
      }
      const since = this.#now().getTime() - DAY_MS;
      const recent = all(db, "SELECT time, username FROM authentication_logs WHERE successful = FALSE ORDER BY id DESC LIMIT ?", RECENT_LOG_ROWS);
      for (const row of recent) {
        const time = parseSqlTime(row.time);
        if (time && time.getTime() >= since) entry(text(row.username)).failuresToday++;
      }
      return activity;
    });
  }

  passkeys(username: string): Passkey[] {
    return this.#with((db) =>
      all(db, "SELECT id, created_at, last_used_at, description, attachment FROM webauthn_credentials WHERE username = ? ORDER BY id", username).map((row) => ({
        id: int(row.id),
        description: text(row.description),
        createdAt: parseSqlTime(row.created_at),
        lastUsedAt: row.last_used_at === null ? null : parseSqlTime(row.last_used_at),
        attachment: text(row.attachment),
      })),
    );
  }

  totp(username: string): Totp | undefined {
    return this.#with((db) => {
      const row = db.prepare("SELECT created_at, last_used_at FROM totp_configurations WHERE username = ?").get(username);
      return row ? { createdAt: parseSqlTime(row.created_at), lastUsedAt: row.last_used_at === null ? null : parseSqlTime(row.last_used_at) } : undefined;
    });
  }

  signIns(username: string, limit: number): SignIn[] {
    return this.#with((db) =>
      all(db, "SELECT time, successful, banned, auth_type, remote_ip FROM authentication_logs WHERE username = ? ORDER BY id DESC LIMIT ?", username, limit).map((row) => ({
        time: parseSqlTime(row.time),
        successful: bool(row.successful),
        banned: bool(row.banned),
        authType: text(row.auth_type),
        remoteIp: text(row.remote_ip),
      })),
    );
  }

  /**
   * Bans in force, as Authelia 4.39 decides it: not revoked, not marked
   * expired, and either with no end or ending later. The end is compared
   * here rather than in SQL because the column mixes time zones, and text
   * comparison across offsets would be wrong. So there is no LIMIT either:
   * it would count bans that already ended and could crowd out one still in
   * force. Permanent bans come first.
   */
  bans(): Ban[] {
    return this.#with((db) => {
      const now = this.#now().getTime();
      const bans: Ban[] = [];
      for (const [kind, table, column] of [["user", "banned_user", "username"], ["ip", "banned_ip", "ip"]] as const) {
        const rows = all(db, `SELECT id, time, expires, ${column} AS target, source, reason FROM ${table} WHERE revoked = FALSE AND expired IS NULL ORDER BY (expires IS NULL) DESC, id DESC`);
        for (const row of rows) {
          const expires = parseSqlTime(row.expires);
          if (row.expires !== null && (!expires || expires.getTime() <= now)) continue;
          bans.push({ id: int(row.id), kind, target: text(row.target), time: parseSqlTime(row.time), expires, source: text(row.source), reason: text(row.reason) });
        }
      }
      return bans;
    });
  }

  /** Deletes one passkey. Returns its description for the audit log. */
  deletePasskey(username: string, id: number, adminUser: string): string {
    return this.#write((db) => {
      const row = db.prepare("SELECT description FROM webauthn_credentials WHERE id = ? AND username = ?").get(id, username);
      if (!row) throw new NotFoundError("That passkey is already gone.");
      const { passkeys, totp } = factorsOf(db, username);
      refuseLastFactor(username, adminUser, passkeys - 1 + (totp ? 1 : 0));
      db.prepare("DELETE FROM webauthn_credentials WHERE id = ? AND username = ?").run(id, username);
      return text(row.description);
    });
  }

  /** Deletes every passkey a user has. Returns how many. */
  deleteAllPasskeys(username: string, adminUser: string): number {
    return this.#write((db) => {
      const { passkeys, totp } = factorsOf(db, username);
      if (passkeys === 0) throw new NotFoundError("There are no passkeys to remove.");
      refuseLastFactor(username, adminUser, totp ? 1 : 0);
      return Number(db.prepare("DELETE FROM webauthn_credentials WHERE username = ?").run(username).changes);
    });
  }

  deleteTotp(username: string, adminUser: string): void {
    this.#write((db) => {
      const { passkeys, totp } = factorsOf(db, username);
      if (!totp) throw new NotFoundError("There is no authenticator app to remove.");
      refuseLastFactor(username, adminUser, passkeys);
      db.prepare("DELETE FROM totp_configurations WHERE username = ?").run(username);
    });
  }

  /**
   * Removes everything Authelia keeps about a username, in one transaction,
   * so a person added later under the same name starts fresh: no old second
   * factors, no old app consents or tokens, and no opaque identifier, so
   * Authelia makes a new one and apps that know people by it see someone
   * new. Returns how many rows went from each table that had any.
   */
  forgetPerson(username: string, adminUser: string): Map<string, number> {
    return this.#write((db) => {
      refuseDeletingAdmin(username, adminUser);
      const removed = new Map<string, number>();
      const note = (table: string, changes: number | bigint) => {
        if (Number(changes) > 0) removed.set(table, (removed.get(table) ?? 0) + Number(changes));
      };
      const subjects = all(db, "SELECT identifier FROM user_opaque_identifier WHERE username = ?", username).map((row) => text(row.identifier));
      for (const table of SUBJECT_TABLES) {
        const remove = db.prepare(`DELETE FROM ${table} WHERE subject = ?`);
        for (const subject of subjects) note(table, remove.run(subject).changes);
      }
      for (const table of [...USER_TABLES, "user_opaque_identifier"]) {
        note(table, db.prepare(`DELETE FROM ${table} WHERE username = ?`).run(username).changes);
      }
      return removed;
    });
  }

  /**
   * Lifts a ban the way Authelia's own `storage bans revoke` does: marked
   * revoked and expired now, never deleted, so the history stays.
   */
  liftBan(kind: "user" | "ip", id: number): string {
    const [table, column] = kind === "user" ? ["banned_user", "username"] : ["banned_ip", "ip"];
    return this.#write((db) => {
      const row = db.prepare(`SELECT ${column} AS target FROM ${table} WHERE id = ? AND revoked = FALSE AND expired IS NULL`).get(id);
      if (!row) throw new NotFoundError("That ban is already lifted.");
      db.prepare(`UPDATE ${table} SET expired = ?, revoked = TRUE WHERE id = ?`).run(formatSqlTime(this.#now()), id);
      return text(row.target);
    });
  }
}

function all(db: DatabaseSync, sql: string, ...params: SQLInputValue[]): Row[] {
  return db.prepare(sql).all(...params);
}

function schemaVersion(db: DatabaseSync): number | undefined {
  const row = db.prepare("SELECT version_after FROM migrations ORDER BY id DESC LIMIT 1").get();
  return row ? int(row.version_after) : undefined;
}

function factorsOf(db: DatabaseSync, username: string): Factors {
  const passkeys = int(db.prepare("SELECT COUNT(*) AS n FROM webauthn_credentials WHERE username = ?").get(username)?.n);
  const totp = db.prepare("SELECT 1 AS present FROM totp_configurations WHERE username = ?").get(username) !== undefined;
  return { passkeys, totp };
}
