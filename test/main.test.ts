import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

/** Settings the entry point refuses to start with. */

function start(env: Record<string, string>): { status: number | null; stderr: string } {
  const dir = mkdtempSync(join(tmpdir(), "sso-accounts-main-"));
  const secret = join(dir, "secret");
  const appsFile = join(dir, "apps.yml");
  writeFileSync(secret, "a-client-secret");
  writeFileSync(appsFile, "apps:\n  - name: Sonarr\n    group: staff\n");
  const { status, stderr } = spawnSync(process.execPath, [new URL("../src/main.ts", import.meta.url).pathname], {
    encoding: "utf8",
    timeout: 20_000,
    env: { PATH: process.env.PATH, PROVIDER: "authelia", PUBLIC_ORIGIN: "https://accounts.example.com", OIDC_ISSUER: "https://auth.example.com", OIDC_CLIENT_SECRET_FILE: secret, APPS_FILE: appsFile, DATA_DIR: join(dir, "data"), ...env },
  });
  return { status, stderr };
}

test("it stops at once when nobody is an admin, or when an app's group would make one", () => {
  const nobody = start({});
  assert.equal(nobody.status, 1);
  assert.match(nobody.stderr, /^config: ADMIN_USER or ADMIN_GROUP is required$/m);
  const shared = start({ ADMIN_GROUP: "staff" });
  assert.equal(shared.status, 1);
  assert.match(shared.stderr, /^config: ADMIN_GROUP is also the group for Sonarr/m);
});
