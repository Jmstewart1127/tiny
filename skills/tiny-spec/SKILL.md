---
name: tiny-spec
description: Turn a plan into a spec and small ordered tasks a smaller model can implement one at a time. Writes an OpenSpec change or .tiny/ files, by the project's setting.
disable-model-invocation: true
---

# Spec

Turn the plan into work for a smaller model. That model sees one task file and the spec, and nothing else. Do not write code.

If no plan is given below, run `tiny spec` first. If it prints instructions for an OpenSpec artifact, follow those and nothing else in this file. After each artifact run `tiny spec --check`, which checks it and prints the next one. Stop when it says the change is written.

Otherwise:

1. Read the plan, in `.tiny/plan.md` if it is not below. Open the files it names.
2. Write `.tiny/spec.md` with exactly these headings:

```markdown
## Behavior
- Numbered, testable statements: given X, when Y, then Z

## Interfaces
Exact signatures, routes, schemas or flags that other code depends on

## Edge cases
- Input or state, and the required result
```

3. Split the work into 1 to 8 tasks. Write each to `.tiny/tasks/01-short-name.md`, `02-...`, in the order they must be done:

```markdown
# Task: Parse the --format flag

Files:
- src/cli.ts
- test/cli.test.ts

Test: `npm test -- cli`

## Do
Concrete steps. Name functions and line areas. Include the signatures needed.

## Done when
- Observable results, including the tests to add
```

Rules:
- `Test:` is one shell command, run from the project root. It must exit 0 only when the task is done, so it fails today: Tiny runs it before the work starts. When the test file exists already, name the test to add, and look for it first: `grep -q "quotes commas" test/csv.test.ts && npm test -- csv`.
- Every task adds or updates a test that covers its behavior.
- The full test suite must still pass after each task. Order tasks so that holds.
- A task should touch at most about 5 files. Split it if it is larger.
- Every Behavior line is covered by some task.
