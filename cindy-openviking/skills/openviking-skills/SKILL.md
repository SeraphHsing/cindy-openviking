---
name: openviking-skills
description: Find, inspect, create, and migrate reusable agent skills in OpenViking (viking://~/skills and viking://agent/skills).
---

# OpenViking Skills

OpenViking manages portable Agent Skills under:
- `viking://~/skills/<name>/` (personal skills across all harnesses/hosts)
- `viking://agent/skills/<name>/` (shared account skills)

## Workflow

1. Check `<available-skills>` in context first, or discover via `ov_search({ query, mode: "skill" })` / `ov_read({ uri: "viking://~/skills", mode: "list" })`.
2. Inspect `SKILL.md` and helper scripts/references with `ov_read({ uri: "viking://~/skills/<name>/SKILL.md" })`.
3. Create, update, or migrate local skills into OpenViking via `call_tool({ name: "add_skill", args: { ... } })` after reading `list_tools({ category: "skills" })`.
4. Never pass `viking://` paths to local shell or file commands.
