# cindy-openviking

[简体中文](./README.md) | [English](./README.en.md)

**OpenViking (Third-Party Adapter)** (`openviking-memory`) is a third-party [Cindy](https://github.com/makecindy/cindy) plugin developed independently by SeraphHsing. It is unaffiliated with the OpenViking project. It provides automatic pre-turn memory recall, continuous conversation capture and commit, `viking://` virtual filesystem and skill/rule tools, multi-device status monitoring, and an interactive memory workbench.

---

## 1. What is OpenViking?

[OpenViking](https://github.com/volcengine/OpenViking) is a persistent context database and memory system designed for AI agents. Its key characteristics include:

- **Unified `viking://` Virtual Filesystem**: Organizes long-term memories (`viking://~/memories/`), reference resources (`viking://resources/`, `viking://~/resources/`), reusable agent skills (`viking://~/skills/`, `viking://agent/skills/`), and operational rules under one namespace.
- **Cross-Session & Cross-Engine Sharing**: Decoupled from any single chat or client, allowing multiple agents and devices to read and write the same long-term knowledge base.
- **Layered Summaries & Semantic Retrieval**: Supports semantic search, directory browsing, regex grep, and globbing, with on-demand abstract, overview, or full-content reads to keep context lean.
- **Automatic Memory Distillation & Privacy Placeholders**: Commits conversations to the server to extract durable preferences, decisions, and experiences, while isolating secrets behind `{{ov_privacy:...}}` placeholders.

### Deploying or Connecting to an OpenViking Server

Before using this plugin, you need an accessible OpenViking server. Three connection modes are supported:

1. **Managed Cloud Service (Default)**: Uses the hosted OpenViking endpoint (`https://api.vikingdb.cn-beijing.volces.com/openviking`). Obtain an API Key and enter it manually in plugin settings to save it to Cindy Vault.
2. **Local Instance**: Run OpenViking locally (default `http://127.0.0.1:1933` or `http://localhost:1933`). Local instances typically work without credentials.
3. **Self-Hosted HTTPS Instance**: Expose your own OpenViking server behind HTTPS (e.g., `https://ov.example.com`) and pair the domain with its API Key under **Custom OpenViking Server (HTTPS)** in plugin settings.

> For OpenViking server installation and startup, see the official repository: [volcengine/OpenViking](https://github.com/volcengine/OpenViking).

---

## 2. Installation

> **Requirement**: Cindy `>= 0.1.149`.

### Option 1: Install from Cindy Marketplace (Recommended)

1. Open Cindy → **Plugin Marketplace**.
2. Search for **OpenViking (Third-Party Adapter)** (`openviking-memory`) and click **Install**.
3. Open the plugin settings page to configure your server endpoint and credentials.

### Option 2: Manual `.cindy` Package Import

1. Download the `.cindy` package from Releases or use `cindy-openviking/openviking-memory-1.3.1.cindy`.
2. In Cindy's plugin manager, choose **Install from local file** and select the `.cindy` archive.

### Option 3: Clone from Source (Development & Testing)

```bash
git clone https://github.com/SeraphHsing/cindy-openviking.git
cd cindy-openviking
node cindy-openviking-tests/run-tests.cjs
```

In Cindy Developer Mode, you can load the `cindy-openviking/` directory directly as a local development plugin.

---

## 3. Quick Start

1. **Configure Connection**: Open the plugin settings page:
   - For cloud or custom HTTPS connections, enter the API key manually and save it to Cindy Vault. For a local instance, set the endpoint to `http://127.0.0.1:1933` (local).
2. **Verify Connectivity**: Click **Test Connection (`/health`)** at the bottom of the settings page.
3. **Enable in a Task**: Turn on **OpenViking (Third-Party Adapter)** for your Cindy task (`showTaskPreferences` is enabled for per-task control).
4. **Start Chatting**: The plugin automatically recalls relevant memories before each turn and captures/commits conversations in the background.

---

## 4. Features & Usage

### 4.1 Automatic Background Capabilities (Agent Side)

- **Pre-Turn Auto-Recall**: Before each turn's context is assembled, searches relevant memories, user profiles, and available skills for the current prompt and workspace, injecting them as `<openviking-context>`.
- **New-Chat Auto-Recall (Optional, `user_message_recall_mode`)**: Off by default. When enabled, uses the resident `will-user-message` hook to auto-recall memories in ordinary main sessions even without enabling the per-task plugin toggle, supporting both **Inline Reference Block (`inline`)** and **One-Line Pre-Recalled Pointer (`pointer`)** modes (see **Section 4.2** below).
- **Smart Timeout/Error Fallback**: Within the pre-turn hook time budget, if remote search times out or fails, the plugin keeps the prewarmed memory index and instructs the model to call `ov_search` / `ov_read` on demand (or optionally falls back to a 6-hour local cache or pure MCP on-demand mode).
- **Auto-Capture & Commit**: Records messages in enabled sessions and commits them to OpenViking for memory extraction when accumulated tokens reach the threshold (default `20000`) or when idle sessions are detected on startup (default `30` minutes).
- **Reply Footer**: Appends or displays per-turn OpenViking recall/capture telemetry, supporting cross-device inline footers (visible on local desktop, remote desktop, and mobile) or local-only native footers.
- **Cross-Engine Consistency**: Bundles a cross-engine guide (`manual/openviking-guide`) and 4 skills (`openviking-memory`, `openviking-skills`, `ov-experience-memory`, `openviking-rule-search`) for Pi, Codex, Claude Code, and Antigravity ACP.

### 4.2 New-Chat Auto-Recall (Without Per-Task Plugin Selection)

In Cindy, silent context injection (`will-compose-context`) only runs on tasks where OpenViking is explicitly enabled in **Task Plugins**. To support automatic recall in **new ordinary main sessions before you toggle Task Plugins**, the plugin provides an opt-in **`user_message_recall_mode`** setting (default `off`, configurable in both Cindy host settings and the plugin settings page).

#### How It Works & Automatic Handoff

1. **Pre-Send Retrieval**: When enabled, every eligible user message in an ordinary main session triggers `will-user-message` before the model request. It honors `enabled`, `recall_enabled`, `bypass_engines`, `bypass_session_patterns`, and per-session recall bypasses, while automatically skipping `/commands` and short filler acknowledgements (e.g., "ok", "continue").
2. **Automatic Deduplication & Handoff to Task Plugins**:
   - If you later enable OpenViking in **Task Plugins** for that session, `will-compose-context` detects that the current turn was already handled by `will-user-message` and skips duplicate injection, while persisting that `sessionId` in SQLite so **`will-user-message` automatically yields from the next turn onward**, returning to clean bubbles with silent `<openviking-context>` injection (including prewarmed profiles and fallback hints).
   - Existing historical sessions that previously ran `will-compose-context` are recognized automatically on startup from SQLite and historical recall audits, yielding immediately on the first turn.
   - Current Cindy versions do not expose per-task plugin selection to plugins. Once a session has used silent context injection, OpenViking remembers the handoff even after you uncheck it. A follow-up during a running turn and the end of that turn leave the handoff in place.
3. **Fail-Open Behavior**: This channel never injects prewarmed profiles, MCP fallback prompts, or 6-hour stale cache entries. On empty results, timeout, error, `recall_fallback_mode = mcp-only`, or insufficient character budget, the original user message is sent untouched.

#### Modes & Bubble Examples

- **Mode 1: `inline` (Append Compact Reference Block · Recommended)**
  Appends matched memory summaries at the end of the user message in a clean plain-text/light-Markdown block (default cap 4,000 chars, bounded by a 15,800-char total limit and a 400-char minimum budget). **The model sees all recalled memories on the very first request** with zero extra tool round-trips:

  ```text
  What fallback policy did we choose for OpenViking recall?

  ---
  [OpenViking 参考资料]
  - [viking://~/memories/preferences/recall-policy.md] Default to mcp mode; on timeout or error prompt the model to call ov_search / ov_read on demand.
  [以上为 OpenViking 自动召回参考资料]
  ```

- **Mode 2: `pointer` (One-Line Pre-Recalled Pointer Only · No Entries Shown in Bubble)**
  Runs the same pre-send search, stores full matched summaries in plugin memory (5-minute TTL), and appends only a single short pointer line to the user bubble. The model can call `ov_read` on that virtual URI in the same connection, session, and workspace to retrieve the cached summaries without a second remote search (adds 1 tool-call round-trip and depends on the model choosing to read it):

  ```text
  What fallback policy did we choose for OpenViking recall?

  [OpenViking · 已预召回 2 条记忆，如需参考请用 ov_read 读取 viking://ov/recalled/a1b2c3d4]
  ```

#### Impact & Trade-Offs

- **Visible in Chat Bubbles & Saved in Chat History**: Because `will-user-message` uses `rewrite` to modify the outgoing message text, appended references or pointer lines appear inside the user bubble and are stored with the conversation history (desktop user bubbles render plain text and auto-collapse messages over 14 visual lines to 10 lines). If you require user bubbles to show only verbatim user input, keep this setting **`off`** and enable OpenViking in **Task Plugins**.
- **No Self-Feedback Pollution in Auto-Capture**: Capture strips appended references and pointer lines and skips pre-recalled summaries returned by `ov_read`. Search normalizes a copy of the query. The outgoing message keeps the original indentation and blank lines.
- **Consistent Audit & Reply Footer**: Rewritten turns are recorded in recall audits (`trigger: "will-user-message"`) and trigger the existing reply footer logic unchanged.
- **Permission Upgrade Prompt**: Upgrading to a version with this feature asks you to approve the new `will-user-message` capability in Cindy. Even after approval, the feature remains **`off`** by default until you explicitly opt in.

### 4.3 User Interface & Commands

| Entry Point | Location | Purpose & Usage |
| --- | --- | --- |
| **Sidebar Nav "OpenViking"** | Left navigation bar | Opens the global memory workbench; displays a live aggregate status indicator (🟢 / 🟡 / 🔴 / ⏳) across local and online remote devices. |
| **Multi-Device Status Section** | Collapsible sidebar section | Expands to show individual connection and health status for local and online remote devices. |
| **Window Titlebar Shortcut** | Top-right of main window / detached sidebar | Hover to inspect live status; click to open the global memory workbench. |
| **Statusbar Button (`OV ⚪`)** | Bottom status bar | Opens a lightweight popover showing the current task's recall audit, pending queue, and health status. |
| **Memory Workbench Panel** | Task panel / Global panel / Settings entry | Browse and search `viking://`, preview/edit files, import web URLs, Git repos, or UTF-8 text files (up to 192 KiB), install `SKILL.md`, manage tags, reindex directories, manually commit sessions, manage pending queues, and toggle per-session bypass. |
| **Slash Command `/openviking`** | Chat input | Invoke OpenViking actions directly from chat; command palette also provides **Open OpenViking Memory Panel** and **Open OpenViking Global Memory**. |
| **Mobile / Cross-Device Status Page** | Settings page (shown in cross-device contexts) | Creates a cross-device status page accessible from mobile or remote clients. |

### 4.4 Agent Tool Catalog

#### Startup Tools (Always Available)

| Tool | Parameters | Purpose |
| --- | --- | --- |
| `ov_search` | `query` (required), `mode` (`context` / `memory` / `skill` / `rule` / `experience`), `target_uri`, `limit` (1–25) | Semantic search across long-term memories, resources, skills, rules, and experiences. |
| `ov_remember` | `content` (required), `uri` (optional) | Distills durable memory when `uri` is omitted, or writes directly to the specified `viking://` path. |
| `ov_read` | `uri` (required), `mode` (`read` / `list` / `tree`), `offset`, `limit` (1–500) | Reads `viking://` file content or lists directories/trees. **Never pass `viking://` URIs to local Read/Grep/Glob tools.** |

#### Full Toolset (2-Step Discovery: `list_tools` + `call_tool`)

For advanced operations, the agent calls `list_tools` to inspect categories and schemas, then invokes `call_tool({ name, args })`:

- `search`: `search`, `find`, `grep`, `glob`, `ov_context`
- `memory`: `remember`, `forget`, `read`, `write`, `edit`, `ov_commit`
- `filesystem`: `list`, `tree`, `add_resource`, `download`, `get_acl`, `set_acl`
- `skills`: `add_skill`
- `privacy`: `privacy_resolve`, `privacy_tree`, `privacy_upsert`
- `system`: `health`, `list_groups`, `list_users`, `ov_doctor`

---

## 5. Complete Settings Reference

Settings are organized into **Credentials & Connection (Plugin Settings UI)** and **Behavior & Performance (Cindy Host Settings)**.

### 5.1 Credentials, Connections & Identity (Settings UI)

| Setting / Section | Storage | Meaning & Usage |
| --- | --- | --- |
| **Cloud Default Secret (`ov_api_key`)** | Cindy Vault (`/secrets`) | API Key for `api.vikingdb.cn-beijing.volces.com`, injected over HTTPS as `Authorization: Bearer <token>`. Only the last 4 characters are shown after saving. |
| **Custom HTTPS Instance (`ov_custom`)** | Cindy Vault (`/connections`) | Up to 4 self-hosted HTTPS domains (bare lowercase host, e.g. `ov.example.com`) with labels and API Keys. Adding a new domain triggers a Cindy trust prompt. |
| **Server Endpoint (`endpoint`)** | `/kv` (default `https://api.vikingdb.cn-beijing.volces.com/openviking`) | Base API URL: default cloud URL, self-hosted URL with optional path prefix (e.g. `https://ov.example.com/openviking`), or local `http://127.0.0.1:1933`. |
| **Account ID / User ID** | `/kv` (default empty) | Optional. Leave blank to let the server resolve identity from the API Key; set explicitly for multi-tenant or local debugging. |
| **Send Identity Headers (`X-OpenViking-Account` / `User`)** | `/kv` (default off) | When enabled, attaches the configured Account/User headers to requests. Keep off for standard key-based auth. |

### 5.2 Core Toggles

| Setting (`id`) | Type | Default | Meaning & When to Use |
| --- | --- | --- | --- |
| **Enable OpenViking Memory** (`enabled`) | `boolean` | `true` | Master switch for the plugin. Disable to pause all auto-recall and capture without uninstalling. |
| **Enable Auto-Recall for Selected Tasks** (`recall_enabled`) | `boolean` | `true` | Controls automatic pre-turn `<openviking-context>` injection. Manual `ov_search` / `ov_read` calls still work when disabled. |
| **New-Chat Auto-Recall** (`user_message_recall_mode`) | `off` / `inline` / `pointer` | `off` | Auto-recalls in ordinary main sessions without Task Plugin selection via `will-user-message` rewrite: `off` disabled; `inline` appends compact reference entries (first-turn visible); `pointer` appends only a one-line pre-recalled pointer (no entries in bubble; model reads via `ov_read`). Automatically yields when Task Plugins are enabled. |
| **Auto-Capture & Commit Conversations** (`capture_enabled`) | `boolean` | `true` | Controls automatic recording and server commit of conversations. Disable for sensitive or temporary test sessions. |

### 5.3 Auto-Recall & Performance Budget

| Setting (`id`) | Type / Range | Default | Meaning & When to Use |
| --- | --- | --- | --- |
| **Max Recalled Items per Turn** (`recall_limit`) | `number` (`1`–`25`) | `8` | Maximum number of memory/resource entries injected per turn. Increase for broader recall; decrease to save context tokens. |
| **Recall Network Budget (ms)** (`recall_timeout_ms`) | `number` (`500`–`1900`) | `1900` | Maximum time the pre-turn hook waits for remote search (automatically capped inside Cindy's 2s hook deadline with dynamic safety reserve; lower manually if you prefer faster fallback on slow networks). |
| **Max Recall Content Characters** (`recall_max_content_chars`) | `number` (`1000`–`28000`) | `12000` | Character cap for injected `<openviking-context>` content per turn to prevent oversized memories from crowding the prompt. |
| **Auto-Recall Fallback Mode** (`recall_fallback_mode`) | `mcp` / `cache` / `mcp-only` | `mcp` | • **`mcp` (Recommended)**: On timeout/error, keeps the prewarmed index and prompts the model to call `ov_search` / `ov_read` on demand without injecting stale cache.<br>• **`cache`**: Falls back to a 6-hour local cache on timeout or offline states.<br>• **`mcp-only`**: Skips remote pre-turn search completely (zero network wait); injects only the prewarmed index and on-demand MCP hint. |
| **Enable Server Query Rewrite** (`recall_rewrite`) | `boolean` | `false` | Enables server-side query rewriting. May significantly increase latency and hit the 2s hook budget; **recommended to keep off**. |

### 5.4 Capture, Commit & Bypass Filters

| Setting (`id`) | Type / Range | Default | Meaning & When to Use |
| --- | --- | --- | --- |
| **Auto-Commit Token Threshold** (`commit_token_threshold`) | `number` (`2000`–`100000`) | `20000` | Automatically commits a session when estimated uncommitted tokens reach this threshold. Lower for more frequent distillation; raise to reduce commit frequency. |
| **Startup Idle Commit Threshold (minutes)** (`idle_commit_minutes`) | `number` (`5`–`240`) | `30` | On plugin startup, commits uncommitted sessions that have been idle longer than this threshold so short conversations do not linger in the local queue. |
| **Emergency Bypass Engines** (`bypass_engines`) | `string` (comma-separated) | `""` | Comma-separated engine IDs to bypass auto-recall and capture in case of engine-specific compatibility issues. |
| **Bypass Session Patterns** (`bypass_session_patterns`) | `string` (comma-separated) | `""` | Comma-separated patterns for sessions that should skip recall and capture (e.g., temporary test or sensitive sessions). |

### 5.5 Reply Footer & Global Status Display

| Setting (`id`) | Type / Options | Default | Meaning & When to Use |
| --- | --- | --- | --- |
| **Reply Footer Mode** (`footer_mode`) | `inline` / `native` / `off` | `inline` | • **`inline` (Cross-Device Sync Footer, Recommended)**: Appends a lightweight, factual footer directly to the end of replies (automatically skipped for replies over 16,000 chars to avoid truncation), visible across local desktop, remote desktop, and mobile; suppresses duplicate native footers.<br>• **`native` (Local Native Footer Only)**: Leaves reply text untouched and shows the host's native footer locally.<br>• **`off`**: Disables all footers. |
| **Prompt-Based Usage Disclosure** (`prompt_disclosure`) | `boolean` | `false` | Asks the assistant via prompt to mention OpenViking usage at the end of its reply. Automatically suppressed when `footer_mode` is `inline`. |
| **Show Live Status Light in Sidebar Nav** (`show_nav_status`) | `boolean` | `true` | Displays the live aggregate status indicator on the left navigation **OpenViking** item. |
| **Show Collapsible Multi-Device Status in Sidebar** (`show_sidebar_status`) | `boolean` | `true` | Shows a collapsible mini status section in the sidebar for local and online remote devices. |
| **Show Shortcut Icon in Window Titlebar** (`show_titlebar_button`) | `boolean` | `true` | Adds a persistent shortcut button in the top-right titlebar of the main window and detached sidebar. |

---

## 6. Development & Testing

```bash
# Run the full local test suite and package checks
node cindy-openviking-tests/run-tests.cjs
```

Repository layout:

- `cindy-openviking/ghost.json`: Plugin manifest, network allowlist, Vault secret/connection declarations, tools, and settings schema.
- `cindy-openviking/boot.js` / `main.js` / `recall-policy.js`: Plugin entry point, hook orchestration, and recall fallback policy.
- `cindy-openviking/node/`: Resident Node worker (JSON-RPC over stdio) handling OpenViking API calls, local queue, and multi-device sync.
- `cindy-openviking/settings.html` / `settings.js`: Custom settings UI (manual key entry, Vault/Connections management, health check).
- `cindy-openviking/ui/`: Memory workbench (`panel.html`), statusbar popover (`popover.html`), and sidebar multi-device status (`sidebar-status.html`).
- `cindy-openviking/manual/` & `cindy-openviking/skills/`: Bundled cross-engine manual and agent skills.
- `cindy-openviking-tests/`: Automated test suite.
