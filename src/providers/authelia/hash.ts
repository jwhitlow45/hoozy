import { randomBytes } from "node:crypto";
import { hash, type Algorithm, type Options } from "@node-rs/argon2";

// The algorithm is spelled as its numeric value because the package declares
// it as a const enum, which type stripping cannot inline.
const ARGON2ID = 2 as Algorithm;

/**
 * Authelia's own argon2id defaults (4.39: m=65536 KiB, t=3, p=4, a 32-byte
 * key), so a hash made here is the same kind Authelia makes when someone
 * resets their password in its portal.
 */
export const ARGON2_OPTIONS = {
  algorithm: ARGON2ID,
  memoryCost: 65536,
  timeCost: 3,
  parallelism: 4,
  outputLen: 32,
} satisfies Options;

export const SALT_BYTES = 16;

let queue: Promise<unknown> = Promise.resolve();

/**
 * One hash at a time. Each takes 64 MiB, and the container's memory limit is
 * small, so a second request waits for the first rather than doubling that.
 */
export function hashPassword(password: string): Promise<string> {
  const next = queue.then(() => hash(password, { ...ARGON2_OPTIONS, salt: randomBytes(SALT_BYTES) }));
  queue = next.catch(() => undefined);
  return next;
}
