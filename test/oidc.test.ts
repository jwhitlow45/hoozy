import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { LoginRefused, OidcLogin, SCOPES } from "../src/oidc.ts";
import { MockProvider, ORIGIN } from "./helpers.ts";

/**
 * The real openid-client against a local provider that signs real RS256 ID
 * tokens, with one thing wrong at a time.
 */

const provider = new MockProvider();
before(() => provider.start());
after(() => provider.stop());
beforeEach(() => {
  provider.scenario = {};
});

function login(options: { secret?: string; algorithm?: string; secondFactorAmr?: string[] | undefined } = {}): OidcLogin {
  return new OidcLogin(
    {
      issuer: provider.issuer,
      clientId: provider.clientId,
      clientSecret: options.secret ?? provider.clientSecret,
      redirectUri: `${ORIGIN}/auth/callback`,
      algorithm: options.algorithm ?? "RS256",
      secondFactorAmr: "secondFactorAmr" in options ? options.secondFactorAmr : ["mfa"],
    },
    { allowLoopbackHttp: true },
  );
}

/** How many token requests the provider answered with tokens, to show a refusal came from checking them. */
function tokensIssued(): number {
  return provider.tokensIssued;
}

/** Runs the whole round trip and returns what finish() made of it. */
async function signIn(client = login(), tweak: (callback: URL) => void = () => {}) {
  const start = await client.begin();
  const code = provider.issueCode(start.url);
  const callback = new URL(`${ORIGIN}/auth/callback`);
  callback.searchParams.set("code", code);
  callback.searchParams.set("state", start.state);
  tweak(callback);
  return client.finish(callback, start);
}

test("the authorization request asks for a code with PKCE S256, state, nonce and the right scopes", async () => {
  const { url, state, nonce } = await login().begin();
  assert.equal(url.origin + url.pathname, `${provider.issuer}/authorize`);
  assert.equal(url.searchParams.get("response_type"), "code");
  assert.equal(url.searchParams.get("client_id"), "accounts");
  assert.equal(url.searchParams.get("redirect_uri"), `${ORIGIN}/auth/callback`);
  assert.equal(url.searchParams.get("scope"), SCOPES);
  assert.equal(SCOPES, "openid profile");
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  assert.match(url.searchParams.get("code_challenge") ?? "", /^[A-Za-z0-9_-]{43}$/);
  assert.equal(url.searchParams.get("state"), state);
  assert.equal(url.searchParams.get("nonce"), nonce);
  assert.ok(state.length >= 43 && nonce.length >= 43);
});

test("a good sign-in returns who it was, after Basic auth and the PKCE verifier", async () => {
  const user = await signIn();
  assert.deepEqual(user, { sub: "sub-alex", username: "alex" });
  const last = provider.tokenRequests.at(-1);
  assert.match(String(last?.authorization), /^Basic /, "client_secret_basic");
  assert.equal(last?.body.get("client_secret"), null, "the secret is not also in the body");
  assert.ok(last?.body.get("code_verifier"));
});

test("a wrong state is refused", async () => {
  await assert.rejects(signIn(login(), (callback) => callback.searchParams.set("state", "forged")));
});

test("a wrong nonce is refused", async () => {
  provider.scenario = { idToken: { nonce: "replayed" } };
  const issued = tokensIssued();
  await assert.rejects(signIn());
  assert.equal(tokensIssued(), issued + 1, "refused after the provider issued tokens, so the check is the client's");
});

test("a signature from a key Authelia never published is refused", async () => {
  provider.scenario = { wrongKey: true };
  const issued = tokensIssued();
  await assert.rejects(signIn());
  assert.equal(tokensIssued(), issued + 1, "refused after the provider issued tokens, so the check is the client's");
});

test("a token for another client is refused", async () => {
  provider.scenario = { idToken: { aud: ["other-client"], azp: "other-client" } };
  const issued = tokensIssued();
  await assert.rejects(signIn());
  assert.equal(tokensIssued(), issued + 1, "refused after the provider issued tokens, so the check is the client's");
});

test("a token from another issuer is refused", async () => {
  provider.scenario = { idToken: { iss: "https://evil.test" } };
  const issued = tokensIssued();
  await assert.rejects(signIn());
  assert.equal(tokensIssued(), issued + 1, "refused after the provider issued tokens, so the check is the client's");
});

test("an expired token is refused", async () => {
  const past = Math.floor(Date.now() / 1000) - 3600;
  provider.scenario = { idToken: { exp: past, iat: past - 300 } };
  const issued = tokensIssued();
  await assert.rejects(signIn());
  assert.equal(tokensIssued(), issued + 1, "refused after the provider issued tokens, so the check is the client's");
});

test("a sign-in without a second factor is refused", async () => {
  provider.scenario = { idToken: { amr: ["pwd"] } };
  await assert.rejects(signIn(), (error: unknown) => error instanceof LoginRefused && /second factor/.test(error.message));
  provider.scenario = { idToken: { amr: undefined } };
  await assert.rejects(signIn(), LoginRefused);
});

test("an answer that doesn't name anyone is refused", async () => {
  for (const preferred_username of [undefined, "", 7]) {
    provider.scenario = { userinfo: { preferred_username } };
    await assert.rejects(signIn());
  }
});

test("userinfo for a different subject than the ID token is refused", async () => {
  provider.scenario = { userinfo: { sub: "sub-robin" } };
  const issued = tokensIssued();
  await assert.rejects(signIn());
  assert.equal(tokensIssued(), issued + 1, "refused after the provider issued tokens, so the check is the client's");
});

test("a wrong client secret is refused by the provider", async () => {
  await assert.rejects(signIn(login({ secret: "wrong" })));
});

test("plain http is allowed only for a loopback test issuer", () => {
  const remote = new OidcLogin(
    { issuer: "http://auth.example.com", clientId: "accounts", clientSecret: "x", redirectUri: `${ORIGIN}/auth/callback`, algorithm: "RS256", secondFactorAmr: ["mfa"] },
    { allowLoopbackHttp: true },
  );
  return assert.rejects(remote.begin(), /https|HTTP|protocol/i);
});

test("which amr values prove a second factor is a setting, and turning the check off takes no value at all", async () => {
  provider.scenario = { idToken: { amr: ["hwk"] } };
  await assert.rejects(signIn(), LoginRefused);
  assert.equal((await signIn(login({ secondFactorAmr: ["mfa", "hwk"] }))).username, "alex");
  provider.scenario = { idToken: { amr: undefined } };
  await assert.rejects(signIn(login({ secondFactorAmr: ["mfa", "hwk"] })), LoginRefused);
  await assert.rejects(signIn(login({ secondFactorAmr: [] })), LoginRefused);
  assert.equal((await signIn(login({ secondFactorAmr: undefined }))).username, "alex");
});

test("a token signed with another algorithm than the one configured is refused", async () => {
  const before = tokensIssued();
  await assert.rejects(signIn(login({ algorithm: "ES256" })));
  assert.equal(tokensIssued(), before + 1, "the token was issued, and refused here");
});
