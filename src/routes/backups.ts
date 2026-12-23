import type { AuditEntry } from "../audit.ts";
import { stamp } from "../format.ts";
import { refuseWithoutAdmins } from "../guard.ts";
import { HttpError, sendHtml } from "../http.ts";
import { type Ctx, type Kit, type Route, router } from "../kit.ts";
import type { Backup, BackupContents } from "../provider.ts";
import * as views from "../views/backups.ts";

/** Changes that leave a backup behind. */
const BACKED_UP = ["add", "edit", "apps", "set-password", "temporary-password", "disable", "enable", "ended", "delete", "restore"];
/** The log has a change this soon after its backup: the write waits up to a second, and an API call or two may follow. */
const RECORDED_WITHIN_MS = 5_000;

/** Going back to the accounts as they were, for a provider that keeps copies of them here. */
export function backupRoutes(kit: Kit): Route[] {
  const { provider, apps, admins, audit, endDates, sessions, log, now, frame, done, field, attempt, needsOwnFactor, namesOf, recordAdmin } = kit;
  const { routes, get, post } = router();
  const { backups } = provider;
  if (!backups) return routes;

  async function find(raw: string): Promise<{ backup: Backup; contents: BackupContents }> {
    const id = decode(raw);
    const backup = (await backups!.list()).find((one) => one.id === id);
    const contents = backup && (await backups!.read(backup.id));
    if (!contents) throw new HttpError(404, "That backup is gone. Only the latest 20 are kept.");
    return { backup, contents };
  }

  get(/^\/backups$/, async (ctx) => {
    const [list, entries] = await Promise.all([backups.list(), audit.recent(200)]);
    sendHtml(ctx.res, 200, views.backupsPage(frame(ctx, "Backups"), list, changesAfter(list, entries), namesOf(ctx.directory), now()));
  });

  get(/^\/backups\/([^/]+)$/, async (ctx, [raw = ""]) => {
    await attempt(ctx, "/backups", async () => {
      const { backup, contents } = await find(raw);
      refuseWithoutAdmins(contents.people, ctx.directory.people, ctx.me.username, admins);
      sendHtml(ctx.res, 200, views.restorePage(frame(ctx, "Restore a backup"), backup, views.differences(ctx.directory.people, contents, apps, endDates), contents.passwords.includes(ctx.me.username), backups, ctx.directory.version, now()));
    });
  });

  post(/^\/backups\/([^/]+)$/, async (ctx, [raw = ""]) => {
    await attempt(ctx, "/backups", async () => {
      const { backup, contents } = await find(raw);
      refuseWithoutAdmins(contents.people, ctx.directory.people, ctx.me.username, admins);
      await needsOwnFactor(ctx, ctx.directory.people);
      await backups.restore(backup.id, field(ctx, "version"));
      // Anyone's password may be another one now, or their account someone else's.
      sessions.destroyOthers(ctx.session);
      const from = stamp(backup.time);
      await audit.record({ actor: ctx.me.username, action: "restore", target: backup.id, detail: from, ip: ctx.ip });
      for (const person of contents.people) await recordAdmin(ctx, person, ctx.directory.people.find(({ username }) => username === person.username)?.groups ?? [], person.groups);
      await forgetLastDays(ctx, contents);
      done(ctx, "/backups", `Restored the accounts from ${from}.`);
    });
  });

  /** Whoever the restore removed has no account to end. */
  async function forgetLastDays(ctx: Ctx, { people }: BackupContents): Promise<void> {
    for (const { id, username } of ctx.directory.people) {
      if (!people.some((person) => person.id === id)) await endDates.set(id, undefined).catch((error: Error) => log(`last day of ${username}: ${error.message}`));
    }
  }

  return routes;
}

function decode(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return "";
  }
}

/** The change each backup was made for: the first one in the log since, if it came at once. `entries` are newest first. */
function changesAfter(backups: Backup[], entries: AuditEntry[]): Map<string, AuditEntry> {
  const oldestFirst = entries.filter(({ action }) => BACKED_UP.includes(action)).reverse();
  return new Map(
    backups.flatMap(({ id, time }) => {
      const entry = oldestFirst.find((one) => Date.parse(one.time) >= time.getTime());
      return entry && Date.parse(entry.time) - time.getTime() < RECORDED_WITHIN_MS ? [[id, entry]] : [];
    }),
  );
}
