---
name: tiny-handoff
description: Write a handoff file so a fresh session can continue this work with an empty context window. Use when context is filling up, instead of compaction.
disable-model-invocation: true
---

# Handoff

Your context is filling up. A fresh session will continue this work. It sees only your handoff and the original task, not this conversation.

Stop working on the task. Write `.tiny/handoff.md` with exactly these headings:

```markdown
## Goal
What we are doing, in one or two sentences

## Done
- What is finished, with file paths

## State
What works now, what is broken, and the last command run with its result

## Next
1. The very next action, specific enough to do without searching

## Learned
- Facts that took effort to find. Approaches that failed, and why
```

Rules:
- Use exact paths, function names, commands and error text.
- Do not paste code that is already in files. Point to it.
- Say what is unverified. Do not guess.
- Keep it under 500 words. Then stop.

In interactive pi, the `/handoff` command from pi-handoff-md does this and starts the new session for you. In opencode, write the file, then start a new session and ask it to read `.tiny/handoff.md`.
