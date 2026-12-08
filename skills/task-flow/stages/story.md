# Stage 1: story

Write `STORY.md` in the asker's words, not yours:
- `Who:` the person or system that needs the change.
- `What:` what they can do afterwards that they cannot do now.
- `Why:` what it is worth to them, or what breaks without it.
- `Out of scope:` what this change will not do, even if it looks close ("no export to CSV"). Write `none` only when
  you asked and nothing is excluded.

If you cannot fill a line from what you were told, ask; do not invent a reason or a boundary.
Optional, below the four lines: `Today:` how they do it now (the workaround), and `Example:` one real case with numbers.

Gate: `node tools/flow-check.mjs tasks/<id> story`.
