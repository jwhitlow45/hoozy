# SSO Accounts

A small admin page for the people on your self-hosted single sign-on: who they are, what they can open, and how they get in. Made for a household or a small group, and for a phone first.

It works with [Authelia](docs/authelia.md), [authentik](docs/authentik.md), [Keycloak](docs/keycloak.md) and [Pocket ID](docs/pocket-id.md).

<p>
  <img src="docs/people.png" width="260" alt="The people list on a phone, each with their second factors, last sign-in, apps and groups">
  <img src="docs/person.png" width="260" alt="One person's page in dark mode, with their details, groups and apps">
  <img src="docs/apps.png" width="260" alt="Choosing which apps someone can sign in to">
</p>

- **People:** add, edit, disable and delete them, and put them in groups.
- **Apps:** tick what each person can sign in to.
- **Getting in:** set a password or make a temporary one that is shown once. With Pocket ID, make a one-time sign-in link.
- **Second factors:** see and remove passkeys and authenticator apps, for a lost phone.
- **Trouble:** last sign-ins and failures, and bans you can lift.
- **Changes:** a log of everything done here.

What each provider can do:

| | Authelia | authentik | Keycloak | Pocket ID |
| --- | --- | --- | --- | --- |
| People, groups, apps | Yes | Yes | Yes | Yes |
| Passwords | Yes | Yes | Yes | One-time links |
| Second factors | Yes | Yes | Yes | Passkeys |
| Sign-in history | Yes | Yes | If the realm saves events | Yes, without failures |
| Bans | Yes | Password locks, with Enterprise | With brute force detection on | No |
| One-time codes, without a mail server | Yes | No | No | No |

## Start

You need Docker with Compose, a provider that already works, and a reverse proxy with HTTPS in front.

1. Follow the page for your provider: [Authelia](docs/authelia.md), [authentik](docs/authentik.md), [Keycloak](docs/keycloak.md) or [Pocket ID](docs/pocket-id.md). It adds an OpenID Connect client and, except for Authelia, a credential for the API.
2. Copy `docker-compose.example.yml` to `docker-compose.yml` and fill it in.
3. Copy `apps.example.yml` to `apps.yml` and list your apps, or leave it out.
4. Start it:

   ```sh
   mkdir -p data && chmod 700 data
   docker compose up -d --build
   ```

5. Send your domain to `127.0.0.1:9092` in your reverse proxy. It must pass on the `Host` header, and should replace `X-Forwarded-For` with the address it saw. With Caddy:

   ```caddyfile
   accounts.example.com {
       reverse_proxy 127.0.0.1:9092
   }
   ```

Only one person can sign in, the one named in `ADMIN_USER`, and only with a second factor. Have your provider let nobody else into this app either, by naming that person and not a group, since groups can be edited here.

This page can change every account you have, so keep it off the open internet: on your home network, a VPN or a tailnet.

## Apps

Access to an app is membership of a group, such as `app-sonarr`. You list the apps in `apps.yml`, and your provider has a rule for each app that asks for its group. The page for your provider shows how to write one.

```yaml
apps:
  - name: Sonarr
    icon: tv
    checked: every-request
  - name: Home Assistant
    icon: house
```

| Key | |
| --- | --- |
| `name` | As shown. Required. |
| `id` | Lowercase letters, digits and dashes. Made from the name when left out. |
| `group` | The group that opens the app. `app-<id>` when left out. Use a group you already have by naming it here. |
| `icon` | One of `app`, `books`, `car`, `cloud`, `download`, `film`, `house`, `key`, `music`, `people`, `person`, `picture`, `play`, `radio`, `search`, `shield`, `speech`, `tv`. |
| `checked` | `every-request` for an app behind forward auth, which asks the provider each time, so taking it away works at once. `sign-in`, the default, for one that asks only when someone signs in. |

**Listing an app here does not protect it.** Until your provider has the rule, ticking the app changes nothing.

Taking an app away stops the next sign-in. An app that is checked only at sign-in may keep someone signed in long after, so end their session in the app too. And if they could read an API key in the app's settings, make a new one.

## Settings

| Variable | Default | |
| --- | --- | --- |
| `PROVIDER` | | `authelia`, `authentik`, `keycloak` or `pocket-id`. Required. |
| `PUBLIC_ORIGIN` | | The address in the browser, such as `https://accounts.example.com`. Required, https. |
| `ADMIN_USER` | | The one username that may sign in. Required. |
| `ADMIN_SUB` | | The provider's own ID for the admin, the `sub` claim, which must match as well. Set it if people can change their own username at your provider. |
| `OIDC_ISSUER` | | Your provider's issuer, spelled exactly as it spells it, last slash included. Required, https. |
| `OIDC_CLIENT_ID` | `accounts` | |
| `OIDC_CLIENT_SECRET_FILE` | | A file with the client's secret. Required. |
| `OIDC_ID_TOKEN_ALG` | `RS256` | The one algorithm ID tokens may be signed with. |
| `SECOND_FACTOR_AMR` | `mfa`, or `phr` for Pocket ID | Values of the ID token's `amr` claim that prove a second factor. Any one of them is enough. `unchecked` turns the check off: use it only if your provider can't send the claim, and make it ask for a second factor. |
| `PROVIDER_URL` | From the issuer | Where the provider's API answers. https, or http to a container name. |
| `PROVIDER_TOKEN_FILE` | | A file with the API token. authentik and Pocket ID. |
| `APPS_FILE` | `/config/apps.yml` | |
| `DATA_DIR` | `/data` | The log of changes, and backups of Authelia's users file. |
| `TZ` | UTC | The time zone times are shown in. |

Authelia has three more, for where its files are. See [its page](docs/authelia.md).

## Security

- **Signing in** is OpenID Connect: the authorization code flow with PKCE, state and nonce, as a confidential client. The ID token's signature is checked against the provider's published keys, along with its issuer, audience, expiry and nonce. It must show a second factor in `amr`. The username comes from the userinfo endpoint, which must name the same subject, and must be `ADMIN_USER`.
- **Sessions** live in memory, for 15 minutes idle and 8 hours in all. The cookie is `__Host-`, HttpOnly, Secure and SameSite=Strict, and its ID is new at every sign-in.
- **Forms** need the exact `Origin` and the session's CSRF token.
- **Pages** have no JavaScript at all, and the Content-Security-Policy allows none.
- **Your own account** can't be disabled or deleted here, and can't lose its last second factor.
- **Stale pages** are refused: a change made from a page that is out of date changes nothing.
- **Secrets** are read from files, never from the environment, and never logged. Passwords, links and tokens never reach the log of changes.
- **The container** runs as an unprivileged user with a read-only file system and no capabilities. The image leaves out npm, pnpm and yarn.

What it can't protect: whoever controls this container, or its API token, controls your accounts. The page for your provider says what the token can do.

To report a vulnerability, see [SECURITY.md](SECURITY.md).

## Development

Node 24.7 or later runs the TypeScript as it is, with no build step.

```sh
pnpm install
pnpm typecheck
pnpm test
pnpm dev
```

`pnpm dev` serves the app at https://localhost:8443 on sample data, with Authelia's files behind it and a sign-in shortcut that never ships. `DEV_PROVIDER=memory pnpm dev` shows it with a provider that has no passwords.

`pnpm live keycloak` (or `authentik`, or `pocket-id`) starts the real provider in Docker, sets it up, checks that the adapter does everything `test/provider-contract.ts` asks, signs in through it with a browser, and throws it away.

`pnpm screenshots` renders every page in Chromium and WebKit, light and dark, at four widths and at 200% text, and checks spacing, alignment and tap sizes. It and `pnpm live` use browsers of their own. Install them once:

```sh
PLAYWRIGHT_BROWSERS_PATH=0 pnpm exec playwright-core install chromium-headless-shell webkit
```

**Another provider** is one file in `src/providers/` that meets the interface in `src/provider.ts` and passes the contract.

## License

[AGPL-3.0](LICENSE).
