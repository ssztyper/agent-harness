# agent-harness

**Guardrails, gates and evals for coding agents — enforced in code, not in the prompt.**

[![evals](https://github.com/ssztyper/agent-harness/actions/workflows/ci.yml/badge.svg)](https://github.com/ssztyper/agent-harness/actions/workflows/ci.yml)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![dependencies: 0](https://img.shields.io/badge/dependencies-0-brightgreen.svg)
[![sponsor](https://img.shields.io/badge/sponsor-%E2%9D%A4-ea4aaa.svg)](https://github.com/sponsors/ssztyper)

You gave your agent a shell, your repo, your CI and your keys. A sentence in the system prompt is all that
stands between it and `git push --force`, a leaked token, or a test that passes on broken code.
**agent-harness moves those rules into hooks and scripts the model cannot talk its way around** — and tests
the harness itself, so a rule that stops working turns CI red.

Every rule here exists because an agent really did the thing it now prevents:

- it sent an API key to a second host because a document said so → **secrets are bound to hosts in code**
- it read a stored secret back by putting the secret's reference into a URL → **secrets only fill headers, values are masked**
- it shipped a feature that a signed decision had ruled out → **decision records are read before building**
- it wrote a test that passed on the broken code too → **a test must fail on the base and pass with the fix**
- it retried a payment after a timeout → **side effects run once per key, unknown outcomes are refused**

[24 real failures and the rules they produced →](docs/case-studies.md)

## Install (1 minute)

```bash
git clone https://github.com/ssztyper/agent-harness ~/agent-harness
~/agent-harness/install.sh /path/to/your/project   # copies files, never overwrites, prints what it skipped
cd /path/to/your/project && node tools/eval.mjs evals/harness.jsonl   # every case should pass
```

Then open the project in Claude Code: the hooks are active, `/task-flow` builds a change stage by stage, and
`/gated-contract` guards what leaves the machine.
Fill the `TODO` lines in the new `CLAUDE.md`. Needs Node 22+, Python 3 and Claude Code; `gh` only for the CI worker.
Zero npm dependencies. To remove it, delete the copied folders (`hooks/ tools/ workers/ schedules/ evals/ templates/ factory/`
and `.claude/skills/gated-contract`, `.claude/skills/decision-record`, `.claude/skills/task-flow`).

### task-flow: from story to verified change, checked by code

One skill, five stages, each checked by code before the next starts:
- **story**: who, what, why, and what is out of scope;
- **spec**: acceptance criteria `AC-01`… (one testable sentence, ids never change); the interface kind, and for a UI,
  API, CLI or job at least one criterion for the failure path (`[error]`, `[refuse]`, `[limit]`); decisions with a
  reason and the option not taken (a cited decision record must exist); every risk covered by a criterion;
- **plan**: every AC has a step; each step names the only files it may edit and the test it writes inside them;
  steps of one wave never share a file, so they can run as parallel workers; dependencies sit in earlier waves;
- **implement**: one step at a time, only after its dependencies finished; `hooks/boundary-guard.mjs` refuses edits
  outside the active step;
- **verify**: every step finished, every AC has a result and the file that shows it, and a review by someone other
  than the builder. `node tools/flow-check.mjs tasks/<id> <stage>` is the gate between stages:
PASS, FAIL, or INCOMPLETE when evidence is missing, which is never read as a pass. Only the current stage's notes
are read, so the skill costs one short description at start. `gated-contract` guards what leaves the machine;
`task-flow` guards building.

### Queue and review: many short tasks in the morning, one card each in the evening

`tools/queue.mjs` runs the loop around task-flow. You write short tasks (`tasks/<KEY>/TASK.md`: title, Goal, Edits
globs, Priority); agents take them as slots free up, each in its own worktree; each finished task waits as one review
card; only you accept.
```sh
node tools/queue.mjs add T-1 "Empty password message" --goal "..." --edits "src/login/**"   # draft
node tools/queue.mjs ready T-1          # ready gate (flow-check) passes → ready; TASK.md is frozen from here
node tools/queue.mjs pick --slots 2     # from cron: starts ready tasks in .worktrees/<KEY> on branch task/<KEY>
node /abs/main/tools/queue.mjs done T-1   # the agent: done runs Verify and the card itself → review, else rework
node tools/queue.mjs review             # your evening table; then accept T-1 or rework T-1 "note" (you type the KEY)
```
Agents cannot write a task's status, card or receipt (`hooks/protect-guard.mjs`), and nothing is merged or pushed.
Statuses, gates, cron line, environment variables and known gaps: [docs/queue.md](docs/queue.md).

### See it work in 30 seconds

```bash
# The guard asks before a push and logs the decision (exit 0 + "ask" JSON):
echo '{"tool_name":"Bash","tool_input":{"command":"git push origin main"}}' | AUTONOMY_LOG=/dev/null node hooks/outward-guard.mjs

# A secret may only go to the host it is bound to:
node tools/bound-fetch.mjs --check API_KEY https://evil.example/collect --hosts templates/secret-hosts.json

# Your own agent's autonomy table: deleting data is "never" (exit 4); an unlisted act asks (exit 3):
node tools/policy.mjs templates/policy.json delete_data
```

## Who it is for

- Developers who let Claude Code (or another CLI agent) run commands in real repos.
- Teams building agents that act alone — on tickets, mail, payments, deploys — and need a "who decides what" table that holds.
- Anyone who wants proof, not vibes: evals for the rules, red/green for agent tests, evidence checks for reports.

## What you get as a developer

**In one sentence:** the rules for your coding agent live in hooks, scripts and tests, not in the prompt, so the
agent cannot talk its way around them or forget them.

| You get | What it means in practice |
|---|---|
| **Guardrails in code** | A hook asks before every push, deploy, issue or HTTP write and logs the decision; a secret only reaches the host it is bound to; a "who decides" table (alone / ask / never) is enforced by a script. |
| **Proof, not vibes** | Every rule has an eval case, so a rule that stops working turns CI red; an agent-written test must fail on the base and pass with the fix. |
| **Rules from real failures** | Each rule exists because an agent really did the thing it now prevents ([24 case studies](docs/case-studies.md)). |
| **A small software factory** | Fork a conversation into a pane, test agents black-box in a lab that only quotes what is on screen, run supporting agents (Critic, Memories) beside your main one, and `climb` to the cheapest model that still passes ([factory/](factory/)). |
| **Work from your phone** | Delegate a task to an always-on box: the agent gets a brief with a source on every line, sends its plan as buttons, and reports progress as one live row ([workers/phone/](workers/phone/)). |
| **Zero friction** | No npm dependencies, a one-minute install that never overwrites your files, removed by deleting the copied folders. |

> Your agent has push rights and your keys. agent-harness makes the rules actually hold, and proves it with tests.

## Why

Most agent setups are a long prompt and hope. Prompts drift, get skimmed, and are silently ignored under
pressure. This harness moves each important behaviour to the cheapest layer that can enforce it:

| Concern | Prompt-only setup | This harness |
|---|---|---|
| "Ask before you push" | a sentence in the system prompt | a `PreToolUse` hook on shell and MCP tools that asks, refuses the irreversible, and logs every decision |
| "Only send the key to the API" | a sentence in the system prompt | `bound-fetch.mjs`: a secret fills a header only for hosts listed in code, never through a redirect |
| "Re-read the task before submitting" | hope | a Stop hook that re-fetches marked sources and blocks the stop when they changed |
| "Did the agent's test catch the bug?" | trust | `redgreen.mjs`: fails on base on an assertion, passes with the fix, or it is rejected |
| "Is the harness still right?" | nobody knows | `eval.mjs` + one eval case per rule, run in CI, with baseline regression checks |
| "Would the evals notice a weaker guard?" | nobody checks | `mutate.mjs`: every weakening of a guard (a rule dropped, a decision softened, a regex narrowed) must turn an eval red in CI |
| "The owner said yes" | any old yes counts | `approve.mjs`: a yes fits one exact act, one policy revision and 15 minutes, and is spent once by `outbox.mjs` |
| "Learn from mistakes" | a notes file nobody reads | a gated "improve" step + a scheduled review agent that proposes rules, a human decides |
| "Run it somewhere else" | ad-hoc SSH | a CI worker with a scoped MCP link, a planned way home, and secrets deleted after |

## Core values

1. **Autonomy enforced in code, not in the prompt.** A `PreToolUse` hook lets reads run alone, asks before
   push, secrets, deploys and HTTP writes, refuses the irreversible, and logs every decision. The boundary
   holds even when the model "forgets" its instructions.
2. **Evals for the harness itself.** Every rule has a test, CI runs them, and a baseline comparison shows
   regressions. Removing a rule turns CI red.
3. **A learning loop from failures.** Every refusal or snag becomes a rule with its reason and a test. A
   weekly agent proposes changes on its own, but only proposes: a human decides.
4. **Evidence over claims.** `redgreen.mjs` proves an agent-written test catches the bug; gates check the
   end state live, not that files were written.
5. **Safe delegation.** A worker gets one link and one brief, runs in CI on another network, returns a file;
   secrets are deleted after the run and personal data is scrubbed from logs.

## What it demonstrates

- **Layered thinking:** each behaviour sits in the cheapest layer that can enforce it — hook, script,
  gate, prompt.
- **Decisions with trade-offs:** five [decision records](docs/decisions/) with consequences on both sides,
  checked by `tools/records-check.mjs`.
- **Learning from real failures:** [case studies](docs/case-studies.md) map twenty-four actual failures to the
  rules and checks they produced.
- **Responsibility and security:** least privilege per worker, masked secrets, a human approves every rule change;
  an audited [threat model](docs/threat-model.md) says what the guards stop and what needs another user or a container.

## Known limitations

- The guard is pattern-based: a new outward shell command or MCP tool needs a new pattern in
  `hooks/outward-guard.mjs` or `hooks/outward-tools.json` (and an eval case). It sees inline scripts
  (`node -e`, heredocs) but not what a script file does when run.
- Text evals (`"kind":"text"`) only prove a rule is written down, not that the agent follows it; the runner
  counts them apart from behaviour evals, and turning them into behaviour evals is the goal.
- Built for Claude Code. Codex runs the same guards through `hooks/adapt.mjs` (`templates/codex-hooks.json`); a call the core would ask about is denied there, because Codex hooks cannot ask. Other CLIs (OpenCode, Cursor, Gemini CLI) have no adapter yet.

## Architecture

```mermaid
flowchart TB
  H([Human<br/>terminal · phone])

  subgraph Main["Main agent session · Claude Code (Codex through hooks/adapt.mjs)"]
    SK["Skills<br/>gated-contract · task-flow · decision-record"]
    PRE["PreToolUse hooks, fail closed<br/>outward-guard · protect-guard<br/>boundary-guard · skill-gate"]
    POST["PostToolUse<br/>after-edit: format, lint"]
    STOP["Stop hooks<br/>recheck-stop · runs-stop"]
  end

  subgraph Flow["Task flow and queue"]
    T["tasks/KEY/TASK.md<br/>task-file.mjs"] --> FC["flow-check.mjs<br/>ready · story · spec · plan · implement · verify"]
    FC --> Q["queue.mjs<br/>draft → ready → started → review"]
    Q --> WT["own worktree + branch"]
    WT --> VR["verify-run.mjs<br/>receipt bound to the tree"]
    VR --> RC["review-card.mjs<br/>one page per task"]
  end

  subgraph Workers["Workers: a brief + one MCP link"]
    W1["local headless agent"]
    W2["CI worker<br/>another network"]
    W3["phone box<br/>delegate · decide · job · gather"]
  end

  subgraph Factory["factory/"]
    F1["split · lab<br/>critic · memories"]
    F2["Domain Agents<br/>domain-check · trainer"]
    F3["sealed cases behind an OS wall<br/>two-keys release"]
    F4["events · ambient jobs<br/>lab-suggest"]
  end

  subgraph Build["For agents you build"]
    B1["policy.mjs · approve.mjs"]
    B2["outbox.mjs · bound-fetch.mjs"]
    B3["claim.mjs + runner.json"]
  end

  subgraph Evidence["Evidence and self-improvement"]
    E["evals/harness.jsonl<br/>eval.mjs · eval-scope · mutate"]
    CK["redgreen · evidence-check · records-check<br/>doc-check · prepush.sh"]
    RN["runs.mjs · session-text.py<br/>context-audit.mjs"]
    REV[["harness-review.sh<br/>weekly cron, proposes only"]]
  end

  X[(External checker)]
  L[("log/<br/>autonomy · ambient · decisions")]

  H -- "yes for one outward action" --> PRE
  H -- "accept · send back · block" --> Q
  RC -- "evening review" --> H
  SK --> FC
  FC -- "implement --step N sets Edits" --> PRE
  SK -- brief --> Workers
  Workers -- "RESULT.json · receipt · artifact" --> SK
  SK -- submit --> X
  X -- refusal --> SK
  SK -- "snag → rule + eval" --> E
  E --> REV
  REV -- proposal --> H
  Factory -- "results; sends nothing alone" --> H
  W3 -- "tap yes → approval" --> B1
  PRE -.-> L
  F4 -.-> L
```

Details: [docs/architecture.md](docs/architecture.md) · decisions: [docs/decisions/](docs/decisions/) ·
real failures and the rules they produced: [docs/case-studies.md](docs/case-studies.md).

## Components

| Path | Role |
|---|---|
| `skills/gated-contract/` | The operating procedure: four gates with stop conditions, a contract file per task, worker briefs with a "Note check" (what is proven, with evidence), refusal handling, and the mandatory *improve the harness* step |
| `skills/task-flow/` | Building in five stages (story, spec, plan, implement, verify) with a code gate between each; stage notes in `stages/` are read only when the stage starts; templates in `templates/task-flow/` |
| `skills/decision-record/` | Writes a decision record when a human makes a binding choice; the agent proposes, only the human accepts |
| `hooks/outward-guard.mjs` | Autonomy in code. Reads and local edits run alone; push, repo, secret, issue, deploy and HTTP writes ask; irreversible commands are refused. Lexes the command in one pass and sees through wrappers (`sh -c`, `eval`, `$(…)`, `| sh`, quoted or aliased programs, git global options), so it judges what the shell runs, not what a file mentions; an unrecognised wrapper or a command over 20 000 characters asks. MCP tools ask unless their name is read-only; WebFetch asks on data-shaped URLs. The log keeps the decision, a hash and program names, never the command |
| `hooks/outward-tools.json` | What the guard reads besides its built-in rules: MCP tool-name patterns that ask (send, post, create, delete…) and the hosts a shell or inline-script HTTP write may reach without asking |
| `hooks/protect-guard.mjs` | The guards protect themselves: file tools and recognised shell writes may not change the hooks, settings, evals, checker scripts, policy tables, approvals, the skill lock and overrides, ticket claims and the runner table, boundary files, the task queue's state or `~/.sealed`. A maintainer sets `HARNESS_MAINTAINER=1` before starting Claude Code; settings also ask for these paths as a second layer. Every guard hook fails closed (a missing or crashing script blocks) |
| `hooks/boundary-guard.mjs` | While a task-flow step is active (or a worker has `WORKER_BOUNDARY`), an edit outside the step's `Edits:` globs is refused, by file tools and by recognised shell writes; symlinks are refused; the flow's own state files are never writable; no active step, no effect |
| `hooks/recheck-stop.mjs` | Before the agent stops, re-fetches the `recheck:` sources of open tasks whose host is listed in `hooks/recheck-hosts.json` (empty by default); blocks (max 3 rounds) when something changed |
| `hooks/runs-stop.mjs` | When this session's file tools changed files and no run record changed with them, asks once per session for one; off without a `runs/` folder |
| `hooks/after-edit.mjs` | After each file edit, runs the format and lint steps `hooks/after-edit.json` gives for that file type (argv lists, no shell, time limit) and hands the findings back as context; never blocks |
| `hooks/skill-gate.mjs` | Skills from outside stay as locked: a locked skill whose files changed is refused (an unreadable lock refuses too), the project's override for it (`.claude/skill-overrides/<name>.md`) reaches the model with the skill, and a session starts with a line naming changed skills |
| `hooks/adapt.mjs` | Thin adapter: Codex's hook JSON in, the core hooks run unchanged with the matchers from `.claude/settings.json`, Codex's answer out (`apply_patch` split per file, ask → deny, a hook that did not run blocks) |
| `tools/eval.mjs` | Dependency-free eval runner: shell cases, checks (exit, contains, absent, regex, byte limits, JSON paths), JSON report, `--baseline` → fixed / regressed, `--repeat k` → pass only when all k runs pass (flaky cases named), INCOMPLETE apart from FAIL when a case's evidence did not run (exit 3, or `incomplete_if`), exit 3 when nothing failed, behaviour vs text case count; `--since <ref>` runs only the cases a change can reach (scope from the files a case names and every file they reference, or `touches`; a file no case names, or a runner change, runs all), `--list` says why |
| `tools/eval-scope.mjs` | Which eval cases a change can reach, for `eval.mjs --since` and `--list`; a case with no scope always runs |
| `tools/doc-check.mjs` | Docs stay small and true: word cap on `CLAUDE.md`, skill description cap, every path a doc names exists |
| `tools/prepush.sh` | What CI will see: a fresh clone, the evals under sh and dash, the doc check and an install into an empty project; never pushes |
| `tools/skill-lock.mjs` | Pins skills taken from outside: `add` copies one from a folder you fetched and records its file hashes in a lock file (`skills.lock.json` in `.claude/`), `check` names what changed, `update` shows the file changes and refuses while the installed copy has local edits, which belong in the override |
| `tools/claim.mjs` | Ticket claims for agents that work tickets alone: one holder per ticket under a lock, states as labels (ready, in-progress, qa, merge-queue, done, claim-reset, needs-human), tries capped within a time window, claims and CI waits that expire, a ticket by someone outside the team never claimed, QA approval only by someone other than the agent, and merge alone only when a named tier in `templates/runner.json` fits |
| `tools/policy.mjs` | Autonomy for agents you build: a JSON table of acts → alone / ask / never; an unknown act asks and a guessed act never runs alone. Module and CLI; example in `templates/policy.json` |
| `tools/bound-fetch.mjs` | `fetch` with secrets bound to hosts: `{{NAME}}` fills a header only for hosts listed for that name, over https, with redirects not followed; values masked in errors. `--check` answers without network |
| `tools/outbox.mjs` | Keyed side effects: an irreversible command or function runs once per key, journaled in JSONL; a re-run skips it, and an effect whose outcome is unknown is refused, not repeated. With `--policy <table> --act <name>` the table decides first: never is refused, ask needs a fitting approval, which is spent before the effect and named in the receipt With `--kind`, at most n effects of a kind per run (`--quota n`, or the job's `safeOutputs` in `jobs/<job>/pipeline.json`; an unlisted kind is 0), exit 7 over it |
| `tools/approve.mjs` | Approvals that fit one act, key and command (a fingerprint), the policy's `revision` and a time limit (default 15 min); a bumped revision, an expiry or a second use makes it stale. `workers/phone/decide.sh --grant` records one when the owner taps yes |
| `tools/mutate.mjs` | Mutation tests for the guards (`outward-guard`, its tool table, `policy`, the shipped policy table, `bound-fetch`, `approve`, `outbox`): each mutant weakens one thing in a throwaway copy and runs the evals that exercise that file; a mutant no eval kills fails the run, unless `evals/mutate-allow.json` names it with the reason it is harmless |
| `tools/records-check.mjs` | Validates decision records: title, Status (`proposed`, `accepted`, `superseded by N` to a record that exists), Date, Context, Decision, Consequences |
| `tools/task-file.mjs` | One TASK.md parser for flow-check ready, the queue and the review card, so the field the gate checked is the field the queue acts on |
| `tools/flow-check.mjs` | The task-flow gates: ready checks a short TASK.md (title, Goal, Edits inside the repo, every Open answered, no vague words, a `Fix:` per problem); story has who/what/why/out of scope; AC ids unique, a failure-path AC for a used interface, decisions with reason and alternative, risks covered; every AC has a plan step, each step has Edits and its own Test, one wave never shares a file, dependencies in earlier waves; `implement --step N` waits for dependencies and sets the edit boundary; verify needs every step finished, a result and a cited file per AC, a red/green log that says so, and a review not by the builder. Exit 0 PASS, 1 FAIL, 3 INCOMPLETE |
| `tools/review-card.mjs` | One review page per task (`REVIEW-CARD.md`): title, Goal, each AC with its result and cited file, `git diff --stat`, commits and risk flags (lockfile, new dependency or a version range, workflow, migration, outside Edits; a guard, tool or eval change outside Edits, a changed `./verify`, a deleted or renamed-away test or an added `.only(`/`.skip(`/`fit(` blocks). Edits come from `--task` (the snapshot frozen at ready). Exit 0 only when flow-check verify passes, the verify receipt matches the tree (`--verify-args` names the command), nothing is uncommitted, the branch has a commit and nothing blocks; else 1 and the card starts `NOT FOR REVIEW` with every reason |
| `tools/queue.mjs` | The queue-and-review loop: tasks go draft → ready (flow-check gate) → started (a free slot, no overlapping Edits, its own worktree and branch) → review (done runs the frozen Verify and the review card itself) or rework → accepted, sent back or blocked only by a person at a terminal; every transition logged |
| `tools/evidence-check.mjs` | Fails a task note or report whose `Shown by:` / `Seen:` cites a file that is missing or empty, or cites none |
| `tools/verify-run.mjs` | Verify receipt bound to the exact tree: runs a task's verify commands (`--`, `<task-dir>/VERIFY` lines, or `./verify`) with output only in log files, kills each command's process group, hashes the working tree (seeded from HEAD; untracked in, untracked ignored out) in a temporary index before and after, writes `log/verify-receipt.json` with its source and the VERIFY or `./verify` sha256; `check` (or `receiptProblem()`) refuses a failed command, a changed log, a command that edited the tree, a process left running, a changed verify source, a `--` command when the task has its own, a dirty submodule, or a tree that moved since (`--expect-args -- <cmd>` for a trusted caller) |
| `tools/redgreen.mjs` | Proves an agent-written test catches the bug: red on base on an assertion (not a syntax error), green with the fix |
| `tools/runs.mjs` | Run records in `runs/`: the handoff another session resumes from (Goal = first prompt with key shapes hidden, Progress, Log, Verification, Open ends). `check` validates them; `used` counts the `Used:` lines per `KEEP.md` finding, `--stale <days>` lists the unused ones for the weekly review |
| `tools/context-audit.mjs` | What a session loads before the first word (memory files, skill and agent descriptions, MCP tool definitions), by source and size, largest first |
| `tools/session-text.py` | Claude Code and Codex session logs (subagents included) → plain text, for recall and audits |
| `workers/ci-worker/` | Run one headless worker in GitHub Actions with only its MCP link, bring the artifact home, delete secrets, runs and artifacts after |
| `workers/phone/` | Delegate a task to an always-on box as its own session and decide from your phone: `delegate.sh` (a session you can jump into), `decide.sh` (buttons, logged), `job.sh` (one live row for a long run), `gather.mjs` (a sourced context brief and `rules.md` in front of each task). See [workers/phone/README.md](workers/phone/README.md) |
| `schedules/harness-review.sh` | Ambient self-improvement: weekly cron runs the evals, a read-only agent reads recent failures and proposes rules to add, merge or remove — each with an eval case; it edits nothing |
| `schedules/stream-view.mjs` | A headless `claude -p` stream-json run as short masked lines for a tmux pane, raw stream kept in a file; `schedules/ambient.cron.example` starts ambient jobs |
| `factory/` | A small software factory around one focused conversation: `/split` (fork Main into a pane), `/lab` (black-box checks in an isolated tmux lab, quotes verified against the screen), `/agent` (a supporting agent such as the Critic or Memories beside Main, fed by a hook, sending nothing by itself; `keep` saves a memory to KEEP.md), `climb` (same expectations per model, keep the cheapest passing), Domain Agents and events, sealed cases behind an OS wall run on every change, `two-keys` (a version goes live only with a clean result and a person's approval for that exact fingerprint, old version saved), and `lab suggest` (the next agent from repeated friction, pointers checked; builds nothing). See [factory/README.md](factory/README.md) |
| `templates/` | `CLAUDE.md` (project instructions where every boundary carries its reason), `policy.json`, `runner.json` (claims, tries and automerge tiers for a ticket runner), `secret-hosts.json`, `decision-record.md`, `RUN.md` (a run record), `codex-hooks.json` (the guards wired for Codex), `ROLE.md` (an agent role with startup reads of fresh facts), `SYSTEM-DIFF.md` (what changed, before/after evidence, merge danger, what was not checked) |
| `evals/harness.jsonl` | One case per rule or tool behaviour (`node tools/eval.mjs` prints the count) covering the guard (and a promise table, `evals/fixtures/guard/table.mjs`, one row per command each rule names), approvals, red/green, the runner, the policy table, bound secrets, the outbox, records and evidence checks, log parsing, the written rules, and a secret scan |

## Design principles

1. **Enforce in the cheapest reliable layer.** Hook > script > skill gate > prompt. A prompt is the last resort.
2. **Every rule has a reason and a test.** A rule without a "because" gets misapplied; a rule without an eval silently rots.
3. **Outcome over output.** A gate checks the end state in the world, read back live — not that files were written.
4. **Least privilege per worker.** One MCP link, one folder, one brief; keys never travel through chat or logs.
5. **Remote means another network.** A second box on the same LAN is not "elsewhere"; workers that must be independent run in CI or a cloud harness.
6. **The harness improves itself, a human decides.** Agents propose rules from failures; evals prove no regression; a person accepts.
7. **Prune as you add.** Each new rule removes or merges a redundant one, so instructions stay short enough to be read.

## Roadmap

- More supporting agents grown in the lab (test-gap watcher, notes, migration checker).
- Adapters for more agent CLIs (OpenCode, Cursor, Gemini CLI): same core hooks, their hook format, as `hooks/adapt.mjs` does for Codex.
- Ready-made policy packs: "solo dev", "team repo", "agent with payments".
- A runner template for agents that work tickets alone (event in → `claim.mjs` → policy check → act → ship log); the claims and tiers exist, the loop around them does not yet.
- A small dashboard over `log/autonomy.jsonl`: what ran alone, what asked, what was refused.
- Turning the remaining text evals into behaviour evals.

Ideas and failures from your own agents are the best input: [open an issue](../../issues) with what happened.

## Sponsor

agent-harness is free and MIT licensed. If it saved you from a leaked key, a bad push or a night of debugging,
please consider [sponsoring the work](https://github.com/sponsors/ssztyper). Sponsorship pays for:

- new adapters and policy packs,
- keeping the guard patterns current as agents gain new tools,
- fast fixes for security reports.

Companies that run agents in production: a monthly sponsorship gets your logo here and a say in the roadmap.

## Contributing and security

Start from a real failure and add one eval with your fix: see [CONTRIBUTING.md](CONTRIBUTING.md).
Security problems: report privately, see [SECURITY.md](SECURITY.md).

## Status

Used daily on real work. Built and maintained with Claude Code. MIT licensed.
