import { sendHtml } from "../http.ts";
import { type Kit, type Route, router } from "../kit.ts";
import * as views from "../views/changes.ts";

/** The log of changes. */
export function changeRoutes({ provider, audit, frame, namesOf, now }: Kit): Route[] {
  const { routes, get } = router();

  get(/^\/log$/, async (ctx) => {
    sendHtml(ctx.res, 200, views.logPage(frame(ctx, "Changes"), await audit.recent(views.LOG_SHOWN + 1), namesOf(ctx.directory), provider.backups !== undefined, now()));
  });

  return routes;
}
