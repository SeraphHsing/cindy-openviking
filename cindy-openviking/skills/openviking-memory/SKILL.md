---
name: openviking-memory
description: Work with OpenViking persistent memories and virtual resources across sessions via Cindy ov_search, ov_remember, ov_read, and call_tool.
---

# OpenViking Memory

OpenViking stores durable user preferences, facts, project decisions, imported resources, and skills under `viking://...`.

## Session workflow

1. **Check `<openviking-context>` first**: Before invoking a search tool, inspect the current turn's injected `<user-profile>`, `<relevant-memories>`, and `<available-skills>`. Skip redundant searches when the injected context already answers the question.
2. **Search with `ov_search`**:
   - General coding/conversation query: `ov_search({ query, mode: "context" })`
   - Memories only (`viking://~/memories`): `ov_search({ query, mode: "memory" })`
3. **Read with `ov_read`**: Never pass `viking://...` URIs to local file tools (`Read`/`Grep`/`Glob`). Use `ov_read({ uri, mode: "read" | "list" | "tree" })`.
4. **Save with `ov_remember`**:
   - Preferences, facts, decisions: `ov_remember({ content })`
   - Explicit `viking://` file append: `ov_remember({ content, uri: "viking://..." })`
5. **Advanced MCP tools**: Use `list_tools({})` -> `list_tools({ category })` -> `call_tool({ name, args })`, or read `ghost_manual({ ghost_id: "openviking-memory", path: "openviking-guide/MANUAL.md" })`.
6. **Resolve `{{ov_privacy:...}}` placeholders**: Pass the exact placeholder string to `call_tool({ name: "privacy_resolve", args: { reference: "{{ov_privacy:...}}" } })`.
