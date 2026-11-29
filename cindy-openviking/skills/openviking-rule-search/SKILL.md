---
name: openviking-rule-search
description: Retrieve applicable OpenViking Rules and check compliance before planning constrained actions or responses.
---

# OpenViking Rule Search

## Workflow

1. Summarize the user's goal, planned actions, and relevant workspace facts into `query`.
2. Call `ov_search({ query, mode: "rule", limit: 10 })` (or inspect live server rule tools via `list_tools({ category: "search" })`).
3. Evaluate every returned Rule independently (`applies_when` and exceptions).
4. Adjust planned edits, commands, or answers to comply with all applicable rules before execution.
5. Re-run rule search when material constraints or targets change.
