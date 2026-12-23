# Authelia

Works with Authelia 4.39, its file user backend and its SQLite storage. Authelia has no API to manage people, so this page works on Authelia's own files and must run on the same machine.

LDAP, MySQL and PostgreSQL are not supported.

## Authelia's configuration

Authelia must watch its users file. Without `watch`, changes made here wait for a restart, and Authelia writes its older copy over them when someone changes their password in its portal:

```yaml
authentication_backend:
  file:
    path: '/config/users.yml'
    watch: true
```

Make a client secret. The first line it prints is the secret and the second is the digest:

```sh
docker run --rm authelia/authelia:4.39 authelia crypto hash generate pbkdf2 --variant sha512 --random --random.length 72 --random.charset rfc3986
```

Save the secret in a file only you can read, and put the digest in the client:

```yaml
identity_providers:
  oidc:
    authorization_policies:
      admin_only:
        default_policy: 'deny'
        rules:
          - policy: 'two_factor'
            subject: 'user:alex'
    clients:
      - client_id: 'accounts'
        client_name: 'Accounts'
        client_secret: '<the digest>'
        authorization_policy: 'admin_only'
        redirect_uris:
          - 'https://accounts.example.com/auth/callback'
        scopes: ['openid', 'profile']
        require_pkce: true
        pkce_challenge_method: 'S256'
        token_endpoint_auth_method: 'client_secret_basic'
        consent_mode: 'implicit'
```

With `ADMIN_GROUP`, name the group in place of the person, or beside them: `subject: [['user:alex'], ['group:admins']]`.

You can put Authelia's forward auth in front of this page as well, as a second lock. Then it needs an access rule too:

```yaml
access_control:
  rules:
    - domain: 'accounts.example.com'
      subject: 'user:alex'
      policy: 'two_factor'
```

## Settings

| Variable | Default | |
| --- | --- | --- |
| `PROVIDER` | | `authelia` |
| `OIDC_ISSUER` | | Authelia's address, such as `https://auth.example.com` |
| `USERS_FILE` | `/config/users.yml` | |
| `AUTHELIA_DB` | `/authelia-data/db.sqlite3` | |
| `NOTIFICATION_FILE` | `/authelia-data/notification.txt` | The filesystem notifier's file, when you use that notifier. |

Mount the users file by itself, so this page can reach nothing else in Authelia's configuration. Mount the whole folder that holds the database, because SQLite keeps files beside it. Run the container as the user that owns both.

## Letting people into apps

An app behind forward auth has an access rule that asks for its group:

```yaml
access_control:
  default_policy: 'deny'
  rules:
    - domain: 'sonarr.example.com'
      subject: 'group:app-sonarr'
      policy: 'two_factor'
```

An app that signs in with OpenID Connect has a policy, named in its client's `authorization_policy`:

```yaml
identity_providers:
  oidc:
    authorization_policies:
      app_nextcloud:
        default_policy: 'deny'
        rules:
          - policy: 'two_factor'
            subject: 'group:app-nextcloud'
```

Put people in their groups before you change the rules, or they are locked out in between. Authelia applies a change of groups at once, with no restart, unless you set `refresh_interval`.

## Good to know

- **Backups.** Before each change the users file is copied to `data/backups`, newest 20 only. Under Changes, Backups, you can see what each would change and put it back. It holds everyone's password as it was then, and nothing from the database, such as passkeys. A backup in which an admin couldn't sign in is refused there.

  To put one back by hand, use `cp`, never `mv`: a `mv` replaces the file the container has mounted, and this page would go on reading the old one.

  ```sh
  cp data/backups/users-<time>.yml /path/to/authelia/config/users.yml
  ```

- **Emails.** Two people can't have the same one. Authelia wouldn't start with such a file if it is set to search by email.
- **Updates.** The database parts (second factors, bans, adding and deleting people) work with schema version 29, as of Authelia 4.39.28. When an update moves it on, they turn themselves off and the page says so, until this app knows the new version. Reading people, editing them and setting passwords go on working.
- **Deleting someone** also removes what Authelia keeps about them: second factors, consents, tokens, and the ID that apps know them by. Someone added later under that username is a new person to every app. Their sign-in history and bans stay.
- **One-time codes.** With the filesystem notifier, the page shows the newest code, for you to pass on to whoever asked for it.
