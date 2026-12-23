import assert from "node:assert/strict";
import { test } from "node:test";
import { temporaryPassword } from "../src/passwords.ts";

test("temporary passwords: four groups of five from an alphabet without look-alikes", () => {
  const seen = new Set<string>();
  for (let i = 0; i < 200; i++) {
    const password = temporaryPassword();
    assert.match(password, /^[a-km-np-zA-HJ-NP-Z2-9]{5}(-[a-km-np-zA-HJ-NP-Z2-9]{5}){3}$/);
    assert.doesNotMatch(password, /[01OolIL]/);
    seen.add(password);
  }
  assert.equal(seen.size, 200);
});
