import type { Admins } from "./admins.ts";
import type { Factor, Person } from "./provider.ts";

/**
 * The lockout guard. Admins reach this app only through the provider, with a
 * second factor, so the app must never take away the account or the last
 * second factor of the admin at the page or of the main admin: there could
 * be no way back in short of a shell on the server. Two admins can't remove
 * each other either, as changes run one at a time and each checks first that
 * whoever asks is still an admin.
 */

export class LockoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LockoutError";
  }
}

/** Whether someone must keep a way in: the admin asking, or the main one. */
export function mustKeep(username: string, actor: string, admins: Admins): boolean {
  return username === actor || username === admins.main;
}

export function refuseLockout(username: string, actor: string, admins: Admins, what: "disable" | "delete"): void {
  if (username === actor) throw new LockoutError(`You can’t ${what} your own account.`);
  if (username === admins.main) throw new LockoutError(`You can’t ${what} the main admin.`);
}

/** Refuses to go back to accounts that don't have both of them, able to sign in, still an admin, and in the admins' group if they are now. */
export function refuseWithoutAdmins(people: Member[], now: Member[], actor: string, admins: Admins): void {
  for (const username of new Set([actor, ...(admins.main === undefined ? [] : [admins.main])])) {
    const person = people.find((p) => p.username === username);
    const current = now.find((p) => p.username === username);
    if (person && !person.disabled && admins.includes(person) && !(current && leavesAdmins(current, person.groups, admins))) continue;
    throw new LockoutError(`That backup could lock ${username === actor ? "you" : "the main admin"} out: ${username === actor ? "your" : "their"} account or groups were different then.`);
  }
}

type Member = Pick<Person, "username" | "groups" | "disabled">;

/**
 * Whether a change of groups takes someone out of the admins' group. The main
 * admin doesn't need it here, but the provider may let people into this app
 * by that same group.
 */
export function leavesAdmins(person: Pick<Person, "groups">, groups: string[], { group }: Admins): boolean {
  return group !== undefined && person.groups.includes(group) && !groups.includes(group);
}

/** Whether a factor is enough to leave an admin with. Recovery codes and the like run out, so they are not. */
export function lasts(factor: Pick<Factor, "kind">): boolean {
  return factor.kind !== "other";
}

/**
 * Called with how many lasting factors someone would have left after a
 * removal, by the adapters, as close to the removal as they can count them.
 */
export function refuseLastFactor(keepOne: boolean, remaining: number): void {
  if (keepOne && remaining < 1) throw new LockoutError("This account must keep a second factor, and that’s the last one.");
}
