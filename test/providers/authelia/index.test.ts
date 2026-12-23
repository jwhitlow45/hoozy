import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { makeFixtureDir } from "../../../fixtures/build.ts";
import { AutheliaDb } from "../../../src/providers/authelia/db.ts";
import { Authelia } from "../../../src/providers/authelia/index.ts";
import { UsersFile } from "../../../src/providers/authelia/users-file.ts";
import { checkProvider } from "../../provider-contract.ts";

test("Authelia does what every provider must", async () => {
  const fixture = makeFixtureDir({ samples: true });
  const logged: string[] = [];
  const provider = new Authelia({
    adminUser: "alex",
    users: new UsersFile(fixture.usersFile, join(fixture.dataDir, "backups"), { quietMs: 0 }),
    db: new AutheliaDb(fixture.dbFile),
    notificationFile: fixture.notificationFile,
    log: (message) => logged.push(message),
  });
  await checkProvider(provider, {
    adminUser: "alex",
    async enroll({ username }, { passkeys, totp }) {
      const db = new DatabaseSync(fixture.dbFile);
      try {
        for (let i = 0; i < passkeys; i++) db.prepare("INSERT INTO webauthn_credentials (rpid, username, description, kid, discoverable, public_key) VALUES ('auth.example.com', ?, ?, ?, TRUE, X'00')").run(username, `Phone ${i}`, `contract-${username}-${i}`);
        if (totp) db.prepare("INSERT INTO totp_configurations (username, issuer, secret) VALUES (?, 'example.com', X'00')").run(username);
      } finally {
        db.close();
      }
    },
  });
  assert.deepEqual(logged, []);
});
