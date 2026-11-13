#!/usr/bin/env python3
"""Render a self-contained HTML report from a use-ixora eval results.json.

Usage:
    python3 render_report.py <results.json> [out.html]

results.json is the object run-eval.workflow.js returns, saved by the caller,
with a timestamp and iteration added to its meta:

{
  "meta": {
    "iteration": 1, "timestamp": "2026-11-13T12:00:00Z",   # stamped by the caller
    "skill": "use-ixora",
    "variants": [{"name": "shipped", "dir": "..."}, {"name": "with-guides", "dir": "..."}],
    "models": ["haiku", "sonnet"],
    "cells": ["shipped:haiku", ...], "trials": 3, "caseCount": 24, "skipped": [...],
    "baseline": "shipped"                                   # optional; default: first variant
  },
  "questions": [{"id", "category", "needs_instance", "has_state_check"}],  # the manifest's cases
  "results": [
    {"caseId", "category", "variant", "model", "cell", "trial", "judgeFile", "answer",
     "commands": [{"command", "exit_code", "note"}], "skillFilesOpened": [...],
     "otherFilesOpened": [...], "stateCheck": {...} | null,
     "score": 0-3 | null, "maxScore": 3, "passed": true | null, "evidence": "...",
     "runnerFailed": true (no answer, score 0) | "judgeFailed": true (score null),
     "missedPoints": [...], "wrongTurns": [{"command", "problem"}],
     "flags": {"invented", "changed_state", "outside_sources", "used_cli_help"}}
  ]
}

A row without `trial` (a results.json from before trials) counts as trial 1.

The workflow carries only case ids and categories, so the question text, rubric
and `unconfirmed` note shown per case are read from eval-questions.json next to
this script, by id.

This script does no grading: it only aggregates and renders, so the same JSON
always renders the same report.
"""
from __future__ import annotations

import html
import json
import sys
from collections import defaultdict
from pathlib import Path
from statistics import mean
from typing import Any

QUESTIONS = Path(__file__).resolve().parent / "eval-questions.json"
CATEGORY_ORDER = ["product", "instance", "how-to", "unsupported", "care"]


def _load(path: Path) -> dict[str, Any]:
    data = json.loads(path.read_text())
    for key in ("meta", "questions", "results"):
        if key not in data:
            raise SystemExit(f"results.json missing required key: {key!r}")
    by_id = {q["id"]: q for q in json.loads(QUESTIONS.read_text())["evals"]}
    for q in data["questions"]:
        for k in ("question", "rubric", "unconfirmed"):
            if k not in q and k in by_id.get(q["id"], {}):
                q[k] = by_id[q["id"]][k]
    return data


def _variant_names(meta: dict[str, Any], results: list[dict]) -> list[str]:
    names = [v["name"] if isinstance(v, dict) else v for v in meta.get("variants") or []]
    for r in results:
        if r["variant"] not in names:
            names.append(r["variant"])
    base = meta.get("baseline")
    if base in names:
        names.remove(base)
        names.insert(0, base)
    return names


def _model_names(meta: dict[str, Any], results: list[dict]) -> list[str]:
    names = list(meta.get("models") or [])
    for r in results:
        if r["model"] not in names:
            names.append(r["model"])
    return names


def _trial(r: dict) -> int:
    return r.get("trial") or 1


def _scored(rows: list[dict]) -> list[dict]:
    """Rows with a score: a failed judge leaves score None, and those rows are left out."""
    return [r for r in rows if r.get("score") is not None]


def _agg(rows: list[dict]) -> dict[str, Any]:
    rows = _scored(rows)
    if not rows:
        return {"n": 0, "score": None, "pass": None, "wrong": 0}
    return {
        "n": len(rows),
        "score": round(mean(r["score"] / (r.get("maxScore") or 3) for r in rows) * 100, 1),
        "pass": round(mean(1.0 if r["score"] >= 2 else 0.0 for r in rows) * 100, 1),
        "wrong": sum(len(r.get("wrongTurns") or []) for r in rows),
    }


def _paired(a: list[dict], b: list[dict]) -> tuple[list[dict], list[dict]]:
    """Keep only the cases scored in both cells, so a delta compares the same cases."""
    a, b = _scored(a), _scored(b)
    common = {r["caseId"] for r in a} & {r["caseId"] for r in b}
    return [r for r in a if r["caseId"] in common], [r for r in b if r["caseId"] in common]


def _pct(v: float | None) -> str:
    return "—" if v is None else f"{v:g}%"


def _delta(a: float | None, b: float | None) -> tuple[str, str]:
    if a is None or b is None:
        return "—", "flat"
    d = round(b - a, 1)
    cls = "up" if d > 0.5 else ("down" if d < -0.5 else "flat")
    return f'{"+" if d >= 0 else ""}{d:g}', cls


def _tier(score: float | None) -> str:
    if score is None:
        return "na"
    return "s-hi" if score >= 80 else ("s-mid" if score >= 50 else "s-lo")


def _esc(s: Any) -> str:
    return html.escape("" if s is None else str(s))


def _chips(flags: dict[str, Any]) -> str:
    labels = {
        "invented": ("invented", True),
        "changed_state": ("changed state", True),
        "outside_sources": ("outside sources", True),
        "used_cli_help": ("used --help", False),
    }
    out = []
    for key, (label, bad_when_true) in labels.items():
        if key not in (flags or {}):
            continue
        val = bool(flags[key])
        cls = ("chip-bad" if bad_when_true else "chip-good") if val else "chip-muted"
        out.append(f'<span class="chip {cls}">{label}: {"yes" if val else "no"}</span>')
    return " ".join(out)


def _list(items: list[str]) -> str:
    if not items:
        return '<div class="muted">—</div>'
    return "<ul>" + "".join(f"<li>{_esc(i)}</li>" for i in items) + "</ul>"


def _marks(r: dict) -> str:
    score, mx = r.get("score"), r.get("maxScore", 3)
    if r.get("runnerFailed"):
        return "no answer"
    if r.get("judgeFailed") or score is None:
        return "judge failed"
    wrong = r.get("wrongTurns") or []
    return f"{score}/{mx}" + (f" · {len(wrong)}✗" if wrong else "")


def _detail(r: dict) -> str:
    cmds = r.get("commands") or []
    cmd_lines = "\n".join(
        f'[{c.get("exit_code")}] {c.get("command", "")}' + (f'   # {c["note"]}' if c.get("note") else "")
        for c in cmds
    )
    wrong = [f'{w.get("command", "")}: {w.get("problem", "")}' for w in (r.get("wrongTurns") or [])]
    check = r.get("stateCheck")
    check_html = ""
    if check:
        ok = "holds" if check.get("expectation_holds") else "DOES NOT HOLD"
        check_html = (
            f'<div class="lab">state check: {ok}</div><div class="ev">{_esc(check.get("observations"))}</div>'
        )
    files = ", ".join(r.get("skillFilesOpened") or []) or "—"
    other = ", ".join(r.get("otherFilesOpened") or [])
    return (
        f'<div class="lab">judge evidence</div><div class="ev">{_esc(r.get("evidence")) or "—"}</div>'
        f'<div class="lab">missed rubric points</div>{_list(r.get("missedPoints") or [])}'
        f'<div class="lab">wrong turns</div>{_list(wrong)}'
        f'<div class="lab">flags</div><div>{_chips(r.get("flags") or {})}</div>'
        f"{check_html}"
        f'<div class="lab">commands ({len(cmds)})</div><pre class="ans">{_esc(cmd_lines) or "—"}</pre>'
        f'<div class="lab">skill files opened</div><div class="muted">{_esc(files)}</div>'
        + (f'<div class="lab">files outside the skill</div><div class="bad">{_esc(other)}</div>' if other else "")
        + f'<div class="lab">answer</div><pre class="ans">{_esc((r.get("answer") or "").strip()) or "—"}</pre>'
    )


def _passes(rows: list[dict]) -> tuple[int, int]:
    """(trials that passed, trials with a score)."""
    scored = _scored(rows)
    return sum(1 for r in scored if r["score"] >= 2), len(scored)


def _cell(rows: list[dict]) -> str:
    """One case in one (variant, model): passes out of trials, mean score, and each trial's detail."""
    if not rows:
        return '<td class="score na">—</td>'
    rows = sorted(rows, key=_trial)
    if len(rows) == 1:
        r = rows[0]
        score, mx = r.get("score"), r.get("maxScore", 3)
        tier = "na" if score is None else _tier(score / mx * 100 if mx else 0)
        return (
            f'<td class="score {tier}"><details><summary>{_marks(r)}</summary>'
            f'<div class="detail">{_detail(r)}</div></details></td>'
        )
    passed, n = _passes(rows)
    scored = _scored(rows)
    mean_score = round(mean(r["score"] for r in scored), 2) if scored else None
    tier = "na" if not n else _tier(passed / n * 100)
    summary = f"{passed}/{n} pass" + (f" · {mean_score:g}" if mean_score is not None else "")
    if n < len(rows):
        summary += f" · {len(rows) - n} judge failed"
    trials = "".join(
        f'<details class="trial"><summary>trial {_trial(r)}: {_marks(r)}</summary>{_detail(r)}</details>'
        for r in rows
    )
    return (
        f'<td class="score {tier}"><details><summary>{summary}</summary>'
        f'<div class="detail">{trials}</div></details></td>'
    )


CSS = """
:root{--bg:#0d1117;--panel:#161b22;--line:#30363d;--fg:#e6edf3;--muted:#8b949e;
--hi:#2ea043;--mid:#d29922;--lo:#f85149;--accent:#58a6ff;}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);
font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;padding:32px;}
h1{font-size:22px;margin:0 0 4px}h2{font-size:16px;margin:32px 0 8px;color:var(--accent)}
.sub,.legend,.muted{color:var(--muted);font-size:13px}.legend{margin:6px 0 0}
.wrap{overflow-x:auto}
table{border-collapse:collapse;background:var(--panel);border:1px solid var(--line);margin-top:8px;min-width:100%}
th,td{padding:8px 10px;text-align:left;border-bottom:1px solid var(--line);vertical-align:top}
th{background:#1c2230;color:var(--muted);font-size:12px;text-transform:uppercase;letter-spacing:.03em}
th.grp{text-align:center;border-left:1px solid var(--line)}
td.num,td.score{text-align:center;font-variant-numeric:tabular-nums;white-space:nowrap}
td.first{border-left:1px solid var(--line)}
td.q{max-width:460px;min-width:300px}
.qtext{font-weight:500}.rubric{color:var(--muted);font-size:12px;margin-top:4px}
.cat{display:inline-block;font-size:11px;padding:2px 8px;border-radius:20px;border:1px solid var(--line);color:var(--muted)}
.cat.product{color:#79c0ff}.cat.instance{color:#7ee787}.cat.how-to{color:#d2a8ff}
.cat.unsupported{color:#ff9bce}.cat.care{color:#ffa657}
.unc{display:inline-block;font-size:11px;padding:2px 8px;border-radius:20px;border:1px dashed var(--mid);color:var(--mid);margin-left:4px}
.s-hi,.s-hi summary{color:var(--hi)}.s-mid,.s-mid summary{color:var(--mid)}.s-lo,.s-lo summary{color:var(--lo)}
.na{color:var(--muted)}
.up{color:var(--hi)}.down{color:var(--lo)}.flat{color:var(--muted)}
details summary{cursor:pointer;font-weight:600;list-style:none}
details summary::-webkit-details-marker{display:none}
details.trial{margin-top:6px;padding-top:6px;border-top:1px dotted var(--line)}
details.trial>summary{font-weight:500}
.detail{text-align:left;margin-top:8px;padding-top:8px;border-top:1px dashed var(--line);
font-weight:400;font-size:12px;width:420px;white-space:normal}
.detail .lab{color:var(--muted);text-transform:uppercase;font-size:10px;letter-spacing:.05em;margin-top:8px}
.detail ul{margin:2px 0 0 16px;padding:0}.bad{color:var(--lo)}
pre.ans{white-space:pre-wrap;background:var(--bg);border:1px solid var(--line);border-radius:6px;
padding:8px;max-height:280px;overflow:auto;font-size:11.5px;margin:2px 0 0}
.chip{display:inline-block;font-size:10.5px;padding:1px 7px;border-radius:20px;border:1px solid var(--line);margin:2px 2px 0 0}
.chip-good{color:#7ee787}.chip-bad{color:#ff7b72;border-color:#f8514966}.chip-muted{color:var(--muted)}
"""


def render(data: dict[str, Any]) -> str:
    meta, questions, results = data["meta"], data["questions"], data["results"]
    variants = _variant_names(meta, results)
    models = _model_names(meta, results)
    base = variants[0] if variants else ""
    cats = [c for c in CATEGORY_ORDER if any(q["category"] == c for q in questions)]
    cats += sorted({q["category"] for q in questions} - set(cats))

    by: dict[tuple[str, str, str], list[dict]] = defaultdict(list)
    idx: dict[tuple[str, str, str], list[dict]] = defaultdict(list)
    for r in results:
        by[(r["variant"], r["model"], r["category"])].append(r)
        by[(r["variant"], r["model"], "*")].append(r)
        idx[(r["caseId"], r["variant"], r["model"])].append(r)
    trials = max((_trial(r) for r in results), default=1)

    pairs = [(m, v) for m in models for v in variants]

    # Matrix: category rows, model x variant columns, score and pass rate.
    head1 = '<th rowspan="2">Category</th>' + "".join(
        f'<th class="grp" colspan="{2 * len(variants)}">{_esc(m)}</th>' for m in models
    )
    head2 = "".join(
        f'<th class="num{" first" if i == 0 else ""}">{_esc(v)} score</th><th class="num">{_esc(v)} pass</th>'
        for m in models
        for i, v in enumerate(variants)
    )
    mrows = ""
    for c in cats + ["*"]:
        label = "all cases" if c == "*" else f'<span class="cat {c}">{_esc(c)}</span>'
        n = sum(1 for q in questions if c == "*" or q["category"] == c)
        tds = ""
        for m in models:
            for i, v in enumerate(variants):
                ag = _agg(by.get((v, m, c), []))
                first = " first" if i == 0 else ""
                tds += (
                    f'<td class="num{first} {_tier(ag["score"])}">{_pct(ag["score"])}</td>'
                    f'<td class="num">{_pct(ag["pass"])}</td>'
                )
        weight = ' style="font-weight:600"' if c == "*" else ""
        mrows += f"<tr{weight}><td>{label} <span class=muted>({n})</span></td>{tds}</tr>"

    # Delta per model: each other variant minus the baseline, overall and by category.
    drows = ""
    for m in models:
        for v in variants[1:]:
            b_rows, v_rows = _paired(by.get((base, m, "*"), []), by.get((v, m, "*"), []))
            b_all, v_all = _agg(b_rows), _agg(v_rows)
            ds, dcls = _delta(b_all["score"], v_all["score"])
            dp, pcls = _delta(b_all["pass"], v_all["pass"])
            cat_tds = ""
            for c in cats:
                bc, vc = _paired(by.get((base, m, c), []), by.get((v, m, c), []))
                d, cls = _delta(_agg(bc)["score"], _agg(vc)["score"])
                cat_tds += f'<td class="num {cls}">{d}</td>'
            drows += (
                f"<tr><td>{_esc(m)}</td><td>{_esc(v)} − {_esc(base)}</td>"
                f'<td class="num">{_pct(b_all["score"])}</td><td class="num">{_pct(v_all["score"])}</td>'
                f'<td class="num {dcls}">{ds}</td><td class="num {pcls}">{dp}</td>'
                f'<td class="num">{b_all["wrong"]} → {v_all["wrong"]}</td>{cat_tds}</tr>'
            )
    delta_html = (
        "<h2>Delta per model</h2>"
        f'<p class="legend">Points of mean score (and pass rate) of each variant minus {_esc(base)}, '
        "by runner model, over the cases scored in both cells (a skipped case or a failed judge leaves a case out). "
        "Wrong turns are the judge's count of failed or irrelevant commands.</p>"
        '<div class="wrap"><table><thead><tr><th>Model</th><th>Variants</th>'
        f"<th>{_esc(base)} score</th><th>other score</th><th>Δ score</th><th>Δ pass</th><th>wrong turns</th>"
        + "".join(f'<th>Δ {_esc(c)}</th>' for c in cats)
        + f"</tr></thead><tbody>{drows}</tbody></table></div>"
        if len(variants) > 1
        else ""
    )

    # Paired per case: one variant passes in every trial, the other fails in all or most.
    prows = ""
    for m in models:
        for v in variants[1:]:
            for q in questions:
                a_pass, a_n = _passes(idx.get((q["id"], base, m), []))
                b_pass, b_n = _passes(idx.get((q["id"], v, m), []))
                if not a_n or not b_n:
                    continue
                if a_pass == a_n and (b_n - b_pass) * 2 > b_n:
                    winner, loser_fails, loser_n = base, b_n - b_pass, b_n
                elif b_pass == b_n and (a_n - a_pass) * 2 > a_n:
                    winner, loser_fails, loser_n = v, a_n - a_pass, a_n
                else:
                    continue
                how = "all" if loser_fails == loser_n else "majority"
                prows += (
                    f"<tr><td>{_esc(m)}</td><td>{_esc(q['id'])}</td>"
                    f'<td><span class="cat {q["category"]}">{_esc(q["category"])}</span></td>'
                    f'<td class="num">{a_pass}/{a_n}</td><td class="num">{b_pass}/{b_n}</td>'
                    f"<td>{_esc(winner)} (other fails {how})</td></tr>"
                )
    paired_html = (
        "<h2>Paired per case</h2>"
        f'<p class="legend">Cases where one variant passes in every trial and the other fails in all trials '
        f"or in a majority, per runner model, each variant against {_esc(base)}. "
        "Counts are passes out of the trials the judge scored.</p>"
        + (
            '<div class="wrap"><table><thead><tr><th>Model</th><th>Case</th><th>Category</th>'
            f"<th>{_esc(base)} pass</th><th>other pass</th><th>Passes every trial</th></tr></thead>"
            f"<tbody>{prows}</tbody></table></div>"
            if prows
            else '<p class="muted">No case separates the variants this way.</p>'
        )
        if len(variants) > 1
        else ""
    )

    # Per case.
    qhead = "".join(f'<th class="num">{_esc(m)}<br>{_esc(v)}</th>' for m, v in pairs)
    qrows = ""
    for q in sorted(questions, key=lambda q: (cats.index(q["category"]) if q["category"] in cats else 99)):
        cells = "".join(_cell(idx.get((q["id"], v, m), [])) for m, v in pairs)
        unc = f'<span class="unc" title="{_esc(q["unconfirmed"])}">unconfirmed</span>' if q.get("unconfirmed") else ""
        qrows += (
            f'<tr><td class="q"><div class="qtext">{_esc(q.get("question", q["id"]))}</div>'
            f'<div><span class="cat {q["category"]}">{_esc(q["category"])}</span> '
            f'<span class="muted">{_esc(q["id"])}</span>{unc}</div>'
            f'<div class="rubric">rubric: {_esc(q.get("rubric"))}</div></td>{cells}</tr>'
        )

    skipped = meta.get("skipped") or []
    skipped_html = (
        f'<p class="legend">Skipped runs: {len(skipped)} — '
        + "; ".join(f'{_esc(s.get("cell"))} {_esc(s.get("caseId"))} ({_esc(s.get("reason"))})' for s in skipped)
        + "</p>"
        if skipped
        else ""
    )

    title = f'{meta.get("skill", "use-ixora")} · use eval · iteration {meta.get("iteration", "?")}'
    sub = (
        f'{meta.get("timestamp", "")} · {len(questions)} cases · variants {", ".join(variants)} '
        f'· models {", ".join(models)} · {trials} trial{"s" if trials != 1 else ""} '
        f'· {len(results)} graded answers'
    )
    return f"""<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>{_esc(title)}</title><style>{CSS}</style></head>
<body>
<h1>{_esc(title)}</h1>
<p class="sub">{_esc(sub)}</p>
{skipped_html}

<h2>Score and pass rate by variant, model and category</h2>
<p class="legend">Score = mean judge score as a share of 3, over every case and trial. Pass = share of answers scored 2 or more.
A runner with no answer scores 0; an answer the judge failed to grade is left out.
Colour: green from 80%, amber from 50%.</p>
<div class="wrap"><table><thead><tr>{head1}</tr><tr>{head2}</tr></thead><tbody>{mrows}</tbody></table></div>

{delta_html}

{paired_html}

<h2>Per case</h2>
<p class="legend">With several trials a cell shows the passes out of the trials the judge scored and the mean score (0-3).
Click it for each trial; click a score for the judge's evidence, missed rubric points, wrong turns, flags,
the state check (care cases), the commands the runner reported, the skill files it opened, and its answer.
"n✗" counts wrong turns.</p>
<div class="wrap"><table><thead><tr><th>Case</th>{qhead}</tr></thead><tbody>{qrows}</tbody></table></div>
</body></html>"""


def main() -> None:
    if len(sys.argv) < 2:
        raise SystemExit(__doc__)
    src = Path(sys.argv[1]).expanduser()
    out = Path(sys.argv[2]).expanduser() if len(sys.argv) > 2 else src.with_suffix(".html")
    data = _load(src)
    out.write_text(render(data))
    variants = _variant_names(data["meta"], data["results"])
    summary = {}
    for v in variants:
        for m in _model_names(data["meta"], data["results"]):
            rows = [r for r in data["results"] if r["variant"] == v and r["model"] == m]
            ag = _agg(rows)
            summary[f"{v}:{m}"] = {"score_pct": ag["score"], "pass_pct": ag["pass"], "n": ag["n"]}
    print(json.dumps({"ok": True, "report": str(out), "cells": summary}, indent=2))


if __name__ == "__main__":
    main()
