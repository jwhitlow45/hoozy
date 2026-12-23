import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, request as httpRequest, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { APPS, makeFixtureDir, type FixtureDir } from "../fixtures/build.ts";
import { MemoryProvider } from "../fixtures/memory-provider.ts";
import { Admins } from "../src/admins.ts";
import type { Alerts } from "../src/alerts.ts";
import { type App, createApp } from "../src/app.ts";
import type { AppList } from "../src/apps.ts";
import { AuditLog } from "../src/audit.ts";
import { EndDates } from "../src/end-dates.ts";
import type { Login } from "../src/oidc.ts";
import type { Provider } from "../src/provider.ts";
import { AutheliaDb } from "../src/providers/authelia/db.ts";
import { Authelia } from "../src/providers/authelia/index.ts";
import { UsersFile } from "../src/providers/authelia/users-file.ts";
import { SESSION_COOKIE, SessionStore, type Session } from "../src/session.ts";

export const ORIGIN = "https://accounts.test";
export const HOST = "accounts.test";

export interface Response {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

export function listen(handler: App["handle"] | ((req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => void)): Promise<{ server: Server; port: number }> {
  const server = createServer((req, res) => void handler(req, res));
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve({ server, port: (server.address() as AddressInfo).port }));
  });
}

/** A raw request, so tests control every header, Host and Origin included. */
export function request(port: number, options: { method?: string; path?: string; headers?: Record<string, string>; body?: string }): Promise<Response> {
  return new Promise((resolve, reject) => {
    const body = options.body === undefined ? undefined : Buffer.from(options.body);
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        method: options.method ?? "GET",
        path: options.path ?? "/",
        headers: { host: HOST, ...(body ? { "content-length": String(body.length) } : {}), ...options.headers },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
      },
    );
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

/**
 * A form POST from the right origin with a session's cookie and CSRF token,
 * unless a test overrides them. A field given a list is sent once per item,
 * as ticked checkboxes are.
 */
export function postForm(port: number, path: string, session: Session | undefined, fields: Record<string, string | string[]>, headers: Record<string, string> = {}): Promise<Response> {
  const pairs = Object.entries({ ...(session ? { csrf: session.csrf } : {}), ...fields }).flatMap(([name, value]) => [value].flat().map((item): [string, string] => [name, item]));
  const body = new URLSearchParams(pairs).toString();
  return request(port, {
    method: "POST",
    path,
    body,
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      origin: ORIGIN,
      ...(session ? { cookie: `${SESSION_COOKIE}=${session.id}` } : {}),
      ...headers,
    },
  });
}

export function cookieFor(session: Session): Record<string, string> {
  return { cookie: `${SESSION_COOKIE}=${session.id}` };
}

export interface TestApp {
  port: number;
  server: Server;
  fixture: FixtureDir;
  sessions: SessionStore;
  users: UsersFile;
  db: AutheliaDb;
  audit: AuditLog;
  endDates: EndDates;
  tick: App["tick"];
  signIn(username?: string): Session;
  close(): Promise<void>;
}

/** The real app on a local port, against fresh fixtures, with a stub in place of Authelia. */
export async function startApp(options: { login?: Login; now?: () => number; provider?: Provider; apps?: AppList; admins?: Admins; alerts?: Alerts; checksSecondFactor?: boolean } = {}): Promise<TestApp> {
  const fixture = makeFixtureDir({ samples: true });
  const sessions = new SessionStore(options.now);
  // No wait between edits: the tests make them faster than Authelia could reload, and nothing here reloads.
  const users = new UsersFile(fixture.usersFile, join(fixture.dataDir, "backups"), { quietMs: 0 });
  const db = new AutheliaDb(fixture.dbFile);
  const audit = new AuditLog(fixture.dataDir);
  const endDates = new EndDates(fixture.dataDir);
  const login: Login = options.login ?? {
    async begin() {
      return { url: new URL("https://auth.test/authorize?client_id=accounts"), state: "s", nonce: "n", codeVerifier: "v" };
    },
    async finish() {
      return { sub: "sub-alex", username: "alex" };
    },
  };
  const provider = options.provider ?? new Authelia({ users, db, notificationFile: fixture.notificationFile, log: () => {} });
  const app = createApp({
    publicOrigin: ORIGIN,
    admins: options.admins ?? new Admins({ user: "alex" }),
    provider,
    apps: options.apps ?? APPS,
    audit,
    endDates,
    alerts: options.alerts,
    checksSecondFactor: options.checksSecondFactor ?? true,
    login,
    ...(options.now && { now: () => new Date(options.now!()) }),
    sessions,
    stylesheet: readFileSync(new URL("../src/style.css", import.meta.url)),
    homeScreenIcon: readFileSync(new URL("../src/icon.png", import.meta.url)),
    log: () => {},
  });
  const { server, port } = await listen(app.handle);
  return {
    port,
    server,
    fixture,
    sessions,
    users,
    db,
    audit,
    endDates,
    tick: app.tick,
    signIn: (username = "alex") => sessions.create({ id: provider instanceof MemoryProvider ? provider.idOf(username) : username, sub: `sub-${username}`, username }),
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

/** Rows about a person in every table that holds any: by username, and by the opaque identifier as subject. */
export function recordsOf(path: string, username: string, identifier: string): Map<string, number> {
  const db = new DatabaseSync(path);
  try {
    const tables = (column: string) => db.prepare("SELECT m.name AS name FROM sqlite_master m, pragma_table_info(m.name) c WHERE m.type = 'table' AND c.name = ?").all(column).map((row) => String(row.name));
    const rows = new Map<string, number>();
    for (const table of tables("username")) rows.set(table, Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE username = ?`).get(username)?.n));
    for (const table of tables("subject")) rows.set(table, Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE subject = ?`).get(identifier)?.n));
    return rows;
  } finally {
    db.close();
  }
}

/** Sign-in history and bans are history, and stay when a person goes. */
export const HISTORY_TABLES = ["authentication_logs", "banned_user"];

// ------------------------------------------------------------------ mock provider

function base64url(value: Buffer | string): string {
  return Buffer.from(value).toString("base64url");
}

export function signJwt(payload: Record<string, unknown>, key: KeyObject, kid: string): string {
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT", kid }));
  const body = base64url(JSON.stringify(payload));
  const signature = sign("sha256", Buffer.from(`${header}.${body}`), key).toString("base64url");
  return `${header}.${body}.${signature}`;
}

export interface MockScenario {
  /** Changes to the ID token's claims. A key set to undefined removes the claim. */
  idToken?: Record<string, unknown>;
  /** Sign with a key that is not in the published set. */
  wrongKey?: boolean;
  userinfo?: Record<string, unknown>;
}

/**
 * A small OpenID provider in the shape of Authelia's: discovery, JWKS, a
 * token endpoint that checks Basic auth and PKCE, and userinfo.
 */
export class MockProvider {
  readonly clientId = "hoozy";
  readonly clientSecret = "mock client secret";
  readonly key = generateKeyPairSync("rsa", { modulusLength: 2048 });
  readonly otherKey = generateKeyPairSync("rsa", { modulusLength: 2048 });
  scenario: MockScenario = {};
  issuer = "";
  #codes = new Map<string, { challenge: string; nonce: string }>();
  #server: Server | undefined;
  tokenRequests: { authorization: string | undefined; body: URLSearchParams }[] = [];
  /** Token responses that carried tokens, so a test can tell a refused token from a failed exchange. */
  tokensIssued = 0;

  async start(): Promise<void> {
    const { server, port } = await listen((req, res) => void this.#handle(req, res));
    this.#server = server;
    this.issuer = `http://127.0.0.1:${port}`;
  }

  stop(): Promise<void> {
    return new Promise((resolve) => this.#server?.close(() => resolve()));
  }

  /** What Authelia does after the person signs in: remember the code against the PKCE challenge and nonce. */
  issueCode(authorizationUrl: URL): string {
    const code = `code-${this.#codes.size + 1}`;
    this.#codes.set(code, { challenge: authorizationUrl.searchParams.get("code_challenge") ?? "", nonce: authorizationUrl.searchParams.get("nonce") ?? "" });
    return code;
  }

  async #handle(req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", this.issuer);
    const json = (status: number, value: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(value));
    };
    if (url.pathname === "/.well-known/openid-configuration") {
      return json(200, {
        issuer: this.issuer,
        authorization_endpoint: `${this.issuer}/authorize`,
        token_endpoint: `${this.issuer}/token`,
        userinfo_endpoint: `${this.issuer}/userinfo`,
        jwks_uri: `${this.issuer}/jwks`,
        response_types_supported: ["code"],
        subject_types_supported: ["public"],
        id_token_signing_alg_values_supported: ["RS256"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["client_secret_basic"],
      });
    }
    if (url.pathname === "/jwks") {
      return json(200, { keys: [{ ...this.key.publicKey.export({ format: "jwk" }), kid: "k1", alg: "RS256", use: "sig" }] });
    }
    if (url.pathname === "/token" && req.method === "POST") {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = new URLSearchParams(Buffer.concat(chunks).toString());
      this.tokenRequests.push({ authorization: req.headers.authorization, body });
      // RFC 6749 2.3.1: both halves are form-urlencoded before Basic encoding, as Authelia expects.
      const basic = /^Basic (.+)$/.exec(req.headers.authorization ?? "")?.[1] ?? "";
      const [id = "", secret = ""] = Buffer.from(basic, "base64").toString().split(":").map((part) => decodeURIComponent(part.replace(/\+/g, " ")));
      if (id !== this.clientId || secret !== this.clientSecret) return json(401, { error: "invalid_client" });
      const grant = this.#codes.get(body.get("code") ?? "");
      this.#codes.delete(body.get("code") ?? "");
      const verifier = body.get("code_verifier") ?? "";
      if (!grant || createHash("sha256").update(verifier).digest("base64url") !== grant.challenge) return json(400, { error: "invalid_grant" });
      const now = Math.floor(Date.now() / 1000);
      const claims: Record<string, unknown> = { iss: this.issuer, sub: "sub-alex", aud: [this.clientId], exp: now + 300, iat: now, auth_time: now - 5, nonce: grant.nonce, amr: ["pwd", "hwk", "mfa"], azp: this.clientId };
      for (const [name, value] of Object.entries(this.scenario.idToken ?? {})) {
        if (value === undefined) delete claims[name];
        else claims[name] = value;
      }
      this.tokensIssued++;
      const idToken = signJwt(claims, this.scenario.wrongKey ? this.otherKey.privateKey : this.key.privateKey, "k1");
      return json(200, { access_token: "access-1", token_type: "Bearer", expires_in: 300, id_token: idToken, scope: "openid profile" });
    }
    if (url.pathname === "/userinfo") {
      if (req.headers.authorization !== "Bearer access-1") return json(401, { error: "invalid_token" });
      return json(200, { sub: "sub-alex", preferred_username: "alex", name: "Alex", groups: ["household", "admins"], ...this.scenario.userinfo });
    }
    json(404, { error: "not_found" });
  }
}
