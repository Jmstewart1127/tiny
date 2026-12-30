---
name: tiny-ship
description: Write the pull request title and description for a finished change. Writes .tiny/pr.md. The Tiny runner does the push.
disable-model-invocation: true
---

# Ship

Write the pull request text. Do not push, commit or open the pull request.

If no diff is given below, run `tiny diff`.

Write `.tiny/pr.md`. The first line is the title, under 70 characters, with no `#`:

```markdown
Add CSV export to the reports page

## What
What a user or caller can do now, in one to three sentences.

## How
- The main changes, and why they were made this way

## Testing
- Commands that were run, and their result

## Notes for the reviewer
- Unresolved findings, risks, or things left out
```

Rules:
- Describe only what is in the diff.
- List only tests shown in your input as run. Never claim one that is not there.
- Include every unresolved review finding you were given.
