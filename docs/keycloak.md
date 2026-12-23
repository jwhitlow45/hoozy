# Keycloak

Works with Keycloak 26.8, from 26.8.2 on, through its admin API. Use a realm of its own for your people, not `master`.

## The client

This page signs you in with a client, and uses the same client and secret for the API.

1. In your realm, open **Clients > Create client**:
   - **Client ID:** `accounts`
   - **Client authentication:** On
   - **Authentication flow:** only **Standard flow** and **Service account roles**
   - **PKCE Method:** S256
   - **Valid redirect URIs:** `https://accounts.example.com/auth/callback`
2. Copy the secret from the **Credentials** tab into a file only you can read.
3. On the **Service account roles** tab, assign two client roles of `realm-management`: `manage-users` and `view-events`.
4. On the **Client scopes** tab, add `kc-admin-api` as **Optional**. Without it Keycloak refuses this page's requests.
5. Still there, open `accounts-dedicated`:
   - **Scope:** turn off **Full scope allowed**, and assign the same two roles.
   - **Mappers:** add a mapper **By configuration**, of the type **Authentication Method Reference (AMR)**, and leave **Add to ID token** on.

`manage-users` is for everything but sign-ins. Without `view-events` the rest works, and the page says that sign-ins are missing.

**Whoever has this secret can take over every account in the realm.** They can set anyone's password, remove their second factors, and disable or delete them, and that includes the realm's own admins. They can't give anyone admin roles or change clients and settings themselves, but they could sign in as an admin who can. This is why your people belong in another realm than `master`: an admin there stays out of reach, and can put things right.

## Second factor

You get in only if the token's `amr` claim says `mfa`. Keycloak sends an empty one until you tell it which step counts:

1. Open **Authentication > Flows > browser**.
2. Choose the settings (the cog) of **OTP Form**:
   - **Alias:** any name
   - **Authenticator Reference:** `mfa`
   - **Authenticator Reference Max Age:** `36000`
3. Do the same for **WebAuthn Authenticator** or **Recovery Authentication Code Form** if you turned them on.

The max age is in seconds. Make it as long as **SSO Session Max** in **Realm settings > Sessions**, 10 hours by default. If you leave it out you can sign in to this page only right after you typed a code, and not later in the same Keycloak session.

Set up an authenticator app for yourself first, in Keycloak's account console. If you sign in with a passkey instead of a password, use the flow below, as the built-in one doesn't show that a passkey was used.

## Settings

| Variable | |
| --- | --- |
| `PROVIDER` | `keycloak` |
| `OIDC_ISSUER` | The realm's address, such as `https://auth.example.com/realms/home`, with no slash at the end |
| `OIDC_CLIENT_SECRET_FILE` | The file with the client secret |
| `PROVIDER_URL` | Only if the API should be reached another way, such as `http://keycloak:8080` on the same Docker network. Without `/realms/home`, but with `/auth` or the like if Keycloak sits under a path. |

Set `ADMIN_SUB` to your own **ID**, from your page under **Users**, if you turned on **Edit username** in the realm's login settings.

To see sign-ins, turn on **Save events** in **Realm settings > Events > User events settings**, and set an **Expiration** so they don't pile up. To see lockouts, turn on brute force detection in **Realm settings > Security defenses**.

If Keycloak is behind a reverse proxy, set its `KC_PROXY_HEADERS`, or every sign-in shows the proxy's address.

## Letting people into apps

Keycloak lets everyone in the realm into every client unless something stops them.

**An app or proxy that can check a group itself** needs the groups in its token. In the app's client, open **Client scopes**, then its `-dedicated` scope, and add a mapper of the type **Group Membership** with the **Token Claim Name** `groups`. The claim then holds `/app-nextcloud`, with a slash in front. Have the app ask for that.

**For any other app**, let Keycloak check. Its built-in flow can't, as someone who is already signed in skips the rest of it, so make one of your own. In **Authentication**, choose **Create flow**, of the type **Basic flow**, and add these. The names of the sub-flows are up to you:

- Sub-flow **Sign in**: Required
  - **Cookie**: Alternative
  - Sub-flow **Forms**: Alternative
    - **Username Password Form**: Required
    - Sub-flow **Second factor**: Conditional
      - **Condition - user configured**: Required
      - **Condition - credential**: Required. Credentials `webauthn-passwordless`, Included off
      - **OTP Form**: Alternative. The reference and max age from above
    - Sub-flow **Passkey**: Conditional
      - **Condition - credential**: Required. Credentials `webauthn-passwordless`, Included on
      - **Allow access**: Required. The same reference and max age
- Sub-flow **Nextcloud**: Conditional. One of these for each app
  - **Condition - client scope**: Required. Client scope name `app-nextcloud`
  - **Condition - user role**: Required. User role `app-nextcloud`, Negate output on
  - **Deny access**: Required

Then, for each app:

1. Make a realm role `app-nextcloud`, and assign it to the group `app-nextcloud` on the group's **Role mapping** tab. The group is made the first time you tick the app for someone here, or you can make it in Keycloak yourself.
2. Make a client scope `app-nextcloud`, and add it to the app's client as **Default**. Never as **Optional**: then an app could leave it out, and everyone would get in.
3. Leave **Direct access grants** off for the client, as those don't go through this flow.

Put people in their groups first. Then choose **Bind flow** for your flow, as the **Browser flow**. Keep a window open where you are signed in to Keycloak as an admin until you have tried it.

People who sign in to Keycloak through another identity provider (**Identity providers**) skip this flow, second factor and apps included.

Either way the group counts when someone signs in to the app, so leave `checked` out in `apps.yml`.

## Good to know

- **Names.** Keycloak keeps a first and a last name. When you edit a name here, its first word becomes the first name and the rest the last name, unless they already have a longer first name that still fits. Signs such as `<`, `&`, `/` and brackets are refused.
- **One-word names and missing email addresses** work here, but Keycloak asks the person for a last name and an email the next time they sign in. To stop that, open **Realm settings > User profile** and make `lastName` and `email` not required.
- **A changed address** counts as not verified, even if the old one was.
- **Temporary passwords** work once: Keycloak then asks for a new one.
- **Groups inside groups** are shown as `parent/child`. This page makes groups at the top level only, and can't put anyone in a group that gives admin roles.
- **Default groups** of the realm are given to people added here too.
- **Lockouts** that end by themselves show as bans, and you can lift them. A permanent one disables the person, and enabling them lifts it.
- **Sign-ins** go back only as far as the events Keycloak keeps. It saves which app someone signed in to, but not how, or when a second factor was last used.
- **The username can't be the email address.** Leave **Email as username** off.
- **People from LDAP** or another user federation have not been tried.
