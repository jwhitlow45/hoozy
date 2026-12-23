import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type AppList, loadApps } from "../src/apps.ts";
import { formatSqlTime } from "../src/providers/authelia/db.ts";

/**
 * Builds a throwaway copy of everything the app reads, for tests and the
 * development server: the users file, an Authelia database made from the
 * real 4.39.28 schema, and a notification. Nothing here is ever in the image.
 */

const here = new URL(".", import.meta.url);

export const APPS: AppList = loadApps(new URL("apps.yml", here).pathname);

export const SCHEMA_SQL = readFileSync(new URL("authelia-schema.sql", here), "utf8");

export interface FixtureDir {
  dir: string;
  usersFile: string;
  dbFile: string;
  notificationFile: string;
  dataDir: string;
}

/** An empty Authelia database at the given schema version. */
export function makeDatabase(path: string, version = 29): void {
  const db = new DatabaseSync(path);
  try {
    db.exec(SCHEMA_SQL);
    db.prepare("INSERT INTO migrations (applied, version_before, version_after, application_version) VALUES (?, ?, ?, ?)").run(formatSqlTime(new Date()), version - 1, version, "v4.39.28");
  } finally {
    db.close();
  }
}

/** Passkeys, an authenticator, sign-ins and bans, timed relative to `now`, with long text where it can be long. */
export function addSamples(path: string, now: Date): void {
  const minutesAgo = (minutes: number) => formatSqlTime(new Date(now.getTime() - minutes * 60_000));
  const db = new DatabaseSync(path);
  try {
    const passkey = db.prepare(
      "INSERT INTO webauthn_credentials (created_at, last_used_at, rpid, username, description, kid, attachment, transport, discoverable, public_key) VALUES (?, ?, 'auth.example.com', ?, ?, ?, ?, '', TRUE, X'00')",
    );
    passkey.run(minutesAgo(2 * 24 * 60), minutesAgo(3), "alex", "Bitwarden", "kid-1", "platform");
    passkey.run(minutesAgo(30 * 24 * 60), null, "alex", "YubiKey 5C NFC", "kid-2", "cross-platform");
    passkey.run(minutesAgo(400 * 24 * 60), minutesAgo(26 * 60), "maximilian.alexander-longname_x", "Security key in the kitchen drawer, next to the spare car keys", "kid-3", "cross-platform");
    passkey.run(minutesAgo(5 * 24 * 60), minutesAgo(90), "maximilian.alexander-longname_x", "iPhone", "kid-4", "platform");

    db.prepare("INSERT INTO totp_configurations (created_at, last_used_at, username, issuer, secret) VALUES (?, ?, ?, 'example.com', X'00')").run(
      minutesAgo(60 * 24 * 60),
      minutesAgo(2 * 24 * 60),
      "maximilian.alexander-longname_x",
    );

    const log = db.prepare("INSERT INTO authentication_logs (time, successful, banned, username, auth_type, remote_ip, request_method) VALUES (?, ?, ?, ?, ?, ?, 'POST')");
    log.run(minutesAgo(4), 1, 0, "alex", "1FA", "100.64.0.10");
    log.run(minutesAgo(3), 1, 0, "alex", "WebAuthn", "100.64.0.10");
    log.run(minutesAgo(48 * 60), 1, 0, "maximilian.alexander-longname_x", "1FA", "2001:db8:85a3:1234:5678:8a2e:370:7334");
    for (const minutes of [180, 120, 60]) log.run(minutesAgo(minutes), 0, 0, "maximilian.alexander-longname_x", "1FA", "2001:db8:85a3:1234:5678:8a2e:370:7334");
    log.run(minutesAgo(30), 0, 1, "guest", "1FA", "100.64.0.22");

    db.prepare("INSERT INTO banned_user (time, expires, username, source, reason) VALUES (?, ?, ?, 'regulation', 'Exceeded Maximum Retries')").run(minutesAgo(30), formatSqlTime(new Date(now.getTime() + 90 * 60_000)), "guest");
    db.prepare("INSERT INTO banned_ip (time, expires, ip, source, reason) VALUES (?, NULL, ?, 'cli', 'Blocked by the admin from the command line')").run(minutesAgo(12 * 60), "2001:db8:85a3:1234:5678:8a2e:370:7334");
  } finally {
    db.close();
  }
}

/**
 * A row in every table where Authelia keeps something about a person, as
 * after they set up passkeys, an authenticator and Duo, picked a second
 * factor, asked for a reset link, and signed in to an app with OpenID
 * Connect under `identifier`. Sign-in history and a ban too, which a delete
 * should leave alone.
 */
export function addPersonRecords(path: string, username: string, identifier: string): void {
  const db = new DatabaseSync(path);
  const later = formatSqlTime(new Date(Date.now() + 60 * 60_000));
  try {
    const key = `${username}-${identifier}`;
    db.prepare("INSERT INTO webauthn_credentials (rpid, username, description, kid, discoverable, public_key) VALUES ('auth.example.com', ?, 'Old phone', ?, TRUE, X'00')").run(username, `kid-${key}`);
    db.prepare("INSERT INTO webauthn_users (rpid, username, userid) VALUES ('auth.example.com', ?, ?)").run(username, `userid-${key}`);
    db.prepare("INSERT INTO totp_configurations (username, issuer, secret) VALUES (?, 'example.com', X'00')").run(username);
    db.prepare("INSERT INTO totp_history (username, step) VALUES (?, '59000000')").run(username);
    db.prepare("INSERT INTO duo_devices (username, device, method) VALUES (?, 'phone1', 'push')").run(username);
    db.prepare("INSERT INTO user_preferences (username, second_factor_method) VALUES (?, 'webauthn')").run(username);
    db.prepare("INSERT INTO one_time_code (public_id, signature, issued_ip, expires, username, intent, code) VALUES (?, ?, '100.64.0.10', ?, ?, 'elevate', X'00')").run(`otc-${key}`, `sig-${key}`, later, username);
    db.prepare("INSERT INTO identity_verification (jti, issued_ip, exp, username, action) VALUES (?, '100.64.0.10', ?, ?, 'ResetPassword')").run(`jti-${key}`, later, username);
    db.prepare("INSERT INTO user_opaque_identifier (service, sector_id, username, identifier) VALUES ('openid', '', ?, ?)").run(username, identifier);
    const consent = db.prepare("INSERT INTO oauth2_consent_preconfiguration (client_id, subject, scopes) VALUES ('portainer', ?, 'openid profile')").run(identifier).lastInsertRowid;
    const challenge = `challenge-${key}`;
    db.prepare("INSERT INTO oauth2_consent_session (challenge_id, client_id, subject, form_data, requested_scopes, granted_scopes, preconfiguration) VALUES (?, 'portainer', ?, '', 'openid', 'openid', ?)").run(challenge, identifier, consent);
    for (const table of ["oauth2_authorization_code_session", "oauth2_access_token_session", "oauth2_refresh_token_session", "oauth2_pkce_request_session", "oauth2_openid_connect_session"]) {
      db.prepare(`INSERT INTO ${table} (challenge_id, request_id, client_id, signature, subject, requested_scopes, granted_scopes, form_data, session_data) VALUES (?, 'request', 'portainer', ?, ?, 'openid', 'openid', '', X'00')`).run(challenge, `${table}-${key}`, identifier);
    }
    db.prepare("INSERT INTO oauth2_device_code_session (challenge_id, request_id, client_id, signature, user_code_signature, status, subject, requested_scopes, granted_scopes, form_data, session_data) VALUES (?, 'request', 'portainer', ?, ?, 0, ?, 'openid', 'openid', '', X'00')").run(challenge, `device-${key}`, `user-code-${key}`, identifier);
    db.prepare("INSERT INTO authentication_logs (time, successful, banned, username, auth_type, remote_ip, request_method) VALUES (?, 1, 0, ?, '1FA', '100.64.0.10', 'POST')").run(formatSqlTime(new Date()), username);
    db.prepare("INSERT INTO banned_user (expires, username, source, reason) VALUES (NULL, ?, 'cli', 'Test')").run(username);
  } finally {
    db.close();
  }
}

/** A fresh folder with the fixture users file, a database and a notification. */
export function makeFixtureDir(options: { samples?: boolean; now?: Date; version?: number } = {}): FixtureDir {
  const dir = mkdtempSync(join(tmpdir(), "sso-accounts-"));
  const fixture: FixtureDir = {
    dir,
    usersFile: join(dir, "users.yml"),
    dbFile: join(dir, "db.sqlite3"),
    notificationFile: join(dir, "notification.txt"),
    dataDir: join(dir, "data"),
  };
  fillFixtureDir(fixture, options);
  return fixture;
}

/**
 * Puts a fixture folder back as it started, dropping every change made
 * since, the app's own data folder included.
 */
export function resetFixtureDir(fixture: FixtureDir, options: { samples?: boolean; now?: Date; version?: number } = {}): void {
  for (const suffix of ["", "-wal", "-shm", "-journal"]) rmSync(fixture.dbFile + suffix, { force: true });
  rmSync(fixture.dataDir, { recursive: true, force: true });
  fillFixtureDir(fixture, options);
}

function fillFixtureDir(fixture: FixtureDir, options: { samples?: boolean; now?: Date; version?: number }): void {
  copyFileSync(new URL("users.yml", here), fixture.usersFile);
  copyFileSync(new URL("notification.txt", here), fixture.notificationFile);
  makeDatabase(fixture.dbFile, options.version);
  if (options.samples) addSamples(fixture.dbFile, options.now ?? new Date());
}

/**
 * An audit log of past changes, oldest first, enough to fill the home
 * page's recent changes and run past what the log page shows.
 */
export function addAuditSamples(dataDir: string, now: Date): void {
  const long = "maximilian.alexander-longname_x";
  const entries: { action: string; target: string; name?: string; detail?: string; ip?: string }[] = [
    { action: "add", target: "robin" },
    { action: "add", target: "guest" },
    { action: "add", target: long },
    { action: "set-password", target: long, ip: "2001:db8:85a3:1234:5678:8a2e:370:7334" },
    { action: "edit", target: long },
    { action: "temporary-password", target: "guest" },
    { action: "edit", target: "guest" },
    { action: "delete-passkey", target: "alex", detail: "Old phone" },
    { action: "delete-totp", target: "robin" },
    { action: "edit", target: "robin" },
    { action: "lift-ban", target: "100.64.0.31", detail: "ip" },
    { action: "disable", target: "guest" },
    { action: "enable", target: "guest" },
    { action: "disable", target: "guest" },
    { action: "delete-passkeys", target: long, detail: "2" },
    { action: "add", target: "lodger", name: "Summer Lodger" },
    { action: "delete", target: "lodger", name: "Summer Lodger", detail: "no rows in Authelia’s database" },
    { action: "set-password", target: "robin" },
    { action: "lift-ban", target: "guest", detail: "user" },
    { action: "edit", target: "alex" },
  ];
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const lines = entries.map((entry, i) => {
    const time = new Date(now.getTime() - (entries.length - i) * 7 * 60 * 60_000).toISOString();
    return JSON.stringify({ time, actor: "alex", ip: "100.64.0.10", ...entry });
  });
  writeFileSync(join(dataDir, "audit.jsonl"), `${lines.join("\n")}\n`, { mode: 0o600 });
}
