---
name: tiny-council
description: Several models attempt the same task, a judge picks the best and grafts in the strongest parts of the others. Use for "council this", or when a single attempt could lock in the wrong design.
disable-model-invocation: true
---

# Council

Run this in a terminal from the project root. Tiny gives each candidate its own worktree and a fresh context, one after another, so a single local GPU can handle it:

```sh
tiny council "the task"          # candidates write code
tiny council --doc "the task"    # candidates write a design document
```

It takes a while. Start it with `--detach` from inside an agent session, then check `tiny status`.

The steps it runs:
1. Frame: write 3 to 6 grading criteria before any candidate exists.
2. Candidates: each model in `panels.council` attempts the task from a different angle.
   At least two must finish. If one drops out, another session takes its seat with a different angle. With fewer than two answers, nothing is settled and the council stops.
3. Judge: score every candidate on each criterion and pick a base.
4. Graft: add the best ideas from the losers to the base, then re-run the tests. If they fail, the plain base wins.

When it finishes, report the chosen base, the grafts, and the branch or file it names. Do not merge it.

If it stops without two answers, say so and show the reason. Do not decide the question yourself in its place.
