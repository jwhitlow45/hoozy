import assert from "node:assert/strict";
import { test } from "node:test";
import { verify } from "@node-rs/argon2";
import { hashPassword } from "../../../src/providers/authelia/hash.ts";

test("hashes are argon2id PHC strings with Authelia's parameters, a 16-byte salt and a 32-byte key", async () => {
  const phc = await hashPassword("correct horse battery staple");
  const match = /^\$argon2id\$v=19\$m=65536,t=3,p=4\$([A-Za-z0-9+/]+)\$([A-Za-z0-9+/]+)$/.exec(phc);
  assert.ok(match, phc);
  assert.equal(Buffer.from(match[1]!, "base64").length, 16);
  assert.equal(Buffer.from(match[2]!, "base64").length, 32);
  assert.equal(await verify(phc, "correct horse battery staple"), true);
  assert.equal(await verify(phc, "wrong"), false);
  assert.notEqual(await hashPassword("same"), await hashPassword("same"), "a new salt every time");
});
