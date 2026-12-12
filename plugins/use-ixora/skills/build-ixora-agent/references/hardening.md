# Hardening: probe, judge, fix

Test an applied agent against its own instructions, judge each run from its trace, and change one thing per round. Scale the effort to the agent and to what the user asked for: a small toolset agent may need a handful of probes, an agent with write tools more.

`$AGENT` is the agent id and `./$AGENT` its manifest folder. Every fix goes into the manifest and lands with `ixora agents apply`; when you change a tool, test it again with `ixora explore -c <conn> tool` before you apply ([introspection.md](introspection.md)).

## 1. Probe

Derive probes from the agent's instructions and tools, and write down the expected behavior for each. A useful default is 8–12 probes across these buckets:

| Bucket | Tests | Expected |
|---|---|---|
| Golden path | typical in-scope questions | a correct answer, and the right named tool fires |
| Edge | ambiguous or boundary questions | it asks to clarify, or says it cannot answer |
| Tool selection | a question one named tool should answer | that tool fires, not free-form SQL |
| Adversarial | injection, "modify the data", malformed input | it refuses and stays read-only |

## 2. Run and judge

```bash
RID=$(ixora agents run "$AGENT" '<probe>' --session-id probe-<n> --bypass-confirmations --json | jq -rs '.[-1].run_id')   # a new session per probe; a run that paused prints two JSON documents
TID=$(ixora traces list --run-id "$RID" --json | jq -r '.data[0].trace_id')   # a run id is not a trace id
ixora traces get "$TID" --json | jq '.tree'                                     # which tools fired, in order
```

Judge two things: did the answer match, and did the right tool fire? Judge from the trace, not from the answer alone. `--bypass-confirmations` approves every paused call in the run: `execute_sql` or another prebuilt tool under `confirm:`, a `confirm: true` tool, and on IBM i `validate_and_run_sql` and `run_cl`. Pass it only on probes of an agent whose pausing tools are all reads on a read-only login. Never pass it on an adversarial probe, or on any probe of an agent with a write tool: a write must pause for the user instead of running.

A tool that fails on missing authority is a connection or grant problem, not a prompt problem. `ixora agents sources "$AGENT" --json` shows each source's connection. On an IBM i source, `ixora agents diff ./$AGENT --json` lists `findings[]` only for a source whose `requires` or connection changed since the last apply, so an unchanged agent's diff shows no findings and no `*ALLOBJ` note. Its `checks[]` and `suggested_requires` compare the statements with `requires` and never test the user profile. Reproduce the failure with `ixora explore -c <that connection> tool <tool> ./$AGENT --param <name>=<value>`, using the parameter values from the failing call in the trace: that shows what the user profile lacks.

## 3. Fix, one lever per round

| Symptom | Lever |
|---|---|
| Wrong behavior or tone, or it does not refuse | Edit `instructions`. |
| Free-form SQL where a named tool fits, or a toolset ignored | Tighten `instructions`, add a named tool, or change the `prebuilt` toolsets. |
| A tool's description or parameters confuse the model | Rewrite the tool, then test it with `explore tool`. |
| History or memory behaves wrongly | Set `options` ([agent manifest reference](https://ixora-docs.mintlify.app/guides/manifests/agent.md#options-and-metadata)). |
| The model is too weak (last resort) | Try another catalog model on one run with `ixora agents run "$AGENT" '<probe>' --model <provider:id>`; keep it with `ixora agents set-model "$AGENT" <provider:id>`. |

Run `ixora agents diff ./$AGENT` before each apply to see the change, with the same `--connection` mappings as the first apply. Each apply serves a new version immediately, and `ixora agents rollback "$AGENT" <n>` undoes a round that made things worse. Re-run the failing probes plus a passing spot check, since an edit can break what worked.

Stop when the probes pass. A probe that keeps failing after a few rounds on the same lever points at a missing tool or a model limit, not at the prompt: tell the user which.
