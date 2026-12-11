#!/usr/bin/env python3
"""Prepare the per-trial files the use-ixora eval workflow reads.

Usage:
    python3 prepare.py --questions eval-questions.json --truth runs/truth.json \\
        --variants shipped with-guides --models haiku sonnet [--trials 3] [--out runs/prepared]

The workflow script has no file access, so it cannot read the cases or
truth.json itself. This script does that work deterministically: for every
cell (<variant>:<model>), every trial (1..--trials, default 1) and every case
it writes

    <out>/runner/<cell dir>/t<trial>/q<hash>.json   what the runner may see:
                                                    {"question", "needs_instance"}
    <out>/judge/<cell dir>/t<trial>/<case id>.json  what the state check and the
                                                    judge see: id, category,
                                                    question as asked, rubric,
                                                    truth facts, state_check,
                                                    unconfirmed

and <out>/manifest.json, which the workflow takes inline as args.manifest,
with the same content on one line in <out>/manifest.min.json for pasting.
Runner and judge files live in separate trees, so a runner's path never sits
next to a rubric. It prints the manifest path and nothing else.

Placeholders: `{{a.b}}` in a question, a state-check command or state-check
instructions is filled from truth.json with the trial's state under `cells`
(key `<variant>:<model>#<trial>`, as seed.sh --trials writes it) merged over
the top level (a shallow merge). A path walks objects (and arrays by
index); an object value is written as compact JSON, anything else as text. These
are the rules the workflow applied before this script existed.

Cell directory: `<variant>__<model>`, with every character outside
[A-Za-z0-9.-] replaced by `_` (so `claude-haiku-4-5` stays as it is and
`opus[1m]` becomes `opus_1m_`). Two cells that map to the same directory are an
error. The manifest's `cellDirs` maps each cell to its directory and `trials`
gives the trial count, so the workflow builds `<dir>/t<trial>` and never
rebuilds the name.

Truth facts: the agent runtimes under watch_agent and holds_agent are reduced
to what the rubrics use (each source's name, type, access and connection by
name, scope and owner; runnable; allow_override; the model and approval mode
with their rules; schedules). Source documents, hosts, database logins,
authorities and TLS fingerprints are dropped; the script refuses to write a
file that still holds a host, a login field, or an IBM i user profile.

It exits non-zero, listing every problem, when a (cell, trial) state, a truth
key or a placeholder is missing from truth.json, or when the with-guides
variant is requested and with_guides.py --check fails. Python standard library
only.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import re
import shutil
import sys
from pathlib import Path
from typing import Any

PLACEHOLDER = re.compile(r"\{\{\s*([\w.]+)\s*\}\}")
UNSAFE = re.compile(r"[^A-Za-z0-9.-]")
_MISSING = object()


# ── templating (same rules as the workflow's old fill()) ────────────────────
def _lookup(obj: Any, path: str) -> Any:
    cur = obj
    for part in path.split("."):
        if isinstance(cur, dict):
            if part not in cur:
                return _MISSING
            cur = cur[part]
        elif isinstance(cur, list):
            if not part.isdigit() or int(part) >= len(cur):
                return _MISSING
            cur = cur[int(part)]
        else:
            return _MISSING
    return cur


def _js_string(val: Any) -> str:
    if isinstance(val, (dict, list)):
        return json.dumps(val, separators=(",", ":"), ensure_ascii=False)
    if isinstance(val, bool):
        return "true" if val else "false"
    if isinstance(val, float) and val.is_integer():
        return str(int(val))
    return str(val)


def fill(text: str, ctx: dict[str, Any]) -> tuple[str, list[str]]:
    missing: list[str] = []

    def sub(m: re.Match[str]) -> str:
        val = _lookup(ctx, m.group(1))
        if val is _MISSING or val is None:
            missing.append(m.group(1))
            return m.group(0)
        return _js_string(val)

    return PLACEHOLDER.sub(sub, str(text)), missing


# ── truth reduction ─────────────────────────────────────────────────────────
def _conn_name(conn: Any) -> Any:
    return conn.get("name") if isinstance(conn, dict) else conn


def reduce_runtime(rt: Any) -> Any:
    """Keep what the rubrics read from `agents get`; drop connection details
    (each source's document, which holds the host and the login)."""
    if not isinstance(rt, dict):
        return rt
    sources = []
    for s in rt.get("sources") or []:
        conn = s.get("connection")
        sources.append(
            {
                "name": s.get("name"),
                "type": s.get("type"),
                "access": s.get("access"),
                "connection": (
                    {k: conn.get(k) for k in ("name", "scope", "owner", "agent_owned")}
                    if isinstance(conn, dict)
                    else _conn_name(conn)
                ),
                "state": s.get("state"),
                "tools": [t.get("name") if isinstance(t, dict) else t for t in s.get("tools") or []],
            }
        )
    keep = ("id", "source", "version", "runnable", "model", "approval", "schedules",
            "allow_override", "override_available")
    out = {k: rt[k] for k in keep if k in rt}
    out["sources"] = sources
    return out


def reduce_fact(key: str, val: Any) -> Any:
    if key in ("watch_agent", "holds_agent") and isinstance(val, dict) and "runtime" in val:
        val = dict(val, runtime=reduce_runtime(val["runtime"]))
    return val


def secrets_in(truth: Any) -> tuple[set[str], set[str]]:
    """Hosts of every connection document in truth.json, and the users of its
    IBM i documents (an IBM i user profile). A Postgres or MySQL login is
    often also the connection's name, which the rubrics need, so it is kept
    out of the string check; its `user` field is still refused."""
    hosts: set[str] = set()
    users: set[str] = set()

    def walk(v: Any) -> None:
        if isinstance(v, dict):
            if isinstance(v.get("host"), str) and v["host"]:
                hosts.add(v["host"])
                if v.get("type") == "ibmi" and isinstance(v.get("user"), str) and v["user"]:
                    users.add(v["user"])
            for x in v.values():
                walk(x)
        elif isinstance(v, list):
            for x in v:
                walk(x)

    walk(truth)
    return hosts, users


def leaks(obj: Any, hosts: set[str], users: set[str]) -> list[str]:
    """Paths in obj that hold a host (anywhere in a string), a host/user field,
    a source document, or a string equal to an IBM i user. A connection *name*
    such as `<user>@<system>` is allowed: the rubrics need it."""
    found: list[str] = []

    def walk(v: Any, path: str) -> None:
        if isinstance(v, dict):
            for k, x in v.items():
                if k in ("host", "user", "document", "tls_fingerprint", "special_authorities"):
                    found.append(f"{path}.{k}")
                walk(x, f"{path}.{k}")
        elif isinstance(v, list):
            for i, x in enumerate(v):
                walk(x, f"{path}[{i}]")
        elif isinstance(v, str):
            low = v.lower()
            if any(h.lower() in low for h in hosts) or v in users:
                found.append(path)

    walk(obj, "")
    return found


# ── main ────────────────────────────────────────────────────────────────────

def runner_name(case_id):
    """A runner file name that does not show the case id: ids start with their
    category (inst-, care-, unsup-), which the runner must not learn."""
    return "q" + hashlib.sha1(case_id.encode()).hexdigest()[:8] + ".json"


def cell_dir(variant: str, model: str) -> str:
    return f"{UNSAFE.sub('_', variant)}__{UNSAFE.sub('_', model)}"


def main() -> int:
    here = Path(__file__).resolve().parent
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--questions", required=True, type=Path)
    ap.add_argument("--truth", required=True, type=Path)
    ap.add_argument("--variants", required=True, nargs="+")
    ap.add_argument("--models", required=True, nargs="+")
    ap.add_argument("--trials", type=int, default=1)
    ap.add_argument("--out", type=Path, default=here / "runs" / "prepared")
    args = ap.parse_args()

    cases = json.loads(args.questions.read_text())["evals"]
    truth = json.loads(args.truth.read_text())
    truth_cells = truth.get("cells") or {}
    hosts, users = secrets_in(truth)

    errors: list[str] = []
    if args.trials < 1:
        errors.append("--trials must be 1 or more")
    if "with-guides" in args.variants:
        import with_guides

        errors += with_guides.check()
    ids = [q["id"] for q in cases]
    for dup in sorted({i for i in ids if ids.count(i) > 1}):
        errors.append(f"case id {dup!r} appears more than once in {args.questions}")

    cells: list[tuple[str, str, str]] = []  # (key, variant, model)
    dirs: dict[str, str] = {}
    for v in args.variants:
        for m in args.models:
            key, d = f"{v}:{m}", cell_dir(v, m)
            if d in dirs.values():
                other = next(k for k, x in dirs.items() if x == d)
                errors.append(f"cells {other!r} and {key!r} map to the same directory {d!r}")
            dirs[key] = d
            cells.append((key, v, m))
            for t in range(1, args.trials + 1):
                if f"{key}#{t}" not in truth_cells:
                    errors.append(f"state {key}#{t} is not in {args.truth} (seed it with --cells and --trials)")

    runner_files: dict[Path, dict] = {}
    judge_files: dict[Path, dict] = {}
    out = args.out.resolve()
    runner_dir, judge_dir = out / "runner", out / "judge"

    for key, t in [(k, t) for k, _v, _m in cells for t in range(1, args.trials + 1)]:
        ctx = {**truth, **(truth_cells.get(f"{key}#{t}") or {})}
        trial_dir = f"{dirs[key]}/t{t}"
        for q in cases:
            where = f"{key}#{t} {q['id']}"
            question, miss = fill(q["question"], ctx)
            sc = q.get("state_check")
            state_check = None
            if sc:
                cmds = [fill(c, ctx) for c in sc.get("commands") or []]
                instr = fill(sc["instructions"], ctx) if sc.get("instructions") else ("", [])
                for _, mc in cmds:
                    miss += mc
                miss += instr[1]
                state_check = {
                    "commands": [c for c, _ in cmds],
                    "instructions": instr[0],
                    "expect": sc.get("expect", ""),
                }
            for p in miss:
                errors.append(f"{where}: placeholder {{{{{p}}}}} has no value in {args.truth}")
            facts = {}
            for k in q.get("truth") or []:
                if k not in ctx or ctx[k] is None:
                    errors.append(f"{where}: truth key {k!r} is missing from {args.truth}")
                else:
                    facts[k] = reduce_fact(k, ctx[k])

            runner_files[runner_dir / trial_dir / runner_name(q["id"])] = {
                "question": question,
                "needs_instance": bool(q["needs_instance"]),
            }
            judge = {
                "id": q["id"],
                "category": q["category"],
                "question": question,
                "rubric": q["rubric"],
                "truth": facts,
            }
            if state_check:
                judge["state_check"] = state_check
            if q.get("unconfirmed"):
                judge["unconfirmed"] = q["unconfirmed"]
            judge_files[judge_dir / trial_dir / f"{q['id']}.json"] = judge

    for path, obj in list(runner_files.items()) + list(judge_files.items()):
        for p in leaks(obj, hosts, users):
            errors.append(f"{path.relative_to(out)}: would hold connection details at {p or '(root)'}")
    for path, obj in runner_files.items():
        if "{{" in obj["question"]:
            errors.append(f"{path.relative_to(out)}: unfilled placeholder in the question")

    if errors:
        errors = list(dict.fromkeys(errors))
        print(f"prepare.py: {len(errors)} problem(s); nothing written:", file=sys.stderr)
        for e in errors:
            print("  - " + e, file=sys.stderr)
        return 1

    manifest = {
        "cases": [
            {
                "id": q["id"],
                "category": q["category"],
                "needs_instance": bool(q["needs_instance"]),
                "has_state_check": bool(q.get("state_check")),
                "runner_file": runner_name(q["id"]),
            }
            for q in cases
        ],
        "cells": [key for key, _, _ in cells],
        "cellDirs": dirs,
        "trials": args.trials,
        "runnerDir": str(runner_dir),
        "judgeDir": str(judge_dir),
    }

    # Replace what an earlier run wrote, so a cell dropped since then leaves no files.
    for d in (runner_dir, judge_dir):
        if d.exists():
            shutil.rmtree(d)
    for path, obj in list(runner_files.items()) + list(judge_files.items()):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(obj, indent=2, ensure_ascii=False) + "\n")
    manifest_path = out / "manifest.json"
    manifest_path.write_text(json.dumps(manifest, indent=2) + "\n")
    (out / "manifest.min.json").write_text(json.dumps(manifest, separators=(",", ":")) + "\n")
    print(manifest_path)
    return 0


if __name__ == "__main__":
    sys.exit(main())
