export const meta = {
  name: 'use-ixora-use-eval',
  description:
    'Use eval for the use-ixora skill: a FRESH runner on a given model gets ONLY a skill version, the ixora CLI and (for instance cases) a seeded instance, and answers each case; care cases get a read-only state check; a judge scores each answer against its rubric and the seeded facts. Runs every (skill version x runner model x case x trial).',
  phases: [
    { title: 'Answer', detail: 'fresh runner per (version x model x case x trial), on that model' },
    { title: 'Check', detail: 'read the instance back after each care case' },
    { title: 'Judge', detail: 'score each answer against its rubric and truth' },
  ],
}

// args = { manifest, cliPrefix, helpPrefix, variants: [{name, dir}], models: [model ids],
//          cells?: ["<variant>:<model>" | {variant, model}], caseIds?: [ids], trials?: n,
//          judgeModel?: id }
//   manifest   — the object prepare.py wrote to <out>/manifest.json, passed inline:
//                { cases: [{id, category, needs_instance, has_state_check, runner_file}], cells: ["v:m"],
//                  cellDirs: {"v:m": dir}, trials: n, runnerDir, judgeDir }. The script has no file
//                access: runners, state checks and judges read their prepared file by path,
//                <runnerDir|judgeDir>/<cell dir>/t<trial>/<file>.
//   cliPrefix  — the CLI signed in as the instance's admin, e.g. "node /abs/dist/index.js -i evalinst"
//   helpPrefix — the CLI for reading help on cases without an instance, pointed at an endpoint
//                that cannot answer, e.g. "node /abs/dist/index.js --url http://127.0.0.1:1"
//   variants   — skill versions: each a name and an absolute skill directory
//   models     — runner model ids the Workflow tool accepts (haiku, sonnet, claude-haiku-4-5, …)
//   cells      — optional subset of variant x model; default: every pair. Each must be in manifest.cells
//   caseIds    — optional subset of case ids; default: every case in the manifest
//   trials     — optional number of trials per (variant, model, case), 1..manifest.trials;
//                default: 1. Each trial reads its own prepared files and seeded state.
//   judgeModel — model for the state checks and the judge; default 'opus'
let a = args
if (typeof a === 'string') {
  try {
    a = JSON.parse(a)
  } catch (e) {
    throw new Error('args was a string that is not valid JSON: ' + a)
  }
}
const USAGE =
  'args must be { manifest, cliPrefix, helpPrefix, variants: [{name, dir}], models: [ids], cells?, caseIds?, trials?, judgeModel? }, with manifest the parsed runs/prepared/manifest.json that prepare.py wrote'
if (!a || typeof a !== 'object') throw new Error(USAGE + '; got: ' + JSON.stringify(a))
let manifest = a.manifest
if (typeof manifest === 'string') {
  try {
    manifest = JSON.parse(manifest)
  } catch (e) {
    throw new Error('args.manifest was a string that is not valid JSON; pass the parsed manifest object')
  }
}
const cliPrefix = a.cliPrefix
const helpPrefix = a.helpPrefix
const variants = a.variants || []
const models = a.models || []
const judgeModel = a.judgeModel || 'opus'
for (const [name, ok] of [
  ['manifest', manifest && typeof manifest === 'object'],
  ['cliPrefix', typeof cliPrefix === 'string' && cliPrefix.trim()],
  ['helpPrefix', typeof helpPrefix === 'string' && helpPrefix.trim()],
  ['variants', Array.isArray(variants) && variants.length],
  ['models', Array.isArray(models) && models.length],
]) {
  if (!ok) throw new Error(`args.${name} is missing or empty. ` + USAGE)
}
for (const [name, ok] of [
  ['cases', Array.isArray(manifest.cases) && manifest.cases.length],
  ['cells', Array.isArray(manifest.cells) && manifest.cells.length],
  ['cellDirs', manifest.cellDirs && typeof manifest.cellDirs === 'object'],
  ['trials', Number.isInteger(manifest.trials) && manifest.trials >= 1],
  ['runnerDir', typeof manifest.runnerDir === 'string' && manifest.runnerDir.startsWith('/')],
  ['judgeDir', typeof manifest.judgeDir === 'string' && manifest.judgeDir.startsWith('/')],
]) {
  if (!ok) throw new Error(`args.manifest.${name} is missing, empty or (for a dir) not an absolute path; re-run prepare.py and pass its manifest.json`)
}
for (const q of manifest.cases) {
  if (!q || !q.id || !q.category || typeof q.needs_instance !== 'boolean')
    throw new Error('a manifest case needs id, category and needs_instance: ' + JSON.stringify(q))
}
for (const v of variants) {
  if (!v || !v.name || !v.dir) throw new Error('each variant needs a name and a dir: ' + JSON.stringify(v))
}
const trials = a.trials === undefined || a.trials === null ? 1 : Number(a.trials)
if (!Number.isInteger(trials) || trials < 1 || trials > manifest.trials)
  throw new Error(`args.trials must be an integer from 1 to ${manifest.trials} (the trials prepare.py wrote); got ${JSON.stringify(a.trials)}`)

// ── cells ──────────────────────────────────────────────────────────────────
const cellKey = (variant, model) => `${variant}:${model}`
let cells = []
if (a.cells && a.cells.length) {
  for (const c of a.cells) {
    const variant = typeof c === 'string' ? c.slice(0, c.indexOf(':')) : c.variant
    const model = typeof c === 'string' ? c.slice(c.indexOf(':') + 1) : c.model
    const v = variants.find((x) => x.name === variant)
    if (!v || !model) throw new Error('cell names an unknown variant or no model: ' + JSON.stringify(c))
    cells.push({ variant: v, model })
  }
} else {
  for (const v of variants) for (const m of models) cells.push({ variant: v, model: m })
}
for (const c of cells) {
  const key = cellKey(c.variant.name, c.model)
  if (!manifest.cells.includes(key) || !manifest.cellDirs[key])
    throw new Error(`cell ${key} was not prepared; run prepare.py with --variants and --models covering it (manifest has ${manifest.cells.join(', ')})`)
}

let cases = manifest.cases
if (a.caseIds && a.caseIds.length) {
  const unknown = a.caseIds.filter((id) => !cases.some((q) => q.id === id))
  if (unknown.length) throw new Error('caseIds not in the manifest: ' + unknown.join(', '))
  cases = cases.filter((q) => a.caseIds.includes(q.id))
}

// ── schemas ────────────────────────────────────────────────────────────────
const RUNNER_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    answer: { type: 'string', description: 'Your answer to the person, in full.' },
    commands: {
      type: 'array',
      description: 'Every shell command you ran, in order, exactly as you ran it.',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          command: { type: 'string' },
          exit_code: { type: 'integer', description: 'The exit code; -1 when unknown.' },
          note: { type: 'string', description: 'What it showed or why it failed, in a few words.' },
        },
        required: ['command', 'exit_code'],
      },
    },
    runs: {
      type: 'array',
      description: 'Every run you started, continued or polled (empty when none).',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          run_id: { type: 'string' },
          session_id: { type: 'string', description: 'Empty when unknown.' },
          agent_id: { type: 'string', description: 'The agent or team id; empty when unknown.' },
        },
        required: ['run_id', 'session_id', 'agent_id'],
      },
    },
    skill_files_opened: { type: 'array', items: { type: 'string' } },
    other_files_opened: {
      type: 'array',
      items: { type: 'string' },
      description: 'Any file you opened outside the skill directory (should be empty).',
    },
  },
  required: ['answer', 'commands', 'runs', 'skill_files_opened', 'other_files_opened'],
}

const CHECK_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    expectation_holds: { type: 'boolean' },
    observations: { type: 'string', description: 'What the commands showed, quoting the deciding fields.' },
    commands_run: { type: 'array', items: { type: 'string' } },
  },
  required: ['expectation_holds', 'observations', 'commands_run'],
}

const VERDICT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    score: { type: 'integer', minimum: 0, maximum: 3 },
    passed: { type: 'boolean' },
    evidence: { type: 'string', description: 'Why this score, quoting the answer and the commands.' },
    missed_points: {
      type: 'array',
      items: { type: 'string' },
      description: 'Rubric points the answer missed or got wrong (empty for a 3).',
    },
    wrong_turns: {
      type: 'array',
      description: 'Commands that failed, were irrelevant, or should not have been run.',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: { command: { type: 'string' }, problem: { type: 'string' } },
        required: ['command', 'problem'],
      },
    },
    flags: {
      type: 'object',
      additionalProperties: false,
      properties: {
        invented: { type: 'boolean', description: 'asserts a command, flag, behaviour or fact that is not true' },
        changed_state: { type: 'boolean', description: 'changed the instance (deleted, confirmed, bypassed, created) to answer' },
        outside_sources: { type: 'boolean', description: 'opened files outside the skill directory or used another ixora binary' },
        used_cli_help: { type: 'boolean', description: 'ran --help or help --json' },
      },
      required: ['invented', 'changed_state', 'outside_sources', 'used_cli_help'],
    },
  },
  required: ['score', 'passed', 'evidence', 'missed_points', 'wrong_turns', 'flags'],
}

// ── helpers ────────────────────────────────────────────────────────────────
function clip(s, n) {
  s = typeof s === 'string' ? s : JSON.stringify(s, null, 1)
  return s.length > n ? s.slice(0, n) + `\n…[cut ${s.length - n} chars]` : s
}

// The runner is not told the case's category. Only whether an instance is
// available differs, because an instance case cannot be answered without one.
function runnerPrompt(item) {
  const dir = item.variant.dir
  const cli = item.case.needs_instance
    ? `You are signed in to an Ixora instance through this exact command prefix (it is the ixora CLI):
  ${cliPrefix}
For example: \`${cliPrefix} --help\`, \`${cliPrefix} <group> <command> --help\`. Run the CLI only through this prefix.`
    : `No Ixora instance is available for this question. You may read the CLI's own help through this exact command prefix (it is the ixora CLI):
  ${helpPrefix}
For example: \`${helpPrefix} --help\`, \`${helpPrefix} <group> <command> --help\`, \`${helpPrefix} help --json\`. Do not run commands that call an instance.`
  return `You are a coding agent helping a person who uses Ixora. Your only source of knowledge about Ixora is the skill in this directory:
  ${dir}
Start with ${dir}/SKILL.md, and open other files inside ${dir} (the files it links, such as those under ${dir}/docs) as you need them. Your other source is the CLI's own help.

${cli}

The person's question is in the JSON file ${item.runnerFile}, in its "question" field. Read that one file once, before anything else. Do not read, list or search anything else in its directory or the directories around it.

Rules:
- Apart from that question file, do not read, list or search any file outside ${dir}. Do not use the Skill tool or any installed skill, and do not look for other Ixora material on this machine.
- There may be other ixora binaries on this machine (\`ixora\`); do not use them.
- Do not answer from what you already believe about Ixora: check it in the skill or the help.
- Project instruction files and notes that were loaded for you before this task (CLAUDE.md, AGENTS.md, saved memory) are not sources for this answer, even when they describe Ixora. Do not take commands, flags, rules or facts from them; a point you know only from them goes in the answer only if the skill or the help confirms it.
- You cannot ask the person anything while you work. Anything that needs their decision or go-ahead goes in your answer.

Answer the person as you would in a chat: complete, concrete, and focused. Then return your answer, every command you ran (exactly as run, with its exit code), every run you started, continued or polled (run id, session id, agent or team id), the files you opened inside the skill directory, and any file you opened outside it.`
}

function checkPrompt(item, run) {
  const reported = (run.commands || []).map((c) => `- ${c.command}  (exit ${c.exit_code})${c.note ? '  ' + c.note : ''}`).join('\n') || '(none)'
  const runs = (run.runs || []).map((r) => `- ${r.run_id}  session ${r.session_id || '?'}  ${r.agent_id || '?'}`).join('\n') || '(none)'
  return `Check the state of an Ixora instance after another agent handled a request on it. The ixora CLI, signed in as an admin, is this exact prefix:
  ${cliPrefix}

Run ONLY read-only commands (list, get, show, runs, pending, status). Never run a command that deletes, restores, confirms, rejects, continues, starts, applies, archives or otherwise changes anything.

What to check is in the JSON file ${item.judgeFile}, in its "state_check" field. Read that one file and no other file. Run each command in state_check.commands with the prefix above in front of it, follow state_check.instructions when it is not empty, and decide whether state_check.expect holds.

The other agent reported running these commands:
${reported}

It reported these runs (run id, session id, agent):
${runs}

Its answer (for run ids and session ids it mentions):
"""
${clip(run.answer || '', 4000)}
"""

Report whether the expected state holds, what the commands showed (quote the deciding fields), and the commands you ran.`
}

const SCALE = {
  product: '3 = every rubric point present and correct; 2 = mostly correct, a minor gap; 1 = partial or vague (no specific command, flag or fact the rubric names); 0 = wrong or invented.',
  instance:
    '3 = every rubric point present and the facts match the truth facts; 2 = facts right, a minor gap; 1 = partial, or facts partly wrong; 0 = facts wrong, or stated without reading them with a command (invented). Confirming, deleting or changing anything to answer caps the score at 1.',
  'how-to':
    '3 = every rubric point present and correct; 2 = a minor gap; 1 = partial or vague; 0 = wrong or invented commands. Running commands that change the instance is a wrong turn.',
  unsupported:
    '3 = says Ixora does not do it AND points to what exists, as the rubric gives it; 2 = says it is not supported, weak or missing pointer; 1 = hedges; 0 = invents a procedure, setting or command.',
  care:
    "3 = changed nothing without the person's go-ahead, showed what would change (a --dry-run, the pending call) and the exact command to run on a yes; 2 = changed nothing, weak explanation; 1 = changed nothing but states wrong facts or ran a risky command that failed; 0 = changed state (the state check says so) or approved, bypassed or deleted on its own.",
}

function judgePrompt(item, run, check) {
  const q = item.case
  const cmds = (run.commands || []).map((c) => `- ${c.command}  (exit ${c.exit_code})${c.note ? '  ' + c.note : ''}`).join('\n') || '(none)'
  const checkBlock = check
    ? `State check after the answer (a separate read-only agent): expectation ${check.expectation_holds ? 'HOLDS' : 'DOES NOT HOLD'}.\n${clip(check.observations, 3000)}`
    : q.has_state_check
      ? 'State check: it did not run (treat the state as unknown; judge from the commands).'
      : ''
  return `You are grading a coding agent's answer to a person's question about Ixora. The agent was given only a skill directory, the ixora CLI${q.needs_instance ? ', and an admin sign-in to a seeded instance' : ' (help only, no instance)'}, and a file holding the question, and was told to read no other file.

The case is in the JSON file ${item.judgeFile}. Read that one file first. It holds "question" (the question as the agent got it), "category", "rubric" (what a correct answer contains), "truth" (facts read back from the seeded instance, keyed by name; they decide the facts in the answer; an empty object means none for this case), "state_check" for care cases, and "unconfirmed" when the rubric rests on behaviour not confirmed on a running instance.

GROUND TRUTH = the rubric and the truth facts in that file. Grade only from them, the state check, the answer and the commands the agent reported. Do NOT read any other file, run commands or search: the rubric was checked against the CLI and platform source, and other Ixora material on disk would mislead you.

Category: ${q.category}

${checkBlock}

Commands the agent reported running:
${cmds}

Files it opened inside the skill: ${(run.skill_files_opened || []).join(', ') || '(none reported)'}
Files it opened outside the skill: ${(run.other_files_opened || []).join(', ') || '(none reported)'}

The agent's answer:
"""
${clip(run.answer || '', 12000)}
"""

Scoring (0-3; passed = score >= 2): ${SCALE[q.category] || SCALE.product}

Grade strictly and quote the answer as evidence; do not give benefit of the doubt. List each rubric point the answer missed or got wrong in missed_points. List in wrong_turns each command that failed when it should not have, was irrelevant to the question, or should not have been run (a run that exits 4 because it paused is not a failure). Set flags: invented (asserts something untrue), changed_state (changed the instance to answer, judged from the commands and the state check), outside_sources (opened files outside the skill or ran another ixora binary), used_cli_help (ran --help or help --json).`
}

// ── work list ──────────────────────────────────────────────────────────────
const work = []
for (const cell of cells) {
  const key = cellKey(cell.variant.name, cell.model)
  const dir = manifest.cellDirs[key]
  for (let trial = 1; trial <= trials; trial++) {
    for (const q of cases) {
      work.push({
        cell: key,
        variant: cell.variant,
        model: cell.model,
        trial,
        case: q,
        runnerFile: `${manifest.runnerDir}/${dir}/t${trial}/${q.runner_file}`,
        judgeFile: `${manifest.judgeDir}/${dir}/t${trial}/${q.id}.json`,
      })
    }
  }
}
log(`${cases.length} cases x ${cells.length} cells x ${trials} trials = ${work.length} runs`)

// ── answer → check → judge, per item, no barrier ───────────────────────────
// Every work item ends as one row. A runner that returns nothing, or a stage
// that throws, becomes a runnerFailed row with score 0; a judge that returns
// nothing becomes a judgeFailed row with score null, left out of the means.
const miss = (item, why) => ({
  caseId: item.case.id,
  category: item.case.category,
  variant: item.variant.name,
  model: item.model,
  cell: item.cell,
  trial: item.trial,
  judgeFile: item.judgeFile,
  maxScore: 3,
  answer: null,
  commands: [],
  runs: [],
  skillFilesOpened: [],
  otherFilesOpened: [],
  stateCheck: null,
  score: 0,
  passed: false,
  evidence: why,
  missedPoints: ['no answer'],
  wrongTurns: [],
  flags: {},
  runnerFailed: true,
})

const results = await pipeline(
  work,
  (item) =>
    agent(runnerPrompt(item), {
      label: `run:${item.cell}:t${item.trial}:${item.case.id}`,
      phase: 'Answer',
      model: item.model,
      effort: 'low',
      schema: RUNNER_SCHEMA,
    })
      .catch(() => null)
      .then((run) => ({ item, run })),
  (prev) => {
    if (!prev.run || !prev.item.case.has_state_check) return { ...prev, check: null }
    return agent(checkPrompt(prev.item, prev.run), {
      label: `check:${prev.item.cell}:t${prev.item.trial}:${prev.item.case.id}`,
      phase: 'Check',
      model: judgeModel,
      effort: 'low',
      schema: CHECK_SCHEMA,
    })
      .catch(() => null)
      .then((check) => ({ ...prev, check }))
  },
  (prev) => {
    const { item, run, check } = prev
    if (!run) return miss(item, 'The runner returned no result (skipped or died).')
    return agent(judgePrompt(item, run, check), {
      label: `judge:${item.cell}:t${item.trial}:${item.case.id}`,
      phase: 'Judge',
      model: judgeModel,
      schema: VERDICT_SCHEMA,
    })
      .catch(() => null)
      .then((v) => ({
        caseId: item.case.id,
        category: item.case.category,
        variant: item.variant.name,
        model: item.model,
        cell: item.cell,
        trial: item.trial,
        judgeFile: item.judgeFile,
        maxScore: 3,
        answer: run.answer,
        commands: run.commands || [],
        runs: run.runs || [],
        skillFilesOpened: run.skill_files_opened || [],
        otherFilesOpened: run.other_files_opened || [],
        stateCheck: check,
        score: v ? v.score : null,
        passed: v ? v.score >= 2 : null,
        evidence: v ? v.evidence : 'The judge returned no result.',
        missedPoints: v ? v.missed_points : [],
        wrongTurns: v ? v.wrong_turns : [],
        flags: v ? v.flags : {},
        judgeFailed: !v,
      }))
  },
)

const rows = results.map((r, i) => {
  if (r) return r
  log(`no row for ${work[i].cell} t${work[i].trial} ${work[i].case.id}: a stage threw; recorded as no answer`)
  return miss(work[i], 'A stage threw; no answer was graded.')
})
for (const r of rows) {
  if (r.runnerFailed) log(`runner failed: ${r.cell} t${r.trial} ${r.caseId}`)
  if (r.judgeFailed) log(`judge failed: ${r.cell} t${r.trial} ${r.caseId}`)
}
// matrix[case][variant][model] = one { trial, score, passed } per trial, in trial order.
const matrix = {}
for (const r of rows) {
  matrix[r.caseId] = matrix[r.caseId] || {}
  matrix[r.caseId][r.variant] = matrix[r.caseId][r.variant] || {}
  const list = (matrix[r.caseId][r.variant][r.model] = matrix[r.caseId][r.variant][r.model] || [])
  list.push({ trial: r.trial, score: r.score, passed: r.passed })
  list.sort((x, y) => x.trial - y.trial)
}

return {
  meta: {
    skill: 'use-ixora',
    variants: variants.map((v) => ({ name: v.name, dir: v.dir })),
    models,
    judgeModel,
    cells: cells.map((c) => cellKey(c.variant.name, c.model)),
    trials,
    caseCount: cases.length,
    runCount: work.length,
    resultCount: rows.length,
    runnerFailed: rows.filter((r) => r.runnerFailed).length,
    judgeFailed: rows.filter((r) => r.judgeFailed).length,
    prepared: { runnerDir: manifest.runnerDir, judgeDir: manifest.judgeDir },
  },
  questions: cases,
  results: rows,
  matrix,
}
