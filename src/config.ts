import { readFileSync } from "node:fs";
import type { AlertSettings } from "./alerts.ts";

export const PROVIDERS = ["authelia", "authentik", "keycloak", "pocket-id"] as const;
export type ProviderKind = (typeof PROVIDERS)[number];

/** Everything the server reads from its environment, checked once at start. */
export interface Config {
  host: string;
  port: number;
  /** The one origin the browser uses. Every POST must carry it as Origin. */
  publicOrigin: string;
  /** The main admin, by their username at the provider. */
  adminUser: string | undefined;
  /** When set, the subject the main admin's ID token must carry as well. */
  adminSub: string | undefined;
  /** Everyone in this group is an admin too. At least one of the two is set. */
  adminGroup: string | undefined;
  oidcIssuer: string;
  oidcClientId: string;
  oidcClientSecret: string;
  oidcAlgorithm: string;
  /**
   * Values of the ID token's `amr` claim that prove a second factor. One of
   * them must be there. Undefined when the check was turned off on purpose.
   */
  secondFactorAmr: string[] | undefined;
  provider: ProviderSettings;
  /** Undefined when nothing is to be sent. */
  alerts: AlertSettings | undefined;
  appsFile: string;
  dataDir: string;
}

export type ProviderSettings =
  | { kind: "authelia"; usersFile: string; database: string; notificationFile: string }
  /** `url` is where the API answers, and `token` is what it takes. */
  | { kind: "authentik" | "pocket-id"; url: string; token: string }
  | { kind: "keycloak"; url: string; realm: string; clientId: string; clientSecret: string };

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

type Env = Record<string, string | undefined>;

/** Asymmetric only: with a shared-secret algorithm, or none, a signature would prove nothing about who made the token. */
const ALGORITHMS = ["RS256", "RS384", "RS512", "PS256", "PS384", "PS512", "ES256", "ES384", "ES512", "EdDSA", "Ed25519"];

/** What each provider puts in `amr` after a second factor. */
const SECOND_FACTOR: Record<ProviderKind, string[]> = {
  authelia: ["mfa"],
  authentik: ["mfa"],
  keycloak: ["mfa"],
  // A passkey, which checks the person as well as the device.
  "pocket-id": ["phr"],
};

function optional(env: Env, name: string): string | undefined {
  return env[name]?.trim() || undefined;
}

function required(env: Env, name: string): string {
  const value = optional(env, name);
  if (!value) throw new ConfigError(`${name} is required`);
  return value;
}

function secret(env: Env, name: string): string {
  const path = required(env, name);
  let value: string;
  try {
    value = readFileSync(path, "utf8").trim();
  } catch {
    throw new ConfigError(`${name} cannot be read`);
  }
  if (!value) throw new ConfigError(`${name} is empty`);
  // Two values in one file, or a file in another encoding. Said here without the value, where a failed request later might quote it.
  if (/[^\x20-\x7e]/.test(value)) throw new ConfigError(`${name} must hold one line of plain text`);
  return value;
}

function url(name: string, value: string): URL {
  const parsed = URL.parse(value);
  if (!parsed) throw new ConfigError(`${name} is not a URL`);
  if (parsed.username || parsed.password || parsed.search || parsed.hash) throw new ConfigError(`${name} must be a plain address, with no login, query or fragment`);
  return parsed;
}

/** An https origin with nothing after the host, so comparing it to an Origin header is exact. */
function origin(name: string, value: string): string {
  const parsed = url(name, value);
  if (parsed.protocol !== "https:") throw new ConfigError(`${name} must use https`);
  if (parsed.origin !== value.replace(/\/$/, "")) throw new ConfigError(`${name} must be an origin, with no path`);
  return parsed.origin;
}

/** An issuer can have a path, such as Keycloak's /realms/home. It must match the provider's own spelling to the last slash. */
function issuer(name: string, value: string): string {
  if (url(name, value).protocol !== "https:") throw new ConfigError(`${name} must use https`);
  return value;
}

/**
 * Where the provider's API answers. Plain http would show this app's token
 * to anyone on the way, so it is only for a name with no dot, such as
 * another container on the same Docker network, or this machine itself.
 */
function apiUrl(name: string, value: string): string {
  const parsed = url(name, value);
  const local = !/[.:]/.test(parsed.hostname) || parsed.hostname === "127.0.0.1" || parsed.hostname === "[::1]";
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && local)) throw new ConfigError(`${name} must use https, or http to a container name`);
  return parsed.href.replace(/\/$/, "");
}

function provider(env: Env, kind: ProviderKind, oidcIssuer: string, oidcClientId: string, oidcClientSecret: string): ProviderSettings {
  if (kind === "authelia") {
    return {
      kind,
      usersFile: optional(env, "USERS_FILE") ?? "/config/users.yml",
      database: optional(env, "AUTHELIA_DB") ?? "/authelia-data/db.sqlite3",
      notificationFile: optional(env, "NOTIFICATION_FILE") ?? "/authelia-data/notification.txt",
    };
  }
  // An issuer's own part of the address goes, and a path the provider as a whole sits under stays.
  const base = apiUrl("PROVIDER_URL", optional(env, "PROVIDER_URL") ?? oidcIssuer.replace(/\/(realms|application\/o)\/[^/]+\/?$/, ""));
  if (kind === "keycloak") {
    const realm = /\/realms\/([^/]+)\/?$/.exec(new URL(oidcIssuer).pathname)?.[1];
    if (!realm) throw new ConfigError("OIDC_ISSUER must end in /realms/ and the realm's name");
    return { kind, url: base, realm: decodeURIComponent(realm), clientId: oidcClientId, clientSecret: oidcClientSecret };
  }
  return { kind, url: base, token: secret(env, "PROVIDER_TOKEN_FILE") };
}

/** The address is in a file, like the other secrets, as it is all someone needs to send messages, or to read them on ntfy. */
function alerts(env: Env): AlertSettings | undefined {
  const others = ["ALERTS_FORMAT", "ALERTS_TOKEN_FILE"].find((name) => optional(env, name));
  if (!optional(env, "ALERTS_URL_FILE")) {
    if (others) throw new ConfigError(`${others} needs ALERTS_URL_FILE`);
    return undefined;
  }
  const url = apiUrl("the address in ALERTS_URL_FILE", secret(env, "ALERTS_URL_FILE"));
  const format = optional(env, "ALERTS_FORMAT") ?? (new URL(url).hostname === "hooks.slack.com" ? "slack" : "ntfy");
  if (format !== "slack" && format !== "ntfy") throw new ConfigError("ALERTS_FORMAT must be slack or ntfy");
  const token = optional(env, "ALERTS_TOKEN_FILE") ? secret(env, "ALERTS_TOKEN_FILE") : undefined;
  if (token && format === "slack") throw new ConfigError("ALERTS_TOKEN_FILE is only for ntfy");
  return { url, format, token };
}

export function loadConfig(env: Env = process.env): Config {
  const kind = required(env, "PROVIDER");
  if (!(PROVIDERS as readonly string[]).includes(kind)) throw new ConfigError(`PROVIDER must be one of ${PROVIDERS.join(", ")}`);

  const port = Number(env.PORT ?? "3000");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new ConfigError("PORT is not a port number");

  const oidcAlgorithm = optional(env, "OIDC_ID_TOKEN_ALG") ?? "RS256";
  if (!ALGORITHMS.includes(oidcAlgorithm)) throw new ConfigError(`OIDC_ID_TOKEN_ALG must be one of ${ALGORITHMS.join(", ")}`);

  const adminUser = optional(env, "ADMIN_USER");
  const adminSub = optional(env, "ADMIN_SUB");
  const adminGroup = optional(env, "ADMIN_GROUP");
  if (!adminUser && !adminGroup) throw new ConfigError("ADMIN_USER or ADMIN_GROUP is required");
  if (adminSub && !adminUser) throw new ConfigError("ADMIN_SUB needs ADMIN_USER");

  const amr = optional(env, "SECOND_FACTOR_AMR")?.split(/[\s,]+/).filter(Boolean);
  const oidcIssuer = issuer("OIDC_ISSUER", required(env, "OIDC_ISSUER"));
  const oidcClientId = optional(env, "OIDC_CLIENT_ID") ?? "accounts";
  const oidcClientSecret = secret(env, "OIDC_CLIENT_SECRET_FILE");

  return {
    host: env.HOST ?? "0.0.0.0",
    port,
    publicOrigin: origin("PUBLIC_ORIGIN", required(env, "PUBLIC_ORIGIN")),
    adminUser,
    adminSub,
    adminGroup,
    oidcIssuer,
    oidcClientId,
    oidcClientSecret,
    oidcAlgorithm,
    secondFactorAmr: amr?.length === 1 && amr[0] === "unchecked" ? undefined : (amr ?? SECOND_FACTOR[kind as ProviderKind]),
    provider: provider(env, kind as ProviderKind, oidcIssuer, oidcClientId, oidcClientSecret),
    alerts: alerts(env),
    appsFile: optional(env, "APPS_FILE") ?? "/config/apps.yml",
    dataDir: optional(env, "DATA_DIR") ?? "/data",
  };
}
