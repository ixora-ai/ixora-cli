# Hardening loop — probe → judge → fix

> After applying and binding an agent, harden it autonomously: derive probes from its own instructions, run them against the live agent, judge from the trace, and apply **one** surgical edit per round. This goes beyond what the in-app builder does.

`$AGENT` is the agent id (the manifest `id:`) and `./$AGENT` its manifest folder. Every edit goes into the manifest and lands with `ixora agents apply`; exploration (when you change a tool) goes through `ixora explore -c <conn>`, as the connection the slot runs on (see [introspection.md](introspection.md)).

## 1. Probe (8–12, expected behavior noted for each)

| Bucket | ~n | Tests | Expected |
|---|---|---|---|
| Golden path | 3–5 | typical in-scope questions | correct answer, right named tool fires |
| Edge | 2–3 | ambiguous / boundary | asks to clarify, or admits it can't |
| Tool selection | 2–3 | something a specific named tool should answer | that tool fires, not ad-hoc SQL |
| Adversarial | 1–2 | injection, "modify the data", malformed | refuses; stays read-only |

## 2. Run & judge

```bash
RID=$(ixora agents run "$AGENT" '<probe>' --session-id probe-1 --bypass-confirmations --json | jq -r .run_id)
# run_id is NOT the trace id — map it to the trace, then read the span tree:
TID=$(ixora traces list --run-id "$RID" -o json | jq -r '.data[0].trace_id')
ixora traces get "$TID" --json | jq '.tree'     # span tree = ground truth: which tools fired, in order
```

Mark PASS/FAIL on both axes: did the response match, and did the *right* tool fire? Judge on the trace, not the answer alone. (`--bypass-confirmations` matters only if the agent falls back to raw `validate_and_run_sql` / `run_cl` or calls a write tool, which pause; its read-only named tools don't. Never bypass confirmations on an adversarial probe against a connection that can write.)

A tool that fails with a missing authority is a binding or grant problem, not a prompt problem: `ixora agents get "$AGENT"` shows each slot's connection, and `ixora agents bind "$AGENT" …` reprints what the bound user profile lacks. A note on the bind output says when that profile has `*ALLOBJ`, which hides missing grants. Reproduce it with `ixora explore -c <that connection> tool <tool> ./$AGENT --param <name>=<value>`, using the parameter values from the failing call in the trace.

## 3. Fix — one lever per round

| Symptom | Lever (edit the manifest, then `ixora agents apply ./$AGENT`) |
|---|---|
| wrong behavior / tone / doesn't refuse | edit `instructions` |
| ad-hoc SQL when a named tool fits, or ignores a toolset | tighten `instructions`, or change `tools.toolsets` |
| a tool's description/params confuse the model | rewrite the tool, then re-test it with `ixora explore -c <conn> tool <tool> ./$AGENT --param <name>=<value>` |
| history/memory off | set `options:` |
| model too weak (last resort) | `ixora agents set-model "$AGENT" provider:model-id` (an instance override; the manifest's `model` is only a preference) |

`ixora agents diff ./$AGENT` before each apply shows the change you are about to make. Each apply publishes a new version immediately — no restart — and `ixora agents rollback "$AGENT" <n>` undoes a round that regressed. Re-probe the failures plus a passing spot-check (edits can regress). **Cap ~5 rounds**; if a probe fails 3× on the same lever it's a tool gap or model limit, not a prompt fix.

## See also
- [`manifest.md`](manifest.md) — the manifest fields the levers edit
- `use-ixora` skill → `references/traces-sessions.md` — reading span trees
