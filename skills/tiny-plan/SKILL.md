---
name: tiny-plan
description: Turn a goal into a short architecture plan grounded in the real code. Writes .tiny/plan.md. First step of the Tiny loop.
disable-model-invocation: true
---

# Plan

Decide how to build the goal. Do not write code. Your only output is `.tiny/plan.md`.

1. Find the code this goal touches. Search first, then read only the parts you need.
2. Find how the project already solves something similar. Prefer extending that.
3. Pick one approach. Prefer the smallest change that fully meets the goal.
4. Write `.tiny/plan.md` with exactly these headings:

```markdown
## Goal
One or two sentences: what will be true when this is done.

## Current code
- `path/to/file.ts`: what it does today that matters here

## Approach
The design. Name the functions, types and data that change, and where they live.

## Rejected
- Another option, and why it lost

## Risks
- What could break, and how we would notice

## Out of scope
- What this change will not do
```

Rules:
- Only name files you have opened. Mark new files with "(new)".
- If the goal is ambiguous, choose the simplest reading and state it under Goal.
- Keep it under 600 words.
