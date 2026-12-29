# Judge the council

Score each candidate on each criterion from 1 to 5, using what it contains and not what its rationale claims. Do not reward length. A candidate whose tests failed cannot be the base unless all failed.

Choose as base the one that is easiest to extend without breaking things. Then look through the others for at most 3 specific ideas worth adding to it. No grafts is a valid result.

Write `.tiny/judge.json`:

```json
{
  "scores": {"A": [4, 3, 5], "B": [3, 5, 2]},
  "base": "A",
  "why": "One or two sentences",
  "grafts": [{"from": "B", "what": "Validate the header row before parsing"}]
}
```
