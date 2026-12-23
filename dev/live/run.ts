import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Checks an adapter against the real provider: `pnpm live keycloak`.
 *
 * Starts the provider from its compose file, throws it away at the end,
 * and in between runs dev/live/<provider>.ts, which sets the provider up
 * from nothing, runs the contract every adapter must meet, and signs in to
 * this app through it with a browser. For Authelia the contract runs in the
 * tests, on files like its own, and this app runs from its image. Needs
 * Docker. Every secret in it is made up on the spot or good only for the
 * throwaway container.
 */

const name = process.argv[2] ?? "";
if (!/^[a-z-]+$/.test(name)) {
  console.error("usage: pnpm live authelia | authentik | keycloak | pocket-id");
  process.exit(1);
}
const compose = ["compose", "-p", `sso-accounts-live-${name}`, "-f", new URL(`${name}.compose.yml`, import.meta.url).pathname];
const dir = mkdtempSync(join(tmpdir(), "sso-accounts-live-"));
const key = join(dir, "key.pem");
const cert = join(dir, "cert.pem");
let status = 1;
try {
  // The app takes only an https issuer and origin, so both sit behind this certificate, which Node is told to trust.
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost", "-keyout", key, "-out", cert], { stdio: "ignore" });
  const up = spawnSync("docker", [...compose, "up", "-d", "--wait", "--build"], { stdio: "inherit" });
  if (up.status === 0) {
    const run = spawnSync(process.execPath, [new URL(`${name}.ts`, import.meta.url).pathname], {
      stdio: "inherit",
      env: { ...process.env, NODE_ENV: "test", NODE_EXTRA_CA_CERTS: cert, LIVE_DIR: dir, PLAYWRIGHT_BROWSERS_PATH: "0" },
    });
    status = run.status ?? 1;
  }
  if (status !== 0) execFileSync("docker", [...compose, "logs", "--tail", "40"], { stdio: "inherit" });
} finally {
  execFileSync("docker", [...compose, "down", "-v", "--remove-orphans"], { stdio: "ignore" });
  rmSync(dir, { recursive: true });
}
process.exit(status);
