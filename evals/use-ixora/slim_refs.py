#!/usr/bin/env python3
"""Build and check the slim-refs variant: the slim skill plus all four guides.

Usage:
    python3 slim_refs.py           # write variants/slim-refs/SKILL.md
    python3 slim_refs.py --check   # exit 1 when it is stale or a link is broken

variants/slim-refs/SKILL.md is variants/slim/SKILL.md with the shipped
SKILL.md's "Read [references/<guide>.md] ..." lines for investigate-a-run,
schedules and team-setup inserted after slim's run-agents line. Those three
lines are the only difference, so the two variants test the guides and nothing
else. prepare.py runs the check, so a run cannot start on a stale copy.

The check also resolves every relative link in the variant's SKILL.md and
references/*.md from the variant directory, the way an agent that opened the
file by its path inside the variant would (references/ and docs are links into
the shipped skill and the repository's docs/).

Python standard library only.
"""
from __future__ import annotations

import os
import re
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parent.parent
SHIPPED = REPO / "plugins" / "use-ixora" / "skills" / "use-ixora"
SLIM = HERE / "variants" / "slim"
TARGET = HERE / "variants" / "slim-refs"
ANCHOR = "- Read [references/run-agents.md](references/run-agents.md)"
ADDED = ("investigate-a-run", "schedules", "team-setup")
GUIDES = ("run-agents", "investigate-a-run", "schedules", "team-setup")
LINK = re.compile(r"\]\(([^)\s]+)\)")


def pointer_lines() -> list[str]:
    lines = SHIPPED.joinpath("SKILL.md").read_text().splitlines()
    out = []
    for g in ADDED:
        found = [l for l in lines if l.startswith(f"- Read [references/{g}.md](references/{g}.md")]
        if len(found) != 1:
            raise SystemExit(f"shipped SKILL.md has {len(found)} pointer lines for {g}.md; expected 1")
        out.append(found[0])
    return out


def build() -> str:
    lines = SLIM.joinpath("SKILL.md").read_text().split("\n")
    at = [i for i, l in enumerate(lines) if l.startswith(ANCHOR)]
    if len(at) != 1:
        raise SystemExit(f"slim SKILL.md has {len(at)} run-agents pointer lines; expected 1")
    return "\n".join(lines[: at[0] + 1] + pointer_lines() + lines[at[0] + 1 :])


def broken_links(variant: Path) -> list[str]:
    files = [variant / "SKILL.md"] + [variant / "references" / f"{g}.md" for g in GUIDES]
    bad = []
    for f in files:
        if not f.exists():
            bad.append(f"{f.relative_to(variant)} is missing")
            continue
        for target in LINK.findall(f.read_text()):
            path = target.split("#", 1)[0]
            if not path or re.match(r"^[a-z]+:", path):
                continue
            # Resolve lexically from the file's place in the variant, not from
            # where a symlinked guide really lives.
            p = Path(os.path.normpath(f.parent / path))
            if not p.exists():
                bad.append(f"{f.relative_to(variant)}: {target}")
    return bad


def check() -> list[str]:
    """Problems with the slim-refs variant; empty when it is current."""
    problems = []
    target = TARGET / "SKILL.md"
    if not target.exists() or target.read_text() != build():
        problems.append(f"{target.relative_to(REPO)} differs from slim plus the pointer lines; run python3 {Path(__file__).name}")
    problems += [f"slim-refs link does not resolve: {b}" for b in broken_links(TARGET)]
    return problems


def main() -> int:
    if "--check" in sys.argv[1:]:
        problems = check()
        for p in problems:
            print(p, file=sys.stderr)
        return 1 if problems else 0
    TARGET.joinpath("SKILL.md").write_text(build())
    print(TARGET / "SKILL.md")
    return 0


if __name__ == "__main__":
    sys.exit(main())
