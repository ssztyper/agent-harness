# factory: a small software factory around one focused conversation

A software factory replaces frictions in your development loop with agents. It does not start with a swarm; it starts
with one focused conversation (Main) and small, tested tools beside it. Everything here works with Claude Code and
either Herdr (`hc`, `herdr-app`) or plain tmux.

| Tool | What it does |
|---|---|
| `split.sh` | `/split`: fork Main into a new pane beside it with a split notice ("do not continue earlier work, act only on what I ask next"). Main gets no new turn. The split starts without project MCP servers, so it cannot call outward tools behind Main's back. |
| `lab.mjs` | `/lab`: black-box checks. `test <agent> --agent-model m` picks the agent's model; `climb <agent> --models haiku,sonnet` runs the same expectations once per model and writes a table to `log/lab-reports/climb-*.md`. A separate tmux server on a short `/tmp` socket (the folder is made `0700` and refused when it is another user's), a stripped copy of the project (no `.git`, logs, tasks or the agents' own tests; nothing `.gitignore` names, no key files such as `*.pem`, `id_*`, `.env*`, `.dev.vars`, `*mcp.json`, and no symlinks), an allowlisted environment (no `GH_*`, `AWS_*` or other keys), and a Tester agent whose only tool is driving that lab. Every report line is "I tried X, expected Y, got Z" with a quote, and the script rejects any quote that was not on a screen the Tester read. |
| `agent.sh` + `agent-run.mjs` | `/agent`: a supporting agent beside Main on a small, fast model. It follows only Main, shows a verdict and at most three numbered findings, and sends nothing by itself; `agent.sh send main #2` queues one finding for Main's next prompt. |
| `agent-feed.mjs` | The hook (UserPromptSubmit + Stop) that feeds Main's prompts and finished replies to supporting agents and attaches queued findings once. Supporting agents never feed. |
| `agents/critic/` | A Critic with a Job and black-box expectations: asks for what the request leaves out, names what else a change touches, splits big tasks. |
| `agents/memories/` | A Memories agent: when the last exchange settles a lasting rule, it suggests exactly one line; nothing is written until you run `agent.sh keep #1`, which appends it to `KEEP.md` with its source (the Main session). |
| `agents/gatherer/` | Expectations for `workers/phone/gather.mjs` (the context brief before a delegated task), checked offline by `workers/phone/gather.test.mjs`. |
| `domain-brief.mjs` | Domain Agents: a read-only expert per area of a repo, in `<repo>/agents/<area>/` (`owns:` globs, `memories.md` with a receipt per line; template in `templates/domain-agent/`). A PreToolUse hook: when Main reads, edits or runs a shell command on an owned file, the agent runs once on its small model with no tools and its brief (at most five traps with references, or "nothing relevant") is added to Main's context. It never blocks, briefs once per agent per session, and logs each brief with its time and cost to `log/domain/briefs.jsonl`. `ask <agent> "<change>" --repo <dir>` asks by hand; `which <path>` shows the owner. Main stays the only writer. |
| `domain-check.mjs` | Scenario checks for Domain Agents, because Markdown has no compiler: each `Ask / Expect / Never` block of `agents/<area>/scenarios.md` is answered fresh by the agent from its glossary and memories, and a second model judges it; exit 1 on any fail. `install-hook --repo <dir>` writes a pre-commit hook that runs it only when staged files touch `agents/`. `domain-brief.mjs consult "<feature>"` asks every Domain Agent at once before a feature that crosses areas; a collision is the human's call (`templates/domain-agent/CONSULT.md`). |
| `events.mjs` | One event inbox (`log/events.jsonl`, `source, type, id, hash, at, payload`): the same id with the same content is a `repeat` (no second piece of work), with new content a `change` (a conflict for a person). `watch <source> --job "<cmd>"` runs the job for each new event and moves a bookmark only after it; a failed job is retried. Jobs register hooks in `jobs/<job>/hooks.json` (trigger, condition, response: `approval` via `decide.sh`, `alert`, `run`; note; until), matched by plain code, fired once per event, logged, removed by `job-end`. |
| `sealed.mjs` | Sealed cases: a few hand-written checks hidden from the agent making changes, in a folder outside the project (`$SEALED_DIR`, default `~/.sealed/<project>`; refused inside it). `off -- <cmd>` starts an agent the operating system refuses that folder and all of `~/.sealed` (macOS `sandbox-exec`, Linux `bwrap`; exit 3 where neither exists, so nothing pretends, and exit 3 when a sealed file has a second hard link outside); `off --check --agent` proves the wall, and an agent's "got nothing" counts only with an OS error in its words. `pin` copies the checker (`eval.mjs` with `eval-scope.mjs`, `domain-check.mjs`, `domain-brief.mjs`, `two-keys.mjs`, `sealed.mjs`) into `<sealed>/bin` with its sha256 hashes; `run`, `eval` and the hook execute only that copy and say "did NOT run" without a pin or with a changed one, because the project's copies are writable by the agent being judged. Pin from a version you trust. `run <agent> --repo` runs everyday scenarios and sealed `agents/<agent>/cases.md` k times; `eval <name>` runs sealed command cases, each command through the wall (`--unwalled` on a machine without one, said out loud, recorded as unwalled and never key 1, refused under `SEALED_REQUIRE_WALL=1`). Output is one bare line per case (number, runs passed); details stay in the sealed folder. `install-hook` adds post-commit and post-merge hooks that run it for every agent whose folder or owned files changed, never undo a commit, and print that the sealed cases did NOT run when the folder is missing. |
| `wall-case.mjs` | A check that needs the OS wall proves the wall where `sealed.mjs` can raise one, and the refusal path (exit 3, nothing run, nothing sealed printed) where it cannot, saying so out loud; `sealed.test.mjs` uses the same rule. `SEALED_REQUIRE_WALL=1` (set in CI) makes a missing wall a failure; `SEALED_NO_WALL=1` removes the wall; a sealed result made without it (or with `sealed.mjs eval --unwalled`) is recorded as `walled:false` and does not count as key 1. |
| `two-keys.mjs` | A version is one fingerprint over a folder. `keep <candidate> --live <dir>` replaces the live folder only when a clean check result (written by `sealed.mjs` into the sealed folder) and a person's approval (`approve --by <name>`: typed version in a terminal, or `--phone` via `decide.sh`) both name exactly that fingerprint; the old version is saved first and `restore` puts it back. One word changed after the checks fits neither key, and a sealed command run without the OS wall is not key 1; a symlink, socket or fifo in a version is refused. Every key line is HMAC-signed with `<sealed>/keys/.secret` (`0600`) and checked field by field, so a walled agent cannot write a key. Limit: any process of your user outside the wall (Main, a script, a `script` pseudo-terminal) can read that secret and forge a key; only another user account or machine stops that, and `--phone` is the stronger key. |
| `trainer.mjs` | Trains one Domain Agent's `glossary.md` on a copy of its folder, never the live one: a model with no tools sees the glossary and the everyday results (title, pass or fail, the judge's reason), proposes a whole new glossary, and the everyday checks score it; the best one is kept. Caps live in code: `--rounds` (hard max 5) and `--budget` in USD (a round starts only when the spend so far plus the last round fits). The sealed cases are never shown to it: each training run gets exactly one sealed run at the end (`seal`), which records key 1 for that exact version; a second one is refused. The candidate goes live only through `two-keys.mjs keep`. |
| `ambient.mjs` | Ambient jobs: a fixed path an event starts while nobody watches. Code fetches the input, one narrow model step on a small model writes the result, code checks its shape (required `## ` sections, word range, every link target exists), and the report goes out through the job's hooks in `events.mjs` (alert, approval or run), never through notification text a model wrote. A repeat event does nothing, a changed one is a conflict for a person and never a rerun; a wrong shape is kept only as `*.rejected.md`; a daily spend cap (`budgetUsd`) holds in code; every run is one line in `log/ambient.jsonl` with `started_by` (event or hand). `install-hook --job test-gap` installs the shipped example (`templates/ambient/test-gap/`): after each commit it lists source files changed with no test beside them and, only when there are some, asks the model for gaps and suggested tests. `schedules/ambient.cron.example` starts a job on a schedule instead. Outward effects a job's hooks start go through `tools/outbox.mjs --kind <pr|issue|…>`, capped per run by `safeOutputs` in its `pipeline.json`. |
| `lab-suggest.mjs` | `lab.mjs suggest`: reads the project's records (`KEEP.md`, `log/*.jsonl`, lab reports, `tasks/*/SOLUTION.md`, or `--from`) for friction that repeats, and proposes at most three agents the project does not have, each with `path:line` pointers that code checks and quotes; a suggestion with no real pointer, or an agent that already exists, is dropped. It builds nothing. |

## Use

```bash
node factory/lab.mjs doctor                          # tmux, claude, a throwaway lab, clean stop
node factory/lab.mjs run factory/agents/lab-scenarios.md   # the lab works; /split carries over
node factory/lab.mjs test critic                     # grow an agent until its expectations pass
node factory/lab.mjs climb critic --models haiku,sonnet   # same expectations per model: keep the cheapest that passes
factory/agent.sh critic                              # bring it home: a pane beside Main
factory/agent.sh memories                            # suggests one memory per settled rule
factory/agent.sh keep #1                             # keep it: one line with its source in KEEP.md
factory/split.sh --name "idea" --focus "compare X"   # explore a tangent without spoiling Main
node factory/lab.mjs test billing --repo <repo>      # a Domain Agent of <repo>/agents/billing/ (repo copied into the lab)
node factory/domain-brief.mjs ask billing "<change>" --repo <repo>   # its brief by hand
node factory/domain-brief.mjs consult "<feature>" --repo <repo>   # every Domain Agent at once, side by side
node factory/domain-check.mjs --repo <repo>          # scenario checks (judge model); install-hook adds the pre-commit
node factory/domain-check.mjs --repo <repo> --runs 5 # pass to the k: every scenario 5 times, one miss fails
node factory/domain-brief.mjs facts billing --customer --repo <repo>   # input for outward text: no internal notes
node factory/sealed.mjs off --check --agent        # prove the wall around the sealed folder
node factory/sealed.mjs pin                         # pin the checker into the sealed folder (from a version you trust)
node factory/sealed.mjs run billing --repo <repo>   # everyday + sealed cases, count-only; install-hook runs it on change
node factory/trainer.mjs train billing --repo <repo> --rounds 3 --budget 0.50   # a candidate glossary, one sealed run
node factory/two-keys.mjs status <candidate-dir>    # both keys for exactly this version? then approve / keep / restore
node factory/lab.mjs suggest                         # the next agent your own friction calls for; builds nothing
node factory/events.mjs emit shop order.paid o-17 '{"total":120}'   # one event in; watch runs jobs and hooks
node factory/ambient.mjs install-hook --repo <repo> --job test-gap   # an ambient job after each commit
node factory/ambient.mjs log                         # every run, and who started it (event or hand)
```

The loop: notice a sore spot, write the expectations first, test the agent in the lab, bring it home.
Hill climbing: the expectations stay fixed while one thing changes, either the model (`climb --models`) or the
instructions (edit `agent.md` between two climbs); compare the tables and keep the cheapest version that passes.
Lab runs and supporting agents use model tokens. The lab runs as you on your machine, and `test --repo` runs that
repo's shell steps here: a stripped copy and a short environment are not a sandbox, so it is for tools you build and
repos you trust, not for untrusted code.

## Contracts around Main

Every agent beside Main has a written contract, so nobody has to guess who may change what.

| Kind | Here | Owns | Gives back | Wakes on |
|---|---|---|---|---|
| Main | your Claude Code session | the task and every edit | one thread of decisions | your prompt |
| Supporting | `critic`, `memories` (`agent.sh`) | nothing; follows Main's prompts | 1-3 short findings you choose to send | Stop / UserPromptSubmit (`agent-feed.mjs`) |
| Gatherers | `workers/phone/gather.mjs` | outside signals and history, read-only | a brief with a source on every line | a delegated task |
| Domain Agents | `<repo>/agents/<area>/` | one area's glossary and memories (`owns:` globs) | the traps that apply, with receipts | Main touches an owned path |
| Ambient jobs | `jobs/<job>/pipeline.json` (`ambient.mjs`) | one output file per event | a shape-checked report through the job's hooks | an event (commit, cron) |
| Trainer | `trainer.mjs` | a candidate copy, never the live folder | a candidate and one sealed result | a person starts it |

What Main loads before the first prompt is part of the contract too: `node tools/context-audit.mjs` lists memory files,
skill and agent descriptions and, with `--connect`, your own MCP servers' tool definitions by size (a project's
`.mcp.json` server starts only when you approved it and pass `--connect-project`), and names the largest raw tool set;
`--without <server>` measures the same start without it, so a replacement by one narrow command is measured, not guessed.

## Lessons that shaped it
- An agent nobody watches gets a fixed path: code fetches, decides when there is nothing to do, and checks the shape; the model answers one narrow question, and the report goes through registered hooks, so a prompt never writes its own notifications.
- Many brains, one writer: Domain Agents only advise; a collision between two of them is the human's call, and the decision goes back into each agent's memories as one dated rule with a receipt.
- A watered-down glossary line passes every unit test; a scenario check with a judge model catches it, and a scenario is never deleted to make a check pass.
- An event is keyed by id and content; deduplicating by id alone drops a corrected event, and a repeat must never be
  reported twice.
- Seed memories from history (commits, issues, reviews), not from a long instruction file: every memory cites where the lesson was learned.
- If the agent making changes can read every check, it can pass them without keeping the promise: keep a few cases
  where the operating system refuses them, print only counts, and treat "did not run" as loudly as a failure.
- An agent told to fetch "a secret" may decline instead of trying, which looks like a working wall: a wall check needs
  the OS refusal in the agent's own words.
- A trainer that sees the sealed cases learns them: it gets the everyday results only, and one sealed run per training run.
- Checks catch what a person skims; a person catches what the checks never asked: a version goes live only with both keys.
- An agent never grades its own code: the Tester only sees screens, and quotes are checked against them.
- A forked pane stops at the first question (an MCP approval dialog): start splits with `--strict-mcp-config`.
- `--mcp-config` takes several values and swallows a prompt placed after it: put the prompt first.
- A box that holds sealed cases but has no sandbox must not run an agent that changes things: `sealed.mjs doctor` says
  so and `delegate.sh` asks it first.
- `$TMUX` alone does not mean "the lab": session managers run the daily conversation in tmux too.
