import assert from "node:assert/strict";
import { test } from "node:test";
import { APPS } from "../fixtures/build.ts";
import * as check from "../src/validate.ts";

test("usernames: lowercase, digits, dot, dash, underscore, up to 32, no leading symbol", () => {
  for (const good of ["alex", "robin", "a.b-c_d", "0day", "x".repeat(32)]) assert.equal(check.username(good).ok, true, good);
  for (const bad of ["", "Alex", "-j", ".j", "_j", "j j", "j/..", "x".repeat(33), "jé", "j\nk", "<script>"]) assert.equal(check.username(bad).ok, false, JSON.stringify(bad));
  assert.deepEqual(check.username("  robin "), { ok: true, value: "robin" });
  // Each message names the one rule that was broken.
  assert.deepEqual(check.username("Robin"), { ok: false, error: "Use only lowercase letters, digits, dots, dashes and underscores." });
  assert.deepEqual(check.username(".j"), { ok: false, error: "Start with a letter or digit." });
  assert.deepEqual(check.username("x".repeat(33)), { ok: false, error: "Keep it to 32 characters." });
  assert.deepEqual(check.username("j j"), { ok: false, error: "Use only lowercase letters, digits, dots, dashes and underscores." });
});

test("groups are the picked ones and the new ones typed, by the username pattern, deduplicated", () => {
  assert.deepEqual(check.groups(APPS, ["household"], "admins  household,,media", ["household"]), { ok: true, value: ["household", "admins", "media"] });
  assert.deepEqual(check.groups(APPS, [], "", []), { ok: true, value: [] });
  assert.equal(check.groups(APPS, [], "Admins", []).ok, false);
  assert.equal(check.groups(APPS, ["Admins"], "", []).ok, false);
  assert.deepEqual(check.groups(APPS, ["Admins"], "", ["Admins"]), { ok: true, value: ["Admins"] }, "one already in use is kept, whatever its name");
  assert.equal(check.groups(APPS, [], "a;b", []).ok, false);
  assert.equal(check.groups(APPS, [], Array.from({ length: 51 }, (_, i) => `g${i}`).join(" "), []).ok, false);
});

test("an app's group is refused as a group, and only listed apps are apps", () => {
  assert.deepEqual(check.groups(APPS, [], "app-nextcloud", []), { ok: false, error: "“app-nextcloud” is for an app. Pick Nextcloud under Apps instead." });
  assert.equal(check.groups(APPS, ["app-nextcloud"], "", ["app-nextcloud"]).ok, false);
  assert.deepEqual(check.apps(APPS, ["nextcloud", "home-assistant", "nextcloud"]), { ok: true, value: ["app-home-assistant", "app-nextcloud"] });
  assert.deepEqual(check.apps(APPS, []), { ok: true, value: [] });
  assert.equal(check.apps(APPS, ["portainer"]).ok, false);
});

test("display names: required, one line, 64 characters at most", () => {
  assert.deepEqual(check.displayName("  Jo   Ann  "), { ok: true, value: "Jo Ann" });
  assert.equal(check.displayName("").ok, false);
  assert.equal(check.displayName("a".repeat(64)).ok, true);
  assert.equal(check.displayName("a".repeat(65)).ok, false);
  assert.equal(check.displayName("a\u0000b").ok, false);
  for (const bad of ["\ufffe", "\uffff"]) assert.equal(check.displayName(`a${bad}`).ok || check.email(`a${bad}@example.com`).ok, false);
  assert.deepEqual(check.displayName("a\u2028b"), { ok: true, value: "a b" }, "a line separator becomes a space");
  assert.equal(check.displayName("😀".repeat(64)).ok, true, "counted in code points");
});

test("email: optional, one address", () => {
  assert.deepEqual(check.email(""), { ok: true, value: undefined });
  assert.deepEqual(check.email(" alex@example.com "), { ok: true, value: "alex@example.com" });
  for (const bad of ["alex", "j@", "@example.com", "j@example", "j@@example.com", "j @example.com", "alex@example.com, k@example.com", '"alex"@example.com', "j@example.c", `${"a".repeat(250)}@example.com`]) {
    assert.equal(check.email(bad).ok, false, bad);
  }
});

test("new passwords: typed twice, 12 to 128 characters", () => {
  assert.equal(check.newPassword("a".repeat(11), "a".repeat(11)).ok, false);
  assert.equal(check.newPassword("a".repeat(12), "a".repeat(12)).ok, true);
  assert.deepEqual(check.newPassword("a".repeat(12), "b".repeat(12)), { ok: false, error: "The passwords didn’t match. Type both again.", field: "password2" }, "a mismatch belongs to the second field");
  assert.equal(check.newPassword("a".repeat(129), "a".repeat(129)).ok, false);
});
