# The queue-and-review loop

For a person who writes 10-50 short tasks in the morning, lets agents run them in free slots during the day, and
reviews one card per finished task in the evening. Agents build; code decides each status change; only a person at a
terminal accepts. Everything here is done by `tools/queue.mjs` and the gates it calls; its header is the reference.

## Task statuses

```mermaid
stateDiagram-v2
  [*] --> draft: add (person)
  draft --> ready: ready, flow-check ready PASS, TASK.md frozen (person)
  ready --> started: pick, free slot + no overlap + worktree with guard files (cron or person)
  ready --> blocked: pick, worktree failed or lacks the guard files (queue)
  started --> review: done, own verify run + receipt check + review-card exit 0 (agent, then gate)
  started --> rework: done, verify or review-card refused, or branch moved (gate)
  started --> blocked: runner exited non-zero (queue)
  review --> accepted: accept, KEY typed at a terminal (person)
  review --> ready: rework with a note (person)
  rework --> ready: ready again or rework with a note (person at a terminal)
  blocked --> ready: ready again or rework with a note (person at a terminal)
  accepted --> [*]
  note right of blocked
    block KEY reason moves any status except
    accepted here (person at a terminal); a
    running agent is not stopped by it
  end note
```

| Status | Means | Set by |
|---|---|---|
| `draft` | written, not yet checked | `add` |
| `ready` | passed the ready gate (TASK.md frozen in `log/queue/tasks/<KEY>.md`), waits for a slot | `ready` (gate PASS) or `rework` (a person's note) |
| `started` | an agent works in `.worktrees/<KEY>` on branch `task/<KEY>` | `pick` |
| `review` | done's own verify run held and the review card passed, waits for you | `done` |
| `rework` | the gate sent it back; the reason is in `REVIEW.md` | `done` when verify, the card or the branch check fails |
| `blocked` | a runner or worktree failed, the worktree lacks the guard files, or a person blocked it | `pick`, or `block` |
| `accepted` | a person accepted it; nothing was merged | `accept` |

Agents never write a status: `STATUS` and the log are protected (see below), so only these commands change them.
`ready` takes `draft`, `rework` or `blocked`; `rework` takes `review`, `rework` or `blocked`; `done` takes only
`started`; `accept` takes only `review`. Each change appends `{"at","key","from","to","by","reason"}` to
`log/queue.jsonl` (ready adds the snapshot's `sha256`, pick the `base` commit, done the `head` it checked); `by` is
`--by` when stdin is a terminal, else `QUEUE_BY`, else `USER`.

**People only.** `accept`, `rework`, `block`, and `ready` of a `rework` or `blocked` task need a person: stdin must be
a terminal and you type the KEY at the prompt. An agent's tool call has no terminal, so it is refused.

**The gate runs from the main checkout.** `ready`, `done`, `accept`, `rework` and `block` refuse to run from a copy of
`queue.mjs` inside `.worktrees/` ("run the main checkout's queue.mjs"), and every tool they call is the main
checkout's `tools/<tool>`, never the worktree's copy the agent could edit.

## One day

```mermaid
sequenceDiagram
  actor P as Person
  participant Q as queue.mjs
  participant G as Gates
  participant A as Agent in worktree
  P->>Q: add KEY title --goal --edits (morning, 10-50 tasks)
  P->>Q: ready KEY
  Q->>G: flow-check ready
  G-->>Q: PASS, status ready
  loop cron, every few minutes
    Q->>Q: pick, lock, free slot?, Edits overlap a started task?
    Q->>A: git worktree .worktrees/KEY on task/KEY, then QUEUE_RUNNER or delegate.sh
  end
  A->>G: task-flow stages, flow-check story, spec, plan, implement, verify
  A->>A: commit on task/KEY
  A->>Q: done KEY (main checkout's queue.mjs, absolute path)
  Q->>G: verify-run with the frozen Verify (or the base commit's ./verify), then check --expect-args
  Q->>G: review-card --base (sha from pick) --task (snapshot) (flow-check verify, receipt, commits, risk flags)
  Q->>Q: HEAD unchanged since before verify?
  G-->>Q: all hold means review, else rework with the reason
  P->>Q: review (evening table)
  P->>Q: accept KEY (types KEY) or rework KEY note
```

## Daily routine

Morning, write tasks. Each one is a short `tasks/<KEY>/TASK.md` (a `# title`, `Goal:`, `Edits:` globs, `Priority:`, and
optionally `Verify: <command>` (`add --verify`), the one command `queue done` runs for the receipt; without it, done
runs the base commit's `./verify`, and with neither the task goes to rework).
`ready` freezes the task: it copies `TASK.md` to `log/queue/tasks/<KEY>.md` (protected) and pick, done, the brief and
the card read only that copy, so editing `TASK.md` later changes nothing until a person runs `ready` again.
A KEY looks like `T-12` (capital letters and digits, a dash, a number; at most 24 characters).

```sh
node tools/queue.mjs add T-1 "Empty password message" --goal "Login with an empty password shows 'Enter a password'; no request is sent" --edits "src/login/**,test/login.test.js" --priority high
node tools/queue.mjs ready T-1     # runs flow-check ready; PASS → ready, else it stays and prints a Fix: per problem
```

To add `Open:` / `Answer:` lines or `Assumed:` notes, edit `TASK.md` before `ready`
(`skills/task-flow/stages/ready.md` says what the gate wants).

During the day, start work from cron (one place only, Mac or always-on box):

```cron
*/10 8-18 * * 1-5  cd /path/to/project && QUEUE_SLOTS=3 /usr/local/bin/node tools/queue.mjs pick >> log/queue-pick.log 2>&1
```

`pick` starts ready tasks while fewer than N are `started` (`--slots N`, else `QUEUE_SLOTS`, else 2), highest
`Priority` first, then the oldest. `pick --dry` prints what it would start. Each started task gets the worktree
`.worktrees/<KEY>` on branch `task/<KEY>` (created from the main checkout's current HEAD, the base commit, logged;
reused after a rework with its first base). A worktree without `.claude/settings.json` or `hooks/protect-guard.mjs`
(commit them to the base branch) blocks the task instead of starting an agent there with no guard. Then the runner.
The agent finishes with `node <main checkout>/tools/queue.mjs done <KEY>` from its worktree; the brief gives the
absolute path.

Evening, review:

```sh
node tools/queue.mjs review            # cards in review with their diff stat; rework and blocked tasks with the reason
node tools/queue.mjs status            # every task, its status and priority; status T-1 shows its last 5 transitions
node tools/queue.mjs accept T-1        # you type T-1 at the prompt; prints the merge commands, merges nothing
node tools/queue.mjs rework T-2 "Also cover the locked account case"   # you type T-2; note to REVIEW.md, back to ready
node tools/queue.mjs block T-3 "Waiting for the API change"            # you type T-3
```

After `accept`, merge yourself: `git merge --no-ff task/<KEY>`, then `git worktree remove .worktrees/<KEY>` and
`git branch -d task/<KEY>`. Nothing is ever pushed.

## The task folder rule

`tasks/<KEY>/` in the main checkout is the only task folder. It holds `TASK.md`, `STATUS`, `REVIEW.md`, the agent's
task-flow files (`STORY.md`, `SPEC.md`, `PLAN.md`, `EVIDENCE.md`, `VERIFY`), the verify receipt and logs (`log/`) and
`REVIEW-CARD.md`. The worktree holds only code. The agent's brief gives it the absolute path of that folder, and
flow-check, verify-run and review-card are all pointed at it. So the queue's files never enter the worktree's tree
hash, the card reads the same receipt the agent wrote, and the branch diff is only code. `done` sends the task to
rework when the worktree has its own `tasks/<KEY>` with task-flow files in it, because no gate reads them there.

## What each gate checks

- **ready** (`tools/flow-check.mjs <dir> ready`; TASK.md is read by `tools/task-file.mjs`, the one parser the queue
  and review card use too): a `# title`; one `Goal:`; `Edits:` globs (every Edits line) that are relative, stay inside
  the repo after brace expansion and are not a placeholder or `**` alone; at most one `Priority` (high, normal or
  low) and one `Verify:`; every `Open...:` has an `Answer:` on the next line (`?` or `unknown` is no answer); no vague
  words (etc, various, properly, many, simple, `fast` with no number and unit, TODO...) in the Goal or in `SPEC.md`
  ACs. Lines in HTML comments or fenced code are not fields. Exit 0 PASS, 1 FAIL, 3 INCOMPLETE (something missing);
  only PASS moves the task.
- **verify receipt** (`tools/verify-run.mjs <dir> --repo <worktree> -- <test command>`, or the lines of
  `<dir>/VERIFY`, or `./verify`): runs each command with output only in `<dir>/log/verify-<n>.log`, kills the
  command's process group when it ends, hashes the working tree (seeded from HEAD, so tracked files count even when
  ignored; untracked in, untracked ignored out) before and after, and writes `<dir>/log/verify-receipt.json` with its
  source and the sha256 of the VERIFY file or `./verify` it used. It does not hold when a command failed, a command
  changed the tree, a process escaped and kept running, a log changed afterwards, the VERIFY file or `./verify`
  changed, a `--` command was used although the task has VERIFY lines or `./verify`, a submodule is dirty, or the
  tree moved since. `node tools/verify-run.mjs check <dir> --repo <worktree>` says which; a trusted caller that ran
  the command itself adds `--expect-args -- <command>`. Not seen: a command that edits and reverts within the run,
  and files outside the repo (symlink targets included).
- **done** (`queue done <KEY>`), in this order: reads the worktree's HEAD (it must be `task/<KEY>`); runs
  `<main>/tools/verify-run.mjs <task> --repo <wt> -- /bin/sh -c "<Verify>"` with the frozen `Verify:` (else a temporary
  copy of the base commit's `./verify`, run with the worktree as cwd; else rework "no Verify in TASK.md and no
  ./verify"); then `verify-run.mjs check <task> --repo <wt> --expect-args -- <same command>`, so only done's own run
  counts and a receipt the agent made never does; then `<main>/tools/review-card.mjs <task> --repo <wt> --base <base
  sha from pick> --task <snapshot> --verify-args -- <same command>`; then reads HEAD again: if it changed, rework
  "branch moved while it was checked". The review log line records the head read before verify.
- **review card** (`tools/review-card.mjs`, run by `done`): writes `REVIEW-CARD.md` from files and git, never from
  what the agent says. `node tools/review-card.mjs <task-dir> --repo <worktree> --base <sha> --task <snapshot>
  [--verify-args -- <cmd...>]`: title, Goal and Edits come from the `--task` file (default `<task-dir>/TASK.md`), so
  an agent that edits its live TASK.md cannot widen its Edits; with `--verify-args` the receipt must be of exactly
  that command. It passes only when flow-check verify is PASS, the receipt holds for the current tree, `git status`
  shows nothing uncommitted apart from the task folder and the queue's files (so the receipt's tree is the commits'
  tree), the branch has at least one commit over the base, and no risk flag blocks. Otherwise the card starts
  `NOT FOR REVIEW` with every reason. Paths are read with `-z`, so unicode and tabs in a name are judged as written.
  Risk flags:
  - warn (shown, does not stop): `lockfile`, `manifest`, `new-dep`, `dep-range` (`^ ~ * x latest >= ||`; both sides
    of package.json parsed), `workflow`, `migration`, `outside-edits` (a file outside the task's Edits);
  - block: `guard-change` (`hooks/**`, `tools/**` or `evals/**` not in Edits), `verify-changed` (the repo's
    `./verify` or `VERIFY`, even when in Edits), `test-deleted` (also a test renamed or copied to a non-test path),
    `focus-skip` (`.only(`, `.skip(`, `only: true`, `fit(`, `xit(`, `fdescribe(`, `xdescribe(` added in any source
    file).
- **accept**: stdin must be a terminal and you must type the KEY; the branch must still be at the commit the card
  was written for (if it moved, send it back with `rework`).

## What protect-guard stops

`hooks/protect-guard.mjs` refuses file tools and recognised shell writes (`>`, `tee`, `sed -i`, `cp`, `mv`, `rm`,
`node -e` writes...) on: `tasks/*/STATUS`, `tasks/*/REVIEW.md`, `tasks/*/REVIEW-CARD.md`, `tasks/*/log/verify-*`,
`log/queue.jsonl`, `log/queue/**` (with the frozen task copies `log/queue/tasks/<KEY>.md`), the checkers (`tools/queue.mjs`, `tools/flow-check.mjs`, `tools/verify-run.mjs`,
`tools/review-card.mjs`, `tools/task-file.mjs` and others), `hooks/**`, `evals/**` and settings. Deleting or moving a folder that holds them
is refused too. An agent started in `.worktrees/<KEY>` is held to the same rules for the main checkout (found through
the common git dir: its parent when it is named `.git`, else its `core.worktree`, as for a submodule). Running the
tools is allowed: that is how `done` writes the card and the status. What keeps an agent from accepting its own work
through the tool is `queue.mjs` itself: the people-only verbs refuse without a terminal, and `done` runs verify and the
card itself. `TASK.md` stays writable; after `ready` nothing reads it until the next `ready`. `HARNESS_MAINTAINER=1` in the environment Claude
Code was started with turns the hook off for a person maintaining the harness.

## Environment variables

| Variable | Effect |
|---|---|
| `QUEUE_SLOTS` | how many tasks may be `started` at once when `--slots` is not given (default 2) |
| `QUEUE_RUNNER` | a `/bin/sh` command run once per started task, from the main checkout. Placeholders, each already quoted for the shell (write them bare): `{key}`, `{worktree}`, `{task}` (path of the frozen task, `log/queue/tasks/<KEY>.md`), `{taskdir}` (the task folder). Unset: the main checkout's `workers/phone/delegate.sh --no-gather task-<key>` with a brief |
| `QUEUE_ROOT` | the folder that holds `tasks/` and `log/`; default: the main checkout of the current repo (also from inside a worktree or a submodule's worktree), else the current folder. A linked worktree whose main checkout cannot be found (a bare repo, `--separate-git-dir`) is refused "cannot find the main checkout" |
| `QUEUE_BY` | the name logged as `by` when `--by` is not given or stdin is not a terminal (else `USER`) |
| `QUEUE_LOCK_STALE_MS` | after how long `log/queue/pick.lock` counts as stale (default 60000); pick refreshes it before each worktree it adds |
| `QUEUE_KEY`, `QUEUE_WORKTREE`, `QUEUE_TASK_DIR` | set for the runner: the KEY, the worktree path, the task folder |

`pick` waits for the runner. The default runner returns once the session is launched; your own runner that does the
whole job should put itself in the background, for example
`QUEUE_RUNNER='nohup ./run-agent.sh {key} {worktree} {taskdir} >/dev/null 2>&1 &'`. A runner that exits non-zero
blocks its task.

## Limits and known gaps

- **A determined agent can forge a receipt.** The guard sees file tools and the shell writes it recognises; a write
  hidden in a script file or built at run time is not seen, so an agent could write `log/verify-receipt.json` itself.
  The same holds for `accept`: a process of the same user can drive a pseudo-terminal. Only another user account
  owning `tasks/` and `log/` closes this.
- **The edit boundary holds only when flow-check runs in the worktree.** `implement --step N` writes the active step to
  `log/flow-active` under the current folder (or `FLOW_ROOT`); `hooks/boundary-guard.mjs` in the worktree session
  reads the worktree's copy. Run from the main checkout, the boundary is not enforced; the card's `outside-edits`
  flag still shows the stray files (as a warning, or a block for guarded paths).
- **Base commit.** pick records the main checkout's HEAD when it creates a task's branch, and `done` compares the
  branch with that commit (and runs that commit's `./verify` when the task has no `Verify:`). Keep the main checkout on
  your base branch while tasks run: new worktrees start from its HEAD.
- **block does not stop an agent.** Blocking a `started` task changes its status only; its session keeps running.
  The claim `log/queue/claim-<KEY>` stays, and `ready` or `rework` of that task asks you to type `<KEY> stopped`
  after you stopped the session yourself.
- **Overlap is conservative.** Two globs count as overlapping when the literal part of one (before its first
  wildcard) starts the other, so `src/a.js` and `src/*.ts` wait for each other. A false overlap only waits.
- **After a gate rework the agent cannot just rerun `done`**: `done` takes only `started`. A person runs
  `ready <KEY>` (or `rework <KEY> "<note>"`) and the next `pick` starts a new runner in the same worktree; the
  brief and done's refusal both say so.

## Troubleshooting

- *`ready` keeps the task in draft*: read the `Fix:` lines; INCOMPLETE means something is missing (an `Answer:`, a
  title, an Edits glob).
- *`pick` says "waits T-4: its Edits may overlap"*: a started task's Edits may touch the same files. Wait, or make the
  globs narrower.
- *`pick` says "another pick holds log/queue/pick.lock"*: two picks at once; the lock goes stale after 60 s.
- *Task blocked with "runner exited ..."*: run the `QUEUE_RUNNER` command by hand. With the default runner,
  `delegate.sh` needs `agent-deck` and `claude`, and exits 3 when the box holds sealed cases it cannot wall off.
- *Task blocked with "worktree: ..."*: `git worktree list`; a stale `.worktrees/<KEY>` or a branch checked out
  elsewhere stops `git worktree add`.
- *Rework "task-flow files in the worktree's tasks/KEY"*: move them to the main checkout's `tasks/<KEY>/` and rerun.
- *Rework "verify: ..."*: done's own run of the task's Verify command (or the base `./verify`) failed or did not hold;
  `tasks/<KEY>/log/verify-1.log` has the output.
- *Rework "no Verify in TASK.md and no ./verify"*: add a `Verify:` line to `TASK.md` and run `ready` again.
- *Rework "branch moved while it was checked"*: something committed in the worktree while done ran (the Verify
  command or the agent); stop it and send the task back.
- *Task blocked with "worktree .worktrees/KEY lacks ..."*: commit `.claude/settings.json` and `hooks/protect-guard.mjs`
  to the base branch, then `ready` the task again.
- *`ready`, `done`, `block` refused "run the main checkout's queue.mjs"*: call `node <main checkout>/tools/queue.mjs`,
  not the copy in `.worktrees/<KEY>/tools/`.
- *`accept` refused "stdin is not a terminal"*: run it yourself in a terminal, not through an agent or a script.
- *`accept` refused "task/KEY moved since its card was written"*: the agent committed after its card; send it back
  with `rework` so the card is written again.
- *`rework`, `block` or `ready` refused "stdin is not a terminal"*: these are a person's verbs; run them yourself.
