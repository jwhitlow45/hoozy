import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ConfigError, loadConfig } from "../src/config.ts";

function secretFile(contents: string): string {
  const path = join(mkdtempSync(join(tmpdir(), "accounts-config-")), "secret");
  writeFileSync(path, contents);
  return path;
}

function env(overrides: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return {
    PROVIDER: "authelia",
    PUBLIC_ORIGIN: "https://accounts.example.com",
    ADMIN_USER: "alex",
    OIDC_ISSUER: "https://auth.example.com",
    OIDC_CLIENT_SECRET_FILE: secretFile("a-client-secret\n"),
    ...overrides,
  };
}

function refused(overrides: Record<string, string | undefined>, message: RegExp): void {
  assert.throws(() => loadConfig(env(overrides)), (error: unknown) => error instanceof ConfigError && message.test(error.message), JSON.stringify(overrides));
}

test("a complete environment loads, with defaults for the rest", () => {
  const config = loadConfig(env());
  assert.equal(config.publicOrigin, "https://accounts.example.com");
  assert.equal(config.oidcIssuer, "https://auth.example.com");
  assert.equal(config.oidcClientSecret, "a-client-secret", "trimmed");
  assert.equal(config.adminUser, "alex");
  assert.equal(config.adminSub, undefined);
  assert.equal(config.port, 3000);
  assert.equal(config.host, "0.0.0.0");
  assert.equal(config.oidcClientId, "accounts");
  assert.deepEqual(config.provider, { kind: "authelia", usersFile: "/config/users.yml", database: "/authelia-data/db.sqlite3", notificationFile: "/authelia-data/notification.txt" });
  assert.equal(config.appsFile, "/config/apps.yml");
  assert.equal(config.oidcAlgorithm, "RS256");
  assert.deepEqual(config.secondFactorAmr, ["mfa"]);
  assert.equal(config.dataDir, "/data");
});

test("origins must be https", () => {
  refused({ PUBLIC_ORIGIN: "http://accounts.example.com" }, /PUBLIC_ORIGIN must use https/);
  refused({ OIDC_ISSUER: "http://auth.example.com" }, /OIDC_ISSUER must use https/);
  refused({ PUBLIC_ORIGIN: "accounts.example.com" }, /PUBLIC_ORIGIN is not a URL/);
});

test("an origin with a path is refused, and a trailing slash is dropped", () => {
  refused({ PUBLIC_ORIGIN: "https://accounts.example.com/admin" }, /PUBLIC_ORIGIN must be an origin, with no path/);
  assert.equal(loadConfig(env({ OIDC_ISSUER: "https://auth.example.com/application/o/accounts/" })).oidcIssuer, "https://auth.example.com/application/o/accounts/", "an issuer can have a path, and keeps its last slash");
  refused({ PUBLIC_ORIGIN: "https://accounts.example.com?x=1" }, /must be a plain address/);
  assert.equal(loadConfig(env({ PUBLIC_ORIGIN: "https://accounts.example.com/" })).publicOrigin, "https://accounts.example.com");
});

test("the client secret file must exist and hold something", () => {
  refused({ OIDC_CLIENT_SECRET_FILE: undefined }, /OIDC_CLIENT_SECRET_FILE is required/);
  refused({ OIDC_CLIENT_SECRET_FILE: "/nonexistent/secret" }, /OIDC_CLIENT_SECRET_FILE cannot be read/);
  refused({ OIDC_CLIENT_SECRET_FILE: secretFile("") }, /OIDC_CLIENT_SECRET_FILE is empty/);
  refused({ OIDC_CLIENT_SECRET_FILE: secretFile(" \n\t\n") }, /OIDC_CLIENT_SECRET_FILE is empty/);
});

test("the port must be a whole number from 1 to 65535", () => {
  for (const port of ["0", "65536", "-1", "1.5", "abc", ""]) refused({ PORT: port }, /PORT is not a port number/);
  assert.equal(loadConfig(env({ PORT: "1" })).port, 1);
  assert.equal(loadConfig(env({ PORT: "65535" })).port, 65535);
});

test("the admin and the origins are required", () => {
  for (const name of ["PROVIDER", "PUBLIC_ORIGIN", "OIDC_ISSUER"]) {
    refused({ [name]: undefined }, new RegExp(`${name} is required`));
    refused({ [name]: "  " }, new RegExp(`${name} is required`));
  }
  refused({ ADMIN_USER: " " }, /ADMIN_USER or ADMIN_GROUP is required/);
  refused({ ADMIN_USER: undefined, ADMIN_GROUP: "admins", ADMIN_SUB: "abc" }, /ADMIN_SUB needs ADMIN_USER/);
  assert.equal(loadConfig(env({ ADMIN_USER: undefined, ADMIN_GROUP: "admins" })).adminGroup, "admins");
});

test("the provider must be a known one, and each kind reads its own settings", () => {
  refused({ PROVIDER: "okta" }, /PROVIDER must be one of authelia, authentik, keycloak, pocket-id/);
  const token = secretFile("a-token\n");
  for (const kind of ["authentik", "pocket-id"]) {
    assert.deepEqual(loadConfig(env({ PROVIDER: kind, PROVIDER_TOKEN_FILE: token })).provider, { kind, url: "https://auth.example.com", token: "a-token" });
    refused({ PROVIDER: kind }, /PROVIDER_TOKEN_FILE is required/);
  }
  const keycloak = { PROVIDER: "keycloak", OIDC_ISSUER: "https://auth.example.com/realms/home" };
  assert.deepEqual(loadConfig(env({ ...keycloak, PROVIDER_URL: "http://keycloak:8080/" })).provider, { kind: "keycloak", url: "http://keycloak:8080", realm: "home", clientId: "accounts", clientSecret: "a-client-secret" });
  for (const [issuer, url] of [["https://auth.example.com/realms/home", "https://auth.example.com"], ["https://example.com/auth/realms/home/", "https://example.com/auth"]]) {
    const { provider } = loadConfig(env({ ...keycloak, OIDC_ISSUER: issuer! }));
    assert.equal(provider.kind === "keycloak" && provider.url, url);
  }
  const { provider } = loadConfig(env({ PROVIDER: "authentik", PROVIDER_TOKEN_FILE: token, OIDC_ISSUER: "https://auth.example.com/application/o/accounts/" }));
  assert.equal(provider.kind === "authentik" && provider.url, "https://auth.example.com");
  refused({ PROVIDER: "keycloak" }, /OIDC_ISSUER must end in \/realms\//);
});

test("the token never goes over plain http to another machine", () => {
  const settings = { PROVIDER: "authentik", PROVIDER_TOKEN_FILE: secretFile("a-token") };
  for (const url of ["http://auth.example.com", "http://192.168.1.4:9000", "http://[fd00::1]:9000", "ftp://authentik"]) refused({ ...settings, PROVIDER_URL: url }, /PROVIDER_URL must use https/);
  for (const url of ["http://authentik:9000", "http://127.0.0.1:9000", "http://localhost:9000", "https://auth.example.com:9443"]) loadConfig(env({ ...settings, PROVIDER_URL: url }));
  refused({ ...settings, PROVIDER_URL: "https://user:pass@auth.example.com" }, /PROVIDER_URL must be a plain address/);
});

test("a secret with a line break or odd characters in it is refused without repeating it", () => {
  for (const value of ["first\nsecond", "tök"]) {
    assert.throws(() => loadConfig(env({ PROVIDER: "authentik", PROVIDER_TOKEN_FILE: secretFile(value) })), (error: unknown) => error instanceof ConfigError && error.message === "PROVIDER_TOKEN_FILE must hold one line of plain text");
  }
});

test("alerts need an address in a file, sent over https or to a container", () => {
  assert.equal(loadConfig(env({})).alerts, undefined);
  const slack = "https://hooks.slack.com/services/T0/B0/x";
  assert.deepEqual(loadConfig(env({ ALERTS_URL_FILE: secretFile(`${slack}\n`) })).alerts, { url: slack, format: "slack", token: undefined });
  assert.deepEqual(loadConfig(env({ ALERTS_URL_FILE: secretFile("http://ntfy/home"), ALERTS_TOKEN_FILE: secretFile("tk_1") })).alerts, { url: "http://ntfy/home", format: "ntfy", token: "tk_1" });
  assert.equal(loadConfig(env({ ALERTS_URL_FILE: secretFile("https://chat.example.com/hooks/x"), ALERTS_FORMAT: "slack" })).alerts?.format, "slack");
  refused({ ALERTS_URL_FILE: secretFile("https://ntfy.sh/x"), ALERTS_FORMAT: "teams" }, /ALERTS_FORMAT must be slack or ntfy/);
  refused({ ALERTS_URL_FILE: secretFile(slack), ALERTS_TOKEN_FILE: secretFile("t") }, /ALERTS_TOKEN_FILE is only for ntfy/);
  refused({ ALERTS_FORMAT: "ntfy" }, /ALERTS_FORMAT needs ALERTS_URL_FILE/);
  for (const url of ["http://ntfy.example.com/secret-topic", "secret-topic"]) {
    assert.throws(() => loadConfig(env({ ALERTS_URL_FILE: secretFile(url) })), (error: unknown) => error instanceof ConfigError && /ALERTS_URL_FILE/.test(error.message) && !error.message.includes("secret-topic"));
  }
});

test("ID tokens must be signed with a key pair, and the second-factor check goes off only by name", () => {
  for (const algorithm of ["none", "HS256", "rs256"]) refused({ OIDC_ID_TOKEN_ALG: algorithm }, /OIDC_ID_TOKEN_ALG must be one of/);
  assert.equal(loadConfig(env({ OIDC_ID_TOKEN_ALG: "ES256" })).oidcAlgorithm, "ES256");
  assert.deepEqual(loadConfig(env({ SECOND_FACTOR_AMR: "mfa, hwk" })).secondFactorAmr, ["mfa", "hwk"]);
  assert.deepEqual(loadConfig(env({ SECOND_FACTOR_AMR: " " })).secondFactorAmr, ["mfa"], "empty is the default, not off");
  assert.deepEqual(loadConfig(env({ SECOND_FACTOR_AMR: "mfa unchecked" })).secondFactorAmr, ["mfa", "unchecked"], "not off beside a real value");
  assert.equal(loadConfig(env({ SECOND_FACTOR_AMR: "unchecked" })).secondFactorAmr, undefined);
});
