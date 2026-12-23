import * as client from "openid-client";
import type { SignedInUser } from "./session.ts";

/**
 * Sign-in through the provider with OpenID Connect: the authorization code
 * flow with PKCE (S256), state and nonce, as a confidential client that sends
 * its secret with HTTP Basic auth. Nothing here knows which provider it is.
 *
 * openid-client checks the ID token's issuer, audience, expiry, issue time
 * and nonce. Non-repudiation checks are turned on as well, so it also checks
 * the signature against the provider's published keys. By default it would
 * trust TLS to the token endpoint instead, and the ask here is to verify the
 * signature too.
 *
 * Not every provider puts profile claims in the ID token, so the username
 * comes from the userinfo endpoint. openid-client refuses a
 * userinfo response whose subject differs from the ID token's, which ties
 * the username to the signed token.
 */

/** Only what the sign-in needs: the subject, and the username from the profile. */
export const SCOPES = "openid profile";

/** The sign-in was refused. The message is safe to show. */
export class LoginRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LoginRefused";
  }
}

export interface PendingChecks {
  state: string;
  nonce: string;
  codeVerifier: string;
}

export interface LoginStart extends PendingChecks {
  url: URL;
}

/** What the app needs from a sign-in provider. The development server swaps in its own. */
export interface Login {
  begin(): Promise<LoginStart>;
  finish(callbackUrl: URL, checks: PendingChecks): Promise<SignedInUser>;
}

export interface OidcSettings {
  issuer: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  /** The one algorithm an ID token may be signed with. */
  algorithm: string;
  /** Any one of these in `amr` proves a second factor. Undefined turns the check off. */
  secondFactorAmr: string[] | undefined;
  adminUser: string;
  adminSub: string | undefined;
}

export class OidcLogin implements Login {
  readonly #settings: OidcSettings;
  readonly #allowHttp: boolean;
  #config: Promise<client.Configuration> | undefined;

  /**
   * `allowLoopbackHttp` exists only for the tests' local mock provider. It
   * takes effect only for an issuer on 127.0.0.1, so it cannot weaken a real
   * deployment even if something passed it, and the server's entry point
   * never does.
   */
  constructor(settings: OidcSettings, options: { allowLoopbackHttp?: boolean } = {}) {
    this.#settings = settings;
    this.#allowHttp = options.allowLoopbackHttp === true && new URL(settings.issuer).hostname === "127.0.0.1";
  }

  /** Discovery runs on first use and again after a failure, so the app can start while the provider is down. */
  #configuration(): Promise<client.Configuration> {
    this.#config ??= client
      .discovery(
        new URL(this.#settings.issuer),
        this.#settings.clientId,
        { id_token_signed_response_alg: this.#settings.algorithm },
        client.ClientSecretBasic(this.#settings.clientSecret),
        { execute: this.#allowHttp ? [client.allowInsecureRequests, client.enableNonRepudiationChecks] : [client.enableNonRepudiationChecks] },
      )
      .catch((error: unknown) => {
        this.#config = undefined;
        throw error;
      });
    return this.#config;
  }

  async begin(): Promise<LoginStart> {
    const config = await this.#configuration();
    const codeVerifier = client.randomPKCECodeVerifier();
    const state = client.randomState();
    const nonce = client.randomNonce();
    const url = client.buildAuthorizationUrl(config, {
      redirect_uri: this.#settings.redirectUri,
      scope: SCOPES,
      response_type: "code",
      code_challenge: await client.calculatePKCECodeChallenge(codeVerifier),
      code_challenge_method: "S256",
      state,
      nonce,
    });
    return { url, state, nonce, codeVerifier };
  }

  async finish(callbackUrl: URL, checks: PendingChecks): Promise<SignedInUser> {
    const config = await this.#configuration();
    let tokens;
    try {
      tokens = await client.authorizationCodeGrant(config, callbackUrl, {
        pkceCodeVerifier: checks.codeVerifier,
        expectedState: checks.state,
        expectedNonce: checks.nonce,
        idTokenExpected: true,
      });
    } catch (error) {
      if (error instanceof client.AuthorizationResponseError && error.error === "access_denied") {
        throw new LoginRefused("You weren’t allowed to sign in here.");
      }
      throw error;
    }
    const claims = tokens.claims();
    if (!claims) throw new LoginRefused("The answer had no ID token.");

    // RFC 8176: how the person proved who they are, as signed by the provider.
    const amr: unknown = claims.amr;
    const accepted = this.#settings.secondFactorAmr;
    if (accepted !== undefined && !(Array.isArray(amr) && accepted.some((value) => amr.includes(value)))) {
      throw new LoginRefused("Sign in with a second factor, such as a passkey.");
    }
    if (this.#settings.adminSub !== undefined && claims.sub !== this.#settings.adminSub) {
      throw new LoginRefused("Only the admin can use this page.");
    }

    const info = await client.fetchUserInfo(config, tokens.access_token, claims.sub);
    // The provider's own access policy should refuse everyone else already.
    // This is the app's own check, in case that policy is ever changed or
    // was never made.
    if (info.preferred_username !== this.#settings.adminUser) {
      throw new LoginRefused("Only the admin can use this page.");
    }
    const name = typeof info.name === "string" && info.name ? info.name : info.preferred_username;
    return { sub: claims.sub, username: info.preferred_username, name };
  }
}
