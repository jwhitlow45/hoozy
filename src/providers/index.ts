import { join } from "node:path";
import type { Config } from "../config.ts";
import type { Provider } from "../provider.ts";
import { AutheliaDb } from "./authelia/db.ts";
import { Authelia } from "./authelia/index.ts";
import { UsersFile } from "./authelia/users-file.ts";
import { Authentik } from "./authentik.ts";
import { Keycloak } from "./keycloak.ts";
import { PocketId } from "./pocket-id.ts";

/** The adapter for the configured provider. */
export function createProvider({ provider, adminUser, dataDir }: Config, log: (message: string) => void): Provider {
  switch (provider.kind) {
    case "authelia":
      return new Authelia({
        adminUser,
        users: new UsersFile(provider.usersFile, join(dataDir, "backups")),
        db: new AutheliaDb(provider.database),
        notificationFile: provider.notificationFile,
        log,
      });
    case "authentik":
      return new Authentik({ ...provider, adminUser, log });
    case "keycloak":
      return new Keycloak({ ...provider, adminUser, log });
    case "pocket-id":
      return new PocketId({ ...provider, adminUser, log });
  }
}
