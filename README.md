# cindy-openviking

[简体中文](./README.md) | [English](./README.en.md)

**OpenViking（第三方适配）**（`openviking-memory`）由 SeraphHsing 独立开发，是适配 OpenViking 的 [Cindy](https://github.com/makecindy/cindy) 第三方插件，与 OpenViking 官方无隶属关系。插件在启用该插件的任务中自动召回长期记忆、持续采集与归档对话、提供 `viking://` 虚拟文件系统与技能/规则检索工具，并支持多设备实时状态监控与存储库管理。

---

## 一、什么是 OpenViking？

[OpenViking](https://github.com/volcengine/OpenViking) 是一套面向 AI Agent 的持久化上下文数据库与记忆系统，核心特点包括：

- **统一 `viking://` 虚拟文件系统**：将长期记忆（`viking://~/memories/`）、参考资料与知识库（`viking://resources/`、`viking://~/resources/`）、可复用技能（`viking://~/skills/`、`viking://agent/skills/`）以及规范规则统一组织在同一命名空间下。
- **跨会话与跨引擎共享**：不绑定单一对话或单一客户端，多个 AI 客户端与多台设备可读写同一份长期记忆与知识库。
- **分层摘要与语义检索**：支持按语义、目录、正则与通配符检索，并可按需读取摘要、概览或完整正文，减少无效上下文占用。
- **自动记忆提炼与隐私占位**：可将对话归档提交给服务端提炼用户偏好、项目决策与操作经验，同时通过 `{{ov_privacy:...}}` 占位符隔离敏感凭证。

### OpenViking 服务端获取与接入方式

使用本插件前，你需要一个可用的 OpenViking 服务端，支持以下三种接入形态：

1. **云端托管服务（默认）**：使用火山引擎托管的 OpenViking 服务（默认地址 `https://api.vikingdb.cn-beijing.volces.com/openviking`），获取 API Key 后即可在插件设置中手动填写并保存到 Cindy Vault。
2. **本地部署实例**：在本机运行 OpenViking 服务端（默认监听 `http://127.0.0.1:1933` 或 `http://localhost:1933`），本地实例通常可免凭证直连。
3. **自建 HTTPS 私有实例**：通过反向代理对外暴露自托管 OpenViking 域名（例如 `https://ov.example.com`），在插件设置页的「自定义 HTTPS OpenViking 实例」中配置域名与 API Key。

> OpenViking 服务端安装与启动方法请参考官方文档与仓库：[volcengine/OpenViking](https://github.com/volcengine/OpenViking)。

---

## 二、插件安装方法

> **环境要求**：Cindy `>= 0.1.149`。

### 方式 1：通过 Cindy 公开市场安装（推荐）

1. 打开 Cindy → **插件市场**。
2. 搜索 **OpenViking（第三方适配）**（`openviking-memory`）并点击安装。
3. 安装后在插件详情页完成服务端地址与凭证配置。

### 方式 2：导入 `.cindy` 插件包手动安装

1. 从本仓库 Release 或 `cindy-openviking/openviking-memory-1.1.0.cindy` 获取 `.cindy` 安装包。
2. 在 Cindy 插件管理页选择「从本地文件安装插件」，选中该 `.cindy` 文件即可完成安装。

### 方式 3：源码克隆（开发与测试）

```bash
git clone https://github.com/SeraphHsing/cindy-openviking.git
cd cindy-openviking
node cindy-openviking-tests/run-tests.cjs
```

在 Cindy 开发者模式下可直接加载 `cindy-openviking/` 目录作为本地开发版插件。

---

## 三、快速上手

1. **配置连接**：打开插件设置页：
   - 云端和自建 HTTPS 实例请手动填写 API Key 并保存到 Cindy Vault。本地实例可将服务地址设为 `http://127.0.0.1:1933`。
2. **测试连通**：点击设置页底部的 **测试连通 (`/health`)** 确认服务端健康。
3. **在任务中启用**：在 Cindy 任务中勾选启用 **OpenViking（第三方适配）** 插件（插件开启了 `showTaskPreferences`，支持按任务开关）。
4. **开始对话**：发送消息时插件会自动完成召回，对话结束后自动采集并在达到阈值时提交归档。

---

## 四、插件作用与用法

### 4.1 后台自动能力（Agent 侧）

- **发前自动召回（Auto-Recall）**：在每轮对话组装上下文前，基于当前问题与工作区上下文检索相关记忆、用户画像与可用技能清单，以 `<openviking-context>` 形式注入，供模型优先参考。
- **新对话自动召回（可选，`user_message_recall_mode`）**：默认关闭。开启后通过常驻插件的 `will-user-message` 钩子，在未逐对话勾选「任务插件」的普通主会话发消息前自动检索，并支持「附加精简参考资料（`inline`）」与「仅附一行预召回指针（`pointer`）」两种模式（详见下文 **4.2 节**）。
- **超时/失败智能回退**：受限于发前钩子的时间预算，若远端搜索超时或失败，插件默认保留已预热的记忆索引清单，并提示模型按需调用 `ov_search` / `ov_read`（也可切换为 6 小时本地缓存或纯 MCP 按需模式）。
- **对话自动采集与提交（Auto-Capture & Commit）**：持续记录启用插件的会话消息，在累计 Token 达到阈值（默认 `20000`）或启动时发现空闲超时会话（默认 `30` 分钟）时自动提交给 OpenViking 服务端提炼长期记忆。
- **回复尾注（Footer）**：在助手回复末尾展示本轮 OpenViking 召回/采集状态，支持多端同步尾注（本机、远端桌面、手机端一致可见）或仅本机原生脚注。
- **跨引擎一致体验**：内置跨引擎使用手册（`manual/openviking-guide`）与 4 个捆绑 Skill（`openviking-memory`、`openviking-skills`、`ov-experience-memory`、`openviking-rule-search`），兼容 Pi、Codex、Claude Code、Antigravity ACP 等引擎。

### 4.2 新对话自动召回（无需逐对话勾选任务插件）

在 Cindy 中，无痕上下文注入钩子（`will-compose-context`）仅对已勾选「任务插件」的会话生效。为了让你在**新建普通主会话且尚未勾选任务插件**时也能自动带上历史记忆，插件额外提供默认关闭的 **`user_message_recall_mode`** 设置项（可在 Cindy 插件设置或插件专属设置页开启）。

#### 工作方式与自动切换

1. **发前拦截与模式选择**：开启后，普通主会话每次发送符合条件的用户消息前，宿主会调用本插件的 `will-user-message` 钩子执行实时检索（沿用 `enabled`、`recall_enabled`、`bypass_engines`、`bypass_session_patterns`、单会话召回开关，并自动跳过 `/` 控制命令与「好的 / 继续」等纯确认词）。
2. **与「任务插件」自动去重与让位**：
   - 若某会话后续勾选了 OpenViking 作为任务插件，同轮触发的 `will-compose-context` 会识别到本轮已由 `will-user-message` 处理并跳过重复注入；同时将该会话持久化记录到 SQLite，**从下一轮起 `will-user-message` 自动让位**，恢复干净气泡与无痕 `<openviking-context>` 注入（包含预热画像与完整回退策略）。
   - 对于此前已经跑过 `will-compose-context` 的老历史会话，插件启动时会自动结合 SQLite 记录与历史召回审计识别并直接让位。
   - 若你之后**取消勾选**了任务插件，插件会在本轮结束（`did-turn-end`）或下一轮发送时自动检测并撤销让位状态（最多漏 1 轮即自动恢复 `will-user-message` 召回）。
3. **无结果 / 超时 / 失败一律原样发送**：本通道不附预热画像、不附 MCP 回退提示、不使用 6 小时旧缓存兜底；检索无结果、超时、出错、`recall_fallback_mode` 为 `mcp-only` 或剩余字符空间不足时，直接原样放行用户原话。

#### 两种开启模式与气泡示例

- **模式 1：`inline`（附加精简参考资料 · 推荐）**
  将本次命中的参考资料以无源码噪音的纯文本/轻 Markdown 区块附在消息末尾（默认上限 4,000 字符，且受总长 15,800 字符与至少 400 字符可用预算护栏约束），**模型在第一次请求时即可直接看到全部内容**，无额外工具调用轮次：

  ```text
  帮我看看上次我们定下来的 OpenViking 召回回退策略是什么？

  ---
  [OpenViking 参考资料]
  - [viking://~/memories/preferences/recall-policy.md] 默认采用 mcp 档位，超时或失败时提示模型按需调用 ov_search / ov_read。
  [以上为 OpenViking 自动召回参考资料]
  ```

- **模式 2：`pointer`（仅附一行预召回指针 · 气泡不显示条目）**
  发前照常完成检索，但将完整命中结果暂存在插件内存中（5 分钟有效），用户气泡不展示任何具体条目，仅在末尾附一行极简指针；模型按需调用 `ov_read` 读取该虚拟路径即可从内存零延迟取回全部摘要（需多 1 轮工具调用往返，且依赖模型按需触发）：

  ```text
  帮我看看上次我们定下来的 OpenViking 召回回退策略是什么？

  [OpenViking · 已预召回 2 条记忆，如需参考请用 ov_read 读取 viking://ov/recalled/a1b2c3d4]
  ```

#### 影响与注意事项

- **会进入用户消息气泡并写入聊天记录**：`will-user-message` 通过 `rewrite` 改写即将发送的正文，因此附加的参考资料或指针会显示在你的消息气泡中并随聊天记录保存（桌面端普通用户气泡按纯文本展示，超过 14 行时由宿主自动折叠为 10 行）。如果你希望气泡始终只保留用户原话，请保持此项为 **`off`**，并在需要记忆的对话中勾选「任务插件」。
- **不会污染长期记忆采集**：自动采集管线与重发检索前都会按固定锚点自动剥离参考资料块和预召回指针，只保留你的原话，不会把附加资料重复写回 OpenViking。
- **审计与回复尾注保持一致**：命中并改写后会写入召回审计（标记通道为 `will-user-message`）并按现有尾注逻辑展示回复尾注。
- **升级权限确认**：更新至包含本功能的版本时，Cindy 会提示你批准插件新增的 `will-user-message` 消息处理权限；批准后功能仍默认保持关闭（`off`），需在设置中手动启用。

### 4.3 用户交互入口（UI 与命令）

| 入口 | 位置 | 作用与用法 |
| --- | --- | --- |
| **左侧导航「OpenViking」** | 左侧主导航栏 | 打开全局记忆面板，图标上实时显示本机与在线远端节点的综合状态灯（🟢 / 🟡 / 🔴 / ⏳）。 |
| **多设备状态区** | 左侧栏可折叠区块 | 展开查看本机与在线远端设备的各自连接与运行状态。 |
| **窗口顶栏快捷图标** | 主窗 / 分离侧栏右上角 | 悬停查看实时状态，点击直达全局记忆面板。 |
| **底部状态栏按钮（`OV ⚪`）** | 底部状态栏 | 点击弹出轻量状态浮层（Popover），快速查看当前任务召回审计、队列与健康状态。 |
| **记忆工作台面板** | 任务面板 / 全局面板 / 设置页入口 | 浏览与搜索 `viking://` 存储库、预览/编辑文件、导入网页/Git 仓库/192 KiB 内 UTF-8 文本、安装 `SKILL.md`、管理标签、重建索引、手动提交会话、管理待提交队列及单会话旁路开关。 |
| **斜杠命令 `/openviking`** | 聊天输入框 | 在对话中通过插件命令快速调用或查看 OpenViking 能力；也可通过命令面板执行「打开 OpenViking 记忆面板」或「打开 OpenViking 全局记忆」。 |
| **手机 / 跨端状态台** | 设置页（跨端场景显示） | 创建一个跨端可见的状态台页面，方便在手机或远端设备上查看与操作状态。 |

### 4.4 提供给 Agent 的工具清单

#### 启动直出高频工具（3 个）

| 工具名 | 参数 | 用途 |
| --- | --- | --- |
| `ov_search` | `query`（必填）, `mode`（`context` / `memory` / `skill` / `rule` / `experience`）, `target_uri`, `limit`（1–25） | 语义检索长期记忆、项目资料、技能、规则与操作经验。 |
| `ov_remember` | `content`（必填）, `uri`（可选） | 不传 `uri` 时提炼长期记忆；传入 `uri` 时写入指定 `viking://` 路径。 |
| `ov_read` | `uri`（必填）, `mode`（`read` / `list` / `tree`）, `offset`, `limit`（1–500） | 读取 `viking://` 虚拟文件正文、列举目录或查看目录树。**不可使用本地 Read/Grep/Glob 读取 `viking://` 路径。** |

#### 全量工具两段式入口（`list_tools` + `call_tool`）

需要高级操作时，Agent 可先调用 `list_tools` 查看类目与参数规范，再通过 `call_tool({ name, args })` 调用完整能力：

- `search`：`search`、`find`、`grep`、`glob`、`ov_context`
- `memory`：`remember`、`forget`、`read`、`write`、`edit`、`ov_commit`
- `filesystem`：`list`、`tree`、`add_resource`、`download`、`get_acl`、`set_acl`
- `skills`：`add_skill`
- `privacy`：`privacy_resolve`、`privacy_tree`、`privacy_upsert`
- `system`：`health`、`list_groups`、`list_users`、`ov_doctor`

---

## 五、设置项完整说明

本插件的设置分为 **凭证与连接配置（插件专属设置页）** 与 **行为与性能参数（Cindy 插件设置项）** 两部分。

### 5.1 凭证、连接与身份配置（插件设置页）

| 配置项 / 区域 | 存储位置 | 含义与用法 |
| --- | --- | --- |
| **云端默认凭证（`ov_api_key`）** | Cindy Vault (`/secrets`) | 用于默认云端域名 `api.vikingdb.cn-beijing.volces.com` 的鉴权，仅通过 HTTPS 以 `Authorization: Bearer <token>` 注入；保存后仅显示末 4 位指纹，不可回显。 |
| **自定义 HTTPS 实例（`ov_custom`）** | Cindy Vault (`/connections`) | 最多配置 4 组自建 HTTPS 域名（裸域小写，如 `ov.example.com`）、备注名与对应 API Key；首次添加新域名时会触发 Cindy 受信确认。 |
| **OpenViking 服务端地址（`endpoint`）** | `/kv`（默认 `https://api.vikingdb.cn-beijing.volces.com/openviking`） | 填写接口基础 URL：云端默认地址、带路径前缀的自建域名（如 `https://ov.example.com/openviking`）或本地地址 `http://127.0.0.1:1933`。 |
| **Account ID / User ID** | `/kv`（默认留空） | 可选。留空时由服务端根据 API Key 自动解析；多租户或本地调试需要显式指定身份时填写。 |
| **携带身份头（`X-OpenViking-Account` / `User`）** | `/kv`（默认关闭） | 勾选后请求会附带上述 Account/User 身份头；普通单账号/服务端自动鉴权场景保持关闭即可。 |

### 5.2 核心开关

| 设置项 (`id`) | 类型 | 默认值 | 含义与适用场景 |
| --- | --- | --- | --- |
| **启用 OpenViking 记忆插件** (`enabled`) | `boolean` | `true` | 插件全局总开关。关闭后停止所有自动召回与采集，无需卸载插件。 |
| **为已选中插件的任务启用自动召回** (`recall_enabled`) | `boolean` | `true` | 控制是否在发前自动检索并注入 `<openviking-context>`。关闭后仍可手动通过 `ov_search`/`ov_read` 查询。 |
| **新对话自动召回** (`user_message_recall_mode`) | `off` / `inline` / `pointer` | `off` | 控制是否在未勾选「任务插件」的新对话中经 `will-user-message` 改写用户消息并自动召回：`off` 关闭；`inline` 附加精简参考资料（首轮直达）；`pointer` 仅附一行预召回指针（气泡不显示条目，模型按需 `ov_read` 读取）。勾选任务插件后自动让位给无痕注入。 |
| **自动采集与提交对话** (`capture_enabled`) | `boolean` | `true` | 控制是否自动记录对话并在满足条件时提交给服务端提炼记忆。隐私敏感或临时测试环境可关闭。 |

### 5.3 自动召回与性能预算

| 设置项 (`id`) | 类型 / 范围 | 默认值 | 含义与适用场景 |
| --- | --- | --- | --- |
| **单轮最大召回条目数** (`recall_limit`) | `number` (`1`–`25`) | `8` | 每轮自动召回最多返回的记忆/资料条数。调高可增加召回覆盖面，调低可减少上下文 token 消耗。 |
| **召回阶段网络预算 (ms)** (`recall_timeout_ms`) | `number` (`500`–`1900`) | `1900` | 发前钩子等待远端搜索的最大毫秒数（默认拉满，实际受 Cindy 2 秒总时限与动态安全余量自动封顶；若希望慢网时更快放行消息可手动调低）。 |
| **单轮召回正文上限字符** (`recall_max_content_chars`) | `number` (`1000`–`28000`) | `12000` | 单轮注入 `<openviking-context>` 的最大字符数，防止超长记忆挤占对话上下文窗口。 |
| **自动召回回退策略** (`recall_fallback_mode`) | `mcp` / `cache` / `mcp-only` | `mcp` | • **`mcp`（推荐）**：超时或失败时保留预热索引清单，提示模型按需调用 `ov_search` / `ov_read`，不注入陈旧缓存。<br>• **`cache`**：超时或离线时回退使用 6 小时本地缓存兜底，适合弱网环境。<br>• **`mcp-only`**：跳过发前远端搜索，零网络等待，仅注入预热清单并由模型按需调 MCP。 |
| **启用服务端 Query Rewrite** (`recall_rewrite`) | `boolean` | `false` | 是否开启服务端查询改写。开启可能显著增加耗时并接近 2 秒截断预算，**建议保持关闭**。 |

### 5.4 对话采集、提交与旁路过滤

| 设置项 (`id`) | 类型 / 范围 | 默认值 | 含义与适用场景 |
| --- | --- | --- | --- |
| **对话自动 Commit Token 阈值** (`commit_token_threshold`) | `number` (`2000`–`100000`) | `20000` | 单个会话累计未提交内容达到该 Token 估算值时自动触发一次提交归档。希望更频繁沉淀记忆可调低，减少请求频率可调高。 |
| **启动时补交空闲会话阈值（分钟）** (`idle_commit_minutes`) | `number` (`5`–`240`) | `30` | 插件启动时检查上次未提交的会话，若空闲超过该分钟数则自动补交，避免短对话长期滞留本地队列。 |
| **紧急旁路引擎列表** (`bypass_engines`) | `string`（逗号分隔） | `""` | 填写需要临时跳过本插件自动召回与采集的引擎标识（如某引擎出现兼容性问题时用于紧急降级）。 |
| **忽略采集与召回的会话匹配模式** (`bypass_session_patterns`) | `string`（逗号分隔） | `""` | 匹配到的会话将自动跳过召回与采集，适合排除临时测试会话、敏感会话或自动化批处理任务。 |

### 5.5 回复尾注与全局状态展示

| 设置项 (`id`) | 类型 / 选项 | 默认值 | 含义与适用场景 |
| --- | --- | --- | --- |
| **回复末尾 OpenViking 脚注方式** (`footer_mode`) | `inline` / `native` / `off` | `inline` | • **`inline`（多端同步尾注，推荐）**：由插件按真实统计直接追加轻量尾注到回复末尾（正文超 16,000 字自动跳过不截断），本机、远端电脑与手机同步可见，并自动隐藏重复的本机原生脚注。<br>• **`native`（仅本机原生脚注）**：不改写回复正文，仅在本机任务界面展示宿主原生脚注。<br>• **`off`**：不显示任何尾注。 |
| **正文披露提示词** (`prompt_disclosure`) | `boolean` | `false` | 通过提示词请助手在正文末尾口头说明 OpenViking 使用情况。当 `footer_mode` 为 `inline` 时会自动抑制，防止重复。 |
| **左侧导航显示实时状态灯** (`show_nav_status`) | `boolean` | `true` | 在左侧导航栏「OpenViking」入口上实时显示本机与在线远端节点的综合状态灯。 |
| **左侧栏显示可折叠多设备状态区** (`show_sidebar_status`) | `boolean` | `true` | 在左侧栏显示可折叠的迷你多设备状态区，方便跨机办公时一眼查看各设备状态。 |
| **窗口顶栏显示快捷图标** (`show_titlebar_button`) | `boolean` | `true` | 在主窗与分离侧栏顶部标题栏显示常驻快捷按钮（悬停看状态，点击打开全局面板）。 |

---

## 六、开发与测试

```bash
# 运行全部本地单测与打包结构校验
node cindy-openviking-tests/run-tests.cjs
```

主要目录结构：

- `cindy-openviking/ghost.json`：插件清单、网络白名单、Vault 密钥/连接声明、工具与设置定义。
- `cindy-openviking/boot.js` / `main.js` / `recall-policy.js`：插件入口、钩子编排与召回回退策略。
- `cindy-openviking/node/`：常驻 Node Worker（JSON-RPC over stdio），负责 OpenViking API 通信、本地队列与跨端状态同步。
- `cindy-openviking/settings.html` / `settings.js`：插件专属设置页（手动配置密钥、Vault/Connections 管理与健康检查）。
- `cindy-openviking/ui/`：记忆工作台面板（`panel.html`）、状态栏浮层（`popover.html`）与侧边栏多设备状态区（`sidebar-status.html`）。
- `cindy-openviking/manual/` 与 `cindy-openviking/skills/`：内置跨引擎手册与捆绑 Skill。
- `cindy-openviking-tests/`：自动化测试套件。
