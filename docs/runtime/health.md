# `ixora health`

Check that the targeted instance's API is up. The command calls `GET /health` and reports the status, uptime, and round-trip latency. Its exit code tells a script whether the instance is healthy.

```bash
ixora health
ixora -i prod health
ixora health -o json
```

No subcommands and no flags of its own. For what you can run on the instance and what needs attention, use [`ixora status`](status.md).

---

## Output

In a terminal:

```text
$ ixora health

✓ default (http://localhost:18000)
  status:  ok
  uptime:  51m 44s (since 2026-09-23T22:34:17.268412Z)
  latency: 34ms
```

`✓` means the status is `ok`; `✗` means any other status. With `--url`, the URL replaces the instance name.

Piped, or with `-o json`:

```json
{
  "ok": true,
  "status": "ok",
  "url": "http://localhost:18000",
  "instance_id": "default",
  "instantiated_at": "2026-09-23T22:34:17.268412Z",
  "uptime_seconds": 3104,
  "latency_ms": 34
}
```

| Field | Meaning |
|---|---|
| `ok` | `true` when `status` is `ok` |
| `status` | The status string `/health` returned |
| `url` | The base URL the CLI called |
| `instance_id` | The targeted instance. Absent with `--url`. |
| `instantiated_at` | When the API process started |
| `uptime_seconds` | Seconds since `instantiated_at` |
| `latency_ms` | Round trip of the health request |

---

## Exit codes

| Exit | When |
|---|---|
| `0` | The API answered with status `ok` |
| `1` | The API answered with another status, or refused the request (4xx other than 429) |
| `2` | The API is unreachable, failed (5xx), or rate-limited the request (429) |

```bash
ixora -i prod health > /dev/null && echo 'prod is healthy'
```

An unreachable instance prints:

```text
Error: Cannot connect to http://localhost:18000 -- verify the URL is reachable (e.g. `curl http://localhost:18000/health`).
```

The API answers nothing, `/health` included, while a boot-time database migration runs. On a local instance, follow it with `docker compose logs -f api` (or `podman compose logs -f api`).

---

## Poll from a script

```bash
while :; do
  ixora -i prod health -o json | jq -r '"\(.status) \(.latency_ms)ms"'
  sleep 30
done
```

`/health` is a public route. A monitor that cannot run the CLI can call it with `curl` and no token.

---

## See also

- [`status.md`](status.md): what you can run, as whom, and what needs attention
- [`../local-instance.md`](../local-instance.md#everyday-commands): container status of a local instance
- [`../troubleshooting.md`](../troubleshooting.md): what to check when `health` fails
