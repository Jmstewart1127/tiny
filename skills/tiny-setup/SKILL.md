---
name: tiny-setup
description: Choose Tiny's settings - models, fallbacks, oracle, context target, spec framework and shipping. Use for "set up tiny", "configure tiny", or when tiny says no model is set.
disable-model-invocation: true
---

# Set up Tiny

In pi, tell the user to run `/tiny setup`, which opens a wizard, and stop. Anywhere else, follow these steps.

The `tiny setup` command saves the settings. Never edit the config file yourself. If you have a tool that shows the user a question with options, use it for every question.

## 1. Detect

Run `tiny setup` for the current settings and `tiny models` for the models. If `tiny` is not found, tell the user to run `npm link` in Tiny's folder, and stop.

Only use model names that a `tiny models` command printed. For a hosted model, search with `tiny models <text>`.

## 2. Propose

Fill in every line. Keep each value that is already set. For the rest:

| Setting | Proposal |
|---|---|
| Planner | the largest model that is up, `high` effort |
| Workhorse | a faster model that is up, or the same one, `low` effort |
| Oracle | none |
| Window of each model | what `tiny models` reports, or `32768` with the note "please check" |
| Context target | 85% of each window (`--target 70%` changes it), then `handoff` |
| Specs | `openspec` if the project has an `openspec/` folder, or `tiny` |
| Shipping | `branch` |
| Git CLI | `auto` |
| Applies to | all projects |

Show the table once and ask: save it, or change which lines?

## 3. Change

Ask only about the lines the user names, then show the table again. Repeat until they say to save. What they may need to know:

- **Window:** the size the server was started with, such as `-c` in llama.cpp. Not the model's maximum.
- **Effort:** `off`, `minimal`, `low`, `medium`, `high`, `xhigh` or `max`. More is slower and uses more context.
- **Fallbacks:** each role can have more models, used in order when one does not answer.
- **Oracle:** a stronger model that takes over when a step keeps failing. A hosted one sees their code.
- **Shipping:** `branch` stays local. `draft-pr` pushes and opens a draft pull request without asking.
- **Git CLI:** `auto` uses `gh` or `glab` by the origin remote. For another tool, pass the user's exact command as `--pr-command`, in single quotes.

## 4. Save

```sh
tiny setup --planner mac/big-model@65536@high --planner mac/small-model@32768@high \
  --workhorse mac/small-model@32768@low --oracle none \
  --target default --when-full handoff --spec tiny --ship branch --git-cli auto
```

Repeat a role for its fallbacks, in order. Add `--project` for this project only.

## 5. Check

Run `tiny doctor`. It can take a few minutes while models load. For each `FAIL`, say what is wrong and how to fix it. Then suggest a small first run: `tiny run --pause-after plan "a small change"`.
