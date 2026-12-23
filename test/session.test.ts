import assert from "node:assert/strict";
import { test } from "node:test";
import { ABSOLUTE_MS, IDLE_MS, LOGIN_MS, sameSecret, SessionStore } from "../src/session.ts";

const user = { id: "alex", sub: "sub-alex", username: "alex" };

test("session IDs and CSRF tokens are 256 random bits, different every time", () => {
  const store = new SessionStore();
  const a = store.create(user);
  const b = store.create(user);
  assert.equal(Buffer.from(a.id, "base64url").length, 32);
  assert.equal(Buffer.from(a.csrf, "base64url").length, 32);
  assert.notEqual(a.id, b.id);
  assert.notEqual(a.csrf, b.csrf);
  assert.notEqual(a.id, a.csrf);
});

test("a session ends after 15 idle minutes", () => {
  let now = 0;
  const store = new SessionStore(() => now);
  const session = store.create(user);
  now += IDLE_MS - 1;
  assert.equal(store.get(session.id), session, "still alive just inside the idle limit");
  now += IDLE_MS - 1;
  assert.equal(store.get(session.id), session, "activity restarted the idle clock");
  now += IDLE_MS + 1;
  assert.equal(store.get(session.id), undefined);
  now = 0;
  assert.equal(store.get(session.id), undefined, "gone for good, not just hidden");
});

test("a session ends 8 hours after sign-in however active it is", () => {
  let now = 0;
  const store = new SessionStore(() => now);
  const session = store.create(user);
  while (now + 10 * 60 * 1000 < ABSOLUTE_MS) {
    now += 10 * 60 * 1000;
    assert.ok(store.get(session.id));
  }
  now = ABSOLUTE_MS + 1;
  assert.equal(store.get(session.id), undefined);
});

test("signing out destroys the session", () => {
  const store = new SessionStore();
  const session = store.create(user);
  store.destroy(session.id);
  assert.equal(store.get(session.id), undefined);
  assert.equal(store.get(undefined), undefined);
  assert.equal(store.get("made-up"), undefined);
});

test("a pending sign-in can be taken once, and only within 10 minutes", () => {
  let now = 0;
  const store = new SessionStore(() => now);
  const login = store.startLogin("state", "nonce", "verifier");
  assert.equal(store.takeLogin(login.id)?.state, "state");
  assert.equal(store.takeLogin(login.id), undefined, "used up");
  const late = store.startLogin("s", "n", "v");
  now += LOGIN_MS + 1;
  assert.equal(store.takeLogin(late.id), undefined);
});

test("sweeping drops expired sessions", () => {
  let now = 0;
  const store = new SessionStore(() => now);
  store.create(user);
  now += IDLE_MS + 1;
  store.sweep();
  assert.equal(store.size, 0);
});

test("secrets compare by value, in constant time", () => {
  assert.equal(sameSecret("abc", "abc"), true);
  assert.equal(sameSecret("abc", "abd"), false);
  assert.equal(sameSecret("abc", "abcd"), false);
  assert.equal(sameSecret("", "abc"), false);
});

test("a sign-in under way outlasts a thousand others started since", () => {
  const store = new SessionStore();
  const { id } = store.startLogin("s", "n", "v");
  for (let i = 0; i < 1000; i++) store.startLogin("s", "n", "v");
  assert.equal(store.takeLogin(id)?.state, "s");
});
