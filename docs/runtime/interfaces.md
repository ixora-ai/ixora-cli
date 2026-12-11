# `ixora interfaces`

An interface bot lets people message an agent or team from a chat tool. The instance supports Slack.

A Slack bot is one Slack app that answers for one agent or team. To put several agents in Slack, create one Slack app for each. Ixora Assistant (team `superagent`) can run the other agents and read the Company, so one bot for it covers most needs.

- All `interfaces` commands need the admin role.
- The bot token and the signing secret are stored encrypted in the instance's vault. They are write-only. `list` shows no values, and no command or API returns them.
- **Changes apply when the instance restarts**: `docker compose restart api` (or `podman compose restart api`) for a local instance, or the operator's restart for a remote one. A removed bot keeps answering until the restart.
- Slack must reach the instance over public HTTPS. The instance does not mount Slack bots when it runs with sign-in off (`IXORA_AUTH=none`).

```bash
ixora interfaces add slack (--agent <id> | --team <id>) [--default-role <role>] [--thread-follow-ups] [--credentials-stdin]
ixora interfaces list
ixora interfaces remove slack [--agent <id> | --team <id>]
```

## Who a Slack message runs as

Anyone in the Slack workspace who can message the bot can use it. A Slack member needs no Ixora user.

- A Slack run has no Ixora user. Its tool calls run on the connections the agent's sources were applied with, as every run of the agent does ([`ixora agents get`](agents.md#get-agent_id) lists them), so each connection's login decides what anyone who can message the bot can do. A Slack run cannot run the agent on other connections.
- The session and its memory are kept under the member's Slack user ID.
- When a tool call pauses for approval, the bot posts the request in the thread. The member who sent the message approves or rejects it there. A Slack run always pauses for a tool that needs approval, also when the agent's approval mode is `bypass`.
- A bot for Ixora Assistant needs `--default-role`. Every Slack member holds that role on Ixora Assistant, which decides what they can read and run through it.
- When Ixora Assistant starts a background run or a Task from a Slack thread, its bot posts the result in that same thread when the work finishes.

---

## `add slack`

```bash
ixora interfaces add slack --agent ibmi-agent -i prod                         # two masked prompts
ixora interfaces add slack --team superagent --default-role member -i prod    # Ixora Assistant
printf '%s\n%s\n' "$SLACK_BOT_TOKEN" "$SLACK_SIGNING_SECRET" | ixora interfaces add slack --agent ibmi-agent --credentials-stdin -i prod
```

```text
Success: Stored the Slack bot for agent:ibmi-agent on prod. Restart the instance to apply it. Then set the Slack app's Event Subscriptions URL to <instance URL>/slack/ibmi-agent/events and its Interactivity URL to <instance URL>/slack/ibmi-agent/interactions.
```

- Give exactly one of `--agent` and `--team`. The target is an applied manifest agent, Ixora Assistant (`--team superagent`), or a code-defined agent or team that a pack declares (the instance ships none). A bot cannot answer for a team applied from a manifest. A bot for a manifest agent runs the agent's current published version.
- The bot token is the Slack app's Bot User OAuth Token (`xoxb-…`). The signing secret is on the app's Basic Information page.
- In a terminal, the CLI asks for both values with masked prompts. Without a terminal, pipe them with `--credentials-stdin`: the bot token on the first line, the signing secret on the second.
- No flag takes a value on the command line, where it would end up in shell history.
- `--thread-follow-ups` makes the bot also follow a thread where it was mentioned or has posted, and decide whether to answer an untagged reply there. It is off unless you give it. See [Thread follow-ups](#thread-follow-ups).
- Running `add` again for the same target replaces its credentials, its default role and its thread follow-ups setting: run without `--thread-follow-ups`, it turns the option off.
- `-o json` prints the bot: `{type, kind, target_id, default_role, reply_to_thread_after_mention, events_path, interactions_path, status, created_at, updated_at, action}`.

Refusals:

| Error | Cause |
|---|---|
| `404`, agent or team not found | No agent or team has that ID. Run `ixora agents list` or `ixora teams list`. |
| `422 default_role_required` | The target is Ixora Assistant and `--default-role` is missing. |
| `404 role_not_found` | No role has the name given to `--default-role`. Run `ixora roles list`. |
| `422 invalid_target` | The ID is not a valid agent or team ID. |

### Slack app settings

Create the Slack app at <https://api.slack.com/apps>. Set these, with the paths `add` printed:

| Setting | Value |
|---|---|
| Event Subscriptions → Request URL | `https://<instance host>/slack/<id>/events` |
| Subscribe to bot events | `app_mention`, `message.im`, `assistant_thread_started` |
| Interactivity & Shortcuts → Request URL | `https://<instance host>/slack/<id>/interactions` |
| Agents & AI Apps | On |
| App Home → Messages Tab | On, and allow users to send messages |
| OAuth & Permissions → Bot Token Scopes | `app_mentions:read`, `assistant:write`, `channels:read`, `chat:write`, `im:history`. Add `channels:history` for thread context in public channels and `users:read` for member names. |

Slack verifies the Request URL when you save it, so restart the instance before you set it.

### Thread follow-ups

By default a bot in a channel answers only a message that mentions it. A bot added with `--thread-follow-ups` also follows each thread where it was mentioned or has posted. For an untagged reply in such a thread, the bot reads the thread's opening message and its recent replies, and runs the reply as its sender, as it runs a mention. The agent then answers a reply that is meant for it, and may stay silent on one that is not, such as a side conversation between members. A silent turn posts nothing, but it is still stored as a run. A mention and a direct message are always answered. The change applies after the instance restarts.

```bash
ixora interfaces add slack --agent ibmi-agent --thread-follow-ups -i prod
```

For this the bot must be invited to the conversation, and the Slack app needs the message event and the history scope for the conversation's type:

| Conversation | Bot event | Bot token scope |
|---|---|---|
| Public channel | `message.channels` | `channels:history` |
| Private channel | `message.groups` | `groups:history` |
| Group DM | `message.mpim` | `mpim:history` |

---

## `list`

```text
$ ixora interfaces list -i prod
  TYPE    TARGET             DEFAULT ROLE   THREAD FOLLOW-UPS   EVENTS PATH                STATUS    UPDATED
 ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  slack   agent:ibmi-agent                  ✓                   /slack/ibmi-agent/events   mounted   2026-09-23T10:22:05Z
  slack   team:superagent    member                             /slack/superagent/events   restart   2026-09-23T10:25:40Z
```

`STATUS` says what the running instance did with the bot:

| Status | Meaning |
|---|---|
| `mounted` | The bot is live. |
| `restart` | The bot was added or changed after startup. Restart the instance. |
| `skipped: <reason>` | The instance did not mount the bot at startup, for example because its agent no longer exists. |

`THREAD FOLLOW-UPS` shows `✓` for a bot added with `--thread-follow-ups`.

`-o json` prints `{data: [{type, kind, target_id, default_role, reply_to_thread_after_mention, events_path, interactions_path, status, created_at, updated_at}]}`.

---

## `remove slack`

```bash
ixora interfaces remove slack --agent ibmi-agent -i prod
ixora interfaces remove slack -i prod               # choose the bot, then confirm
```

```text
Success: Removed the Slack bot for agent:ibmi-agent on prod. Restart the instance to apply it.
```

- Deletes the bot's token and signing secret from the vault.
- With no flag, a terminal lists the Slack bots. After you choose one, the CLI asks to confirm (default no); a no prints `Nothing changed.` and exits `0`. A bot given by flag is removed without a prompt.
- The running instance keeps answering for the bot until it restarts.
- A target with no bot fails with `404 interface_not_found`.
