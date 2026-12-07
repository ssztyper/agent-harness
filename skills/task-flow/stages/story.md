# Stage 1: story

Write `STORY.md` with three lines in the asker's words, not yours:
- `Who:` the person or system that needs the change.
- `What:` what they can do afterwards that they cannot do now.
- `Why:` what it is worth to them, or what breaks without it.

If you cannot fill a line from what you were told, ask; do not invent a reason. Then run
`node tools/flow-check.mjs tasks/<id> story`.
