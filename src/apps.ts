import { readFileSync } from "node:fs";
import { parse } from "yaml";
import type { Html } from "./html.ts";
import { ICONS, type IconName } from "./icons.ts";
import { NAME } from "./names.ts";

/**
 * The apps a person can be let into, one by one, read from a file.
 *
 * Access is membership of a group, such as app-sonarr, kept by the provider
 * with the person's other groups. The provider's own rules ask for that
 * group before it signs anyone in to the app. So this dashboard never
 * touches the provider's configuration, and an app listed here does nothing
 * until the provider has the rule that asks for its group (see the README).
 */
export interface App {
  id: string;
  name: string;
  group: string;
  icon: Html;
  /**
   * The provider is asked on every request to the app, as with forward auth,
   * so access ends at once. Other apps ask only when someone signs in, and
   * an open session in the app goes on until it ends.
   */
  everyRequest: boolean;
}

export class AppsFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AppsFileError";
  }
}

export class AppList {
  /** By name, whatever their order in the file. */
  readonly all: readonly App[];

  constructor(apps: readonly App[] = []) {
    this.all = apps.toSorted((a, b) => a.name.localeCompare(b.name, "en", { sensitivity: "base", numeric: true }));
  }

  /** The apps these groups let someone into. */
  of(groups: readonly string[]): App[] {
    return this.all.filter((app) => groups.includes(app.group));
  }

  /** The groups that are not an app's, so one left over from an app no longer listed still shows. */
  others(groups: readonly string[]): string[] {
    return groups.filter((group) => !this.all.some((app) => app.group === group));
  }
}

const KEYS = ["name", "id", "group", "icon", "checked"];

/** Reads the apps from YAML text. Anything unclear stops the server at start rather than showing the wrong access. */
export function parseApps(text: string): AppList {
  let root: unknown;
  try {
    root = parse(text, { uniqueKeys: true, strict: true, prettyErrors: false });
  } catch (error) {
    throw new AppsFileError(`not valid YAML: ${(error as Error).message}`);
  }
  if (root === null || root === undefined) return new AppList();
  const list = typeof root === "object" && !Array.isArray(root) ? (root as Record<string, unknown>).apps : undefined;
  if (list === null) return new AppList();
  if (!Array.isArray(list)) throw new AppsFileError("it needs a list under `apps`");

  const apps = list.map((entry: unknown, index): App => {
    const at = `app ${index + 1}`;
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) throw new AppsFileError(`${at} is not a set of keys`);
    const fields = entry as Record<string, unknown>;
    const unknown = Object.keys(fields).find((key) => !KEYS.includes(key));
    if (unknown !== undefined) throw new AppsFileError(`${at} has an unknown key, ${unknown}`);
    const text = (key: string): string | undefined => {
      const value = fields[key];
      if (value === undefined || value === null) return undefined;
      if (typeof value !== "string" || !value.trim()) throw new AppsFileError(`${at}: ${key} must be text`);
      return value.trim();
    };
    const name = text("name");
    if (!name) throw new AppsFileError(`${at} has no name`);
    const id = text("id") ?? name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
    if (!NAME.test(id)) throw new AppsFileError(`${name}: give it an id of lowercase letters, digits and dashes`);
    const icon = text("icon") ?? "app";
    if (!Object.hasOwn(ICONS, icon)) throw new AppsFileError(`${name}: no icon is called ${icon}. There is ${Object.keys(ICONS).join(", ")}`);
    const checked = text("checked") ?? "sign-in";
    if (checked !== "sign-in" && checked !== "every-request") throw new AppsFileError(`${name}: checked must be sign-in or every-request`);
    return { id, name, group: text("group") ?? `app-${id}`, icon: ICONS[icon as IconName], everyRequest: checked === "every-request" };
  });
  for (const key of ["id", "group"] as const) {
    const twice = apps.find((app, index) => apps.findIndex((other) => other[key] === app[key]) !== index);
    if (twice) throw new AppsFileError(`two apps have the ${key} ${twice[key]}`);
  }
  return new AppList(apps);
}

/** The apps from a file, or none when there is no such file. */
export function loadApps(path: string): AppList {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return new AppList();
    throw new AppsFileError(`it can't be read (${(error as NodeJS.ErrnoException).code})`);
  }
  return parseApps(text);
}
