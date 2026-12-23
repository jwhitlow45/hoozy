import type { Factor } from "./provider.ts";

/**
 * The lockout guard. The admin reaches this app only through the provider, with
 * a second factor, so the app must never take away the admin's account or
 * last second factor: there would be no way back in short of a shell on the
 * server.
 */

export class LockoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LockoutError";
  }
}

export function refuseDisablingAdmin(username: string, adminUser: string): void {
  if (username === adminUser) throw new LockoutError("You can’t disable your own account.");
}

export function refuseDeletingAdmin(username: string, adminUser: string): void {
  if (username === adminUser) throw new LockoutError("You can’t delete your own account.");
}

/** Whether a factor is enough to leave the admin with. Recovery codes and the like run out, so they are not. */
export function lasts(factor: Pick<Factor, "kind">): boolean {
  return factor.kind !== "other";
}

/** Called with how many lasting factors the user would have left after a removal. */
export function refuseLastFactor(username: string, adminUser: string, remaining: number): void {
  if (username === adminUser && remaining < 1) {
    throw new LockoutError("This is your last second factor. Add another one first.");
  }
}
