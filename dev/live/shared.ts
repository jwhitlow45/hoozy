import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { APPS } from "../../fixtures/build.ts";
import { Admins } from "../../src/admins.ts";
import { createApp } from "../../src/app.ts";
import { AuditLog } from "../../src/audit.ts";
import { type Config, loadConfig } from "../../src/config.ts";
import { EndDates } from "../../src/end-dates.ts";
import { OidcLogin } from "../../src/oidc.ts";
import type { Provider } from "../../src/provider.ts";
import { createProvider } from "../../src/providers/index.ts";
import { SessionStore } from "../../src/session.ts";

/** Helpers for the live checks. See run.ts, which starts them. */

const dir = process.env.LIVE_DIR;
if (process.env.NODE_ENV !== "test" || !dir) {
  console.error("Start this with `pnpm live <provider>`.");
  process.exit(1);
}
const tls = { key: readFileSync(join(dir, "key.pem")), cert: readFileSync(join(dir, "cert.pem")) };

function listening(server: Server, port: number): Promise<string> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve(`https://localhost:${(server.address() as AddressInfo).port}`));
  });
}

const servers: Server[] = [];
export function closeAll(): void {
  for (const server of servers) {
    server.close();
    server.closeAllConnections();
  }
}

/**
 * Puts https in front of a provider that listens on plain http, and returns
 * the origin. Give a fixed port when the provider must know its own address
 * before it starts.
 */
export function httpsInFrontOf(targetPort: number, port = 0): Promise<string> {
  const server = createServer(tls, (req, res) => {
    const forward = httpRequest(
      { host: "127.0.0.1", port: targetPort, method: req.method, path: req.url, headers: { ...req.headers, "x-forwarded-proto": "https", "x-forwarded-host": req.headers.host, "x-forwarded-for": "203.0.113.7" } },
      (answer) => {
        res.writeHead(answer.statusCode ?? 502, answer.headers);
        answer.pipe(res);
      },
    );
    forward.on("error", () => res.destroy());
    req.pipe(forward);
  });
  servers.push(server);
  return listening(server, port);
}

export function secretFile(name: string, value: string): string {
  const path = join(dir!, name);
  writeFileSync(path, value, { mode: 0o600 });
  return path;
}

export interface LiveApp {
  origin: string;
  provider: Provider;
  config: Config;
}

/**
 * This app as it runs in production, from the same environment variables,
 * on a port chosen before so the provider can be told the redirect URI.
 */
export async function startApp(port: number, env: Record<string, string>): Promise<LiveApp> {
  const origin = `https://localhost:${port}`;
  const dataDir = join(dir!, "data");
  mkdirSync(dataDir, { recursive: true });
  const config = loadConfig({ PUBLIC_ORIGIN: origin, DATA_DIR: dataDir, ...env });
  const provider = createProvider(config, (message) => console.error(message));
  const app = createApp({
    publicOrigin: config.publicOrigin,
    admins: new Admins({ user: config.adminUser, sub: config.adminSub, group: config.adminGroup }),
    provider,
    apps: APPS,
    audit: new AuditLog(config.dataDir),
    endDates: new EndDates(config.dataDir),
    checksSecondFactor: config.secondFactorAmr !== undefined,
    login: new OidcLogin({
      issuer: config.oidcIssuer,
      clientId: config.oidcClientId,
      clientSecret: config.oidcClientSecret,
      algorithm: config.oidcAlgorithm,
      secondFactorAmr: config.secondFactorAmr,
      redirectUri: `${config.publicOrigin}/auth/callback`,
    }),
    sessions: new SessionStore(),
    stylesheet: readFileSync(new URL("../../src/style.css", import.meta.url)),
    homeScreenIcon: readFileSync(new URL("../../src/icon.png", import.meta.url)),
  });
  const server = createServer(tls, (req, res) => void app.handle(req, res));
  servers.push(server);
  await listening(server, port);
  return { origin, provider, config };
}
