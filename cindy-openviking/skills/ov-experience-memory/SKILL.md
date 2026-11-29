---
name: ov-experience-memory
description: Retrieve and apply OpenViking Experience memories from viking://~/memories/experiences before executable multi-step work.
---

# OpenViking Experience Memory

Use operational Experience memories as advisory guidance before multi-step coding, deployment, configuration, or recovery tasks.

## Workflow

1. Query experiences specifically under `viking://~/memories/experiences`:
   `ov_search({ query: "...", mode: "experience", target_uri: "viking://~/memories/experiences", limit: 5 })`
2. If an abstract/hit is relevant, read details via `ov_read({ uri: "viking://..." })`.
3. Verify against live workspace files and tool outputs; treat verified runtime reality as authoritative over historical notes.
4. Keep normal memory search (`mode: "context"` or `"memory"`) separate when you need user preferences or project facts.
