import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { makeFixtureDir } from "../../../fixtures/build.ts";
import { parseNotification, readNotification } from "../../../src/providers/authelia/notification.ts";

const sample = readFileSync(new URL("../../../fixtures/notification.txt", import.meta.url), "utf8");

test("reads Authelia's one-time code notification", () => {
  const n = parseNotification(sample);
  assert.ok(n);
  assert.equal(n.code, "K7P4QX2M");
  assert.equal(n.recipientName, "Alex");
  assert.equal(n.recipientAddress, "");
  assert.equal(n.subject, "Confirm your identity");
  assert.equal(n.sourceIp, "100.64.0.10");
  assert.equal(n.dateText, "2026-12-22 21:42:06.501234567 +0000 UTC");
  assert.equal(n.date?.toISOString(), "2026-12-22T21:42:06.501Z");
  const west = parseNotification(sample.replace("21:42:06.501234567 +0000 UTC", "14:42:06.501234567 -0700 MST"));
  assert.equal(west?.date?.toISOString(), "2026-12-22T21:42:06.501Z", "in any time zone");
});

test("a recipient with an email and a name with spaces", () => {
  const n = parseNotification(sample.replace("Recipient: {Alex }", "Recipient: {Jo Ann Smith jo@example.com}"));
  assert.equal(n?.recipientName, "Jo Ann Smith");
  assert.equal(n?.recipientAddress, "jo@example.com");
});

test("an IPv6 source address", () => {
  const n = parseNotification(sample.replace("from 100.64.0.10.", "from 2001:db8::1."));
  assert.equal(n?.sourceIp, "2001:db8::1");
});

test("a notification with no code, such as a password reset link", () => {
  const text = `Date: 2026-12-22 09:00:00.1 +0000 UTC m=+1.0
Recipient: {Robin robin@example.com}
Subject: Reset your password

----------------------------------------

https://auth.example.com/reset-password/step2?token=abc

----------------------------------------
`;
  const n = parseNotification(text);
  assert.equal(n?.code, undefined);
  assert.equal(n?.subject, "Reset your password");
  assert.equal(n?.date?.toISOString(), "2026-12-22T09:00:00.100Z");
});

test("several in one file: the last one wins", () => {
  const second = sample.replace("K7P4QX2M", "ZZZZ9999").replace("21:42:06", "22:00:00");
  assert.equal(parseNotification(sample + second)?.code, "ZZZZ9999");
});

test("nothing that looks like a notification", () => {
  assert.equal(parseNotification(""), undefined);
  assert.equal(parseNotification("hello\nworld\n"), undefined);
});

test("a missing file is told apart from an empty one, which says that codes will show here", async () => {
  const fixture = makeFixtureDir();
  assert.equal(await readNotification(join(fixture.dir, "nope.txt")), undefined);
  writeFileSync(join(fixture.dir, "empty.txt"), "");
  assert.equal(await readNotification(join(fixture.dir, "empty.txt")), null);
  assert.equal((await readNotification(fixture.notificationFile))?.code, "K7P4QX2M");
  writeFileSync(fixture.notificationFile, `${"x".repeat(200 * 1024)}\n${sample}`);
  assert.equal((await readNotification(fixture.notificationFile))?.code, "K7P4QX2M", "reads the end of a large file");
});
