import { randomInt } from "node:crypto";

/**
 * No 0/O, 1/l/I or other pairs that look alike, since this password is read
 * off a screen and typed on a phone.
 */
const ALPHABET = "abcdefghjkmnpqrstuvwxyzABCDEFGHJKMNPQRSTUVWXYZ23456789";

/**
 * A temporary password: four groups of five, about 115 bits, with dashes so
 * it can be read out in parts.
 */
export function temporaryPassword(): string {
  const groups: string[] = [];
  for (let group = 0; group < 4; group++) {
    let part = "";
    for (let i = 0; i < 5; i++) part += ALPHABET[randomInt(ALPHABET.length)];
    groups.push(part);
  }
  return groups.join("-");
}
