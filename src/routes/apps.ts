import type { App } from "../apps.ts";
import { HttpError, sendHtml } from "../http.ts";
import { CONFLICT, type Kit, type Route, router } from "../kit.ts";
import { type Person, ProviderError } from "../provider.ts";
import { appPage, appPath, appsPage } from "../views/apps.ts";
import { listed } from "../views/page.ts";

/** Who can log in to each app, from the app's side. The same access is on each person's own page. */
export function appRoutes(kit: Kit): Route[] {
  const { provider, apps, site, log, frame, done, refuse, recordApps, attempt } = kit;
  const { routes, get, post } = router();
  if (apps.all.length === 0) return routes;

  function appIn(id: string): App {
    const app = apps.all.find((one) => one.id === id);
    if (!app) throw new HttpError(404, "There is no such app.");
    return app;
  }

  get(/^\/apps$/, async (ctx) => {
    sendHtml(ctx.res, 200, appsPage(frame(ctx, "Apps"), site, ctx.directory.people));
  });

  get(/^\/apps\/([^/]+)$/, async (ctx, [id = ""]) => {
    const app = appIn(id);
    sendHtml(ctx.res, 200, appPage(frame(ctx, app.name), site, app, ctx.directory.people, ctx.me.username));
  });

  /**
   * The form says who had the app when its page was drawn and who has a tick
   * now. Only the difference is applied, to people as they are now, so two
   * admins at once, or someone added meanwhile, don't undo each other.
   */
  post(/^\/apps\/([^/]+)$/, async (ctx, [id = ""]) => {
    const app = appIn(id);
    const [had, ticked] = [new Set(ctx.form.getAll("had")), new Set(ctx.form.getAll("person"))];
    const changed = [...ticked].filter((username) => !had.has(username)).concat([...had].filter((username) => !ticked.has(username)));
    const people = changed.map((username) => ctx.directory.people.find((person) => person.username === username));
    if (people.includes(undefined)) return refuse(ctx, appPath(app), CONFLICT);

    const changes = (people as Person[])
      .filter((person) => ticked.has(person.username) !== person.groups.includes(app.group))
      .map((person) => ({ person, groups: ticked.has(person.username) ? [...person.groups, app.group] : person.groups.filter((group) => group !== app.group) }));
    if (changes.length === 0) return done(ctx, appPath(app), "Nothing to change.");

    const saved: Person[] = [];
    const record = async ({ person, groups }: (typeof changes)[number]) => {
      saved.push(person);
      await recordApps(ctx, person, person.groups, groups);
    };
    await attempt(ctx, appPath(app), async () => {
      if (provider.updateGroups) {
        await provider.updateGroups(changes, ctx.directory.version);
        for (const change of changes) await record(change);
      } else {
        for (const change of changes) {
          const { person, groups } = change;
          try {
            await provider.update(person, { displayname: person.displayname, email: person.email, groups }, person.version);
          } catch (error) {
            if (saved.length === 0) throw error;
            if (error instanceof ProviderError && error.log) log(error.log);
            const why = error instanceof ProviderError ? error.message : "Try again for the rest.";
            if (!(error instanceof ProviderError)) log(`${app.name}: ${(error as Error).message}`);
            throw new ProviderError(`Only ${saved.length} of ${changes.length} were saved. ${why}`);
          }
          await record(change);
        }
      }
      done(ctx, appPath(app), summary(changes));
    });
  });

  return routes;
}

/** "Added Robin and Kim. Removed Alex." */
function summary(changes: { person: Person; groups: string[] }[]): string {
  const names = (added: boolean) => changes.filter(({ person, groups }) => groups.length > person.groups.length === added).map(({ person }) => person.displayname);
  const parts = [["Added", names(true)], ["Removed", names(false)]] as const;
  return parts.filter(([, who]) => who.length > 0).map(([what, who]) => `${what} ${who.length > 4 ? `${who.length} people` : listed([...who])}.`).join(" ");
}
