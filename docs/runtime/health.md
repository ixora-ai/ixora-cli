# `ixora health`

Ping the AgentOS `/health` endpoint of the resolved instance. Reports status, uptime, and latency. Exits non-zero when unhealthy — handy in scripts and monitoring.

```bash
ixora health
ixora --instance prod health
ixora health --json
```

---

## Output

Table form (default in a TTY):

```
$ ixora health

✓ default  (http://localhost:18000)
  status:  ok
  uptime:  3h 42m  (since 2026-05-15T08:11:04Z)
  latency: 18ms
```

The leading `✓` / `✗` reflects success:

- `✓` — status is `ok`. Exit code `0`.
- `✗` — any other status. Exit code `1`.

JSON form (`--json` or non-TTY):

```json
{
  "ok": true,
  "status": "ok",
  "url": "http://localhost:18000",
  "instance_id": "default",
  "instantiated_at": "2026-05-15T08:11:04Z",
  "uptime_seconds": 13340,
  "latency_ms": 18
}
```

---

## Exit codes

| Condition | Exit code |
|---|---|
| `status == "ok"` | `0` |
| anything else | `1` |
| Network/connection failure reaching the endpoint (server down/unreachable) | `2` (via the standard error handler) |

So you can chain:

```bash
ixora --instance prod health && echo "prod is healthy"
ixora --instance prod health > /dev/null || pagerduty-trigger ...
```

---

## Periodic check

```bash
# Quick liveness loop
while :; do
  date
  ixora --instance prod health --json | jq -r '.status,.latency_ms'
  sleep 30
done
```

Or wire into your existing monitoring stack — the JSON keys mirror the CLI's current `--instance` vocabulary.

---

## See also

- [`status.md`](status.md) — fuller resource overview (agents, databases, interfaces)
- [`../troubleshooting.md`](../troubleshooting.md) — what to check when `health` fails
