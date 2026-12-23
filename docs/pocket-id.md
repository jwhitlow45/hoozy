# Pocket ID

Works with Pocket ID 3.3, through its API.

Pocket ID has no passwords. People sign in with passkeys, and this page makes a one-time link that gets someone in to add one.

## The client

1. In Pocket ID, open **Groups**, add a group with the **Name** `accounts-admin`, and put yourself in it.
2. Open **Clients > Add client**:
   - **Name:** Accounts
   - **Client type:** Confidential
   - **Callback URL:** `https://accounts.example.com/auth/callback`
   - **Set a custom client ID:** `accounts`
3. Save the client secret it shows you in a file only you can read. It is shown once.
4. On the client's **General** tab, turn on **PKCE**. Turn on **Requires re-authentication** as well, and Pocket ID asks for your passkey every time you sign in to this page.
5. On its **Access** tab, choose **Selected groups** and add `accounts-admin`.

Pocket ID can only let groups in, not one person, and groups can be edited on this page. It is `ADMIN_USER` that keeps the others in that group out. If they should all be admins here, set `ADMIN_GROUP` to `accounts-admin`. Otherwise this page doesn't know what the group is for, so don't take yourself out of it here. If you did, an admin of Pocket ID can put you back.

People can change their own username in Pocket ID, so set `ADMIN_SUB` too. Open **Users**, then yourself, and choose **Copy user ID** from the menu.

## The API key

As an admin of Pocket ID, open **My account > Developers > API keys > Manage** and choose **Create API key**. Under **Permissions** pick **Custom**, and set these. Leave the rest at **None**:

| | |
| --- | --- |
| Users | Write |
| Login codes | Allow |
| Groups | Write |
| Audit log | Read |

Save the key in a file only you can read.

With it this page can change, delete and sign in as everyone who is not an admin of Pocket ID. It can't change Pocket ID's settings or clients, or its admins, you included: their names, passkeys and links, and whether they are disabled, are changed in Pocket ID itself. Only their groups can be changed here. **Admin access** would lift that, but such a key can take over all of Pocket ID, so leave it at **None**.

**The key expires**, a month from now unless you choose another day. Pocket ID emails you a week before, if it can send email. After that this page says “Pocket ID refused this app’s access. Its token may have expired, or may not be allowed to do this.” Renew the key in Pocket ID, put the new one in the file, and restart this page. The key also stops working if you are disabled or are no longer an admin there.

## Settings

| Variable | |
| --- | --- |
| `PROVIDER` | `pocket-id` |
| `OIDC_ISSUER` | Pocket ID's `APP_URL`, such as `https://id.example.com`, with no slash at the end |
| `OIDC_CLIENT_SECRET_FILE` | The file with the client secret |
| `PROVIDER_TOKEN_FILE` | The file with the API key |
| `ADMIN_SUB` | Your user ID |

Pocket ID signs ID tokens with RS256 unless you picked another algorithm, for the client or with `key-rotate`. If you did, set `OIDC_ID_TOKEN_ALG` to match. ML-DSA doesn't work with this page.

## Second factor

You get in only if you signed in to Pocket ID with a passkey, for which it sends `phr` in the token's `amr` claim. A passkey counts as two factors because it asks for your face, finger or PIN, so leave **Configuration > Sign-in > User verification** at **Required**.

A one-time link, an emailed code, and a sign-in approved from another device all send `otp`, and this page refuses them. If that happens, sign out of Pocket ID and sign in again with your passkey.

## Letting people into apps

An app is a client in Pocket ID. On its **Access** tab, choose **Selected groups** and add the app's group, such as `app-nextcloud`. A group is made the first time you tick the app for someone here, or you can make it in Pocket ID yourself. It goes by its **Name** there, not its **Friendly name**.

Put people in their groups before you change the client, or they are locked out in between. Pocket ID is asked only when someone signs in, so leave `checked` out in `apps.yml`.

## Good to know

- **Email addresses** are required by Pocket ID at first. To add people without one, turn off **Configuration > Email > Require an email address**.
- **A new or changed address** counts as not verified until they confirm it in Pocket ID, even if the old one was.
- **Names.** Pocket ID also keeps a first and a last name, and many apps show those. When you edit a name here, its first word becomes the first name and the rest the last name.
- **Links** work once, for an hour. A new link doesn't cancel an older one, and none works while the person is disabled.
- **A lost phone.** Removing its passkey doesn't sign the phone out of Pocket ID. Disable the person and enable them again to end all their sessions there.
- **Sign-ins** come from Pocket ID's audit log, which it keeps for 90 days. It doesn't record failed sign-ins or when a passkey was last used, and has no bans.
- **More than 50 people:** the list leaves out how many passkeys each has. It is still on each person's page.
- **LDAP.** Someone who comes from LDAP can't be edited, disabled or deleted here, and neither can who is in a group from LDAP. Their other groups, passkeys and links can.
