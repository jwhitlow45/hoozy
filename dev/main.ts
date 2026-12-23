import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:https";
import { join } from "node:path";
import { addAuditSamples, APPS, makeFixtureDir, resetFixtureDir } from "../fixtures/build.ts";
import { MemoryProvider } from "../fixtures/memory-provider.ts";
import { Admins } from "../src/admins.ts";
import { createApp } from "../src/app.ts";
import { AuditLog } from "../src/audit.ts";
import { EndDates } from "../src/end-dates.ts";
import { cookie } from "../src/http.ts";
import type { Login } from "../src/oidc.ts";
import type { Provider } from "../src/provider.ts";
import { AutheliaDb } from "../src/providers/authelia/db.ts";
import { Authelia } from "../src/providers/authelia/index.ts";
import { UsersFile } from "../src/providers/authelia/users-file.ts";
import { SESSION_COOKIE, SessionStore } from "../src/session.ts";

/**
 * The development server: the real app over local HTTPS, against fixture
 * copies of users.yml, Authelia's database and a notification, with a
 * sign-in shortcut at /dev/sign-in in place of Authelia, and /dev/reset to
 * put every fixture back as it started, so each screenshot run sees the
 * same data.
 *
 * The shortcut cannot reach production. It exists only in this file, which
 * refuses to run unless NODE_ENV is "test". Nothing under src/ imports it,
 * the Dockerfile copies src/ alone, .dockerignore leaves dev/ out of the
 * build context, and test/production.test.ts checks all three.
 */

if (process.env.NODE_ENV !== "test") {
  console.error("dev/main.ts runs only with NODE_ENV=test");
  process.exit(1);
}

const port = Number(process.env.DEV_PORT ?? "8443");
const origin = `https://localhost:${port}`;
const fixture = makeFixtureDir({ samples: true });
addAuditSamples(fixture.dataDir, new Date());

// HTTPS even locally, because the session cookie is __Host- and Secure, and
// WebKit does not store a Secure cookie from plain http://localhost.
const key = join(fixture.dir, "key.pem");
const cert = join(fixture.dir, "cert.pem");
execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost", "-keyout", key, "-out", cert], { stdio: "ignore" });

const sessions = new SessionStore();
const login: Login = {
  async begin() {
    return { url: new URL("/dev/sign-in", origin), state: "dev", nonce: "dev", codeVerifier: "dev" };
  },
  async finish() {
    throw new Error("the development server signs in at /dev/sign-in");
  },
};

// DEV_PROVIDER=memory shows the pages for a provider with passkeys and no passwords.
const provider: Provider = process.env.DEV_PROVIDER === "memory" ? new MemoryProvider("alex") : new Authelia({
  users: new UsersFile(fixture.usersFile, join(fixture.dataDir, "backups")),
  db: new AutheliaDb(fixture.dbFile),
  notificationFile: fixture.notificationFile,
  log: (message) => console.error(message),
});

const app = createApp({
  publicOrigin: origin,
  admins: new Admins({ user: "alex", group: "admins" }),
  provider,
  apps: APPS,
  audit: new AuditLog(fixture.dataDir),
  endDates: new EndDates(fixture.dataDir),
  login,
  sessions,
  stylesheet: readFileSync(new URL("../src/style.css", import.meta.url)),
});

const server = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (req, res) => {
  if (req.method === "GET" && req.url === "/dev/sign-in") {
    const session = sessions.create({ id: provider instanceof MemoryProvider ? provider.idOf("alex") : "alex", sub: "dev", username: "alex" });
    res.writeHead(303, { "Set-Cookie": cookie(SESSION_COOKIE, session.id, { sameSite: "Strict" }), Location: "/" });
    res.end();
    return;
  }
  if (req.method === "GET" && req.url === "/dev/reset") {
    const now = new Date();
    resetFixtureDir(fixture, { samples: true, now });
    addAuditSamples(fixture.dataDir, now);
    res.writeHead(204);
    res.end();
    return;
  }
  void app.handle(req, res);
});

server.listen(port, "127.0.0.1", () => {
  console.log(`listening on ${origin} with fixtures in ${fixture.dir}`);
});
