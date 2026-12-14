# State check, whole-harness diagram, changelog, run records

- Started: 2026-12-14 07:50
- Human: repo owner
- Agent: Claude Code (Opus 5.5)
- Branch: `main`
- Status: in progress

## Goal

> dobrze sprawdz czy masz komplet z obecnych prac i czy mamy cos do zrobienia

## Progress

- [x] 1. State check: every local branch is in `main` by patch (`git cherry`); `tools/prepush.sh` green on d57fb74 (278/278 sh and dash, doc-check, install).
- [x] 2. README diagram of the whole harness and six missing Components rows (`README.md`); doc-check passes. [a57f5d5, merge 0686269]
- [x] 3. Deleted 11 merged local branches; their tips were saved in the session scratchpad before the delete.
- [x] 4. doc-check coverage (README Components names every hook, tool, schedule, skill, worker) with eval `doc-check-components-name-every-part`, red on the old doc-check, 279/279 green. Protected paths, so it is a patch for a maintainer, not a commit (see Open ends).
- [x] 5. `CHANGELOG.md` written back from the git history.
- [x] 6. `runs/` and `KEEP.md` created, so `hooks/runs-stop.mjs` is on in this repo.
- [ ] 7. Push `main` after `tools/prepush.sh` passes on it.

## Log

- 07:00 Human: the first prompt is the Goal above; quote each later prompt here word for word, secrets hidden.
- 07:10 Human: "przejrzyj tez nasz diagram w readme - on powinien zawierac zrzut calego harnessa"
- 07:30 Human: "commituj diagram i mergnij do main a potem realizuj reszte a na koniec sprawdz czy zapisujemy gdzies memory naszych sesji i context"
- 07:40 Human: "sprawdz tez czy change loga prieadzimy ze zmianami"
- 07:50 Human: "pushuj main, zrób changelog i runs/ z KEEP.md"

## Decisions

- The protect-guard refusal of inline Python that mentioned `hooks/adapt.mjs` is by design (inline interpreter code that writes files: every path in it counts as a target, fail closed), so no guard change.
- doc-check coverage only applies to a README with a `## Components` section, so an installed project's own README is never checked.
- The changelog groups by date, not by version: git has no tags and only 0.1.0 was ever named.

## What changed

- `README.md`: diagram, Components rows (task-file, eval-scope, doc-check, prepush, context-audit, stream-view).
- `CHANGELOG.md`, `KEEP.md`, `runs/` (this file): new.

## Verification

- `tools/prepush.sh` on d57fb74: all green. On the new `main`: see step 7.
- `node tools/doc-check.mjs`: all pass after each README change.

## Open ends

- Apply the doc-check coverage patch as maintainer (`HARNESS_MAINTAINER=1`, then `git am`); it is in the session scratchpad.
- A check that a change to `hooks/`, `tools/`, `skills/` or `factory/` comes with a `CHANGELOG.md` line belongs in
  `tools/prepush.sh` (protected): maintainer work.
- `origin/stage1` is merged; deleting it is an outward action, not yet asked.
- Roadmap (README): ticket runner loop, autonomy dashboard, adapters for more CLIs, policy packs, text evals → behaviour evals.
- Earlier sessions left no record: no transcripts on this machine, an empty memory folder, no `runs/` until now.

## Memories

<!-- One line per memory this work used: - Used: "<words that occur in exactly one KEEP.md line>" — what it changed.
     Reading a memory is not a use; a use changed what you did. tools/runs.mjs used counts them. -->
