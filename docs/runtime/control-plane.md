# Control plane: `control-plane`

agno's control plane, [os.agno.com](https://os.agno.com), is a web UI for AgentOS instances. Once an admin connects an Ixora instance to it, a person signed in to os.agno.com uses the instance as their own Ixora user, with the same sessions, runs, approvals and role as from the CLI. Ixora works without os.agno.com, and the CLI stays the way to manage the instance.

```bash
ixora control-plane connect --os-id <id> --public-key-file <path> [--join invite|auto]
ixora control-plane status
ixora control-plane disconnect [--yes]
```

`control-plane` needs the admin role and an instance that requires sign-in (`IXORA_AUTH=token`); with `IXORA_AUTH=none`, `connect` fails with `409 auth_disabled`.

## How a person is matched

os.agno.com signs each person in and puts their sign-in email in the token it sends to the instance. The instance signs them in as the Ixora user with that email, so the email you give a user in Ixora must be the email they use on os.agno.com:

```bash
ixora users invite william.smith@ibm.com -i prod         # a new user named william.smith
ixora users edit devuser --email dev.user@ibm.com -i prod # an existing user
```

The os.agno.com org and the Ixora instance keep separate member lists. Inviting someone to the org gives them no access to the instance until an Ixora admin gives a user their email, unless the instance was connected with `--join auto`.

An admin signs in from os.agno.com only after `ixora users edit <name> --allow-control-plane`. Whoever controls the os.agno.com account with that email controls the instance, so the instance trusts os.agno.com to keep each account's email its owner's. Decide that for each admin.

What a person can do comes from their Ixora role. Roles and scopes set in os.agno.com have no effect on an Ixora instance.

## Set it up

1. In os.agno.com, add the instance as an OS with its API URL, such as `http://localhost:8000` for a local instance or the public `https` URL of a remote one. A browser on the same computer reaches `localhost`.
2. In the OS settings, under Security, turn on token-based authorization (JWT). os.agno.com makes a key pair for the OS and offers its public key as a JWKS file to download, such as `jwks-<AgentOS id>-<timestamp>.json`. Do not set the key as `JWT_VERIFICATION_KEY` on the instance, even though os.agno.com says to: the instance refuses that setting at boot.
3. Copy the OS's AgentOS id from its settings, then connect:

   ```bash
   ixora control-plane connect --os-id 7b03ff6e-16a5-45f9-b8c2-84f0629222ad --public-key-file jwks-7b03ff6e.json -i prod
   ```

   ```text
   Success: Connected prod to os.agno.com AgentOS 7b03ff6e-16a5-45f9-b8c2-84f0629222ad (key SHA256:q3J0…).
     Only users with a matching email sign in: `ixora users invite <email>` or `ixora users edit <name> --email <email>`.
     Admins sign in there only after `ixora users edit <name> --allow-control-plane`.
   ```

4. Give each person's Ixora user their os.agno.com email, as shown above. They open the instance in os.agno.com and are signed in.

The connection takes effect at the next request, with no restart. `ixora users list -o wide` shows each user's email and when they last signed in from os.agno.com.

## `connect`

- `--os-id` is the AgentOS id from the OS settings in os.agno.com. Tokens for any other OS are refused.
- `--public-key-file` is the JWKS file os.agno.com downloads for the OS. The CLI turns its one RSA key into PEM before it sends it. A single JWK, or the key in PEM form, also works. The CLI refuses a file with more than one key or with private key parts.
- `--join invite` (the default) signs in only emails that an Ixora user has. `--join auto` also lets any other member of the os.agno.com org in: their first request makes a user named from their email, holding the instance's default role. Such a user has no password: to use the CLI or the bundled web UI as well, an admin issues them a code with `ixora users reset <name>`.
- Running `connect` again replaces the connection. A different key or AgentOS id signs everyone out of os.agno.com; they sign in again with a token for the new key.

## `status`

```text
Connected:        yes
AgentOS id:       7b03ff6e-16a5-45f9-b8c2-84f0629222ad
Key fingerprint:  SHA256:q3J0…
Join mode:        invite
Connected by:     admin
Connected at:     2026-12-04 19:00 UTC
```

## `disconnect`

Removes the connection and signs everyone out of os.agno.com. Users keep their emails, so a later `connect` needs no edits. CLI sign-ins and service accounts are not affected. Without a terminal, pass `--yes`.

## Errors

| Error | Meaning |
|---|---|
| `401 invalid_token` … `not connected to os.agno.com` | The instance is not connected. Run `control-plane connect`. |
| `401 invalid_token` … `re-run ixora control-plane connect` | os.agno.com signs with a key the instance does not have, for example after JWT was turned off and on again. Connect again with the new key. |
| `403 not_invited` | No Ixora user has the person's email. Invite them or set their email. |
| `403 control_plane_admin` | The user is an admin without `users edit <name> --allow-control-plane`. |
| `422 invalid_public_key` | The instance read no RSA public key from what the CLI sent. |
