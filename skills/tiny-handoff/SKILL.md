---
name: tiny-handoff
description: Hand this work to a fresh session with an empty context window, instead of compacting. Text after the command is the goal of the next session.
disable-model-invocation: true
---

# Handoff

Stop working on the task. Write a focused prompt that starts a new session, from this conversation and the user's goal for that session. The prompt:

1. Summarizes the relevant context: decisions made, approaches taken, what failed and why, key findings
2. Lists the relevant files that were discussed or modified
3. Clearly states the next task, based on the user's goal. Without a goal, that is to continue this work where it left off
4. Is self-contained. The new session cannot see this conversation

Be concise, but include all necessary context. Use exact paths, names, commands and error text. Point to code that is already in files instead of pasting it. Say what is unverified. Add no preamble such as "Here is the prompt".

Use this format:

```markdown
## Context
We've been working on X. Key decisions:
- Decision 1
- Decision 2

Files involved:
- path/to/file1.ts
- path/to/file2.ts

## Task
Clear description of what to do next, based on the user's goal
```

## Where it goes

Write the prompt to `.tiny/handoff.md`, then stop. Tell the user to start a new session with: `Read .tiny/handoff.md and do its task.`
