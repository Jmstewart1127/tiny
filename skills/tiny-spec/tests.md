# Add test commands to tasks

Each open task in the file below needs one shell command that proves it is done. Edit only that file.

For each `- [ ]` task without one, add ``Test: `command` `` at the end of the task:

```markdown
- [ ] 1.1 Add the export button. Test: `npm test -- reports`
```

Rules:
- Look at how this project runs a single test file or filter, and use that.
- The command runs from the project root, and must fail until the task is done. The implementer writes the test, so it can name a test file that does not exist yet. When the file exists already, look for the new test by its name first: `grep -q "quotes commas" test/csv.test.ts && npm test -- csv`.
- Keep the wording, order and checkboxes of every task exactly as they are. This is checked.
- For a task with nothing to test, such as documentation, use a command that checks the result, such as `grep -q "CSV export" README.md`.
