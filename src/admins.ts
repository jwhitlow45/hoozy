import type { Person } from "./provider.ts";

/**
 * Who may use this app: one person named in the settings, everyone in a
 * group, or both. The group is read from the provider with the rest of the
 * directory, never from a token, so someone taken out of it is out at once.
 */
export class Admins {
  /**
   * The person named in the settings. No admin can disable or delete them
   * here or take their last second factor, so there is always a way back in.
   */
  readonly main: string | undefined;
  /** When set, the subject the main admin's ID token must carry as well. */
  readonly #sub: string | undefined;
  readonly group: string | undefined;

  constructor({ user, sub, group }: { user?: string | undefined; sub?: string | undefined; group?: string | undefined }) {
    if (user === undefined && group === undefined) throw new Error("nobody is an admin");
    this.main = user;
    this.#sub = sub;
    this.group = group;
  }

  includes({ username, groups }: Pick<Person, "username" | "groups">): boolean {
    return username === this.main || (this.group !== undefined && groups.includes(this.group));
  }

  /** Whether an ID token's subject is the right one for a username. */
  matches(username: string, sub: string): boolean {
    return username !== this.main || this.#sub === undefined || this.#sub === sub;
  }
}
