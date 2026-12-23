<img src="docs/icon.svg" width="72" alt="">

# Hoozy

A small admin page for the people on your self-hosted single sign-on: who they are, what they can log in to, and how they get in. Made for a household or a small group, and for a phone first.

It works with [Authelia](docs/authelia.md), [authentik](docs/authentik.md), [Keycloak](docs/keycloak.md) and [Pocket ID](docs/pocket-id.md).

<p>
  <img src="docs/people.png" width="260" alt="The people list on a phone, each with their second factors, last sign-in, apps and groups">
  <img src="docs/person.png" width="260" alt="One person's page in dark mode, with their details, groups and apps">
  <img src="docs/apps.png" width="260" alt="One app's page, with a tick for each person who can log in">
</p>

- **People:** find, add, edit, disable and delete them, and put them in groups.
- **Apps:** see who can log in to each one, and change it from the app's page or the person's.
- **Last days:** give a guest an account that disables itself.
- **Getting in:** set a password or generate a temporary one that is shown once. With Pocket ID, generate a one-time sign-in link.
- **Second factors:** see and remove passkeys and authenticator apps, for a lost phone.
- **Trouble:** every sign-in and failure, and bans you can lift.
- **Changes:** a log of everything done here, and alerts for it on Slack or ntfy.
- **Setup:** a page that says what works, what doesn't, and how to fix it.

What each provider can do:

| | Authelia | authentik | Keycloak | Pocket ID |
| --- | --- | --- | --- | --- |
| People, groups, apps | Yes | Yes | Yes | Yes |
| Passwords | Yes | Yes | Yes | One-time links |
| Second factors | Yes | Yes | Yes | Passkeys |
| Sign-in history | Yes | Yes | If the realm saves events | Yes, without failures |
| Bans | Yes | Password locks, with Enterprise | With brute force detection on | No |
| One-time codes, without a mail server | Yes | No | No | No |
| Restoring a backup of the accounts | Yes | No | No | No |
| Alerts for new bans and codes | Yes | No | No | No |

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

6. Open the Setup page. It checks the parts above and says what is missing.

This page can change every account you have, so keep it off the open internet: on your home network, a VPN or a tailnet.

## Admins

Only an admin can sign in, and only with a second factor.

- `ADMIN_USER` names one person, the main admin. Nobody can disable or delete them here, or take away their last second factor or their place in `ADMIN_GROUP`, so there is always a way in.
- `ADMIN_GROUP` makes everyone in a group an admin too. All admins can do the same things, including adding someone to that group. Whoever is taken out of it is signed out at their next click.

Set either one or both. With `ADMIN_GROUP` alone, an admin can take away another admin's account, password or second factor only while they have a second factor of their own that this page can see. With both, that goes for the main admin's password. Otherwise there might be nobody left who can sign in. Have your provider let nobody else into this app either: name the same person or group in its rule. Whoever can edit groups at your provider can also make an admin.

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
| `checked` | `every-request` for an app behind forward auth, which asks the provider each time, so taking it away takes effect immediately. `sign-in`, the default, for one that asks only when someone signs in. |

**Listing an app here does not protect it.** Until your provider has the rule, ticking the app changes nothing.

Taking an app away stops the next sign-in. An app that is checked only at sign-in may keep someone signed in long after, so end their session in the app too. And if they could read an API key in the app's settings, make a new one.

## Settings

| Variable | Default | |
| --- | --- | --- |
| `PROVIDER` | | `authelia`, `authentik`, `keycloak` or `pocket-id`. Required. |
| `PUBLIC_ORIGIN` | | The address in the browser, such as `https://accounts.example.com`. Required, https. |
| `ADMIN_USER` | | The username of the main admin. This or `ADMIN_GROUP` is required. |
| `ADMIN_GROUP` | | A group whose members are all admins. It can't be an app's group. |
| `ADMIN_SUB` | | The provider's own ID for the main admin, the `sub` claim, which must match as well. Set it if people can change their own username at your provider. |
| `OIDC_ISSUER` | | Your provider's issuer, spelled exactly as it spells it, last slash included. Required, https. |
| `OIDC_CLIENT_ID` | `hoozy` | |
| `OIDC_CLIENT_SECRET_FILE` | | A file with the client's secret. Required. |
| `OIDC_ID_TOKEN_ALG` | `RS256` | The one algorithm ID tokens may be signed with. |
| `SECOND_FACTOR_AMR` | `mfa`, or `phr` for Pocket ID | Values of the ID token's `amr` claim that prove a second factor. Any one of them is enough. `unchecked` turns the check off: use it only if your provider can't send the claim, and make it ask for a second factor. |
| `PROVIDER_URL` | From the issuer | Where the provider's API answers. https, or http to a container name. |
| `PROVIDER_TOKEN_FILE` | | A file with the API token. authentik and Pocket ID. |
| `ALERTS_URL_FILE` | | A file with the address to send alerts to. See [Alerts](#alerts). |
| `ALERTS_FORMAT` | `slack` for `hooks.slack.com`, else `ntfy` | |
| `ALERTS_TOKEN_FILE` | | A file with an ntfy access token, if your server asks for one. |
| `APPS_FILE` | `/config/apps.yml` | |
| `DATA_DIR` | `/data` | The log of changes, last days, and backups of Authelia's users file. |
| `TZ` | UTC | The time zone times are shown in, and in which a last day ends. |

Authelia has three more, for where its files are. See [its page](docs/authelia.md).

## Last days

Give someone a last day, when you add them or later, and their account is disabled when that day is over. Their account, groups and passkeys stay, so you can enable them again. An admin can't have a last day.

The day is kept in this app's own data folder and not at your provider, so it only works while this app runs. If it was off at midnight, it catches up when it starts.

## Alerts

This app can send a message for each change, for each time an admin signs in or someone else is refused, and with Authelia for each new ban and one-time code someone is waiting for. A message says who did what, to whom, and from which address. It never holds a password, link or code.

Put the address in a file and name the file in `ALERTS_URL_FILE`:

- **Slack:** an [incoming webhook](https://docs.slack.dev/messaging/sending-messages-using-incoming-webhooks/).
- **[ntfy](https://ntfy.sh):** your topic, such as `https://ntfy.example.com/hoozy`. On a public server anyone who knows the topic can read it, so make its name long and random, or use a server of your own.
- **Anything that takes Slack's messages,** such as Mattermost, or Discord with `/slack` after the webhook's address: set `ALERTS_FORMAT` to `slack`.

Then use "Send a test" on the Setup page. A change never waits for its alert, and goes through when the alert doesn't.

## Security

- **Signing in** is OpenID Connect: the authorization code flow with PKCE, state and nonce, as a confidential client. The ID token's signature is checked against the provider's published keys, along with its issuer, audience, expiry and nonce. It must show a second factor in `amr`. The username comes from the userinfo endpoint, which must name the same subject. Whether they are an admin is read from the provider itself, at sign-in and again on every request.
- **Sessions** live in memory, for 15 minutes idle and 8 hours in all. The cookie is `__Host-`, HttpOnly, Secure and SameSite=Strict, and its ID is new at every sign-in.
- **Forms** need the exact `Origin` and the session's CSRF token.
- **Pages** have no JavaScript, and the Content-Security-Policy allows none. The one exception is the Copy button beside a one-time code, a new password or a sign-in link. Its script is a few fixed lines that the policy names by hash, so no other can run.
- **Your own account** and the main admin's can't be disabled or deleted here, and can't lose their last second factor.
- **Stale pages** are refused: a change made from a page that is out of date changes nothing. An app's page changes only the people you tick or untick.
- **Secrets** are read from files, never from the environment, and never logged. Passwords, links and tokens never reach the log of changes or an alert.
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

`pnpm live keycloak` (or `authentik`, `pocket-id` or `authelia`) starts the real provider in Docker, sets it up, checks that the adapter does everything `test/provider-contract.ts` asks, signs in through it with a browser, and throws it away.

`pnpm screenshots` renders every page in Chromium and WebKit, light and dark, at four widths and at 200% text, and checks spacing, alignment and tap sizes. It and `pnpm live` use browsers of their own. Install them once:

```sh
PLAYWRIGHT_BROWSERS_PATH=0 pnpm exec playwright-core install chromium-headless-shell webkit
```

**Another provider** is one file in `src/providers/` that meets the interface in `src/provider.ts` and passes the contract.

## License

[AGPL-3.0](LICENSE).
