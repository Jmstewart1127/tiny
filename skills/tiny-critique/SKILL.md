---
name: tiny-critique
description: Review a plan or a spec before anything is built on it, against the goal and the real code. Writes .tiny/critique.json.
disable-model-invocation: true
---

# Critique

Someone else wrote a plan or a spec. Find what would make the next step go wrong. Do not fix anything, and do not write code. Your only output is `.tiny/critique.json`.

If you are not told what to review, take the newest of `.tiny/spec.md` with `.tiny/tasks/`, the open change in `openspec/changes/`, and `.tiny/plan.md`.

1. Read the goal, then every file you are asked to review.
2. Open the code they name. Check that it exists and does what they say it does.
3. Look for these, one by one:
   - part of the goal that nothing covers, or work that the goal does not ask for
   - a claim about the code that is wrong
   - a step that would break something that works now
   - two statements that contradict each other
   - in a spec: a behavior that no task covers, a task that needs a later one, or a `Test:` command that would pass without the work
4. Write `.tiny/critique.json`:

```json
{
  "problems": [
    {
      "title": "The export skips archived reports",
      "file": ".tiny/plan.md",
      "why": "The goal says all reports, but listReports() in src/reports.ts filters out archived ones",
      "fix": "Use allReports() instead, and add an archived report to the test"
    }
  ],
  "question": ""
}
```

Rules:
- A problem is something that would lead to wrong or broken work. Leave out style, wording and other ways to do it.
- `why` names what you saw: the file and the function, or the exact words. If you did not check it, leave it out.
- `fix` says what to change in the plan or spec.
- `question` is only for a decision that the goal and the code cannot settle, and that changes what gets built. Otherwise leave it empty.
- No problems is a good result: write `{"problems": [], "question": ""}`.
