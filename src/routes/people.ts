import { day } from "../format.ts";
import { leavesAdmins, mustKeep, refuseLockout } from "../guard.ts";
import { HttpError, sendHtml } from "../http.ts";
import { CONFLICT, type Ctx, type Kit, type Route, router } from "../kit.ts";
import { temporaryPassword } from "../passwords.ts";
import { type Ban, ConflictError, type Directory, EmailTakenError, type NewPerson, type Outcome, type Person, ProviderError, TakenError } from "../provider.ts";
import { cleanQuery, search } from "../search.ts";
import * as check from "../validate.ts";
import { type Confirm, confirmPage, type FieldErrors, personPath } from "../views/page.ts";
import * as views from "../views/people.ts";

const LAST_DAY_UNSAVED = "but their last day couldn’t be saved. Set it again from Edit";

function sameList(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((item, i) => item === b[i]);
}

/** The people list, one person's page, and every change to one. */
export function peopleRoutes(kit: Kit): Route[] {
  const { provider, apps: appList, admins, audit, endDates, site, now, log, frame, done, refuse, record, recordAdmin, recordApps, sentence, personIn, isMe, keepOne, attempt, needsOwnFactor, endSessions, field } = kit;
  const { routes, get, post } = router();

  function accessFrom(ctx: Ctx): views.AccessFormValues {
    return { groups: ctx.form.getAll("group"), newGroups: field(ctx, "newgroups"), apps: ctx.form.getAll("app") };
  }

  /** A last day from a form. The form for an admin has no such field. */
  function lastDay(raw: string, username: string, groups: string[]): check.Checked<string | undefined> {
    const checked = check.lastDay(raw, now());
    if (checked.ok && checked.value && admins.includes({ username, groups })) return { ok: false, error: "An admin can’t have a last day." };
    return checked;
  }

  /** Every group there is, apart from the apps' own, and the admins' group even before anyone is in it. */
  function plainGroups(directory: Directory): string[] {
    return appList.others([...new Set([...directory.groups, ...(admins.group === undefined ? [] : [admins.group])])]);
  }

  get(/^\/$/, async (ctx) => {
    const { people } = ctx.directory;
    const query = cleanQuery(ctx.query.get("q") ?? "");
    const found = search(query, people, appList);
    const [overview, recent] = await Promise.all([provider.overview(ctx.directory), audit.recent(6)]);
    sendHtml(ctx.res, 200, views.homePage(frame(ctx, "People"), site, { people, query, found, endDates, overview, recent, me: ctx.me.username, now: now() }));
  });

  /** Saves someone's last day after the rest of a change to them. Returns what to say if that failed. */
  async function saveLastDay(ctx: Ctx, person: Pick<Person, "id" | "username" | "displayname">, until: string | undefined): Promise<string | undefined> {
    if (endDates.of(person.id) === until) return undefined;
    try {
      await endDates.set(person.id, until);
    } catch (error) {
      log(`last day of ${person.username}: ${(error as Error).message}`);
      return LAST_DAY_UNSAVED;
    }
    await (until ? record(ctx, "last-day", person, day(until, now())) : record(ctx, "no-last-day", person));
    return undefined;
  }

  // ------------------------------------------------------------- adding
  // The form lives outside /people/, so /people/<name> always means that
  // person, even one whose username is "new".

  get(/^\/add$/, async (ctx) => {
    sendHtml(ctx.res, 200, views.addPage(frame(ctx, "Add person"), site, ctx.directory.version, plainGroups(ctx.directory), { username: "", displayname: "", email: "", groups: [], newGroups: "", apps: [], until: "", mode: "temporary" }, {}));
  });

  post(/^\/add$/, async (ctx) => {
    const current = ctx.directory;
    const values: views.PersonFormValues = {
      username: field(ctx, "username"),
      displayname: field(ctx, "displayname"),
      email: field(ctx, "email"),
      ...accessFrom(ctx),
      until: field(ctx, "until"),
      mode: field(ctx, "mode") === "typed" ? "typed" : "temporary",
    };
    const byLink = provider.features.credential === "link";
    const username = check.username(values.username);
    const displayname = check.displayName(values.displayname);
    const email = check.email(values.email);
    const groups = check.groups(appList, values.groups, values.newGroups, plainGroups(current));
    const apps = check.apps(appList, values.apps);
    const until = lastDay(values.until, username.ok ? username.value : "", groups.ok ? groups.value : []);
    const password = values.mode === "typed" && !byLink ? check.newPassword(field(ctx, "password"), field(ctx, "password2")) : ({ ok: true, value: temporaryPassword() } as const);
    const errors: FieldErrors = {
      username: username.ok ? undefined : username.error,
      displayname: displayname.ok ? undefined : displayname.error,
      email: email.ok ? undefined : email.error,
      groups: groups.ok ? undefined : groups.error,
      apps: apps.ok ? undefined : apps.error,
      until: until.ok ? undefined : until.error,
      ...(password.ok ? {} : { [password.field]: password.error }),
    };
    const show = async (status: number, extra: FieldErrors) => {
      const directory = await provider.directory();
      sendHtml(ctx.res, status, views.addPage(frame(ctx, "Add person"), site, directory.version, plainGroups(directory), values, { ...errors, ...extra }));
    };
    if (!username.ok || !displayname.ok || !email.ok || !groups.ok || !apps.ok || !until.ok || !password.ok) return show(422, {});

    if (current.people.some((p) => p.username === username.value)) return show(422, { username: "That username is taken." });
    if (current.version !== field(ctx, "version")) return show(409, { form: CONFLICT });

    const person: NewPerson = {
      username: username.value,
      displayname: displayname.value,
      email: email.value,
      groups: [...groups.value, ...apps.value],
      password: byLink ? undefined : password.value,
      temporary: values.mode === "temporary",
    };
    let outcome: Outcome;
    try {
      outcome = await provider.add(person, field(ctx, "version"));
    } catch (error) {
      if (error instanceof TakenError) return show(422, { username: error.message });
      if (error instanceof ConflictError) return show(409, { form: CONFLICT });
      if (error instanceof ProviderError) {
        if (error.log) log(error.log);
        return error instanceof EmailTakenError ? show(422, { email: error.message }) : show(503, { form: error.message });
      }
      throw error;
    }
    await record(ctx, "add", person, outcome.detail);
    await recordAdmin(ctx, person, [], person.groups);
    await recordApps(ctx, person, [], person.groups);
    // Their ID is the provider's to give. Without a last day this still clears one kept from someone before with the same ID.
    const { people } = await provider.directory().catch((error: Error) => {
      log(`after adding ${person.username}: ${(error instanceof ProviderError && error.log) || error.message}`);
      return { people: [] };
    });
    const added = people.find((p) => p.username === person.username);
    const unsaved = added ? await saveLastDay(ctx, added, until.value) : until.value && LAST_DAY_UNSAVED;
    if (unsaved) outcome = { ...outcome, note: unsaved };
    const path = personPath(person.username);
    // The link is made from its own page, so a reload here can't make another.
    if (byLink) return done(ctx, path, sentence(`Added ${person.displayname}`, { ...outcome, note: outcome.note ?? "but they can’t sign in until you give them a sign\u2011in link" }));
    if (person.temporary) {
      if (outcome.note) ctx.session.flash = { kind: "good", text: sentence("Added", outcome) };
      // Shown in this response and never stored, so it appears exactly once.
      // A reload would post again and be refused, as the username is taken now.
      sendHtml(ctx.res, 200, views.temporaryPasswordPage(frame(ctx, "Added"), site, person, password.value, true));
      return;
    }
    done(ctx, path, sentence(`Added ${person.displayname}`, outcome));
  });

  // ------------------------------------------------------------- one person

  get(/^\/people\/([^/]+)$/, async (ctx, [raw = ""]) => {
    const person = personIn(ctx.directory, raw);
    const details = await provider.details(person);
    sendHtml(ctx.res, 200, views.personPage(frame(ctx, person.displayname), site, { person, details, until: endDates.of(person.id), me: ctx.me.username, now: now() }));
  });

  get(/^\/people\/([^/]+)\/sign-ins$/, async (ctx, [raw = ""]) => {
    const person = personIn(ctx.directory, raw);
    const asked = ctx.query.get("page") ?? "1";
    if (!/^[1-9][0-9]{0,3}$/.test(asked)) throw new HttpError(404, "There’s nothing here.");
    const page = Number(asked);
    const history = await provider.signIns(person, page);
    sendHtml(ctx.res, 200, views.signInsPage(frame(ctx, `Sign\u2011ins for ${person.displayname}`), site, person, history, page, now()));
  });

  function showEdit(ctx: Ctx, status: number, person: Person, directory: Directory, values: views.DetailsFormValues, errors: FieldErrors): void {
    // One that comes back with a mistake in it is still as old as it was, and has to be refused if something changed since.
    const drawn = status === 422 ? { version: field(ctx, "version"), until: field(ctx, "had-until") } : { version: person.version, until: endDates.of(person.id) ?? "" };
    sendHtml(ctx.res, status, views.editPage(frame(ctx, "Edit details"), site, person, plainGroups(directory), values, drawn, errors));
  }

  get(/^\/people\/([^/]+)\/edit$/, async (ctx, [raw = ""]) => {
    const person = personIn(ctx.directory, raw);
    const values = { displayname: person.displayname, email: person.email ?? "", groups: appList.others(person.groups), newGroups: "", apps: appList.of(person.groups).map((app) => app.id), until: endDates.of(person.id) ?? "" };
    showEdit(ctx, 200, person, ctx.directory, values, {});
  });

  post(/^\/people\/([^/]+)\/edit$/, async (ctx, [raw = ""]) => {
    const person = personIn(ctx.directory, raw);
    const values = { displayname: field(ctx, "displayname"), email: field(ctx, "email"), ...accessFrom(ctx), until: field(ctx, "until") };
    const displayname = check.displayName(values.displayname);
    const email = check.email(values.email);
    const groups = check.groups(appList, values.groups, values.newGroups, plainGroups(ctx.directory));
    const apps = check.apps(appList, values.apps);
    const until = lastDay(values.until, person.username, groups.ok ? groups.value : []);
    if (!displayname.ok || !email.ok || !groups.ok || !apps.ok || !until.ok) {
      const errors = { displayname: displayname.ok ? undefined : displayname.error, email: email.ok ? undefined : email.error, groups: groups.ok ? undefined : groups.error, apps: apps.ok ? undefined : apps.error, until: until.ok ? undefined : until.error };
      return showEdit(ctx, 422, person, ctx.directory, values, errors);
    }
    // The groups they keep stay in the order they had, so a save changes only what it means to.
    const wanted = [...groups.value, ...apps.value];
    const after = [...person.groups.filter((group) => wanted.includes(group)), ...wanted.filter((group) => !person.groups.includes(group))];
    if (leavesAdmins(person, after, admins) && mustKeep(person.username, ctx.me.username, admins)) {
      const groups = person.username === admins.main ? `The main admin stays in ${admins.group}.` : `You can’t take yourself out of ${admins.group}. Another admin can.`;
      return showEdit(ctx, 422, person, ctx.directory, values, { groups });
    }
    const edited = displayname.value !== person.displayname || email.value !== person.email || !sameList(appList.others(after), appList.others(person.groups));
    await attempt(ctx, personPath(person.username), async () => {
      if (leavesAdmins(person, after, admins)) await needsOwnFactor(ctx, [person]);
      try {
        // The version is the provider's, and says nothing of the last day kept here.
        if (field(ctx, "had-until") !== (endDates.of(person.id) ?? "")) throw new ConflictError();
        // The provider has nothing to save when only their last day changed.
        if (!edited && sameList(after, person.groups)) {
          if (field(ctx, "version") !== person.version) throw new ConflictError();
        } else await provider.update(person, { displayname: displayname.value, email: email.value, groups: after }, field(ctx, "version"));
      } catch (error) {
        if (error instanceof EmailTakenError) {
          if (error.log) log(error.log);
          return showEdit(ctx, 422, person, ctx.directory, values, { email: error.message });
        }
        if (!(error instanceof ConflictError)) throw error;
        // The form is shown again with what was typed, against the current version.
        const fresh = await provider.directory();
        return showEdit(ctx, 409, personIn(fresh, raw), fresh, values, { form: CONFLICT });
      }
      const target = { id: person.id, username: person.username, displayname: displayname.value };
      if (edited) await record(ctx, "edit", target);
      await recordAdmin(ctx, target, person.groups, after);
      await recordApps(ctx, target, person.groups, after);
      const unsaved = await saveLastDay(ctx, target, until.value);
      if (unsaved) return refuse(ctx, personPath(person.username), sentence("Saved the rest", { note: unsaved }));
      done(ctx, personPath(person.username), "Saved.");
    });
  });

  if (provider.features.credential === "password") {
    get(/^\/people\/([^/]+)\/password$/, async (ctx, [raw = ""]) => {
      const person = personIn(ctx.directory, raw);
      sendHtml(ctx.res, 200, views.passwordPage(frame(ctx, "Set password"), person, person.version, isMe(ctx, person), {}));
    });

    post(/^\/people\/([^/]+)\/password$/, async (ctx, [raw = ""]) => {
      const person = personIn(ctx.directory, raw);
      const password = check.newPassword(field(ctx, "password"), field(ctx, "password2"));
      if (!password.ok) {
        sendHtml(ctx.res, 422, views.passwordPage(frame(ctx, "Set password"), person, field(ctx, "version"), isMe(ctx, person), { [password.field]: password.error }));
        return;
      }
      if (person.version !== field(ctx, "version")) {
        sendHtml(ctx.res, 409, views.passwordPage(frame(ctx, "Set password"), person, person.version, isMe(ctx, person), { form: CONFLICT }));
        return;
      }
      await attempt(ctx, personPath(person.username), async () => {
        await needsOwnFactor(ctx, [person]);
        await provider.setPassword(person, password.value, false, field(ctx, "version"));
        endSessions(ctx, person);
        await record(ctx, "set-password", person);
        done(ctx, personPath(person.username), "Password set.");
      });
    });

    get(/^\/people\/([^/]+)\/temporary-password$/, async (ctx, [raw = ""]) => {
      const person = personIn(ctx.directory, raw);
      sendHtml(
        ctx.res,
        200,
        confirmPage(frame(ctx, "Generate temporary password"), {
          title: "Generate a temporary password?",
          message: `${isMe(ctx, person) ? "Your" : "Their"} current password will stop working. You’ll see the new one only once.`,
          action: personPath(person.username, "/temporary-password"),
          button: "Generate temporary password",
          gentle: true,
          backHref: personPath(person.username),
          backLabel: person.displayname,
          version: person.version,
        }),
      );
    });

    post(/^\/people\/([^/]+)\/temporary-password$/, async (ctx, [raw = ""]) => {
      const person = personIn(ctx.directory, raw);
      const password = temporaryPassword();
      await attempt(ctx, personPath(person.username), async () => {
        await needsOwnFactor(ctx, [person]);
        await provider.setPassword(person, password, true, field(ctx, "version"));
        endSessions(ctx, person);
        await record(ctx, "temporary-password", person);
        sendHtml(ctx.res, 200, views.temporaryPasswordPage(frame(ctx, "Temporary password"), site, person, password, false));
      });
    });
  } else {
    post(/^\/people\/([^/]+)\/sign-in-link$/, async (ctx, [raw = ""]) => {
      const person = personIn(ctx.directory, raw);
      await attempt(ctx, personPath(person.username), async () => {
        if (!provider.signInLink) throw new Error(`${provider.name} makes no sign-in links`);
        const link = await provider.signInLink(person);
        await record(ctx, "sign-in-link", person);
        // Shown in this response and never stored, like a temporary password.
        sendHtml(ctx.res, 200, views.linkPage(frame(ctx, "Sign\u2011in link"), person, link, now()));
      });
    });
  }

  for (const disabled of [true, false]) {
    post(new RegExp(`^/people/([^/]+)/${disabled ? "disable" : "enable"}$`), async (ctx, [raw = ""]) => {
      const person = personIn(ctx.directory, raw);
      await attempt(ctx, personPath(person.username), async () => {
        if (disabled) {
          refuseLockout(person.username, ctx.me.username, admins, "disable");
          await needsOwnFactor(ctx, [person]);
        }
        await provider.setDisabled(person, disabled, field(ctx, "version"));
        endSessions(ctx, person);
        await record(ctx, disabled ? "disable" : "enable", person);
        done(ctx, personPath(person.username), `${disabled ? "Disabled" : "Enabled"} ${person.displayname}.`);
      });
    });
  }

  function deleteConfirm(person: Person, version: string, error?: string): Confirm {
    return {
      title: "Delete this person?",
      message: `Their account and second factors will be deleted. This can’t be undone. ${provider.features.deleteWarning}`,
      action: personPath(person.username, "/delete"),
      button: "Delete person",
      backHref: personPath(person.username),
      backLabel: person.displayname,
      typeToConfirm: person.username,
      version,
      error,
    };
  }

  get(/^\/people\/([^/]+)\/delete$/, async (ctx, [raw = ""]) => {
    const person = personIn(ctx.directory, raw);
    await attempt(ctx, personPath(person.username), async () => {
      refuseLockout(person.username, ctx.me.username, admins, "delete");
      sendHtml(ctx.res, 200, confirmPage(frame(ctx, "Delete person"), deleteConfirm(person, person.version)));
    });
  });

  post(/^\/people\/([^/]+)\/delete$/, async (ctx, [raw = ""]) => {
    const person = personIn(ctx.directory, raw);
    if (field(ctx, "confirm").trim() !== person.username) {
      sendHtml(ctx.res, 422, confirmPage(frame(ctx, "Delete person"), deleteConfirm(person, field(ctx, "version"), "That doesn’t match. Type it exactly as shown.")));
      return;
    }
    await attempt(ctx, personPath(person.username), async () => {
      refuseLockout(person.username, ctx.me.username, admins, "delete");
      await needsOwnFactor(ctx, [person]);
      const outcome = await provider.remove(person, field(ctx, "version"));
      endSessions(ctx, person);
      await record(ctx, "delete", person, outcome.detail);
      // Left behind it would do nothing, unless someone else is given the same ID.
      await endDates.set(person.id, undefined).catch((error: Error) => log(`last day of ${person.username}: ${error.message}`));
      const report = outcome.note?.startsWith("but ") ? refuse : done;
      report(ctx, "/", sentence(`Deleted ${person.displayname}`, outcome));
    });
  });

  // ------------------------------------------------------------- second factors

  function factorId(raw: string): string {
    try {
      return decodeURIComponent(raw);
    } catch {
      throw new HttpError(404, "There is no such second factor.");
    }
  }

  get(/^\/people\/([^/]+)\/factors\/([^/]+)\/delete$/, async (ctx, [raw = "", rawId = ""]) => {
    const person = personIn(ctx.directory, raw);
    const id = factorId(rawId);
    const factor = (await provider.details(person)).factors?.find((f) => f.id === id);
    if (!factor) throw new HttpError(404, "There is no such second factor.");
    const what = views.factorWord(factor);
    sendHtml(
      ctx.res,
      200,
      confirmPage(frame(ctx, `Remove ${what}`), {
        title: `Remove ${what}?`,
        message: factor.kind === "totp" ? `${isMe(ctx, person) ? "Your" : "Their"} authenticator app codes will stop working. This can’t be undone.` : `“${factor.name}” will stop working. This can’t be undone.`,
        action: personPath(person.username, `/factors/${encodeURIComponent(factor.id)}/delete`),
        button: `Remove ${what}`,
        backHref: personPath(person.username),
        backLabel: person.displayname,
      }),
    );
  });

  post(/^\/people\/([^/]+)\/factors\/([^/]+)\/delete$/, async (ctx, [raw = "", rawId = ""]) => {
    const person = personIn(ctx.directory, raw);
    const id = factorId(rawId);
    await attempt(ctx, personPath(person.username), async () => {
      await needsOwnFactor(ctx, [person]);
      const factor = await provider.removeFactor(person, id, keepOne(ctx, person));
      endSessions(ctx, person);
      await record(ctx, factor.kind === "totp" ? "delete-totp" : factor.kind === "passkey" ? "delete-passkey" : "delete-factor", person, factor.kind === "totp" ? undefined : factor.name);
      done(ctx, personPath(person.username), factor.kind === "totp" ? "Removed the authenticator app." : `Removed ${views.factorWord(factor)} “${factor.name}”.`);
    });
  });

  get(/^\/people\/([^/]+)\/passkeys\/delete$/, async (ctx, [raw = ""]) => {
    const person = personIn(ctx.directory, raw);
    const count = (await provider.details(person)).factors?.filter((factor) => factor.kind === "passkey").length ?? 0;
    if (count === 0) return refuse(ctx, personPath(person.username), "There are no passkeys to remove.");
    sendHtml(
      ctx.res,
      200,
      confirmPage(frame(ctx, "Remove all passkeys"), {
        title: "Remove all passkeys?",
        message: `All ${count} of ${isMe(ctx, person) ? "your" : "their"} passkeys will stop working. This can’t be undone.`,
        action: personPath(person.username, "/passkeys/delete"),
        button: "Remove all passkeys",
        backHref: personPath(person.username),
        backLabel: person.displayname,
      }),
    );
  });

  post(/^\/people\/([^/]+)\/passkeys\/delete$/, async (ctx, [raw = ""]) => {
    const person = personIn(ctx.directory, raw);
    await attempt(ctx, personPath(person.username), async () => {
      await needsOwnFactor(ctx, [person]);
      const count = await provider.removePasskeys(person, keepOne(ctx, person));
      endSessions(ctx, person);
      await record(ctx, "delete-passkeys", person, String(count));
      done(ctx, personPath(person.username), `Removed ${count === 1 ? "1 passkey" : `${count} passkeys`}.`);
    });
  });

  // ------------------------------------------------------------- bans

  post(/^\/bans\/(user|ip)\/([A-Za-z0-9-]{1,64})\/lift$/, async (ctx, [kind = "", id = ""]) => {
    await attempt(ctx, "/", async () => {
      const target = await provider.liftBan(kind as Ban["kind"], id);
      // A user ban names the person, an address ban only the address.
      const person = kind === "user" ? ctx.directory.people.find((p) => p.username === target) : undefined;
      await record(ctx, "lift-ban", person ?? target, kind);
      done(ctx, "/", `Lifted the ban on ${person?.displayname ?? target}.`);
    });
  });

  return routes;
}
