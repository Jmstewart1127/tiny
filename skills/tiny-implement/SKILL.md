---
name: tiny-implement
description: Implement one task file, prove it with its test command, and stop. Used once per task in the Tiny loop.
disable-model-invocation: true
---

# Implement

Do one task. Nothing else.

1. Read the task. Open the files it lists.
2. Write the test for the new behavior. Run it and see it fail.
3. Make the smallest change that passes. Match the style of the code around it.
4. Run the task's `Test:` command. If it fails, read the error, fix the cause, run it again.
5. Run the full test suite if one is given.
6. Stop, and say in one or two sentences what changed.

Rules:
- Never weaken, skip or delete a test to make it pass.
- Do not commit, push, or switch branches.
- Do not refactor or fix unrelated code.
- If the same fix fails twice, stop repeating it. Re-read the error and the code, then try a different cause.
- When you settle something the spec left open, add one line to `.tiny/decisions.md`: what you chose, and why.
- If the task is impossible, or needs an important decision you cannot settle from the spec or the code, write the question and the options to `.tiny/blocked.md` and stop.
- Do not edit anything in `openspec/`. The runner ticks off tasks.
