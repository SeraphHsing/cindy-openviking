# OpenViking 跨引擎通用使用手册（Cindy `openviking-memory`）

本文档供所有 Cindy 会话引擎（**Antigravity ACP**、**Pi**、**Codex**、**Claude Code**）通过 `ghost_manual` 免冷启动随时读取，尤其弥补 Antigravity ACP 不支持静态 `systemPrompt` 注入的约束。

## 1. 虚拟路径 `viking://` 红线规则

- **严禁**将 `viking://...` 传给本地文件系统工具（`Read` / `read_file` / `view_file` / `Grep` / `Glob` / `find_by_name` / Shell `cat`）。它们只存在于 OpenViking 虚拟存储中，不在本地磁盘上。
- 读取文件正文、目录列表或目录树，必须使用启动直出工具 `ov_read`：
  - 读文本内容：`ov_read({ uri: "viking://...", mode: "read", offset: 0, limit: -1 })`
  - 列目录：`ov_read({ uri: "viking://...", mode: "list" })`
  - 目录树：`ov_read({ uri: "viking://...", mode: "tree" })`

## 2. 日常检索与记忆分工

1. **优先复用当轮自动注入的记忆上下文**：
   - 若上下文包含 `<openviking-context>`，或用户消息末尾附带 `[OpenViking 参考资料]` 区块，且其中记忆足够回答当前问题，优先直接使用，无需重复搜索。
   - 若用户消息末尾附带 `[OpenViking · 已预召回 N 条记忆，如需参考请用 ov_read 读取 viking://ov/recalled/<id>]` 指针，需要历史上下文时直接调用 `ov_read({ uri: "viking://ov/recalled/<id>" })` 即可从本地缓存零延迟读取预召回摘要（无需二次远端搜索；若缓存已过期再改用 `ov_search`）。
2. **启动直出工具（3 个高频入口）**：
   - `ov_search({ query, mode?, target_uri?, limit? })`：
     - `mode: "context"`（默认）：带会话与编码意图的多路综合搜索；
     - `mode: "memory"`：定向检索长期记忆（`viking://~/memories`）；
     - `mode: "skill"`：检索个人与账户共享技能（`viking://~/skills`、`viking://agent/skills`）；
     - `mode: "experience"`：执行复杂编码/配置/排障前检索操作经验（`viking://~/memories/experiences`）；
     - `mode: "rule"`：检索或合规核对项目与任务规范规则。
   - `ov_remember({ content, uri? })`：
     - 不传 `uri` 时，自动调用服务端 `remember` 从对话内容中提炼结构化偏好、决策与长期事实；
     - 明确传 `uri`（如 `viking://~/resources/...`）时，写入指定 `viking://` 文档路径。
   - `ov_read({ uri, mode?, offset?, limit? })`：读取文本或列目录/树。

## 3. 全量工具目录（2 段式：`list_tools` + `call_tool`）

需要高级操作时，先查当前服务端和插件共同支持的工具：

1. 先查类目：`ghost_call({ ghost_id: "openviking-memory", tool: "list_tools", args: {} })`
2. 再查类目明细与 `RULES`：
   - `search`：`search`、`find`、`grep`、`glob`、`ov_context`
   - `memory`：`remember`、`forget`、`read`、`write`、`edit`、`ov_commit`
   - `filesystem`：`list`、`tree`、`add_resource`、`download`、`get_acl`、`set_acl`
   - `skills`：`add_skill`
   - `privacy`：`privacy_resolve`、`privacy_tree`、`privacy_upsert`
   - `system`：`health`、`list_groups`、`list_users`、`ov_doctor`
3. 再调用具体工具：`ghost_call({ ghost_id: "openviking-memory", tool: "call_tool", args: { name: "<tool>", args: { ... } } })`

## 4. 重点工具特殊工作流

### 4.1 `add_resource` 两步上传约定
- 导入 **远程 URL（`http(s)://` / `git@` / `git://`）**：直接传 `{ path: "<url>", to?: "viking://resources/..." }` 一步完成。
- 导入 **本地文件**：第一步先传 `{ path: "<local_path>" }`，服务端返回一次性签名上传指引与 `temp_file_id`；按指引上传文件字节后，第二步再调用 `add_resource({ temp_file_id, to?, description? })`（第二步**不要再传 `path`**）。

侧栏「存储库」可直接导入网页或 Git 仓库 URL，也支持 192 KiB 以内的 UTF-8 文本文件。「安装技能」接受选择或粘贴的 `SKILL.md`。目录的「更多」可按需查看摘要、概览和重建索引，支持写入的文件可编辑正文。检索标签可合并、替换或清空。导入、安装或重建返回任务编号时，可在弹窗里查询服务端状态。

### 4.2 `privacy_resolve` 凭证占位符还原
- 当记忆或资料中包含 `{{ov_privacy:...}}` 占位符时，将**完整占位符原样**传给 `call_tool({ name: "privacy_resolve", args: { reference: "{{ov_privacy:...}}" } })`，不要附加外围前缀（如不要把 `Authorization: Bearer ` 一起传入）。

### 4.3 `remember` vs `write` vs `add_skill` vs `ov_commit`
- 长期用户偏好/重要事实/决策 -> `ov_remember` 或 `call_tool("remember", { messages: [...] })`
- 直接存完整 Markdown 笔记或配置文件 -> `call_tool("write", { uri, content, mode })`
- 可跨平台复用的 Agent 技能包 -> `call_tool("add_skill", { ... })`
- 立即归档提交当前 Cindy 对话（`cd-<sessionId>`）使服务端马上抽取记忆 -> `call_tool("ov_commit", {})`
