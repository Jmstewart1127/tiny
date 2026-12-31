---
name: tiny
description: Run the full Tiny development loop for local models - plan, spec, implement, review, ship, retro. Use when asked to "use tiny" or to build something end to end.
disable-model-invocation: true
---

# Tiny

In pi, tell the user to type `/tiny <goal>` instead: it goes through the steps in the open session. By default it runs to the end without asking, and with `"ship": "draft-pr"` that includes pushing the branch and opening a draft pull request. To approve the plan, the spec and the push themselves, they can run `tiny setup --approval manual` first. Use what follows elsewhere, or when they want it in the background.

A script runs the loop, not you. It gives every step a fresh context and the right model, and checks each result before moving on.

If `tiny` says no model is set, use the `tiny-setup` skill first.

1. Start it from the project root:
   `tiny run --detach "the goal, in the user's words"`
   To build an existing OpenSpec change: `tiny run --detach --change <name>`. For one pull request per task group, add `--chain`.
2. Tell the user the run id it prints.
3. When asked how it is going: `tiny status`
4. If it stopped, read the reason in `tiny status`. Fix the cause or ask the user, then: `tiny resume <id>`. If it stopped on a question, ask the user, then: `tiny resume <id> --answer "their answer"`
5. When it finishes, show the proposals from `tiny proposals <id>` and ask which to accept. Only after the user answers: `tiny approve <id> 1 3`
6. After the user has merged an OpenSpec change, use the `tiny-archive` skill.

Never approve proposals on your own. Never merge the pull request.

To work through it by hand instead, use one skill at a time, starting a new session between each: `tiny-plan`, `tiny-spec`, `tiny-implement` (once per task), `tiny-review`, `tiny-ship`, `tiny-retro`. They pass work through files in `.tiny/`.
