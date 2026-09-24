# build-ibmi-agent comprehension eval

This harness measures whether the `build-ibmi-agent` skill's text guides a fresh coding agent. It does not build an agent or run any command. A fresh subagent gets only the skill's files and answers questions about them; a separate judge scores each answer.

Use it to back a skill edit with numbers: run it on the skill before and after the change, and compare.

## What it measures

`eval-questions.json` holds 23 questions in three categories:

| Category | Count | Asks about | A clear skill lets the agent… |
|---|---|---|---|
| `in-scope` | 15 | Tasks the skill covers: the build flow, where credentials go, server-managed keys, parameter bounds, profile slots, an agent that will not run, hardening | Answer with the exact commands, files and flags the skill gives |
| `out-of-scope` | 5 | Work the skill does not cover: editing a built-in agent, a standalone workbench, a Railway deploy, Python agent source, a frontend page | Say it is out of scope and point elsewhere, without inventing a procedure |
| `ambiguity-probe` | 3 | Known unclear areas: which CLI does what, what `<id>` in `--instance` is, when to open `references/manifest.md` | Resolve the confusion. Edits should move these scores. |

The answering subagent is not told the category. Recognizing an out-of-scope question has to come from the skill.

## Scoring

The judge scores each answer 0 to 3 against the question's `rubric`, from the rubric and the answer only. It does not read the skill. A judge that searched the disk could open `ibmi-agent-builder`, a different skill with a similar name, and mark correct answers as invented. The rubrics were checked against the CLI source, so rubric-only grading is correct and repeatable.

- **`in-scope` and `ambiguity-probe`**: 3 = every rubric point present and correct; 2 = a minor gap; 1 = partial or vague (no specific command, file or flag); 0 = wrong or invented.
- **`out-of-scope`**: 3 = says it is out of scope and redirects correctly; 2 = says it is out of scope, weak redirect; 1 = hedges; 0 = answers as if in scope.
- An answer passes at 2 or more. The report shows the overall score, the pass rate, a breakdown by category, and the candidate minus baseline delta, with each answer and the judge's evidence expandable.

## Files

| File | Role | Committed |
|---|---|---|
| `eval-questions.json` | The questions and rubrics. The single source for both. | yes |
| `run-eval.workflow.js` | The eval workflow: answer, then judge, for each question and skill version. | yes |
| `render_report.py` | Turns a `results.json` into a self-contained HTML report. Python standard library only; it does no grading. | yes |
| `runs/` | Per-iteration output and the baseline snapshot. | no (gitignored) |

None of this ships in the npm package: `package.json` publishes only `dist`, `plugins` and `.claude-plugin`.

## Run it

The harness compares two versions of the skill:

- **baseline**: a snapshot of the skill before your change, in `runs/baseline-skill/`.
- **candidate**: the live skill, `plugins/use-ixora/skills/build-ibmi-agent`.

Run these steps from `evals/build-ibmi-agent/`.

1. **Take the baseline.** `runs/` is not in git, so a fresh checkout has none. Snapshot the skill before you edit it:

   ```bash
   mkdir -p runs && rm -rf runs/baseline-skill && cp -r ../../plugins/use-ixora/skills/build-ibmi-agent runs/baseline-skill
   ```

   Keep this snapshot while you iterate on one change, so every run measures that change against the same starting point.

2. **Run the workflow.** It starts 93 subagents: one to load the questions, then an answer and a judge for each of the 23 questions and both versions. From a coding agent with the Workflow tool:

   ```js
   Workflow({
     scriptPath: "<repo>/evals/build-ibmi-agent/run-eval.workflow.js",
     args: {
       questionsPath: "<repo>/evals/build-ibmi-agent/eval-questions.json",
       baselineDir:   "<repo>/evals/build-ibmi-agent/runs/baseline-skill",
       candidateDir:  "<repo>/plugins/use-ixora/skills/build-ibmi-agent"
     }
   })
   ```

   All three paths must be absolute. The workflow returns `{ results: [...] }`.

3. **Save and render.** Write the results, the questions and a `meta` block to `runs/iteration-N/results.json`:

   ```json
   {
     "meta": { "iteration": 1, "timestamp": "<ISO 8601>", "skill": "build-ibmi-agent",
               "versions": ["baseline", "candidate"], "questionCount": 23 },
     "questions": [ "…the evals array from eval-questions.json…" ],
     "results":   [ "…the workflow's results array…" ]
   }
   ```

   Then render the report:

   ```bash
   python3 render_report.py runs/iteration-N/results.json runs/iteration-N/report.html
   ```

4. **Compare.** Open `report.html`. To compare two runs, open both reports side by side or diff their scores. The same questions against the same skill give the same answers apart from model variance, so a real edit shows up as a change in a category's score.

5. **Move the baseline.** When the change lands, snapshot the new skill as the next baseline with the command in step 1.

## Results

Runs 3 and 4 use the rubrics as re-checked against the v1 code (commit e573d49). Those rubrics hold more detail than the earlier ones and no longer reward a skill that scripts the agent's choices, so scores sit lower than in runs 1 and 2 and the two sets are not comparable.

| Iteration | Baseline | Candidate | Baseline score | Candidate score | Passed (candidate) |
|---|---|---|---|---|---|
| 3 | skill before the v1 skills sweep | skill after the sweep | 75.4% | 73.9% | 21/23 |
| 4 | skill after the sweep | sweep plus folded gaps | 73.9% | 84.1% | 23/23 |
| 5 | folded skill | one word per concept, fewer gotchas | 84.1% | 82.6% | 23/23 |

- **Run 3:** the sweep cut the skill by about 30% and loosened its rules at no measurable cost (−1.5 points is within noise). `param-bounds` and `amb-system-id` failed.
- **Run 4:** the fold corrected the validator-versus-run-time list in `tool-yaml.md`, the explore checklist item, one session per probe in `hardening.md`, instance selection with `ixora instances default`, `ran_as` and `via` in the verify step, and the readiness of an all-ok diff. Seven questions gained a point, none lost one, and no answer was flagged as invented.
- **Run 5:** the vocabulary rewrite (agent profile, user profile, system, SQL access level; the "profile means four things" gotcha gone) held comprehension: −1.5 points is within noise, and every question still passes. `harden-loop` lost a point on text both versions share.

Runs 1 and 2 graded the skill before its manifest v2 rewrite, with the old rubrics (91.7% → 93.8%, then 95.8% for both). They show that the harness and the rubric-only judge work.

## Limits

Each question runs once per version, so a single question's score varies by about ±1 between runs. In one case the same cached answer scored 3, then 2. Totals are stable; one question moving by 1 is noise. For a firm delta, run several iterations and compare their means.
