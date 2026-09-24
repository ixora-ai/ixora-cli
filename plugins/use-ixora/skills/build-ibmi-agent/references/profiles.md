# User profiles: a least-privilege starting point

Optional. The agent already runs on the user's default connection or a bound one. What you produce here is a recommendation the user adapts to their shop, not a policy. On IBM i the developer and the administrator are often the same person, so address the user directly ("run this in ACS Run SQL Scripts") and mention a security officer only as an option. The step works the same for an agent applied earlier.

`<profile>` below is an agent profile's name (the manifest's `profiles:` key); `<USRPRF>` is an IBM i user profile.

Contents:

- [Procedure](#procedure)
- [Fit the shop's conventions](#fit-the-shops-conventions)
- [Split agent profiles by authority](#split-agent-profiles-by-authority)
- [`requires` from diff](#requires-from-diff)
- [IBM services](#ibm-services)
- [The scripts](#the-scripts)
- [Rehearse](#rehearse)
- [`*ALLOBJ`](#allobj)

## Procedure

A usual order. What depends on what: `requires` comes from diff, the scripts from `requires` and the shop's conventions, and the rehearsal from the created user profiles.

```text
- [ ] Ask about the shop's conventions that bear on this agent
- [ ] Agree on the agent profile split with the user
- [ ] Fill each agent profile's `requires` from `ixora agents diff ./<agent-id> -o json`
- [ ] Write `profiles/<profile>.sql` per agent profile and show each one to the user
- [ ] The user creates the user profiles (they run the scripts; you never do)
- [ ] Rehearse: add the connections, bind, compare each tool's rows
- [ ] Offer to commit agent.yaml, the tools, and profiles/ together, after the password check in SKILL.md
```

When `requires` or a tool changes later, update the scripts in the same change and keep the user profile names already in them.

## Fit the shop's conventions

Ask about what applies to this agent, and fit the rest to the answers:

- An existing user profile or group profile to reuse: use its name and tell the user to skip its `CRTUSRPRF` line. A group profile holds grants for several user profiles: grant to the group and make each of the agent's user profiles a member (`CHGUSRPRF … GRPPRF(<group>)`).
- A naming standard: use it. Without one, suggest the agent id's initials plus the agent profile's name, upper case, at most 10 characters (`order-holds` + `inspect` → `OHINSPECT`).
- Authorization lists: where the shop secures objects with one, grant through it (`ADDAUTLE`) instead of `GRTOBJAUT`.
- Change control: the committed `profiles/<profile>.sql` is the change to submit.

## Split agent profiles by authority

Split by the authority tools need, not by topic, and no further than the authority differs. Show the split and accept a simpler one: one user profile per agent is a common shop rule, and then one agent profile holds the union.

| Tools | Agent profile |
|---|---|
| Reads that need the same authority | one agent profile |
| A write | its own, calling a procedure that adopts its owner's authority, so its user profile needs only `EXECUTE` on it and `*EXECUTE` on its library |
| A read that needs a special authority (`*JOBCTL` for other users' job logs) | its own, so the others keep `SPCAUT(*NONE)` |
| The built-in tools (`tools.profile`) | the one with the least authority: they run free-form SQL and CL commands |

A procedure adopts its owner's authority when its program runs with `USRPRF(*OWNER)` (`SET OPTION USRPRF = *OWNER` in an SQL procedure). That applies to its static SQL only; dynamic SQL inside it (`EXECUTE IMMEDIATE`, `PREPARE`) still runs as the caller unless it also has `DYNUSRPRF = *OWNER`. Check both:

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

A write that is not a `CALL` (`INSERT`, `UPDATE`, `DELETE`) runs only on a connection with SQL access level `all` (`ixora connections add … --option access=all`), which also lifts the read-only gate from every tool on that connection, the built-in free-form SQL included. A procedure that adopts its owner's authority needs neither `access=all` nor `*CHANGE` on the file.

`GRANT EXECUTE ON PROCEDURE ORDLIB.RELEASE_HOLD` fails with `SQL0476` when more than one routine has that name. Then grant the one the tool calls by its specific name: `GRANT EXECUTE ON SPECIFIC PROCEDURE ORDLIB.<specific name> TO <USRPRF>`. `QSYS2.SYSROUTINES` lists each overload's `SPECIFIC_NAME` and parameters.

## `requires` from diff

`ixora agents diff ./<agent-id> -o json` returns (apply returns the same when it writes):

- `suggested_requires.<profile>`: what the agent profile's tools use, in `requires` form. A read of a file is `*USE` on it and `*EXECUTE` on its library, in CL system names (`ORDLIB/ORDHDR`, not the SQL name `ORDER_HEADERS`). A change is `*CHANGE`. A routine is `EXECUTE` on it (SQL name) and `*EXECUTE` on its library. An IBM service adds what IBM documents it needs.
- `references[]`: `{tool, slot, object, type, usage, requires, note}` per object a tool names (`slot` is the agent profile), with a `note` where an IBM service needs more in some cases (other users' data, column groups, the object a parameter names).

Diff derives these only for an agent profile it can check: one bound to a connection of yours, or unbound with your default connection behind it. With neither, it is noted `profile '<profile>' is not bound: its tools were not checked`; apply, bind the agent profile to `<conn>`, and diff again.

When the user already has a user profile for an agent profile, a script may be unnecessary: bind the agent profile to that user profile's connection, and bind's `findings[].fix` gives the `GRTOBJAUT`, `GRANT`, `CHGUSRPRF`, or `CHGFCNUSG` line for each declared `requires` entry the user profile lacks.

Fold the suggestions into each agent profile's `requires`, toolset tools included, and keep what the user adds (a message queue that `*PUBLIC` cannot read, an authorization list). With a single declared agent profile, its tools need no `profile:`, and it binds without naming it:

```yaml
profiles:
  jobs:
    description: Read every user's job logs
    requires:
      special_authorities: ["*JOBCTL"]
```

**Never declare what `*PUBLIC` already gives.** IBM i does not consult `*PUBLIC` for a user profile that has a private authority to the object, so a private grant replaces the public one for that user profile and can give it less. Leave out `EXECUTE` on IBM services, `*EXECUTE` on QSYS2 and SYSTOOLS (`*PUBLIC *USE` there), and a queue `*PUBLIC` can read: QSYS/QSYSOPR is `*PUBLIC *OBJOPR *READ *ADD *EXECUTE` on a default IBM i, and a private `*USE` would take `*ADD` away.

**Some suggestions allow much more than the tool uses.** Read the reference note to the user and let them choose, or drop the tool:

- `QIBM_DB_SQLADM` (ACTIVE_QUERY_INFO) is database administration: it also lets the user profile change other jobs' query attributes (CHGQRYA), override QAQQINI, and manage plan cache monitors and query thresholds. `*JOBCTL`, the alternative, lets it hold, change, and end other users' jobs.
- `*SECADM` (FUNCTION_USAGE) lets the user profile create, change, and delete user profiles. Give such a tool an agent profile of its own, or leave it out.
- `*JOBCTL` (JOBLOG_INFO, SYSTEM_ACTIVITY_INFO) controls other users' jobs besides reading them.

## IBM services

ixora carries a map of the IBM i services agents commonly call, checked against IBM's documentation. When an agent profile declares `requires`, diff warns about an authority a service needs that the agent profile lacks, and says where to add it: `QSYS2.JOBLOG_INFO needs *JOBCTL to read other users' job logs: add it to profiles.inspect.requires.special_authorities`. Where IBM names a function usage as an alternative to a special authority, the suggestion is the function usage (`QIBM_DB_SYSMON` for `GET_JOB_INFO`) and the alternative is named; declaring either satisfies the check. A service outside the map gets a note pointing at its IBM documentation page: read its Authorization section.

Some services return fewer rows or null columns instead of failing when authority is missing: `ACTIVE_JOB_INFO` (detailed columns with `DETAILED_INFO` `'ALL'` or `'FULL'`; the default `'NONE'` needs nothing), `OUTPUT_QUEUE_ENTRIES` and `JOB_QUEUE_INFO` (queues the user profile cannot read), `USER_INFO` (user profiles it cannot read), and `SYSTEM_STATUS_INFO` (partition columns). The rehearsal catches these.

## The scripts

Write one script per agent profile, `profiles/<profile>.sql` in the agent folder (a single-file agent moves to `<agent-id>/agent.yaml` first), from its `requires` and diff's `references`. It is an ACS Run SQL Scripts file: `CL:` before a CL command, a native `GRANT` for an SQL privilege, `;` after every statement, `--` comments.

- No host name, system name, timestamp, or password: write `<host>`, `<system>`, `<conn>`, and `<choose>`, so one script serves a development and a production system.
- Keep `;` out of comment lines: ACS may split a statement there.
- Above each grant, a comment names the tools that need it (from `references`). When the grant names another object than the tool's statement does, add that object in parentheses: `-- list_holds (ORDLIB.ORDER_HEADERS)` above the grant on `ORDLIB/ORDHDR`. An entry no reference derives gets `-- declared in requires: no tool reference derives it`.

Start every script with this header:

```sql
-- profiles/<profile>.sql: an IBM i user profile for agent profile '<profile>' of agent <agent-id>.
-- Written from agent.yaml's requires and ixora agents diff. Update it when requires or a tool changes.
-- A least-privilege starting point, not a policy: adapt it to your shop's conventions (an existing
-- user profile or group profile, authorization lists, naming standard, change control) before you run it.
-- Run it in ACS Run SQL Scripts (SQL naming) as a user profile with *SECADM, the special authorities
-- it grants, and authority to grant each object. ixora never runs it.
-- Type the password over <choose> in the ACS editor and keep the quotes, but never save it to this file:
-- it is committed with the agent. CL upper-cases an unquoted password, and at QPWDLVL 2 or 3 case counts.
```

Then these blocks, one blank line apart, as in the example below:

1. **User profile**: the agent profile and its description, its special authorities and the tools that need them, the `CRTUSRPRF` line, and a reminder to skip it for an existing user profile. With special authorities, add that `CHGUSRPRF SPCAUT` replaces the whole list, so an existing user profile's current ones must be named too.
2. **Grants**, in `requires` order (objects, SQL privileges, function usage): `GRTOBJAUT` (a library `L` is `OBJ(QSYS/L) OBJTYPE(*LIB)`), `GRANT`, and `CHGFCNUSG … USAGE(*ALLOWED)`.
3. **Notes**, when there are any: each reference `note`; for a procedure the agent profile calls, that it needs no authority to what it changes when it adopts its owner's authority; for a write that is not a `CALL`, that its connection needs SQL access level `all` and what that lifts; the `SQL0476` fallback for each routine grant; and, on the `tools.profile` agent profile, that the built-in free-form SQL and CL tools run with this user profile's authority.
4. **Next**: the `connections add` line (ending ` --option access=all` for a non-`CALL` write), the `bind` line (no agent profile name when the agent has one), and a rehearsal checklist: the bind check, each manifest read tool under `explore tool`, toolset tools under `explore sql` (see [Rehearse](#rehearse)), a `CALL` read tool and each write tool as their own verify-run items, and a verify run that shows the new user profile `via binding`.

### Example: `order-holds`, folder `agents/order-holds`

`profiles/inspect.sql`, after the header:

```sql
-- Agent profile 'inspect': Read orders, customers, and hold history in ORDLIB
-- Special authorities: none.
-- The user profile exists already? Skip CRTUSRPRF.
CL: CRTUSRPRF USRPRF(OHINSPECT) PASSWORD('<choose>') SPCAUT(*NONE) INLMNU(*SIGNOFF) LMTCPB(*YES) TEXT('ixora order-holds: inspect');

-- customer_credit, list_holds, order_history
CL: GRTOBJAUT OBJ(QSYS/ORDLIB) OBJTYPE(*LIB) USER(OHINSPECT) AUT(*EXECUTE);
-- customer_credit, list_holds
CL: GRTOBJAUT OBJ(ORDLIB/CUSTMAS) OBJTYPE(*FILE) USER(OHINSPECT) AUT(*USE);
-- order_history
CL: GRTOBJAUT OBJ(ORDLIB/HOLDLOG) OBJTYPE(*FILE) USER(OHINSPECT) AUT(*USE);
-- list_holds
CL: GRTOBJAUT OBJ(ORDLIB/ORDHDR) OBJTYPE(*FILE) USER(OHINSPECT) AUT(*USE);

-- Notes:
--   The built-in IBM i tools (free-form SQL and CL commands, run with confirmation) run on this agent profile too: OHINSPECT's authority is their only limit.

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
-- Agent profile 'release': Release a credit hold through ORDLIB.RELEASE_HOLD
-- Special authorities: none.
-- The user profile exists already? Skip CRTUSRPRF.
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

`release_hold` is a `CALL`, which the default SQL access level (`read call`) allows, so its `connections add` line has no `--option access=all`.

An agent profile that needs a special authority follows the same pattern. For an agent `msgw-watch` whose `msgw_jobs` tool reads other users' job logs (`*JOBCTL` for `QSYS2.JOBLOG_INFO`) while `qsysopr_pending_replies` needs nothing beyond `*PUBLIC`, the split is a `jobs` agent profile with `special_authorities: ["*JOBCTL"]` and an `operator` agent profile with no `requires` that also takes `tools.profile`. `profiles/jobs.sql` then reads `-- Special authorities: *JOBCTL for msgw_jobs (QSYS2.JOBLOG_INFO).` and `SPCAUT(*JOBCTL)`, and has no grant block. A shop that keeps one user profile per agent keeps one agent profile with `*JOBCTL`.

Show each script to the user: say what each line grants and which tool needs it, and read out its notes. The user runs it in ACS Run SQL Scripts, typing the password over `<choose>` in the editor (keeping the quotes) without saving it to the file.

## Rehearse

After the user creates the user profiles:

1. `ixora connections add --host <host> --user <USRPRF>` for each user profile. The user runs it and types the password.
2. `ixora agents bind <agent-id> <profile>=<connection> … -o table`: expect no missing authority, no `could not check`, and no `*ALLOBJ` note. In JSON: no `findings[]` with status `missing` or `unknown`, and `notes[]` empty.
3. Run each read tool as the new user profile and as `<conn>`, and compare rows and filled columns. Fewer rows or null columns as the new user profile is a gap in `requires`, even when both succeed.
   - A manifest tool: `ixora explore -c <connection> tool <tool> ./<agent-id> --param <name>=<value>`.
   - A toolset tool on the agent profile (`explore tool` does not resolve toolset tools, and services such as `SYSTEM_STATUS` return nulls instead of failing): save its statement, write a value in place of each `:<param>` in the file, and run it with `explore sql`:

     ```bash
     ixora agents toolsets get <toolset> | jq -r '.tool_metadata.<tool>.statement' > <tool>.sql
     ixora explore -c <connection> sql -- "$(cat <tool>.sql)"
     ```

4. A verify run (SKILL.md, Verify): each tool ran as the new user profile, `via binding`. Check a read tool whose statement is a `CALL` here, since `explore` does not run `CALL`. For a write tool, run without `--bypass-confirmations`, let the user approve, and check the change.

## `*ALLOBJ`

A user profile with `*ALLOBJ` passes every object check, so findings checked through it say nothing about least privilege; diff, apply, and bind add a note when that happens. The note reads the connection's recorded special authorities, which `ixora connections check <name>` refreshes after a user profile change. Developers on IBM i often have `*ALLOBJ`. Build with it if that is what the user has, and prove least privilege with the rehearsal.

An all-`ok` diff does not mean the agent's user profile is ready. Its findings are only about declared `requires` (heed its warnings about undeclared objects too), appear only on the first apply or for agent profiles that are new or whose `requires` changed, and for an unbound agent profile describe your default connection's user profile, not the one made for the agent. Readiness is the bind check plus the rehearsal.
