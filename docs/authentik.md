# authentik

Works with authentik 2026.11, through its API. People are its internal and external users. Service accounts and outposts are left out.

## Set it up

This blueprint makes everything this page needs: an OpenID Connect client that only you can sign in to, and a service account whose token may do what this page does and nothing else. Change `accounts.example.com` to this page's address and `alex` to your username in authentik, and save it as `accounts.yaml`.

```yaml
version: 1
metadata:
  name: Accounts page
entries:
  - model: authentik_rbac.role
    id: role
    identifiers:
      name: Accounts page
    attrs:
      permissions:
        # People and groups
        - authentik_core.view_user
        - authentik_core.add_user
        - authentik_core.change_user
        - authentik_core.delete_user
        - authentik_core.reset_user_password
        - authentik_core.view_group
        - authentik_core.add_group
        # Sign-ins
        - authentik_events.view_event
        # Second factors
        - authentik_stages_authenticator_webauthn.view_webauthndevice
        - authentik_stages_authenticator_webauthn.delete_webauthndevice
        - authentik_stages_authenticator_totp.view_totpdevice
        - authentik_stages_authenticator_totp.delete_totpdevice
        - authentik_stages_authenticator_static.view_staticdevice
        - authentik_stages_authenticator_static.delete_staticdevice
        - authentik_stages_authenticator_duo.view_duodevice
        - authentik_stages_authenticator_duo.delete_duodevice
        - authentik_stages_authenticator_sms.view_smsdevice
        - authentik_stages_authenticator_sms.delete_smsdevice
        - authentik_stages_authenticator_email.view_emaildevice
        - authentik_stages_authenticator_email.delete_emaildevice
  - model: authentik_core.user
    id: service-account
    identifiers:
      username: accounts-page
    attrs:
      name: Accounts page
      type: service_account
      roles: [!KeyOf role]
  - model: authentik_core.token
    identifiers:
      identifier: accounts-page
    attrs:
      user: !KeyOf service-account
      intent: api
      expiring: false
  - model: authentik_providers_oauth2.oauth2provider
    id: provider
    identifiers:
      name: Accounts page
    attrs:
      client_type: confidential
      client_id: accounts
      grant_types: [authorization_code]
      redirect_uris:
        - matching_mode: strict
          url: https://accounts.example.com/auth/callback
      authorization_flow: !Find [authentik_flows.flow, [slug, default-provider-authorization-implicit-consent]]
      invalidation_flow: !Find [authentik_flows.flow, [slug, default-provider-invalidation-flow]]
      # Without a signing key the tokens are signed with the client secret, and this page refuses them.
      signing_key: !Find [authentik_crypto.certificatekeypair, [name, authentik Self-signed Certificate]]
      property_mappings:
        - !Find [authentik_providers_oauth2.scopemapping, [managed, goauthentik.io/providers/oauth2/scope-openid]]
        - !Find [authentik_providers_oauth2.scopemapping, [managed, goauthentik.io/providers/oauth2/scope-profile]]
  - model: authentik_core.application
    id: application
    identifiers:
      slug: accounts
    attrs:
      name: Accounts
      provider: !KeyOf provider
  - model: authentik_policies.policybinding
    identifiers:
      target: !KeyOf application
      order: 0
    attrs:
      user: !Find [authentik_core.user, [username, alex]]
```

1. In authentik's admin interface, open **Customization > Blueprints**, choose **Import**, and pick the file.
2. Open **Directory > Tokens and App passwords**, copy the token `accounts-page`, and save it in a file only you can read.
3. Open **Applications > Providers > Accounts page**, choose **Edit**, copy the client secret, and save it in another such file.

With `ADMIN_GROUP`, let that group in as well: open **Applications > Applications > Accounts**, and on **Policy / Group / User Bindings** bind the group.

**Whoever has this token can take over all of authentik.** They can set anyone's password and remove their second factors, those of authentik's own admins too, and then sign in as them. They can also read the recovery codes people have left. Keep it as safe as an admin's password.

Every permission in the list is there for something:

| Without | |
| --- | --- |
| `view_event` | Failed sign-ins and each person's list of sign-ins are missing |
| `view_webauthndevice` or `view_totpdevice` | Second factors are missing |
| `view_` for another kind of second factor | That kind isn't shown, and nothing says so |
| `delete_` for a kind of second factor | That kind can't be removed here |
| Any other | People can't be shown, or not added, changed or deleted |

Leave out the lines for kinds you don't use, such as Duo. Leave out `view_staticdevice` and `delete_staticdevice` if this page should not be able to read recovery codes.

## Second factor

You get in only if you signed in to authentik with a second factor, for which it puts `mfa` in the token's `amr` claim. Add a passkey or an authenticator app for yourself first, in authentik's user settings. Then sign out of authentik and in again, as it goes by how you signed in.

Leave **Last validation threshold** at `seconds=0` in the stage `default-authentication-mfa-validation` (**Flows and Stages > Stages**). With a longer time authentik skips the second factor on a browser it knows, and this page refuses that sign-in.

A passkey in place of a password works if your passwordless flow has an **Authenticator Validation Stage**. If you chose that stage in the identification stage instead, so that browsers offer the passkey at the username field, authentik sends only `user`. To allow that, set **WebAuthn User verification** to **User verification must occur** in the validation stage, or a passkey alone would do without a PIN, face or finger. Then set `SECOND_FACTOR_AMR` to `mfa,user`.

authentik lets people without a second factor sign in to your other apps with only a password. To stop that, set **Not configured action** in the same stage to **Force the user to configure an authenticator**, and pick what they can add under **Configuration stages**.

## Settings

| Variable | |
| --- | --- |
| `PROVIDER` | `authentik` |
| `OIDC_ISSUER` | `https://auth.example.com/application/o/accounts/`, with the slash at the end |
| `OIDC_CLIENT_SECRET_FILE` | The file with the client secret |
| `PROVIDER_TOKEN_FILE` | The file with the token |
| `PROVIDER_URL` | Only if the API should be reached another way, such as `http://authentik-server:9000` on the same Docker network |

Set `ADMIN_SUB` to the **UID** on your page under **Directory > Users** if you turned on **Allow users to change username** in authentik's settings.

## Letting people into apps

An application that nothing is bound to is open to everyone. To make one ask for its group:

1. Open **Applications > Applications** and the app, and then its tab **Policy / Group / User Bindings**.
2. Choose **Bind existing group/user** and pick the app's group, such as `app-nextcloud`. The group is made the first time you tick the app for someone here, or you can make it in authentik yourself.
3. Remove other bindings that let people in, as one that passes is enough.

This is the same for apps with OpenID Connect or SAML and for those behind a proxy provider. Put people in their groups first, or they are locked out in between. It holds for authentik's admins too. authentik asks when someone signs in to the app, so leave `checked` out in `apps.yml`.

## Groups with rights in authentik

- **Superuser groups**, such as `authentik Admins`, make people admins of authentik. This page can take people out of them but not put them in: authentik refuses that to its token. Don't give the role `enable_group_superuser`, or ticking such a group here would hand over all of authentik.
- **Groups with a role** give that role to everyone in them, and authentik doesn't refuse those. Such a group looks like any other here, so check its **Roles** in authentik before you put someone in it.

## Good to know

- **Temporary passwords.** authentik can't make people choose a new one, so ask them to.
- **A new password** doesn't sign them out where they are signed in. Disabling them does, and they stay signed out when you enable them again. Do that for a lost phone.
- **Password rules** that you set in authentik don't apply to passwords set here.
- **Groups inside groups.** This page shows and changes the groups someone is in directly. A binding also counts the groups above those.
- **Bans.** Only authentik Enterprise can lock a password after too many wrong ones. That shows as a ban, and you can lift it. Scores from a reputation policy don't show.
- **Deleting someone** also deletes their sign-ins from authentik's events, unless you turned off **GDPR compliance**.
- **Sign-ins** go back as far as authentik keeps events, a year by default. If authentik is behind a reverse proxy it doesn't trust, every sign-in shows the proxy's address.
- **People from LDAP** or another source have not been tried.
