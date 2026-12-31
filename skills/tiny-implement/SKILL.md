---
name: tiny-implement
description: Implement the next unfinished task of a spec or OpenSpec change, prove it with its test command, and go on with the next one after it is checked.
disable-model-invocation: true
---

# Implement

Do one task, then stop. Its checks run after you stop, and only then do you get the next one. Never start another task yourself.

If no task is given below, run `tiny task` and do the one it prints. If it says to choose, ask the user which.

1. Read the task. Open the files it lists.
2. Write the test for the new behavior. Run it and see it fail.
3. Make the smallest change that passes. Match the style of the code around it.
4. Run the task's `Test:` command. If it fails, read the error, fix the cause, run it again.
5. Run the full test suite if one is given.
6. Write `.tiny/commit.md`, the commit message for this task. The first line says what changed, as an instruction and under 72 characters, such as `Quote commas in CSV cells`. Then an empty line, and one to three sentences on why. In a git repository, match the style of `git log -5 --oneline`.
7. Only if you ran `tiny task`: run the `--done` command it printed. If that fails, fix the cause and run it again. Then run `tiny task` for the next one. If your context is more than about 85% full, tell the user to start a new session and run this skill again instead.
8. Stop, and say in one or two sentences what changed.

Rules:
- Never weaken, skip or delete a test to make it pass. Do not edit the task's `Test:` line: Tiny runs the original.
- If the task needs no change, because the project already does what it asks or it only runs checks, change nothing. Run its `Test:` command, write one sentence that says why to `.tiny/no-change.md`, and stop.
- Do not commit. Tiny does, once the checks pass, if this is a git repository. Do not push or switch branches.
- Do not refactor or fix unrelated code.
- If the same fix fails twice, stop repeating it. Re-read the error and the code, then try a different cause.
- When you settle something the spec left open, add one line to `.tiny/decisions.md`: what you chose, and why.
- If the task is impossible, or needs an important decision you cannot settle from the spec or the code, write the question and the options to `.tiny/blocked.md` and stop.
- Do not edit anything in `openspec/`. Tiny ticks off tasks.
