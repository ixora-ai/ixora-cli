#!/usr/bin/env python3
"""Build and check the with-guides variant: the shipped skill plus three guides.

Usage:
    python3 with_guides.py           # write variants/with-guides/SKILL.md
    python3 with_guides.py --check   # exit 1 when it is stale or a link is broken

The shipped use-ixora skill (plugins/use-ixora/skills/use-ixora) is the
baseline variant. variants/with-guides/SKILL.md is the shipped SKILL.md with
the POINTERS lines below (one per guide in variants/with-guides/references/)
inserted after its run-agents line. Those three lines are the only difference,
so the two variants test the guides and nothing else. prepare.py runs the
check, so a run cannot start on a stale copy.

The check also resolves every relative link in SKILL.md and references/*.md of
both variants from the variant directory, the way an agent that opened the
file by its path inside the variant would (with-guides/references/run-agents.md
and both docs/ are links into the shipped skill and the repository's docs/).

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
TARGET = HERE / "variants" / "with-guides"
ANCHOR = "- Read [references/run-agents.md](references/run-agents.md)"
# The pointer lines the skill carried for these guides when it shipped them.
POINTERS = (
    "- Read [references/investigate-a-run.md](references/investigate-a-run.md) when a run failed, was refused, is slow, hangs or gave a wrong answer, or when the user wants an agent to stop repeating a mistake.",
    "- Read [references/schedules.md](references/schedules.md) when setting up a recurring run, or when a schedule did not fire or its runs fail.",
    "- Read [references/team-setup.md](references/team-setup.md) when preparing an instance for several people or for a product (invites, shared agents, service accounts, provider keys), or when someone leaves.",
)
LINK = re.compile(r"\]\(([^)\s]+)\)")


def build() -> str:
    lines = SHIPPED.joinpath("SKILL.md").read_text().split("\n")
    at = [i for i, l in enumerate(lines) if l.startswith(ANCHOR)]
    if len(at) != 1:
        raise SystemExit(f"shipped SKILL.md has {len(at)} run-agents pointer lines; expected 1")
    return "\n".join(lines[: at[0] + 1] + list(POINTERS) + lines[at[0] + 1 :])


def broken_links(variant: Path) -> list[str]:
    files = [variant / "SKILL.md"] + sorted((variant / "references").glob("*.md"))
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
    """Problems with the two variants; empty when with-guides is current."""
    problems = []
    target = TARGET / "SKILL.md"
    if not target.exists() or target.read_text() != build():
        problems.append(
            f"{target.relative_to(REPO)} differs from the shipped SKILL.md plus the pointer lines; "
            f"run python3 {Path(__file__).name}"
        )
    for name, variant in (("shipped", SHIPPED), ("with-guides", TARGET)):
        problems += [f"{name} link does not resolve: {b}" for b in broken_links(variant)]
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
