---
name: tiny-tdd
description: Fix a bug test-first. Write a test that fails because of the bug, have it checked, then make the smallest fix that passes it. Use for "tdd", "write a failing test", "regression test", or a bug that a small local test can show.
disable-model-invocation: true
---

# TDD

Fix one bug in two stages, and stop after each. Tiny runs the test itself in between: it must fail before the fix, and pass after it.

If no stage is given below, run `tiny tdd "the bug, in the user's words"`. After each stage run `tiny tdd --check`, which checks it and prints what to do next.

## Stage 1: a failing test

Do not change the code that has the bug. Do not fix anything yet.

1. Find the intended behavior, what happens instead, and the smallest way to show it. Open the code involved.
2. Find the tests that already cover that code. Add to them, in the same style.
3. Write the smallest test of the intended behavior. Not of how the code works now.
4. Run it. It must fail because of the bug, and not because of a typo, a missing import or the setup. If it passes, you have not found the bug yet.
5. Write `.tiny/tdd.json`, then stop:

```json
{
  "test": "npm test -- csv",
  "files": ["test/csv.test.ts"],
  "expect": "expected '\"a,b\"' but got 'a,b'"
}
```

- `test`: one command that runs the new test, and as little else as possible.
- `files`: every test or fixture file you added or changed. Name files, not folders. They are locked in stage 2, and so is everything in `.tiny/repro/`.
- `expect`: a piece of the failure output, copied exactly, that shows the bug itself. A word that any failure prints, such as `Error` or `SyntaxError`, is refused.

**If a test is impractical**, because it needs heavy setup, mostly mocks, or slow outside systems, do not force one. Write a small script in `.tiny/repro/` that exits non-zero while the bug exists. Use it as `test`, with `"files": []`, and say why in `"impractical"`. If even that is impossible, write only `"impractical"`.

## Stage 2: the fix

1. Make the smallest change to the code that gives the intended behavior. Keep what its callers rely on.
2. Run the test, then the full suite if one is given.
3. Write `.tiny/commit.md`, the commit message. The first line says what is fixed, under 72 characters, such as `Quote commas in CSV cells`. Then an empty line, and one to three sentences on the cause.
4. Stop. Say what the cause was, and name other places that may have the same bug. Do not fix those.

Rules:
- Never weaken, skip or delete a test. Never change the code only to satisfy the test's exact input.
- If the test itself turns out to be wrong, do not edit it. Say why in `.tiny/blocked.md` and stop.
- If you cannot reproduce the bug, write what you tried and what you need to know to `.tiny/blocked.md` and stop.
- If the same fix fails twice, look for a different cause.
- Do not commit, push or switch branches. Tiny commits the test and the fix together, if this is a git repository.
