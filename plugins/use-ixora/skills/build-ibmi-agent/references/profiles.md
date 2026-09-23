# Profiles: an optional least-privilege starting point

> Optional. Offer it; skipping it is normal. The agent runs on the user's default connection or on whatever connection they bind. Profile design and management differ per company and per use case, so everything here is a recommendation for the user to adapt, never a policy.

## Who you are talking to

On IBM i the developer and the administrator are often the same person. Address the user directly ("run this in ACS Run SQL Scripts"). Mention handing a script to a security officer only as an option.

## Ask first

- Reuse an existing service profile or group profile? Then use its name in the script and tell the user to skip its `CRTUSRPRF` line. A group profile holds grants for several profiles: grant to the group and make each service profile a member (`CHGUSRPRF … GRPPRF(<group>)`).
- A naming standard for user profiles? Use it. Without one, suggest the agent id's initials plus the slot, upper case, at most 10 characters (`order-holds` + `inspect` → `OHINSPECT`).
- Authorization lists? Grant through the list (`ADDAUTLE`) where the shop secures objects with one, instead of `GRTOBJAUT`.
- A change-control step for new profiles and grants? The committed `profiles/<slot>.sql` is the change to submit.

## Split slots by authority

| Tools | Slot |
|---|---|
| Reads that need the same authority | one slot |
| A write | its own slot, calling a procedure that adopts its owner's authority; the slot needs only `EXECUTE` on it and `*EXECUTE` on its library |
| A read that needs a special authority (`*JOBCTL` for other users' job logs) | its own slot, so the other slots keep `SPCAUT(*NONE)` |
| The built-in tools (`tools.profile`) | the slot with the least authority: they run free-form SQL and CL commands |

Never split further than the authority differs. A shop rule of one profile per agent is fine: then one slot holds everything and its profile has the union.

A write procedure adopts its owner's authority when its program runs with `USRPRF(*OWNER)` (`SET OPTION USRPRF = *OWNER` in an SQL procedure). That covers its static SQL only: dynamic SQL inside it (`EXECUTE IMMEDIATE`, `PREPARE`) still runs as the caller unless it also has `DYNUSRPRF = *OWNER`. Check both:

```bash
cat > adopt.sql <<'SQL'
SELECT R.ROUTINE_SCHEMA, R.ROUTINE_NAME, P.USER_PROFILE, P.SQL_DYNAMIC_USER_PROFILE, P.PROGRAM_OWNER
  FROM QSYS2.SYSROUTINES R
  JOIN QSYS2.PROGRAM_INFO P
    ON P.PROGRAM_LIBRARY = SUBSTR(R.EXTERNAL_NAME, 1, LOCATE('/', R.EXTERNAL_NAME) - 1)
   AND P.PROGRAM_NAME = SUBSTR(R.EXTERNAL_NAME, LOCATE('/', R.EXTERNAL_NAME) + 1)
 WHERE R.ROUTINE_SCHEMA = 'ORDLIB' AND R.ROUTINE_NAME = 'RELEASE_HOLD'
SQL
ixora explore -c <conn> sql -- "$(cat adopt.sql)"   # USER_PROFILE *OWNER: static SQL adopts; SQL_DYNAMIC_USER_PROFILE *OWNER: dynamic SQL too
```

A write that is not a `CALL` (`INSERT`, `UPDATE`, `DELETE`) runs only on a connection with `access=all` (`ixora connections add … --option access=all`), which also lifts the read-only gate from every tool on that connection, the built-in free-form SQL included. A procedure that adopts its owner's authority needs neither `access=all` nor `*CHANGE` on the file.

`GRANT EXECUTE ON PROCEDURE ORDLIB.RELEASE_HOLD` fails with SQL0476 when more than one routine has that name (an overload). Then grant the one the tool calls by its specific name, `GRANT EXECUTE ON SPECIFIC PROCEDURE ORDLIB.<specific name> TO <USRPRF>`; `QSYS2.SYSROUTINES` lists each overload's `SPECIFIC_NAME` and parameters.

## `requires`

`requires` is optional. Declare it when the user wants profiles designed; leave it out otherwise. A slot without it gets one note in diff when its tools use something beyond `*PUBLIC`, and no per-object warnings.

`ixora agents diff ./<agent-id> -o json` returns (apply returns the same when it writes):
- `suggested_requires.<slot>`: what the slot's tools use, in `requires` form. A read of a file is `*USE` on it and `*EXECUTE` on its library, in CL system names (`ORDLIB/ORDHDR`, not the SQL name `ORDER_HEADERS`). A change is `*CHANGE`. A routine is `EXECUTE` on it (SQL name) and `*EXECUTE` on its library. An IBM service adds what IBM documents it needs (below).
- `references[]`: each tool's objects and what each needs, with a `note` where an IBM service needs more in some cases (other users' data, column groups, the object a parameter names).

Fold the suggestions in and keep what the user adds (a message queue a service reads that `*PUBLIC` cannot, an authorization list). Toolset tools on the slot count too.

**Never grant less than `*PUBLIC` already gives.** IBM i does not consult `*PUBLIC` for a profile that has a private authority to the object, so a private grant replaces the public one for that profile. Leave out `EXECUTE` on IBM services, `*EXECUTE` on QSYS2 and SYSTOOLS (`*PUBLIC *USE` there), and a queue `*PUBLIC` can read: QSYS/QSYSOPR is `*PUBLIC *OBJOPR *READ *ADD *EXECUTE` on a default IBM i, and a private `*USE` would take `*ADD` away. Declare an object only when `*PUBLIC` lacks what the tool needs.

**Some suggestions allow much more than the tool uses.** Say so and let the user choose, or drop the tool:
- `QIBM_DB_SQLADM` (ACTIVE_QUERY_INFO) is database administration, not one read: it also lets the profile change other jobs' query attributes (CHGQRYA), override QAQQINI, and manage plan cache monitors and query thresholds. `*JOBCTL`, the alternative, lets it hold, change, and end other users' jobs.
- `*SECADM` (FUNCTION_USAGE) lets the profile create, change, and delete user profiles. Give such a tool a slot of its own, or leave it out.
- `*JOBCTL` (JOBLOG_INFO, SYSTEM_ACTIVITY_INFO) controls other users' jobs besides reading them.

One slot with `requires` declares exactly one profile; its tools need no `profile:`, and it binds without a slot name:

```yaml
profiles:
  jobs:
    description: Read every user's job logs
    requires:
      special_authorities: ["*JOBCTL"]
```

## IBM services

ixora carries a map of the IBM i services agents commonly call, each checked against IBM's documentation. When a slot declares `requires`, diff warns about an authority a service needs that the slot does not declare, naming it: `QSYS2.JOBLOG_INFO needs *JOBCTL to read other users' job logs: add it to profiles.inspect.requires.special_authorities`. Where IBM names a function usage as an alternative to a special authority, the suggestion is the function usage (`QIBM_DB_SYSMON` for `GET_JOB_INFO`) and the alternative is named; declaring either satisfies it. A function usage is not always the narrower choice (above). Conditional needs stay in the reference notes. A service outside the map gets a note pointing at its IBM documentation page; read its Authorization section.

Some services return fewer rows or null columns instead of failing when authority is missing: `ACTIVE_JOB_INFO` (detailed columns with `DETAILED_INFO` `'ALL'` or `'FULL'`; the default `'NONE'` needs nothing), `OUTPUT_QUEUE_ENTRIES` and `JOB_QUEUE_INFO` (queues the profile cannot read), `USER_INFO` (profiles it cannot read), `SYSTEM_STATUS_INFO` (partition columns). The rehearsal catches these.

## The scripts

Write one script per slot, `profiles/<slot>.sql` in the agent folder (a single-file agent moves to `agents/<id>/agent.yaml` first), from the slot's `requires` and diff's `references`. ACS Run SQL Scripts format: `CL:` before a CL command, a native `GRANT` for an SQL privilege, `;` after every statement, `--` comments.

- No host, system name, timestamp, or password: write `<host>`, `<system>`, `<conn>`, and `<choose>`, so one script serves a development and a production system.
- Keep `;` out of comment lines: ACS may split a statement at one.
- Above each grant, a comment names the tools that need it, sorted: the tools whose references carry the entry in their `requires` or name its object. When the line names something other than the reference's object, add that object in parentheses: `*JOBCTL for msgw_jobs (QSYS2.JOBLOG_INFO)`, or `list_holds (ORDLIB.ORDER_HEADERS)` above `ORDLIB/ORDHDR` when the tool uses the SQL name. An entry no reference derives gets `-- declared in requires: no tool reference derives it`.
- When `requires` or a tool changes, update the script in the same change and keep the profile names already in it.

Every script starts with this header:

```sql
-- profiles/<slot>.sql: an IBM i user profile for slot '<slot>' of agent <agent-id>.
-- Written from agent.yaml's requires and ixora agents diff. Update it when requires or a tool changes.
-- A least-privilege starting point, not a policy: adapt it to your shop's conventions (an existing
-- service or group profile, authorization lists, naming standard, change control) before you run it.
-- Run it in ACS Run SQL Scripts (SQL naming) as a profile with *SECADM, the special authorities it
-- grants, and authority to grant each object. ixora never runs it.
-- Type the password over <choose> in the ACS editor and keep the quotes, but never save it to this file:
-- it is committed with the agent. CL upper-cases an unquoted password, and at QPWDLVL 2 or 3 case counts.
```

Then, one blank line between blocks:

1. **Profile.** `-- Slot '<slot>': <description>`, then `-- Special authorities: none.` or `-- Special authorities: <SA> for <tools>.`, then `-- The profile exists already? Skip CRTUSRPRF.` (with special authorities, the line continues `CHGUSRPRF SPCAUT replaces its whole list, so name its current special authorities too.`), then:
   `CL: CRTUSRPRF USRPRF(<USRPRF>) PASSWORD('<choose>') SPCAUT(<special authorities>|*NONE) INLMNU(*SIGNOFF) LMTCPB(*YES) TEXT('ixora <agent-id>: <slot>');`
2. **Grants**, in `requires` order (objects, SQL privileges, function usage), each under its tools comment:
   - `CL: GRTOBJAUT OBJ(<LIB/OBJ>) OBJTYPE(<type>) USER(<USRPRF>) AUT(<authority>);` (a library `L` is `OBJ(QSYS/L) OBJTYPE(*LIB)`);
   - `GRANT <privilege> ON <on> TO <USRPRF>;`
   - `CL: CHGFCNUSG FCNID(<id>) USER(<USRPRF>) USAGE(*ALLOWED);`
3. **Notes**, when there are any: `-- Notes:`, then one `--   ` line each:
   - `<tool>, <object>: <note>` for each reference note;
   - `<tool>, <object>: when the procedure adopts its owner's authority (SET OPTION USRPRF = *OWNER, and DYNUSRPRF = *OWNER for its dynamic SQL), <USRPRF> needs no authority to what it changes.` for a procedure the slot calls;
   - `<tool> writes with <INSERT|UPDATE|DELETE|MERGE> (not a CALL): its connection needs access=all, set on the connections add line below. access=all also lifts the read-only gate from every tool on this slot, the built-in free-form SQL included. A procedure that adopts its owner's authority needs neither access=all nor *CHANGE on the file.` for such a write tool;
   - `GRANT EXECUTE ON <on> fails with SQL0476 when more than one routine has that name: then grant ON SPECIFIC <PROCEDURE|FUNCTION> with the specific name of the one the tool calls.` for each routine grant;
   - `The built-in IBM i tools (free-form SQL and CL commands, run with confirmation) run on this slot too: <USRPRF>'s authority is their only limit.` on the `tools.profile` slot, or the only slot.
4. **Next**: the `connections add` and `bind` commands and the rehearsal checklist, as in the examples.
   - On a one-slot agent the bind line has no slot name: `ixora agents bind <agent-id> <u>@<system>`.
   - A slot with a write that is not a `CALL` ends its `connections add` line with ` --option access=all`.
   - The checklist names the manifest's read tools under `explore tool`. `explore tool` does not resolve toolset tools, so a slot with toolsets gets this item too:
     ```sql
     --   [ ] Each toolset tool returns the same rows, with the same columns filled, as it does as <conn>:
     --         ixora agents toolsets get <toolset> | jq -r '.tool_metadata.<tool>.statement' > <tool>.sql
     --         (then write a value in place of each :<param> in <tool>.sql)
     --         ixora explore -c <u>@<system> sql -- "$(cat <tool>.sql)"
     --         ixora explore -c <conn> sql -- "$(cat <tool>.sql)"
     --       for the tools of <toolsets>.
     ```
   - A read tool whose statement is a `CALL` goes in its own item for the verify run, since `explore` does not run `CALL`.
   - Each write tool gets its own item.

### Example: `order-holds`, folder `agents/order-holds`

`profiles/inspect.sql`, after the header:

```sql
-- Slot 'inspect': Read orders, customers, and hold history in ORDLIB
-- Special authorities: none.
-- The profile exists already? Skip CRTUSRPRF.
CL: CRTUSRPRF USRPRF(OHINSPECT) PASSWORD('<choose>') SPCAUT(*NONE) INLMNU(*SIGNOFF) LMTCPB(*YES) TEXT('ixora order-holds: inspect');

-- customer_credit, list_holds, order_history
CL: GRTOBJAUT OBJ(QSYS/ORDLIB) OBJTYPE(*LIB) USER(OHINSPECT) AUT(*EXECUTE);
-- customer_credit, list_holds
CL: GRTOBJAUT OBJ(ORDLIB/CUSTMAS) OBJTYPE(*FILE) USER(OHINSPECT) AUT(*USE);
-- order_history
CL: GRTOBJAUT OBJ(ORDLIB/HOLDLOG) OBJTYPE(*FILE) USER(OHINSPECT) AUT(*USE);
-- list_holds
CL: GRTOBJAUT OBJ(ORDLIB/ORDHDR) OBJTYPE(*FILE) USER(OHINSPECT) AUT(*USE);

-- Next, as yourself:
--   ixora connections add --host <host> --user OHINSPECT
--   ixora agents bind order-holds inspect=ohinspect@<system>
-- Rehearse: completeness, not only success.
--   [ ] The bind reports no missing authority, no "could not check", and no *ALLOBJ note for inspect.
--   [ ] Each read tool returns the same rows, with the same columns filled, as it does as <conn>:
--         ixora explore -c ohinspect@<system> tool <tool> agents/order-holds --param <name>=<value>
--         ixora explore -c <conn> tool <tool> agents/order-holds --param <name>=<value>
--       for customer_credit, list_holds, order_history.
--   [ ] A verify run shows each tool it calls ran as OHINSPECT@<SYSTEM> via binding.
```

`profiles/release.sql`, after the header:

```sql
-- Slot 'release': Release a credit hold through ORDLIB.RELEASE_HOLD
-- Special authorities: none.
-- The profile exists already? Skip CRTUSRPRF.
CL: CRTUSRPRF USRPRF(OHRELEASE) PASSWORD('<choose>') SPCAUT(*NONE) INLMNU(*SIGNOFF) LMTCPB(*YES) TEXT('ixora order-holds: release');

-- release_hold
CL: GRTOBJAUT OBJ(QSYS/ORDLIB) OBJTYPE(*LIB) USER(OHRELEASE) AUT(*EXECUTE);
-- release_hold
GRANT EXECUTE ON PROCEDURE ORDLIB.RELEASE_HOLD TO OHRELEASE;

-- Notes:
--   release_hold, ORDLIB.RELEASE_HOLD: when the procedure adopts its owner's authority (SET OPTION USRPRF = *OWNER, and DYNUSRPRF = *OWNER for its dynamic SQL), OHRELEASE needs no authority to what it changes.
--   GRANT EXECUTE ON PROCEDURE ORDLIB.RELEASE_HOLD fails with SQL0476 when more than one routine has that name: then grant ON SPECIFIC PROCEDURE with the specific name of the one the tool calls.

-- Next, as yourself:
--   ixora connections add --host <host> --user OHRELEASE
--   ixora agents bind order-holds release=ohrelease@<system>
-- Rehearse: completeness, not only success.
--   [ ] The bind reports no missing authority, no "could not check", and no *ALLOBJ note for release.
--   [ ] release_hold writes: run the agent without --bypass-confirmations, approve the pending call, and check the change it made.
--   [ ] A verify run shows each tool it calls ran as OHRELEASE@<SYSTEM> via binding.
```

`release_hold` is a `CALL`, which passes under the default `access` (`read call`), so its `connections add` line has no `--option access=all`.

### Example: `msgw-watch` split by authority

`msgw_jobs` needs `*JOBCTL` for JOBLOG_INFO on other users' jobs. Its ACTIVE_JOB_INFO call uses `DETAILED_INFO => 'NONE'` and needs nothing.

`qsysopr_pending_replies` needs nothing beyond `*PUBLIC`: QSYSOPR is `*PUBLIC *OBJOPR *READ *ADD *EXECUTE`, which includes the `*USE` that MESSAGE_QUEUE_INFO needs.

Two slots follow, and `operator` declares no `requires`. The built-in tools go on `operator`. A shop that keeps one profile per agent keeps one slot with `*JOBCTL`.

```yaml
profiles:
  jobs:
    description: Read the job logs of other users' jobs that wait on a reply
    requires:
      special_authorities: ["*JOBCTL"]
  operator:
    description: Read the QSYSOPR message queue
tools:
  profile: operator            # built-in tools run without *JOBCTL
  ibmi_files: [tools/messages.yaml]
# tools/messages.yaml: msgw_jobs gets `profile: jobs`, qsysopr_pending_replies `profile: operator`
```

`profiles/jobs.sql`, after the header:

```sql
-- Slot 'jobs': Read the job logs of other users' jobs that wait on a reply
-- Special authorities: *JOBCTL for msgw_jobs (QSYS2.JOBLOG_INFO).
-- The profile exists already? Skip CRTUSRPRF. CHGUSRPRF SPCAUT replaces its whole list, so name its current special authorities too.
CL: CRTUSRPRF USRPRF(MWJOBS) PASSWORD('<choose>') SPCAUT(*JOBCTL) INLMNU(*SIGNOFF) LMTCPB(*YES) TEXT('ixora msgw-watch: jobs');

-- Notes:
--   msgw_jobs, QSYS2.JOBLOG_INFO: Needs *JOBCTL to read other users' job logs. A job whose user has *ALLOBJ also needs *ALLOBJ or QIBM_ACCESS_ALLOBJ_JOBLOG.

-- Next, as yourself:
--   ixora connections add --host <host> --user MWJOBS
--   ixora agents bind msgw-watch jobs=mwjobs@<system>
-- Rehearse: completeness, not only success.
--   [ ] The bind reports no missing authority, no "could not check", and no *ALLOBJ note for jobs.
--   [ ] Each read tool returns the same rows, with the same columns filled, as it does as <conn>:
--         ixora explore -c mwjobs@<system> tool <tool> agents/msgw-watch --param <name>=<value>
--         ixora explore -c <conn> tool <tool> agents/msgw-watch --param <name>=<value>
--       for msgw_jobs.
--   [ ] A verify run shows each tool it calls ran as MWJOBS@<SYSTEM> via binding.
```

`profiles/operator.sql` has no grant block. Its notes are the MESSAGE_QUEUE_INFO reference note and the built-in tools note, and its checklist names `qsysopr_pending_replies`.

## Rehearse

After the user creates the profiles:

1. `ixora connections add --host <host> --user <USRPRF>` for each (the user types the password).
2. `ixora agents bind <agent-id> <slot>=<connection> … -o table`: no missing authority, no `could not check`, and no `*ALLOBJ` note. In JSON: no `findings[]` with status `missing` or `unknown`, and `notes[]` empty.
3. Each read tool as the new profile and as `<conn>`. Compare rows and filled columns. Fewer rows or nulls as the new profile is a gap in `requires`, even when both succeed.
   - A tool of the manifest: `ixora explore -c <connection> tool <tool> ./<agent-id> --param <name>=<value>`.
   - A toolset tool on the slot, where services such as `SYSTEM_STATUS` return nulls instead of failing: save its statement, write a value in place of each `:<param>` in the file, and run it with `explore sql`:

     ```bash
     ixora agents toolsets get <toolset> | jq -r '.tool_metadata.<tool>.statement' > <tool>.sql
     ixora explore -c <connection> sql -- "$(cat <tool>.sql)"
     ```
4. A verify run (SKILL.md, Verify): each tool ran as the new profile, `via binding`. A read tool whose statement is a `CALL` is checked here, since `explore` does not run `CALL`. A write tool: run without `--bypass-confirmations`, approve, and check the change.

## `*ALLOBJ`

A profile with `*ALLOBJ` passes every object check, so findings checked through it say nothing about least privilege; diff, apply, and bind add a note when that happens. Developers on IBM i often have `*ALLOBJ`. Build with it if that is what the user has, and prove least privilege with the rehearsal.
