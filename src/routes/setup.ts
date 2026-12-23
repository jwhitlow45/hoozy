import { sendHtml } from "../http.ts";
import { lasts } from "../guard.ts";
import { type Ctx, type Kit, type Route, router } from "../kit.ts";
import { type Check, ProviderError } from "../provider.ts";
import { plural } from "../format.ts";
import { APP_NAME } from "../logo.ts";
import { listed } from "../views/page.ts";
import { setupPage } from "../views/setup.ts";

/** What works, what doesn't, and what to do about it. */
export function setupRoutes(kit: Kit): Route[] {
  const { provider, apps, admins, alerts, checksSecondFactor, log, now, frame, done, refuse } = kit;
  const { routes, get, post } = router();
  const factor = provider.features.credential === "link" ? "passkey" : "second factor";

  get(/^\/setup$/, async (ctx) => {
    const parts = await Promise.all([signInChecks(ctx), peopleChecks(ctx), readable(async () => (await provider.checks?.()) ?? [])]);
    const checks = [...parts.flat(), ...appChecks(ctx), ...serverChecks(ctx)];
    sendHtml(ctx.res, 200, setupPage(frame(ctx, "Setup"), checks, alerts, now()));
  });

  if (alerts) {
    post(/^\/setup\/test-alert$/, async (ctx) => {
      const problem = await alerts.test();
      if (problem) refuse(ctx, "/setup", `${alerts.service} didn’t get the test: ${problem}.`);
      else done(ctx, "/setup", `Sent a test to ${alerts.service}.`);
    });
  }

  /** The provider can be out of reach for one part and not the next, and the rest of the page is worth seeing. */
  async function readable(read: () => Promise<Check[]>): Promise<Check[]> {
    try {
      return await read();
    } catch (error) {
      if (!(error instanceof ProviderError)) throw error;
      if (error.log) log(error.log);
      return [{ state: "fix", title: `Part of ${provider.name} can’t be read`, help: error.message }];
    }
  }

  async function signInChecks(ctx: Ctx): Promise<Check[]> {
    const main = admins.main;
    const { people } = ctx.directory;
    const mainPerson = people.find((person) => person.username === main);
    const all = people.filter((person) => !person.disabled && admins.includes(person));
    const checks: Check[] = [
      checksSecondFactor
        ? { state: "good", title: "Signing in here needs a second factor" }
        : { state: "note", title: `${APP_NAME} doesn’t check for a second factor`, help: `SECOND_FACTOR_AMR is unchecked, so make sure ${provider.name} asks for one.` },
      main !== undefined && (!mainPerson || mainPerson.disabled)
        ? { state: "fix", title: `The main admin, ${main}, can’t sign in`, help: mainPerson ? "Their account is disabled. Enable it, or change ADMIN_USER." : "There is no such account. Check the spelling of ADMIN_USER." }
        : { state: "good", title: `${all.length === 1 ? "The admin is" : "The admins are"} ${named(all.map((person) => person.displayname), "people")}` },
    ];
    return [
      ...checks,
      ...(await readable(async () => {
        const details = await provider.details(ctx.me);
        const factors = details.factors?.filter(lasts).length;
        // With a problem, none found may only mean that none could be read. Its own check says so.
        if (factors === undefined || details.problem) return [];
        if (factors > 1) return [{ state: "good", title: `You have ${plural(factors, factor)}` }];
        return [{ state: "fix", title: factors === 1 ? `You have only one ${factor}` : `You have no ${factor}`, help: `Add ${factors === 1 ? "another" : "two"} in ${provider.name}, so losing a device doesn’t lock you out.` }];
      })),
    ];
  }

  async function peopleChecks(ctx: Ctx): Promise<Check[]> {
    return readable(async () => {
      const { summaries, problem } = await provider.overview(ctx.directory);
      if (problem) return [];
      const people = ctx.directory.people.filter((person) => !person.disabled && person.username !== ctx.me.username).map((person) => ({ name: person.displayname, summary: summaries.get(person.username) }));
      const without = people.filter(({ summary }) => summary?.passkeys === 0 && summary.totp === false && summary.others === false);
      if (without.length > 0) {
        return [
          {
            state: provider.features.asksForFactor ? "note" : "fix",
            title: `${named(without.map(({ name }) => name), "people")} ${without.length === 1 ? "has" : "have"} no second factor`,
            help: provider.features.asksForFactor ? `${provider.name} asks for one when an app needs it.` : `Make sure ${provider.name} requires one.`,
          },
        ];
      }
      const known = people.every(({ summary }) => summary && (summary.passkeys || summary.totp || summary.others));
      return known && people.length > 0 ? [{ state: "good", title: `Everyone has a ${factor}` }] : [];
    });
  }

  function appChecks(ctx: Ctx): Check[] {
    if (apps.all.length === 0) return [{ state: "note", title: "No apps are listed", help: "List them in the apps file to choose who can log in to each one." }];
    const { people, groups } = ctx.directory;
    const unused = apps.all.filter((app) => !people.some((person) => !person.disabled && person.groups.includes(app.group)));
    const left = apps.others(groups).filter((group) => group.startsWith("app-"));
    return [
      { state: "good", title: `${plural(apps.all.length, "app")} listed` },
      ...(unused.length > 0 ? [{ state: "note", title: `Nobody can log in to ${named(unused.map((app) => app.name), "apps")}`, help: "Choose who can on the Apps page." } as const] : []),
      ...(left.length > 0 ? [{ state: "note", title: `${named(left, "groups")} ${left.length === 1 ? "doesn’t" : "don’t"} match any listed app`, help: "Add the app to the apps file, or take people out of the group." } as const] : []),
    ];
  }

  function serverChecks(ctx: Ctx): Check[] {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return [
      ctx.req.headers["x-forwarded-for"]
        ? { state: "good", title: "The log shows where changes come from" }
        : { state: "fix", title: "The log can’t show where changes come from", help: "Have the reverse proxy set X-Forwarded-For to the visitor’s address." },
      /^(Etc\/)?(UTC|GMT)$/.test(zone) ? { state: "note", title: "Times are in UTC", help: "Set TZ to your time zone, such as Europe/Paris. Last days end by it too." } : { state: "good", title: `Times are in ${zone.replaceAll("_", " ")}` },
      ...(alerts ? [] : [{ state: "note", title: "Alerts are off", help: "Set ALERTS_URL_FILE to hear about each change on Slack or ntfy." } as const]),
      ...(alerts?.last?.problem ? [{ state: "fix", title: "Alerts aren’t getting through", help: `The last one failed: ${alerts.service} says ${alerts.last.problem}. Check the address in ALERTS_URL_FILE.` } as const] : []),
    ];
  }

  return routes;
}

/** Up to three names, or how many there are. */
function named(names: string[], many: string): string {
  return names.length > 3 ? `${names.length} ${many}` : listed(names);
}
