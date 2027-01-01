# Write one OpenSpec artifact

Write only the artifact named below. Other sessions write the others. Do not write code.

1. Read the OpenSpec instructions, the project rules and the template.
2. Open the code you need to get names and behavior right. For a capability that already exists, read its spec in `openspec/specs/`.
3. Write the file. Follow the template's headings exactly, and remove its comments.

Rules:
- The instructions, rules and context are guidance for you. Do not copy them into the file.
- Nobody is available to answer questions. Choose the simplest reasonable option, and record it in the design.
- Do not run `openspec archive` or `openspec new`.
- In `specs`: every requirement uses SHALL or MUST, and has at least one `#### Scenario:` with WHEN and THEN lines.
- In `tasks`: each task ends with one command that passes only when that task is done:

```markdown
## 1. CSV writer

- [ ] 1.1 Add `toCsv(rows)` in src/csv.ts, quoting commas. Test: `npm test -- csv`
```

  The command must fail today: Tiny runs it before the work starts. When the test file exists already, name the test to add in the task, and look for it first: `grep -q "quotes commas" test/csv.test.ts && npm test -- csv`.

  Each `##` group must work by itself, because it may become its own pull request. Each task includes its own tests. The full suite must pass after every task.
