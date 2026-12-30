---
name: tiny-spec
description: Turn a plan into a spec and small ordered task files a smaller model can implement one at a time. Writes .tiny/spec.md and .tiny/tasks/.
disable-model-invocation: true
---

# Spec

Turn the plan into work for a smaller model. That model sees one task file and the spec, and nothing else. Do not write code.

1. Read the plan. Open the files it names.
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
- `Test:` is one shell command, run from the project root. It must exit 0 only when the task is done.
- Every task adds or updates a test that covers its behavior.
- The full test suite must still pass after each task. Order tasks so that holds.
- A task should touch at most about 5 files. Split it if it is larger.
- Every Behavior line is covered by some task.
