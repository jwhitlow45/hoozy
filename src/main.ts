import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { Admins } from "./admins.ts";
import { Alerts } from "./alerts.ts";
import { createApp } from "./app.ts";
import { AppsFileError, loadApps } from "./apps.ts";
import { AuditLog } from "./audit.ts";
import { ConfigError, loadConfig } from "./config.ts";
import { EndDates, EndDatesError } from "./end-dates.ts";
import { OidcLogin } from "./oidc.ts";
import { createProvider } from "./providers/index.ts";
import { SessionStore } from "./session.ts";

/**
 * The production entry point. It signs in only through the provider: there
 * is no other way to get a session. The development server, with its sign-in
 * shortcut, lives in dev/, which nothing here imports and the image never
 * contains.
 */

let config;
let apps;
let endDates;
try {
  config = loadConfig();
  apps = loadApps(config.appsFile);
  const { adminGroup } = config;
  const shared = apps.all.find((app) => app.group === adminGroup);
  if (shared) throw new ConfigError(`ADMIN_GROUP is also the group for ${shared.name}, so letting someone into it would make them an admin`);
  endDates = new EndDates(config.dataDir);
} catch (error) {
  if (error instanceof ConfigError) {
    console.error(`config: ${error.message}`);
    process.exit(1);
  }
  if (error instanceof AppsFileError) {
    console.error(`apps file: ${error.message}`);
    process.exit(1);
  }
  if (error instanceof EndDatesError) {
    console.error(`last days: ${error.message}`);
    process.exit(1);
  }
  throw error;
}

if (config.secondFactorAmr === undefined) {
  console.warn("SECOND_FACTOR_AMR is unchecked: this app can't tell whether the admin used a second factor, so the provider must require one.");
}

const log = (message: string) => console.error(message);
const sessions = new SessionStore();
const app = createApp({
  publicOrigin: config.publicOrigin,
  admins: new Admins({ user: config.adminUser, sub: config.adminSub, group: config.adminGroup }),
  provider: createProvider(config, log),
  apps,
  audit: new AuditLog(config.dataDir),
  endDates,
  checksSecondFactor: config.secondFactorAmr !== undefined,
  alerts: config.alerts && new Alerts(config.alerts, { publicOrigin: config.publicOrigin, log }),
  login: new OidcLogin({
    issuer: config.oidcIssuer,
    clientId: config.oidcClientId,
    clientSecret: config.oidcClientSecret,
    algorithm: config.oidcAlgorithm,
    secondFactorAmr: config.secondFactorAmr,
    redirectUri: `${config.publicOrigin}/auth/callback`,
  }),
  sessions,
  stylesheet: readFileSync(new URL("./style.css", import.meta.url)),
  homeScreenIcon: readFileSync(new URL("./icon.png", import.meta.url)),
});

const server = createServer(app.handle);
// Short limits suit a page of small forms, and keep a slow client from holding a connection.
server.headersTimeout = 10_000;
server.requestTimeout = 30_000;
server.keepAliveTimeout = 5_000;

void app.tick();
setInterval(() => {
  sessions.sweep();
  void app.tick();
}, 60_000).unref();

server.listen(config.port, config.host, () => {
  console.log(`listening on ${config.host}:${config.port} for ${config.publicOrigin}`);
});

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, () => {
    server.close(() => process.exit(0));
    // Keep-alive connections would hold close() open. The forms are short,
    // so a few seconds is enough for any request in flight.
    setTimeout(() => process.exit(0), 5_000).unref();
    server.closeIdleConnections();
  });
}
