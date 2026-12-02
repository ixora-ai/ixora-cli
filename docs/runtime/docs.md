# `ixora docs`

Read the HTTP API of the targeted instance from its OpenAPI spec (`GET /openapi.json`). The API has more endpoints than the CLI wraps; use this group to find one and get a `curl` command for it.

```bash
ixora docs list [--tag <name>]
ixora docs show <key> [--method <m>]
ixora docs spec
```

The spec route is public: it needs no sign-in.

---

## `list`

List every endpoint.

```bash
ixora docs list
ixora docs list --tag metrics
ixora docs list --tag knowledge -o wide
```

| Flag | Purpose |
|---|---|
| `--tag <name>` | Only endpoints with this tag, case-insensitive (`agents`, `knowledge`, `metrics`, `connections`, …) |

```text
$ ixora docs list --tag metrics
  METHOD   PATH                      OPERATION_ID                 TAG       SUMMARY
 ──────────────────────────────────────────────────────────────────────────────────────────────────────
  GET      /metrics                  get_metrics                  Metrics   Get AgentOS Metrics
  POST     /metrics/refresh          refresh_metrics              Metrics   Refresh Metrics
  GET      /metrics/refresh/status   get_metrics_refresh_status   Metrics   Get Metrics Refresh Status
```

Long paths and IDs are shortened to fit the terminal; `-o wide` shows them in full. To list every tag:

```bash
ixora docs spec | jq '[.paths[][].tags[0]] | unique'
```

---

## `show <key>`

Show one endpoint: its parameters, request and response schemas, and a `curl` command. `<key>` is an operation ID (matched first) or a path.

```bash
ixora docs show create_agent_run
ixora docs show /metrics
ixora docs show /knowledge/content --method POST
```

| Flag | Purpose |
|---|---|
| `--method <m>` | The HTTP method. Required when `<key>` is a path with more than one method. |

Without `--method` on such a path, the command exits 1:

```text
Error: Path "/knowledge/content" has multiple methods (GET, POST, DELETE). Specify with --method <verb>.
```

Fields: `Method`, `Path`, `Operation ID`, `Tag`, `Summary`, `Description`, `Parameters`, `Request Body`, `Response Body`, `Curl Example`. `$ref` schemas are expanded inline. `-o json` prints the same fields as one object, with `method` in lower case.

The `curl` command uses the instance's base URL and `<name>` placeholders. A multipart endpoint gets one `-F` per form field; a JSON endpoint gets a `-d` body built from the schema:

```text
Curl Example:   curl -X POST \
  "http://localhost:18000/agents/<agent_id>/runs" \
  -H "Authorization: Bearer $AGENTOS_KEY" \
  -F "message=<message>" \
  -F "stream=<stream>" \
  -F "session_id=<session_id>" \
  -F "user_id=<user_id>" \
  -F "files=<files>" \
  -F "files_metadata=<files_metadata>" \
  -F "version=<version>" \
  -F "background=<background>" \
  -F "factory_input=<factory_input>"
```

### Set the bearer token

The CLI never fills in `$AGENTOS_KEY`. The API takes one of two bearers:

- **A service-account token** (`agno_pat_…`), for scripts. Mint one that holds a role with only the scopes the script needs: `ixora sa create <name> --role <role>`. An admin defines the role with `ixora roles create`. See [`access.md`](access.md#sa-create-name) and [`roles.md`](roles.md).
- **An access token**, valid 15 minutes. Exchange a sign-in key (`ixp_…`) for one:

  ```bash
  curl -X POST http://localhost:18000/auth/token -H "Authorization: Bearer <sign-in key>"
  ```

  The response carries `access_token`.

A sign-in key sent as the bearer of any other route gets a 401.

---

## `spec`

Print the raw OpenAPI JSON to stdout. It is always JSON, whatever `-o` says.

```bash
ixora docs spec > openapi.json
ixora docs spec | jq '.paths | keys | length'
```

---

## See also

- [`status.md`](status.md): the agents, teams, and knowledge bases the instance serves
- [`access.md`](access.md): sign-in keys, access tokens, and service accounts
- [`../global-options.md`](../global-options.md): `--instance`, `--url`, `--key`
