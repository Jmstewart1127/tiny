# Tiny

A development loop for local models of about 30B to 90B parameters. It runs on [pi](https://pi.dev) and [opencode](https://opencode.ai).

    plan -> spec -> implement -> review -> ship -> retro

Smaller models lose track in long sessions and skip steps in long instructions. So the model does one short skill at a time, and a script checks each result before it moves on.

> **Early version.** The tests run the whole loop through pi and opencode, but with a scripted model. It has not been proven with real local models yet. Start with a small task, and `"ship": "branch"`, which keeps everything local.

## Set up

Needs Node 22+, and pi or opencode. Your project does not need git. With git, Tiny also commits each task and can open a pull request, for which it needs `gh`, `glab`, or another command line tool.

**pi**, with everything included:

```sh
pi install git:github.com/Jmstewart1127/tiny
```

Then run `/tiny setup` in pi. It opens a wizard: it finds your model servers, asks for a planner, a workhorse and how to ship, then shows every setting on one screen to change or save.

**Any terminal, and opencode:**

```sh
git clone https://github.com/Jmstewart1127/tiny && cd tiny
npm link                       # puts `tiny` on your PATH
tiny install-opencode          # adds /tiny and the skills to opencode
```

**Only the skills**, for another agent: `npx skills add Jmstewart1127/tiny`. This leaves out the runner, so `tiny-plan`, `tiny-review` and the other single steps work, but anything that calls the `tiny` command does not.

### Choose models

```sh
tiny setup --planner local/big-model@65536@high --workhorse local/fast-model@65536@low
tiny doctor                    # asks each model for a reply
```

Models are named `provider/model`, as in your pi or opencode config.

In pi, the `/tiny setup` wizard does the same without typing names. In opencode, the `tiny-setup` skill has a model ask you. `tiny models` shows which local servers are up and the window they run with, when they report it. `tiny setup` alone shows the current settings.

Set each window to the context size your **server** was started with, not the model's maximum. Handoffs depend on it.

## Use

In pi:

```
/tiny add CSV export to the reports page
```

Everything happens in your open session, where you can watch it:

1. **Plan**. A reviewer checks it against your goal and the code, and the planner fixes what it finds
2. **Spec**, reviewed the same way. No code is written before this. Tiny also runs the test of each task on the code as it is: one that passes already proves nothing, so the spec goes back once to correct it
3. **Implement**, one task at a time. Tiny runs the checks after each, and commits it if the project uses git. On the main branch it first creates a new one
4. **Review**. Tiny runs the check of each problem that the model reports. The proven ones are fixed and reviewed again, at most twice
5. **Ship**. With `"ship": "draft-pr"` it pushes the branch and opens a draft pull request. With `"branch"` nothing leaves your computer

It goes on until it is done. It stops only when it cannot: the model has a question that only you can answer, a step still fails after its retries, or no model is available. Press Esc to stop it yourself.

The reviewer of the plan and the spec works in a new session, so it does not share the assumptions of the one that wrote it. Every problem it finds goes back to the model that wrote the plan or spec. After two reviews Tiny makes the last fixes and goes on. It uses the role of the `review` [phase](#effort). `/skill:tiny-critique` runs one by itself.

**To approve each stage yourself**, use `tiny setup --approval manual`, or **Approval** in the wizard. Then Tiny asks you after the plan and after the spec: go on, edit it right there, or have an agent review it first. To ask for a change, just start typing it at that prompt. It also asks which branch to use, whether to go on when your tests already fail, and before it pushes. At a handoff you can edit the prompt.

The session switches to the model of each step, and the bottom line shows where it is, such as `Tiny: implement 3/8`. A question from the model opens a dialog. Press Esc to pause, and type to correct the model. `/tiny` goes on, also in a new session or after a restart. `/tiny --change <name>` starts from an OpenSpec change that you already have.

Tiny works in your own files. Changes you had before a task, or made while it was paused, stay out of its commit. Tiny asks about the second kind. If you edit other files **while the model is working**, Tiny cannot tell them from the model's, and they are committed too. The message after each task lists the files.

**Without git** it works the same way, but with no commits, branch or pull request. For the review, Tiny compares with a copy of the project that it keeps in `.tiny/before` when the first task starts. A folder of more than 5,000 files or 50 MB is not copied, and then the review reads the files that the tasks name.

### In the background

```
/tiny --background add CSV export to the reports page
```

This runs the whole loop without questions, in a separate copy, with a fresh context per step. The bottom line shows its progress. pi tells you when it has finished, and asks you if it has a question. From a terminal, or in opencode, where `/tiny` always runs in the background:

```sh
tiny run "add CSV export to the reports page"
tiny run --council --debrief --detach "..."
tiny status
tiny resume <id>
tiny proposals <id>
tiny approve <id> 1 3
```

```sh
tiny run --pause-after plan "..."      # read and edit the plan (or spec) before it goes on
tiny run --chain "..."                 # one draft PR per task group, each based on the one before
tiny resume <id> --answer "..."        # answer a question the run stopped on
```

In a git repository, a run ends in a branch or a draft pull request. Otherwise it puts the finished changes into your folder, unless you changed the same files meanwhile: then it leaves yours alone and says where its version is. `--chain` needs git.

### One step at a time

Each skill also works alone in your open session, for example `/skill:tiny-plan`. In pi this switches the session to that step's model and effort, or its first fallback whose server is up. If none is up, it asks before it uses another model. The session stays on that model until you change it with `/model` or run another step. In opencode, a skill uses the model you have selected.

`/skill:tiny-spec` writes the spec in the format of your [spec framework](#spec-framework) setting. With `openspec` it creates a change from your plan's goal, or from the text you add, and writes the proposal, specs, design and tasks one at a time. Tiny checks each with the openspec CLI and sends errors back to the model twice. If the project has no `openspec/` folder, it offers to create one. To go on with a change, add its name. In opencode, the skill does the same through `tiny spec` and `tiny spec --check`.

`/skill:tiny-implement` works through a spec one task at a time. It takes the next unfinished task from `.tiny/tasks/` or an OpenSpec change (add the change's name if there are several). When the model stops, Tiny runs the task's test and the full suite. A failure goes back to the model twice. After a pass, Tiny ticks the task off, commits it if the project is a git repository, and goes on with the next one, until the change is done. It stays in the same session until the context reaches its [target](#settings), 85% of the window by default. Then it hands off to a new session with an empty context. Press Esc to pause. If [pi-handoff-md](https://github.com/Jmstewart1127/pi-handoff-md) is installed, its `/handoff` opens that new session, so you see the handoff and can edit it first. It works in your own files, on the branch you are on, and never pushes. If the project already does what a task asks, the model has to say why, and Tiny shows you the reason. The model writes each commit message, and Tiny uses the task's title if that message is unusable. A commit holds only the files the task changed. Your own uncommitted changes in other files stay as they are, but if the task edits a file you had already changed, both sets of edits are committed together. `tiny diff` shows everything since the first task. For a single task of your own, describe it: `/skill:tiny-implement add a --json flag`. It is checked with the full suite and committed too. In opencode, start each new session yourself.

`/skill:tiny-tdd <the bug>` fixes a bug test-first, on the workhorse. The model first writes only a test. Tiny runs it, and goes on only if it fails, for the reason the model gave, with no other file changed. Then the model fixes the code. The test is locked by then, and Tiny checks that it passes, runs the full suite and commits both together. If a test is impractical, the model may use a throwaway script instead, or say why the bug cannot be shown at all, and the result says so. Without a bug, the command goes on with the last one. Elsewhere, `tiny tdd` and `tiny tdd --check` do the same.

`/skill:tiny-retro` learns from how the last skills went, and turns each lesson into a small edit to one of them, whether the skill is one of Tiny's or not. It reads this session and the ones that handed off to it, or your last session if this one used no skill. Add a name to look at one skill: `/skill:tiny-retro tiny-plan`. It proposes at most 3 edits, each backed by an exact quote from the sessions, which Tiny checks. You then choose for each:

- apply it to the skill's file. For a skill inside an installed package, where an update would undo the edit, Tiny edits a copy in your own skills folder, and pi uses that one
- apply it in this project only, for Tiny's own skills. The edited copy is saved in `.tiny/skills/`, or in the [published](#make-the-skills-your-own) one if there is one
- skip it

`/skill:tiny-retro history` does the same over many sessions, starting from those that had the most trouble. It needs the **telemetry** setting (`tiny setup --telemetry on`, off by default). That keeps a copy of each pi session that ran a Tiny skill, together with what Tiny saw: the model used, failed checks, retries, full contexts and what you added along the way. Nothing is sent anywhere by keeping it. The copies are in `~/.tiny/telemetry/`, only you can read them, and they hold whole conversations, code included. Delete the folder to clear them. When you run retro, your planner reads them, so a hosted planner's provider sees them too.

In the background loop, retro looks at the skills used in that run instead, and can also propose project notes.

The names carry the prefix because pi and opencode have no `plugin:skill` namespaces.

## Make the skills your own

`tiny publish` copies skills into your project, where you can edit them and commit them for everyone who works on it:

```sh
tiny publish                        # list the skills, and which ones this project has
tiny publish plan review            # copy two of them to .agents/skills/
tiny publish --all --to .claude     # or .pi, .agents, .opencode
```

In pi, `/tiny publish plan review` does the same. pi and opencode both read `.agents/skills/`. Claude Code reads `.claude/skills/`. The skills are only the instructions: whoever uses them needs Tiny installed for the checks and the loop.

Tiny uses the published copy in this project, in the open session and in background runs. In pi, a project you have not trusted gets the packaged skills instead. Retro edits the published copy too, so its lessons can be reviewed and committed like code. A private edit in `.tiny/skills/` comes before it, and publishing that skill moves the edit into the published copy. If you publish to several folders, Tiny uses the first of `.pi`, `.agents`, `.claude` and `.opencode`.

After an update of Tiny, run `tiny publish` to see what is newer, and publish those skills again. Files you have not edited are updated. Yours are kept, with a command to compare them, unless you add `--force`. Commit the small `.published.json` in each skill too, since that is how Tiny tells the two apart.

pi warns at startup that a published skill hides the one in the package. That is expected, and one reason to publish only those you want to change.

## Spec framework

`"spec"` in the config, or `tiny setup --spec openspec` (add `--project` for one repository):

| | `tiny` (default) | `openspec` |
|---|---|---|
| Files | `.tiny/`, never committed | `openspec/changes/<name>/`, committed with the code |
| Format and rules | The `tiny-spec` skill | `openspec instructions`, including your project's `config.yaml` |
| Check | Headings, files and a test per task | `openspec validate --strict`, and a test per task |
| Progress | Run state | Checkboxes in `tasks.md`, ticked by Tiny once the tests pass |
| After merging | Nothing | `tiny archive <change>` |

With `openspec`, the project needs an `openspec/` folder. For a background run in a git repository, it must be committed. Each artifact is written in its own session.

```sh
tiny run --change add-csv-export           # build a change you already wrote, committed or not
tiny run --change add-csv-export --chain
tiny archive add-csv-export                # after the pull request is merged
```

Each open task needs a command that proves it, written as ``Test: `npm test -- csv` `` at its end. For a change without them, the planner adds them and may change nothing else.

`tiny archive` refuses unmerged pull requests and open tasks, merges with the openspec CLI, and lists any scenario that is no longer in the main specs. It leaves the result uncommitted. The `tiny-archive` skill has a model check that list. A new framework is one more object in `src/spec.mjs`.

In a chain, a question that blocks a task goes to a council, and the answer is recorded in the PR. Otherwise the run stops and waits for `--answer`. If you merge a PR while the chain is still running, later PRs may need their base changed by hand.

## What each phase must pass

In a background run. In the open session the checks are the same, but the plan and the spec are also reviewed, by an agent or by you.

| Phase | Role | Check |
|---|---|---|
| plan | planner | Every heading is present |
| spec | planner | The framework's check, above |
| implement | workhorse | The task's test and the full suite pass, then Tiny commits |
| review | planner | Each blocker has a command that fails when re-run. Others are downgraded |
| ship | workhorse | The suite passes, then Tiny pushes `tiny/<id>` and opens a **draft** PR |
| retro | planner | Each proposal cites events in the run log. Nothing changes until you approve |

A failed check goes back to the model with the exact error, up to `retries` times, and then to the oracle if there is one.

## Models

Each role takes one model or a list. Tiny uses the first that answers, and tries one that was down last for the next 10 minutes.

```json
{
  "roles": {
    "oracle": "openrouter/some-large-model",
    "planner": [
      { "model": "desktop/big-model", "window": 65536, "effort": "high" },
      { "model": "laptop/small-model", "window": 32768 }
    ],
    "workhorse": { "model": ["desktop/fast-model", "laptop/small-model"], "window": 65536, "effort": "low" }
  }
}
```

- **oracle** (optional): takes over a step after its own model has used up its attempts, for `oracleAttempts` (2) more. It gets the last error and the files so far. It is not used in council candidates, debrief panels or retro. If it is a hosted model, your code goes to that provider.
- **planner**: plan, spec, review, retro, and judging.
- **workhorse**: implement and ship.

A fallback covers a model that does not answer, or answers with an error, also in the middle of a step. In your pi session, a model that its server does not list goes last. The oracle covers one that answers but cannot do the work. Some local servers answer with whatever model is loaded, whichever one was asked for, and Tiny cannot see that.

### Effort

`effort` is how hard a model thinks: `off`, `minimal`, `low`, `medium`, `high`, `xhigh` or `max`. Without it, the harness's default applies. More effort is slower and fills the context sooner, so a common split is `high` for the planner and `low` or `medium` for the workhorse.

- **pi** moves a level the model does not support to the nearest one it does. The model needs `"reasoning": true` in pi's `models.json`.
- **opencode** passes it as the model's variant, so other names work too if the model defines them. A custom model needs `"reasoning": true` in opencode's config.

To run one phase at another effort, add a role with the same model, and name it in `phases`:

```json
{
  "roles": { "reviewer": { "model": "desktop/big-model", "window": 65536, "effort": "xhigh" } },
  "phases": { "review": "reviewer" }
}
```

From the command line, repeat a model option for fallbacks, with `@` for its window and effort: `tiny setup --planner a/1@65536@high --planner b/2@32768 --oracle c/3`. To change only the effort: `tiny setup --planner-effort medium`.

## Context

```json
{ "context": { "target": 48000, "action": "handoff" } }
```

- `target`: how full a session may get, as a share such as `"70%"` (10% to 90%) or a number of tokens. The default is 85% of the model's window. Lower keeps smaller models sharper, and higher means fewer handoffs. For one model, set `target` in tokens next to its `window`. A shared number of tokens is cut to 85% of a smaller window. `tiny setup --target 70%` sets it
- `action`: at the target, `handoff` writes a handoff and continues in a fresh session. `compact` uses pi's or opencode's own compaction and stays in the session. If compaction fails or frees too little, Tiny hands off.
- `maxRefreshes`: how often this may happen in one attempt (4).

The target is checked after each turn, so one large tool result can go past it. Prompts are sized to the target too. Tiny turns off the harness's automatic compaction in its own sessions, so it cannot act before the target. pi keeps the last 20,000 tokens when it compacts: for a target below about 40,000, lower `compaction.keepRecentTokens` in pi's settings, or use `handoff`.

The same target applies when you run a step skill in pi. At the target, Tiny stops the model between turns and hands off: a new session continues the same step with the same model, up to 4 times. If [pi-handoff-md](https://github.com/Jmstewart1127/pi-handoff-md) is installed, that is its `/handoff`. Otherwise Tiny does the same: the model writes a prompt for the next session, you can edit it, a copy is saved in `~/.pi/agent/handoffs/`, and the new session starts with it.

To hand off yourself, run `/skill:tiny-handoff` or `/tiny-handoff`, with the goal of the next session if it is a different one: `/tiny-handoff now do the same for teams`. Without a goal, a Tiny step in progress goes on as that step, with the model set for it. Any other handoff stays on the model you were using. In opencode the skill writes the prompt to `.tiny/handoff.md`, and you start the new session.

In sessions that run no Tiny skill, or with `compact`, it only tells you which command to run.

## Settings

`~/.config/tiny/config.json`, overridden per project by `.tiny/config.json`. All defaults are in `src/config.mjs`.

- `roles`: add as many as you like, for example a `critic` for the panels. A model can also set `target`, `effort` and `harness`
- `phases`: which role runs each phase
- `panels.council`, `panels.debrief`: the roles that take part. They run one after another, for a single GPU. List a role twice for two attempts. A council needs two finished answers to settle anything. If a role drops out, another takes its seat in a new session with a different angle. With fewer than two answers it stops, and in a chain the question comes to you
- `setup`: runs in each new worktree, for example `npm ci`
- `test`: the full suite, if detection gets it wrong
- `telemetry`: `true` keeps pi sessions that ran a Tiny skill, for `/skill:tiny-retro history`
- `approval`: `agent` lets `/tiny` run to the end, `manual` asks you at each stage. Background runs never ask
- `ship`: `draft-pr`, or `branch` to keep everything local
- `gitCli`: what opens pull requests, see below
- `pi.args`: by default pi runs without other extensions, skills or MCP, to save context. A provider that comes from an extension needs `-e <path>` here

### GitHub, GitLab and others

`gitCli` is `auto` by default: `gh` when the origin remote's host contains "github", `glab` when it contains "gitlab". So projects on both work without any setting. For a self-hosted server under another name, choose one in that project:

```sh
tiny setup --project --git-cli glab
```

Any other tool needs the command itself, since each has its own options:

```sh
tiny setup --project \
  --pr-command 'my-tool pr create --title "$TINY_TITLE" --body-file "$TINY_BODY_FILE" --from "$TINY_BRANCH" --to "$TINY_BASE"' \
  --pr-state-command 'my-tool pr state "$TINY_PR_URL"'
```

Tiny has already pushed the branch by then. The command should open a draft and print its link. `TINY_BASE` is empty when the base branch is not on the remote. The state command is optional: `tiny archive` uses it, and it should print `merged` once that is so.

## Safety

`/tiny` and the single skills work directly in your files. A background run works in its own git worktree under `~/.tiny/worktrees`, or without git in a copy under `~/.tiny/copies`. Neither is a sandbox: the models run shell commands with your permissions, and so do the tests and checks they write. Use a container or a separate account for goals or repositories you do not trust.

## Test

`npm test` drives the installed pi and opencode against a scripted model server. It shows that the loop recovers from mistakes. It does not show how well a real model does.

## License

MIT
