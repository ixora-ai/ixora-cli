# IBM i sources

A `type: ibmi` source runs on the instance's own IBM i tools over Mapepire, not in MCP Toolbox. Its connection's IBM i user profile is the agent's authority: Ixora does not manage user profiles and does not replace IBM i security.

Contents:

- [The source](#the-source)
- [Tools: SQL services, toolsets and built-in tools](#tools-sql-services-toolsets-and-built-in-tools)
- [`requires` and the authority findings](#requires-and-the-authority-findings)
- [IBM services](#ibm-services)
- [Least-privilege user profiles](#least-privilege-user-profiles)
- [The scripts](#the-scripts)
- [Rehearse](#rehearse)
- [`*ALLOBJ`](#allobj)

## The source

Name a stored IBM i connection. The user adds it once, and `connections add` shows the server's certificate for the user to trust:

```bash
ixora connections add devuser@acmedev --type ibmi --host <host> --user DEVUSER   # the user runs this; it prompts for the password
```

```yaml
sources:
  system: { type: ibmi, connection: devuser@acmedev }
```

An inline IBM i source holds its own connection document instead; its keys are in the [agent manifest reference](https://ixora-docs.mintlify.app/guides/manifests/agent.md#sources). A new inline source needs a certificate pin: the `fingerprint` key, `agents apply --trust <source>=sha256:<hex>`, `--yes` (which trusts the certificate the server presents), or the user's answer when apply shows the certificate in a terminal. The pin is the user's decision, as the password is, so prefer a named connection.

The connection's JDBC `access` option decides what SQL the connection may send. `read call` (the default) allows queries and `CALL`. A write that is not a `CALL` (`INSERT`, `UPDATE`, `DELETE`) needs a connection with `access=all` (`ixora connections add … --option access=all`), which also lifts the read-only gate from `validate_and_run_sql` on that connection. Give such a write its own source on its own connection. Whatever the access, a named tool whose statement is not one SELECT, WITH or VALUES, a `CALL` included, must set `confirm: true`: the agent runs a tool without it only as a query and refuses anything else at run time.

## Tools: SQL services, toolsets and built-in tools

An IBM i agent reads the system through SQL: Db2 for i tables and the IBM i SQL services in `QSYS2` and `SYSTOOLS` (`ACTIVE_JOB_INFO`, `SYSTEM_STATUS_INFO`, `JOBLOG_INFO`, `USER_INFO`, `OUTPUT_QUEUE_ENTRIES`, and many more). `ixora explore -c <conn> services --filter '<PATTERN>'` lists them, and `describe` shows a service's columns.

- A named `ibmi-sql` tool ([Write SQL tools](https://ixora-docs.mintlify.app/guides/build/sql-tools.md)) is the first choice for each question the agent must answer reliably.
- A curated toolset is a set of tested `ibmi-sql` tools that ships with the platform. `ixora agents toolsets list` lists them, and `ixora agents toolsets get <toolset>` shows each tool's statement. Attach one under `prebuilt`: `{source: system, toolsets: [performance]}`.
- The reserved toolsets add the built-in tools: `sql` (`validate_and_run_sql`, which always pauses for approval, and `validate_sql`), `discovery` (schemas, tables, columns, describe) and `cl` (`run_cl`, which always pauses). They run free-form SQL and CL with the user profile's full authority, so add them only when the agent needs them.
- At most one IBM i source has a `prebuilt` entry. `ibmi-sql` tools may run on any IBM i source.

The four IBM i example agents (`ibmi-agent`, `ibmi-security-agent`, `ibmi-sysadmin-agent`, `ibmi-knowledge-agent`) are manifests in the `ibmi-agents` folder of the `ixora-ai/ibmi-examples` repository. `ibmi-agent`, `ibmi-security-agent` and `ibmi-sysadmin-agent` are applied with `ixora agents apply <dir> --connection system=<name>`, and `ibmi-knowledge-agent`, which has no IBM i source, with `ixora agents apply <dir>`. The same folder holds `ibmi-team`, a team manifest of the four, applied after them with `ixora teams apply ibmi-agents/ibmi-team`. Read them as examples of an IBM i agent built from toolsets.

## `requires` and the authority findings

An IBM i source, named or inline, may declare `requires`: what its connection's user profile needs. Apply reports it and never enforces it.

```yaml
sources:
  system:
    type: ibmi
    connection: devuser@acmedev
    requires:
      objects:
        - { object: ORDLIB, type: "*LIB", authority: "*EXECUTE" }
        - { object: ORDLIB/ORDHDR, type: "*FILE", authority: "*USE" }
      special_authorities: ["*JOBCTL"]
```

| Key | Form | Fix the report prints |
|---|---|---|
| `objects` | `{object, type, authority}`, in CL system names (`QSYS2/SYS_STATUS`, not the SQL view name `SYSTEM_STATUS_INFO`) | `GRTOBJAUT` |
| `sql_privileges` | `{privilege, on}` | `GRANT <privilege> ON <on>` |
| `special_authorities` | `["*JOBCTL"]` | `CHGUSRPRF` |
| `function_usage` | `[QIBM_DB_SQLADM]` | `CHGFCNUSG` |

The accepted values and limits of each key are in [IBM i source requirements](https://ixora-docs.mintlify.app/cli/runtime/agents.md#ibm-i-source-requirements).

`ixora agents diff ./<agent-id> --json` checks each IBM i source through its resolved connection and returns:

- `findings[]`: each declared `requires` entry with its `status` (`ok`, `missing`, or `unknown`), and for an entry the user profile does not hold, the `fix` line that grants it. Diff and apply report findings only on the agent's first apply and for a source whose `requires` or connection changed, so a diff of an unchanged agent has none.
- `suggested_requires.<source>`: what the source's tools use, in `requires` form. A read of a file is `*USE` on it and `*EXECUTE` on its library, in CL system names (`ORDLIB/ORDHDR`, not the SQL name `ORDER_HEADERS`). A change is `*CHANGE`. A routine is `EXECUTE` on it (SQL name) and `*EXECUTE` on its library.
- `references[]`: `{tool, source, object, type, usage, requires, note}` per object a tool names, with a `note` where an IBM service needs more in some cases (other users' data, column groups, the object a parameter names).
- `checks[]`: `{tool, source, level, message}` per observation. A `warning` names an object or IBM service authority the tools use that `requires` does not declare, a declared object no tool references, or an unqualified name; a `note` covers the rest, such as the `*ALLOBJ` note and a source with no `requires`.

Fold the suggestions into `requires`, toolset tools included, and keep what the user adds (a message queue that `*PUBLIC` cannot read, an authorization list).

**Never declare what `*PUBLIC` already gives.** IBM i does not consult `*PUBLIC` for a user profile that has a private authority to the object, so a private grant replaces the public one for that user profile and can give it less. Leave out `EXECUTE` on IBM services, `*EXECUTE` on QSYS2 and SYSTOOLS (`*PUBLIC *USE` there), and a queue `*PUBLIC` can read: QSYS/QSYSOPR is `*PUBLIC *OBJOPR *READ *ADD *EXECUTE` on a default IBM i, and a private `*USE` would take `*ADD` away.

**Some suggestions allow much more than the tool uses.** Read the reference note to the user and let them choose, or drop the tool:

- `QIBM_DB_SQLADM` (ACTIVE_QUERY_INFO) is database administration: it also lets the user profile change other jobs' query attributes (CHGQRYA), override QAQQINI, and manage plan cache monitors and query thresholds. `*JOBCTL`, the alternative, lets it hold, change, and end other users' jobs.
- `*SECADM` (FUNCTION_USAGE) lets the user profile create, change, and delete user profiles. Give such a tool a source of its own, or leave it out.
- `*JOBCTL` (JOBLOG_INFO, SYSTEM_ACTIVITY_INFO) controls other users' jobs besides reading them.

## IBM services

Ixora carries a map of the IBM i services agents commonly call, checked against IBM's documentation. When a source declares `requires`, diff warns about an authority a service needs that the source lacks, and says where to add it. Where IBM names a function usage as an alternative to a special authority, the suggestion is the function usage (`QIBM_DB_SYSMON` for `GET_JOB_INFO`) and the alternative is named; declaring either satisfies the check. A service outside the map gets a note pointing at its IBM documentation page: read its Authorization section.

Some services return fewer rows or null columns instead of failing when authority is missing: `ACTIVE_JOB_INFO` (detailed columns with `DETAILED_INFO` `'ALL'` or `'FULL'`; the default `'NONE'` needs nothing), `OUTPUT_QUEUE_ENTRIES` and `JOB_QUEUE_INFO` (queues the user profile cannot read), `USER_INFO` (user profiles it cannot read), and `SYSTEM_STATUS_INFO` (partition columns). The rehearsal catches these.

## Least-privilege user profiles

Optional. The agent already runs on the connection you built with. What you produce here is a recommendation the user adapts to their shop, not a policy. It matters most before other users, a schedule, or a team run the agent, since they all run with that user profile's authority. On IBM i the developer and the administrator are often the same person, so address the user directly ("run this in ACS Run SQL Scripts") and mention a security officer only as an option.

```text
- [ ] Ask about the shop's conventions that bear on this agent
- [ ] Agree on the source split with the user
- [ ] Fill each IBM i source's `requires` from `ixora agents diff ./<agent-id> --json`
- [ ] Write `profiles/<source>.sql` per IBM i source and show each one to the user
- [ ] The user creates the user profiles (they run the scripts; you never do)
- [ ] Rehearse: add the connections, diff with `--connection`, compare each tool's rows
- [ ] Offer to commit agent.yaml, the tools, and profiles/ together, after the password check in SKILL.md
```

Fit the shop's conventions:

- An existing user profile or group profile to reuse: use its name and tell the user to skip its `CRTUSRPRF` line. A group profile holds grants for several user profiles: grant to the group and make each of the agent's user profiles a member (`CHGUSRPRF … GRPPRF(<group>)`).
- A naming standard: use it. Without one, suggest the agent id's initials plus the source's name, upper case, at most 10 characters (`order-holds` + `inspect` → `OHINSPECT`).
- Authorization lists: where the shop secures objects with one, grant through it (`ADDAUTLE`) instead of `GRTOBJAUT`.

Split sources by the authority their tools need, not by topic, and no further than the authority differs. One user profile per agent is a common shop rule and a good default; then one source holds the union.

| Tools | Source |
|---|---|
| Reads that need the same authority | one source |
| A write | its own, calling a procedure that adopts its owner's authority, so its user profile needs only `EXECUTE` on it and `*EXECUTE` on its library |
| A read that needs a special authority (`*JOBCTL` for other users' job logs) | its own, so the others keep `SPCAUT(*NONE)` |
| The reserved `sql` and `cl` toolsets | the source with the least authority: they run free-form SQL and CL commands |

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

`GRANT EXECUTE ON PROCEDURE ORDLIB.RELEASE_HOLD` fails with `SQL0476` when more than one routine has that name. Then grant the one the tool calls by its specific name: `GRANT EXECUTE ON SPECIFIC PROCEDURE ORDLIB.<specific name> TO <USRPRF>`. `QSYS2.SYSROUTINES` lists each overload's `SPECIFIC_NAME` and parameters.

When the user already has a user profile for a source, a script may be unnecessary: add its connection, diff with `--connection <source>=<that connection>`, and `findings[].fix` gives the `GRTOBJAUT`, `GRANT`, `CHGUSRPRF`, or `CHGFCNUSG` line for each declared `requires` entry it lacks.

## The scripts

Write one script per IBM i source, `profiles/<source>.sql` in the agent folder, from its `requires` and diff's `references`. It is an ACS Run SQL Scripts file: `CL:` before a CL command, a native `GRANT` for an SQL privilege, `;` after every statement, `--` comments.

- No host name, system name, timestamp, or password: write `<host>`, `<system>`, `<conn>`, and `<choose>`, so one script serves a development and a production system.
- Keep `;` out of comment lines: ACS may split a statement there.
- Above each grant, a comment names the tools that need it (from `references`). An entry no reference derives gets `-- declared in requires: no tool reference derives it`.

Start every script with this header:

```sql
-- profiles/<source>.sql: an IBM i user profile for source '<source>' of agent <agent-id>.
-- Written from agent.yaml's requires and ixora agents diff. Update it when requires or a tool changes.
-- A least-privilege starting point, not a policy: adapt it to your shop's conventions (an existing
-- user profile or group profile, authorization lists, naming standard, change control) before you run it.
-- Run it in ACS Run SQL Scripts (SQL naming) as a user profile with *SECADM, the special authorities
-- it grants, and authority to grant each object. ixora never runs it.
-- Type the password over <choose> in the ACS editor and keep the quotes, but never save it to this file:
-- it is committed with the agent. CL upper-cases an unquoted password, and at QPWDLVL 2 or 3 case counts.
```

Then these blocks, one blank line apart:

1. **User profile**: the source and what it reads, its special authorities and the tools that need them, the `CRTUSRPRF` line, and a reminder to skip it for an existing user profile. With special authorities, add that `CHGUSRPRF SPCAUT` replaces the whole list.
2. **Grants**, in `requires` order (objects, SQL privileges, function usage): `GRTOBJAUT` (a library `L` is `OBJ(QSYS/L) OBJTYPE(*LIB)`), `GRANT`, and `CHGFCNUSG … USAGE(*ALLOWED)`.
3. **Notes**, when there are any: each reference `note`; for a procedure, that it needs no authority to what it changes when it adopts its owner's authority; for a write that is not a `CALL`, that its connection needs `access=all`; the `SQL0476` fallback for each routine grant; and, on a source with the reserved `sql` or `cl` toolset, that the free-form tools run with this user profile's authority.
4. **Next**: the `connections add` line, the `agents diff` and `apply` lines with `--connection <source>=<connection>`, and a rehearsal checklist.

### Example: source `inspect` of `order-holds`

```sql
-- Source 'inspect': read orders, customers, and hold history in ORDLIB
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

-- Next, as yourself:
--   ixora connections add ohinspect@<system> --type ibmi --host <host> --user OHINSPECT
--   ixora agents diff agents/order-holds --connection inspect=ohinspect@<system> --json
--   ixora agents apply agents/order-holds --connection inspect=ohinspect@<system> --json
-- Rehearse: completeness, not only success.
--   [ ] The diff reports no missing or unknown findings, and no *ALLOBJ note for inspect.
--   [ ] Each read tool returns the same rows, with the same columns filled, as it does as <conn>:
--         ixora explore -c ohinspect@<system> tool <tool> agents/order-holds --param <name>=<value>
--         ixora explore -c <conn> tool <tool> agents/order-holds --param <name>=<value>
--   [ ] A verify run shows each tool it calls ran as OHINSPECT@<SYSTEM>.
```

A source that needs a special authority follows the same pattern: `-- Special authorities: *JOBCTL for msgw_jobs (QSYS2.JOBLOG_INFO).`, `SPCAUT(*JOBCTL)`, and no grant block.

Show each script to the user: say what each line grants and which tool needs it, and read out its notes. The user runs it in ACS Run SQL Scripts, typing the password over `<choose>` in the editor (keeping the quotes) without saving it to the file.

## Rehearse

After the user creates the user profiles:

1. The user adds a connection for each: `ixora connections add <name> --type ibmi --host <host> --user <USRPRF>`. It prompts for the password and the certificate.
2. `ixora agents diff ./<agent-id> --connection <source>=<name> --json`: expect no `findings[]` with status `missing` or `unknown`, and no `*ALLOBJ` note.
3. Run each read tool as the new user profile and as `<conn>`, and compare rows and filled columns. Fewer rows or null columns as the new user profile is a gap in `requires`, even when both succeed.
   - A manifest tool: `ixora explore -c <name> tool <tool> ./<agent-id> --param <name>=<value>`.
   - A toolset tool (`explore tool` does not resolve toolset tools, and services such as `SYSTEM_STATUS` return nulls instead of failing): save its statement, write a value in place of each `:<param>` in the file, and run it with `explore sql`:

     ```bash
     ixora agents toolsets get <toolset> | jq -r '.tool_metadata.<tool>.statement' > <tool>.sql
     ixora explore -c <connection> sql -- "$(cat <tool>.sql)"
     ```

4. Apply with the same `--connection` mappings, then a verify run (SKILL.md, Verify): each IBM i tool result's `meta.ran_as` is the new user profile. A tool whose statement is a `CALL` is a `confirm: true` tool, and `explore` refuses both, so check them here: let the run pause, let the user approve, and check the result or the change.

## `*ALLOBJ`

A user profile with `*ALLOBJ` passes every object check, so findings checked through it say nothing about least privilege; diff and apply add a note to `checks[]` when that happens. The note reads the connection's recorded special authorities, which `ixora connections check <name>` refreshes after a user profile change. Developers on IBM i often have `*ALLOBJ`. Build with it if that is what the user has, and prove least privilege with the rehearsal.

An all-`ok` diff does not mean the agent's user profile is ready. Its findings are only about declared `requires` (heed the `checks[]` warnings about undeclared objects too), and they describe the connection the source resolved to for you, not necessarily the one made for the agent. Readiness is a diff with `--connection` to the new connection plus the rehearsal.
