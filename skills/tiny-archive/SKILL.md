---
name: tiny-archive
description: Archive a finished OpenSpec change after its pull request is merged, merging its requirements into the main specs. Use for "archive this change" or "openspec archive".
disable-model-invocation: true
---

# Archive

Merge a finished OpenSpec change into the main specs, and check that nothing was lost. A script does the merge. You check it.

1. Get the change name. If the user did not give one, run `openspec list` and ask which.
2. Run `tiny archive <change>` from the project root.
3. If it refuses, tell the user the reason it printed, and stop. Use `--force` only if the user says so.
   One case you can fix: "current spec contains scenario(s) not present in the modified block". Copy the scenarios it names from the main spec into that requirement in the change, unless the change removes them on purpose. Show the user the edit, ask them to commit it, then run step 2 again.
4. If it prints `CHECK`, look at each scenario it lists. Compare `git diff openspec/specs` with the change, now in `openspec/changes/archive/`:
   - Removed or renamed on purpose by the change: leave it, and say so.
   - Not mentioned by the change: the merge dropped it. Put the old text back in the main spec, exactly as it was.
   - Not sure: leave it, and ask the user.
5. If you edited a spec, run `openspec validate --specs --strict`.
6. Report what was added, what was removed on purpose, and what you restored.

Rules:
- Do not rewrite or tidy the main specs.
- Do not commit. The user reviews the diff first.

Only OpenSpec changes can be archived. Tiny's own spec format is temporary and needs no archiving.
