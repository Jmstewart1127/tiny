---
name: tiny-review
description: Review a change against its spec and report only problems a command can prove. Writes .tiny/review.json.
disable-model-invocation: true
---

# Review

Check the change against the spec. Do not fix anything.

If no spec is given below, read `openspec/changes/<name>/` (`specs/` and `design.md`), or `.tiny/spec.md`. If no diff is given, run `tiny diff`. It shows everything since the first task of this change. If there is no `tiny` command, use `git log` to find where the change began, and `git diff` from there.

1. Go through the spec's Behavior and Edge cases, or its requirements and scenarios, one by one. Find the code and the test for each.
2. Read the diff for bugs: wrong conditions, missing error handling, broken callers, weakened tests.
3. For each suspected problem, write a command that proves it, and run it. Put any script it needs in `.tiny/repro/`.
4. Write `.tiny/review.json`:

```json
{
  "findings": [
    {
      "title": "Empty input crashes the parser",
      "file": "src/parse.ts",
      "severity": "blocker",
      "why": "Spec edge case 2 requires an empty list",
      "check": "node .tiny/repro/empty-input.mjs"
    }
  ]
}
```

Rules:
- `check` runs from the project root. It must exit non-zero while the problem exists, and 0 once it is fixed.
- `.tiny/repro/` starts empty in every review. Scripts from an earlier review are gone, so write a new one if you need it.
- `blocker` means it breaks the spec or existing behavior, and `check` proves it. Your check will be re-run. A blocker it does not prove is downgraded.
- `minor` is for everything else worth saying. `check` may be empty.
- Do not report style or naming.
- No findings is a good result: write `{"findings": []}`.
