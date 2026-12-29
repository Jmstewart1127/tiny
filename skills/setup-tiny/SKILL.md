---
name: setup-tiny
description: Walk the user through Tiny's settings - models, fallbacks, oracle, context target, spec framework and shipping. Use for "set up tiny", "configure tiny", or when tiny says no model is set.
disable-model-invocation: true
---

# Set up Tiny

Help the user choose settings, one question at a time. The `tiny setup` command saves them. Never edit the config file yourself.

First run `tiny setup` to see the current settings, and `tiny models` to see the models. If `tiny` is not found, tell the user to run `npm link` in Tiny's folder, and stop.

If models are already set, show them, ask what the user wants to change, and ask only those questions.

Ask each question alone, with your recommendation, and wait for the answer. "Skip" keeps the current value.

1. **Scope.** All projects, or only this one? Recommend all projects. For one project, add `--project` to the command.
2. **Planner.** Which model plans, writes specs and reviews? Recommend the largest one that is up.
3. **Workhorse.** Which model writes the code? Recommend a faster one that is up. It may be the same as the planner.
4. **Fallbacks.** Which model should each role use when the first does not answer? Optional. Offer only models from the list.
5. **Windows.** For each chosen model, what context size does its server run with? Use the size `tiny models` reports. If it reports none, ask. Say that the model's maximum is not the answer: it is the size the server was started with, such as `-c` in llama.cpp. If the user does not know, use 32768.
6. **Effort.** How hard should each model think? `off`, `minimal`, `low`, `medium`, `high`, `xhigh` or `max`. Recommend `high` for the planner and `low` for the workhorse. More effort is slower and uses more context.
7. **Oracle.** Should a stronger model take over when a step keeps failing? Optional. If they want a hosted one, find its name with `tiny models <text>`, and tell them their code will be sent to that provider.
8. **Context target.** At how many tokens should a session be refreshed? Recommend the default, 60% of each window. Then: `handoff` to a fresh session (recommended), or `compact` in place?
9. **Specs.** `tiny` for temporary spec files, or `openspec` to keep specs in the repository? Recommend `openspec` only if the project has an `openspec/` folder.
10. **Shipping.** `draft-pr` pushes a branch and opens a draft pull request without asking. `branch` keeps everything local. Recommend `branch` for a first try.
11. **Git CLI.** Only for `draft-pr`. `auto` uses `gh` for GitHub and `glab` for GitLab, by each project's origin remote. Recommend `auto`. Ask only if the user has a self-hosted server whose address does not contain "github" or "gitlab", or uses another host. Then set `--git-cli gh` or `--git-cli glab` with `--project`. For another tool, such as one for Bitbucket, ask for the exact command that opens a pull request, and pass it as `--pr-command`. It can use `$TINY_TITLE`, `$TINY_BODY_FILE`, `$TINY_BRANCH` and `$TINY_BASE`. Put it in single quotes.

Then show the full command and ask the user to confirm it. Leave out what they skipped. For example:

```sh
tiny setup --planner mac/big-model@65536@high --planner mac/small-model@32768@high \
  --workhorse mac/small-model@32768@low --oracle none \
  --target default --when-full handoff --spec tiny --ship branch
```

- Repeat `--planner`, `--workhorse` or `--oracle` for fallbacks, in order. This replaces the whole list for that role.
- `@65536` is that model's window, and `@high` its effort.
- Copy model names exactly as `tiny models` prints them.

After they confirm, run it. Then run `tiny doctor`, which can take a few minutes while models load. For each `FAIL`, say what is wrong and how to fix it. A fallback that is down is fine if another model in the role answered.

Finish by suggesting a small first run: `tiny run --pause-after plan "a small change"`.
