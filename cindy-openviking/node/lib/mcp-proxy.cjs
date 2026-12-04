'use strict';

const { resolveOvUrl, buildOvHeaders, normalizeEndpoint, connectionScope } = require('./config.cjs');
const { cindyRawFetch, parseMaybeJson, getHeaderCaseInsensitive, getSessionContext, notifyRemoteActivity } = require('./ov-http.cjs');

const TOOLS_CACHE_TTL_MS = 5 * 60 * 1000;

const STATIC_CATEGORIES = [
  {
    name: 'search',
    summary: '记忆语义检索、经验与规则查询、正则 grep、通配 glob、完整会话历史回查与上下文汇总。',
    tools: ['search', 'find', 'grep', 'glob', 'rule_search', 'session_history', 'ov_context'],
  },
  {
    name: 'memory',
    summary: '写入或忘却记忆、读取/创建/局部编辑虚拟文件、手动触发会话 Commit 沉淀。',
    tools: ['remember', 'forget', 'read', 'write', 'edit', 'ov_commit'],
  },
  {
    name: 'filesystem',
    summary: '浏览 viking:// 目录树、ACL 权限管理、资源导入 (add_resource) 与签名下载。',
    tools: ['list', 'tree', 'add_resource', 'download', 'get_acl', 'set_acl'],
  },
  {
    name: 'skills',
    summary: '上传或安装可移植 Agent Skill 至 viking://~/skills 或 viking://agent/skills。',
    tools: ['add_skill'],
  },
  {
    name: 'privacy',
    summary: '查询、写入或解析 {{ov_privacy:...}} 脱敏凭证占位符。',
    tools: ['privacy_resolve', 'privacy_tree', 'privacy_upsert'],
  },
  {
    name: 'system',
    summary: '服务端健康检查、租户用户/群组查询，以及插件连通与采集状态体检 (ov_doctor)。',
    tools: ['health', 'list_groups', 'list_users', 'ov_doctor'],
  },
];

const CATEGORY_RULES = {
  search: [
    'ALWAYS use viking:// virtual paths for grep/glob/find target_uri; NEVER call local filesystem tools on viking:// URIs.',
    'On search tool: query_expansion and rewrite are string enums ("off" | "auto"), not booleans; read_content and target_uri are only supported in mode="list", NOT mode="context".',
    'For operational experiences, pass target_uri: "viking://~/memories/experiences". For compiled rule compliance, inspect additional server tools if listed or read rules with find.',
  ],
  memory: [
    'remember expects { messages: [{ role: "user"|"assistant", content: "..." }] }; do NOT pass uri to remember.',
    'Use write/edit when modifying a concrete viking:// document path; use forget({ uri, recursive? }) carefully for removal.',
    'read expects { uris: ["viking://..."], offset?: 0, limit?: -1 }.',
    'ov_commit flushes pending captured messages for the current session (cd-<sessionId>) and triggers server memory extraction.',
  ],
  filesystem: [
    'add_resource supports two workflows: pass remote URL directly OR pass a local path first to get signed upload instructions, then call again with temp_file_id (omitting path).',
    'Never guess parent paths before writing; inspect with list or tree first. Refer to ghost_manual({ ghost_id: "openviking-memory", path: "openviking-guide/MANUAL.md" }) for full workflows.',
  ],
  skills: [
    'add_skill stores portable Agent Skills into viking://~/skills/<name>/ or viking://agent/skills/<name>/. Use ov_read to inspect existing skills before overwriting.',
  ],
  privacy: [
    'When a prompt or file contains {{ov_privacy:...}}, copy the full placeholder verbatim into privacy_resolve({ reference }) without extra surrounding words.',
  ],
  system: [
    'ov_doctor returns non-secret connectivity diagnostics, /health latency, identity settings, session queue counters, and hook guidance.',
  ],
};

const READ_ONLY_TOOLS = new Set(['search', 'find', 'grep', 'glob', 'rule_search', 'session_history', 'read', 'list', 'tree', 'get_acl', 'health', 'list_users', 'list_groups', 'privacy_tree']);
const LOCAL_TOOLS = new Set(['ov_commit', 'ov_context', 'ov_doctor']);
const EXPOSED_TOOLS = new Set(STATIC_CATEGORIES.flatMap((category) => category.tools));
const SESSION_ERROR = /\b(?:session (?:has )?expired|missing (?:mcp )?session(?:[ -]id)?|invalid (?:mcp )?session(?:[ -]id)?|not initialized)\b/i;

const STATIC_TOOL_METADATA = {
  search: {
    description: 'Context-aware OpenViking search across memories, resources, and skills.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        target_uri: { type: 'string' },
        mode: { type: 'string', enum: ['list', 'context'] },
        purpose: { type: 'string', enum: ['chat', 'coding'] },
        session_id: { type: 'string' },
        dedup_turns: { type: 'integer', minimum: 0, maximum: 100 },
        limit: { type: 'integer' },
        max_tokens: { type: 'integer' },
        min_score: { type: 'number' },
        query_expansion: { type: 'string', enum: ['off', 'auto'] },
        rewrite: { type: 'string', enum: ['off', 'auto'] },
        read_content: { type: 'boolean' },
        peer_scope: { type: 'string', enum: ['actor', 'all'] },
      },
      required: ['query'],
    },
  },
  find: {
    description: 'Direct vector/semantic search inside OpenViking without conversational expansion.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        target_uri: { type: 'string' },
        limit: { type: 'integer' },
        min_score: { type: 'number' },
        read_content: { type: 'boolean' },
      },
      required: ['query'],
    },
  },
  grep: {
    description: 'Regex content search under a viking:// root URI.',
    inputSchema: {
      type: 'object',
      properties: {
        uri: { type: 'string' },
        pattern: { type: 'array', items: { type: 'string' } },
        case_insensitive: { type: 'boolean' },
        node_limit: { type: 'integer' },
      },
      required: ['uri', 'pattern'],
    },
  },
  glob: {
    description: 'Glob match viking:// paths under a root URI.',
    inputSchema: {
      type: 'object',
      properties: {
        pattern: { type: 'string' },
        uri: { type: 'string' },
        node_limit: { type: 'integer' },
      },
      required: ['pattern'],
    },
  },
  session_history: {
    description: 'Search, read, or inspect the full saved transcript of the current or specified OpenViking session.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['search', 'read', 'overview'] },
        session: { type: 'string' },
        query: { type: 'string' },
        id: { type: 'string' },
        offset: { type: 'integer', minimum: 0 },
      },
      required: ['action'],
    },
  },
  remember: {
    description: 'Ingest user/assistant messages for structured OpenViking memory extraction.',
    inputSchema: {
      type: 'object',
      properties: {
        messages: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              role: { type: 'string', enum: ['user', 'assistant'] },
              content: { type: 'string' },
            },
            required: ['role', 'content'],
          },
        },
      },
      required: ['messages'],
    },
  },
  forget: {
    description: 'Delete a memory or viking:// entry permanently.',
    inputSchema: {
      type: 'object',
      properties: {
        uri: { type: 'string' },
        recursive: { type: 'boolean' },
      },
      required: ['uri'],
    },
  },
  read: {
    description: 'Read one or more viking:// file URIs.',
    inputSchema: {
      type: 'object',
      properties: {
        uris: { type: 'array', items: { type: 'string' } },
        offset: { type: 'integer', default: 0 },
        limit: { type: 'integer', default: -1 },
      },
      required: ['uris'],
    },
  },
  write: {
    description: 'Create, append, or replace a viking:// text document.',
    inputSchema: {
      type: 'object',
      properties: {
        uri: { type: 'string' },
        content: { type: 'string' },
        mode: { type: 'string', enum: ['replace', 'append', 'create'] },
        wait: { type: 'boolean' },
        timeout: { type: 'number' },
      },
      required: ['uri', 'content'],
    },
  },
  edit: {
    description: 'Edit a viking:// text file with exact string replacement.',
    inputSchema: {
      type: 'object',
      properties: {
        uri: { type: 'string' },
        old_string: { type: 'string' },
        new_string: { type: 'string' },
        replace_all: { type: 'boolean' },
        wait: { type: 'boolean' },
        timeout: { type: 'number' },
      },
      required: ['uri', 'old_string', 'new_string'],
    },
  },
  list: {
    description: 'List directory entries under a viking:// URI.',
    inputSchema: {
      type: 'object',
      properties: {
        uri: { type: 'string' },
        recursive: { type: 'boolean' },
        offset: { type: 'integer' },
        limit: { type: 'integer' },
        sort_by: { type: 'string', enum: ['name', 'mtime'] },
        sort_order: { type: 'string', enum: ['asc', 'desc'] },
      },
      required: ['uri'],
    },
  },
  tree: {
    description: 'Inspect hierarchical tree structure under a viking:// URI.',
    inputSchema: {
      type: 'object',
      properties: {
        uri: { type: 'string' },
        level_limit: { type: 'integer' },
        node_limit: { type: 'integer' },
        include_abstract: { type: 'boolean' },
        offset: { type: 'integer' },
        limit: { type: 'integer' },
      },
    },
  },
  add_resource: {
    description: 'Import a remote URL or uploaded temp_file_id into viking://resources.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        temp_file_id: { type: 'string' },
        description: { type: 'string' },
        to: { type: 'string' },
      },
    },
  },
  download: {
    description: 'Download a viking:// resource URL/content handle.',
    inputSchema: {
      type: 'object',
      properties: { uri: { type: 'string' } },
      required: ['uri'],
    },
  },
  get_acl: {
    description: 'Inspect ACL permissions on a viking:// URI.',
    inputSchema: {
      type: 'object',
      properties: { uri: { type: 'string' } },
      required: ['uri'],
    },
  },
  set_acl: {
    description: 'Update ACL permissions on a viking:// URI.',
    inputSchema: {
      type: 'object',
      properties: {
        uri: { type: 'string' },
        acl: { type: 'object' },
      },
      required: ['uri', 'acl'],
    },
  },
  add_skill: {
    description: 'Upload or install an Agent Skill directory/archive into OpenViking.',
    inputSchema: {
      type: 'object',
      properties: {
        data: { type: 'string' },
        path: { type: 'string' },
        skills: { type: 'array', items: { type: 'string' } },
        target_uri: { type: 'string' },
        list_only: { type: 'boolean' },
      },
    },
  },
  privacy_resolve: {
    description: 'Resolve an {{ov_privacy:...}} token or URI.',
    inputSchema: {
      type: 'object',
      properties: { reference: { type: 'string' } },
      required: ['reference'],
    },
  },
  privacy_tree: {
    description: 'List privacy credential categories/entries.',
    inputSchema: {
      type: 'object',
      properties: { category: { type: 'string' } },
    },
  },
  privacy_upsert: {
    description: 'Create or update fields under a privacy credential slot.',
    inputSchema: {
      type: 'object',
      properties: {
        category: { type: 'string' },
        target_key: { type: 'string' },
        values: { type: 'object' },
      },
      required: ['category', 'target_key', 'values'],
    },
  },
  health: {
    description: 'Check MCP server health.',
    inputSchema: { type: 'object', properties: {} },
  },
  list_groups: {
    description: 'List accessible OpenViking groups.',
    inputSchema: { type: 'object', properties: {} },
  },
  list_users: {
    description: 'List OpenViking tenant users.',
    inputSchema: {
      type: 'object',
      properties: {
        include_credentials: { type: 'boolean' },
        limit: { type: 'integer' },
        page: { type: 'integer' },
        query: { type: 'string' },
      },
    },
  },
  ov_commit: {
    description: 'Flush buffered messages for the current Cindy session (cd-<sessionId>) and trigger OpenViking commit.',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', description: 'Optional Cindy sessionId; defaults to current session.' },
        keep_recent_count: { type: 'integer', minimum: 0, maximum: 50, default: 0 },
      },
    },
  },
  ov_context: {
    description: 'Fetch assembled server session context + latest archive overview for cd-<sessionId>.',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string' },
        token_budget: { type: 'integer', minimum: 1000, maximum: 512000, default: 128000 },
      },
    },
  },
  ov_doctor: {
    description: 'Run non-secret OpenViking diagnostics covering connectivity, identity, workspace peerId, recall stats, and capture queue.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
};

function parseSseMessages(text) {
  const messages = [];
  let dataLines = [];
  function flush() {
    if (dataLines.length === 0) return;
    const raw = dataLines.join('\n').trim();
    dataLines = [];
    if (!raw || raw === '[DONE]') return;
    const parsed = parseMaybeJson(raw);
    if (parsed !== null) messages.push(parsed);
  }
  for (const line of String(text || '').split(/\r\n|\r|\n/)) {
    if (line === '') {
      flush();
      continue;
    }
    if (line.startsWith(':')) continue;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'data') dataLines.push(value);
  }
  flush();
  return messages;
}

function extractMcpResponses(headers, bodyText) {
  const ctype = getHeaderCaseInsensitive(headers, 'content-type').toLowerCase();
  if (ctype.includes('text/event-stream') || String(bodyText || '').trimStart().startsWith('data:')) {
    return parseSseMessages(bodyText);
  }
  const single = parseMaybeJson(bodyText);
  if (!single) return [];
  return Array.isArray(single) ? single : [single];
}

class McpProxyClient {
  constructor() {
    this.config = null;
    this.scope = '';
    this.generation = 0;
    this.initializing = null;
    this.mcpSessionId = '';
    this.nextRpcId = 1;
    this.liveTools = [];
    this.liveToolsFetchedAt = 0;
  }

  setConnection(cfg) {
    const scope = connectionScope(cfg);
    if (this.config && this.scope === scope) return;
    const previous = this.config;
    const previousSession = this.mcpSessionId;
    this.config = cfg;
    this.scope = scope;
    this.generation++;
    this.initializing = null;
    this.mcpSessionId = '';
    this.liveTools = [];
    this.liveToolsFetchedAt = 0;
    // A credential may have changed on the same host. Leave that session to expire.
    if (previousSession && previous && cfg.connectionIdentity !== null &&
        previous.endpoint !== cfg.endpoint) {
      try {
        if (new URL(previous.endpoint).hostname !== new URL(cfg.endpoint).hostname ||
            (previous.connectionIdentity === cfg.connectionIdentity &&
              previous.account === cfg.account && previous.user === cfg.user &&
              previous.sendIdentityHeaders === cfg.sendIdentityHeaders)) {
          void this.closeSession(previous, previousSession);
        }
      } catch {
        // Invalid addresses cannot own a usable session.
      }
    }
  }

  assertConnection(cfg, generation = this.generation) {
    if (!this.config) this.setConnection(cfg);
    else if (generation !== this.generation || this.scope !== connectionScope(cfg)) {
      throw new Error('OpenViking 连接已变更。');
    }
    if (!this.scope) throw new Error('无法确认当前 OpenViking 连接，请检查凭证设置。');
  }

  async postJsonRpc(cfg, payload, { actorPeerId = '', timeoutMs = 15000 } = {}) {
    this.assertConnection(cfg);
    const generation = this.generation;
    const startedAt = Date.now();
    const endpoint = normalizeEndpoint(cfg?.endpoint || '');
    const scope = this.scope;
    const url = resolveOvUrl(cfg, '/mcp');
    const headers = buildOvHeaders(cfg, {
      actorPeerId,
      contentType: 'application/json',
      accept: 'application/json, text/event-stream',
    });
    if (this.mcpSessionId) headers['mcp-session-id'] = this.mcpSessionId;

    let res;
    try {
      res = await cindyRawFetch({
        url,
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        timeoutMs,
      });
    } catch (err) {
      const now = Date.now();
      notifyRemoteActivity({ endpoint, scope, apiPath: '/mcp', ok: false, status: Number(err?.status) || 0, latencyMs: now - startedAt, at: now, transportError: true });
      throw err;
    }
    const now = Date.now();
    const latencyMs = now - startedAt;
    this.assertConnection(cfg, generation);
    if (!res || res.ok === false) {
      const status = (res && res.status) || 0;
      notifyRemoteActivity({ endpoint, scope, apiPath: '/mcp', ok: false, status, latencyMs, at: now, transportError: true });
      const err = new Error((res && res.message) || 'MCP request failed');
      err.status = status;
      throw err;
    }
    if (res.status < 200 || res.status >= 300) {
      notifyRemoteActivity({ endpoint, scope, apiPath: '/mcp', ok: false, status: res.status, latencyMs, at: now });
      const err = new Error(`MCP HTTP ${res.status}: ${String(res.body || '').slice(0, 300)}`);
      err.status = res.status;
      throw err;
    }
    const sid = getHeaderCaseInsensitive(res.headers, 'mcp-session-id');
    if (sid) this.mcpSessionId = sid;
    if (res.status === 202 || !String(res.body || '').trim()) {
      notifyRemoteActivity({ endpoint, scope, apiPath: '/mcp', ok: true, status: res.status, latencyMs, at: now });
      return [];
    }
    const parsed = extractMcpResponses(res.headers, res.body);
    notifyRemoteActivity({ endpoint, scope, apiPath: '/mcp', ok: true, status: res.status, latencyMs, at: now });
    return parsed;
  }

  async ensureSession(cfg, actorPeerId = '', timeoutMs = 10000) {
    this.assertConnection(cfg);
    if (this.initializing) return this.initializing;
    if (this.mcpSessionId) return;
    const job = this.openSession(cfg, actorPeerId, timeoutMs).finally(() => {
      if (this.initializing === job) this.initializing = null;
    });
    this.initializing = job;
    return job;
  }

  async openSession(cfg, actorPeerId, timeoutMs) {
    const generation = this.generation;
    const initId = this.nextRpcId++;
    const msgs = await this.postJsonRpc(
      cfg,
      {
        jsonrpc: '2.0',
        id: initId,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'openviking-memory', version: '1.3.0' },
        },
      },
      { actorPeerId, timeoutMs },
    );
    const initResp = msgs.find((m) => m && m.id === initId) || msgs[0];
    if (initResp && initResp.error) {
      throw new Error(initResp.error.message || 'MCP initialize error');
    }

    this.assertConnection(cfg, generation);
    try {
      await this.postJsonRpc(
        cfg,
        { jsonrpc: '2.0', method: 'notifications/initialized', params: {} },
        { actorPeerId, timeoutMs: 5000 },
      );
    } catch {
      // some proxies accept empty or omit notifications/initialized
    }
  }

  async closeSession(cfg, sid) {
    try {
      const url = resolveOvUrl(cfg, '/mcp');
      const headers = buildOvHeaders(cfg, { contentType: '' });
      headers['mcp-session-id'] = sid;
      await cindyRawFetch({ url, method: 'DELETE', headers, timeoutMs: 2000 });
    } catch {
      // ignore cleanup failures
    }
  }

  async callRpcWithRetry(cfg, method, params, { actorPeerId = '', timeoutMs = 20000 } = {}) {
    this.assertConnection(cfg);
    const generation = this.generation;
    const canReplay = method === 'tools/list' || (method === 'tools/call' && READ_ONLY_TOOLS.has(params?.name));
    for (let attempt = 0; attempt < 2; attempt++) {
      await this.ensureSession(cfg, actorPeerId, Math.min(timeoutMs, 10000));
      this.assertConnection(cfg, generation);
      const rpcId = this.nextRpcId++;
      const sessionId = this.mcpSessionId;
      try {
        const msgs = await this.postJsonRpc(
          cfg,
          { jsonrpc: '2.0', id: rpcId, method, params },
          { actorPeerId, timeoutMs },
        );
        const matched = msgs.find((m) => m && m.id === rpcId) || msgs[msgs.length - 1];
        if (!matched) {
          throw new Error(`Empty MCP response for ${method}`);
        }
        if (matched.error) {
          const msgText = String(matched.error.message || '');
          throw new Error(msgText || 'MCP JSON-RPC error');
        }
        return matched.result;
      } catch (err) {
        this.assertConnection(cfg, generation);
        const sessionLost = (err.status === 404 && Boolean(sessionId)) || SESSION_ERROR.test(String(err.message || ''));
        if (sessionLost && this.mcpSessionId === sessionId) this.mcpSessionId = '';
        if (sessionLost && canReplay && attempt === 0) continue;
        throw err;
      }
    }
  }

  async listLiveTools(cfg, { force = false, actorPeerId = '' } = {}) {
    this.assertConnection(cfg);
    const generation = this.generation;
    if (!force && this.liveTools.length > 0 && Date.now() - this.liveToolsFetchedAt < TOOLS_CACHE_TTL_MS) {
      return { source: 'cache', tools: this.liveTools };
    }
    try {
      const result = await this.callRpcWithRetry(cfg, 'tools/list', {}, { actorPeerId, timeoutMs: 10000 });
      this.assertConnection(cfg, generation);
      const list = result && Array.isArray(result.tools) ? result.tools : [];
      if (list.length > 0) {
        this.liveTools = list;
        this.liveToolsFetchedAt = Date.now();
        return { source: 'live', tools: list };
      }
    } catch (err) {
      return { source: 'fallback', tools: [], error: err instanceof Error ? err.message : String(err) };
    }
    return { source: 'fallback', tools: [] };
  }

  async callServerTool(cfg, name, args, { actorPeerId = '', timeoutMs = 25000 } = {}) {
    return await this.callRpcWithRetry(
      cfg,
      'tools/call',
      { name, arguments: args && typeof args === 'object' ? args : {} },
      { actorPeerId, timeoutMs },
    );
  }
}

function buildToolMap(liveTools = []) {
  const map = new Map();
  for (const [name, meta] of Object.entries(STATIC_TOOL_METADATA)) {
    map.set(name, {
      name,
      description: meta.description,
      inputSchema: meta.inputSchema,
      source: 'local-meta',
    });
  }
  for (const t of liveTools) {
    if (!t || !t.name) continue;
    map.set(t.name, {
      name: t.name,
      description: t.description || map.get(t.name)?.description || '',
      inputSchema: t.inputSchema || map.get(t.name)?.inputSchema || { type: 'object', properties: {} },
      source: 'live-mcp',
    });
  }
  return map;
}

function formatListToolsResult(category, { liveTools = [], liveSource = 'fallback', liveError = '' } = {}) {
  const toolMap = buildToolMap(liveTools);
  const availableNames = (entry) => entry.tools.filter((name) => LOCAL_TOOLS.has(name) || toolMap.get(name)?.source === 'live-mcp');

  if (!category || !String(category).trim()) {
    const categories = STATIC_CATEGORIES.map((c) => ({
      category: c.name,
      count: availableNames(c).length,
      summary: c.summary,
      tools: availableNames(c),
    }));
    return {
      content: [
        {
          type: 'text',
          text:
            `OpenViking 工具类目总览（实时目录状态：${liveSource}${liveError ? ' · ' + liveError : ''}）。\n` +
            '请传 category 调用 list_tools 获取该类目工具参数及 RULES。',
        },
      ],
      structuredContent: {
        liveSource,
        categories,
      },
    };
  }

  const wanted = String(category).trim().toLowerCase();
  const catObj = STATIC_CATEGORIES.find((c) => c.name === wanted);
  if (!catObj) {
    const available = STATIC_CATEGORIES.map((c) => c.name);
    return {
      isError: true,
      content: [
        {
          type: 'text',
          text: `未知类目 "${wanted}"。可用类目：${available.join(', ')}`,
        },
      ],
    };
  }

  const tools = availableNames(catObj).map((n) => toolMap.get(n));
  const rules = CATEGORY_RULES[wanted] || [];
  return {
    content: [
      {
        type: 'text',
        text: `类目 "${wanted}" 共 ${tools.length} 个工具（来源：${liveSource}）。调用前请遵守 RULES：\n- ${rules.join('\n- ')}`,
      },
    ],
    structuredContent: {
      category: wanted,
      rules,
      tools,
    },
  };
}

function schemaError(value, schema, key, root, depth = 0) {
  if (schema === false) return `${key} 不允许传入。`;
  if (!schema || typeof schema !== 'object' || depth > 25) return '';
  const check = (input, rule, label = key) => schemaError(input, rule, label, root, depth + 1);
  if (typeof schema.$ref === 'string' && schema.$ref.startsWith('#/')) {
    const target = schema.$ref.slice(2).split('/').reduce((obj, name) => {
      const part = name.replace(/~1/g, '/').replace(/~0/g, '~');
      return obj && Object.hasOwn(obj, part) ? obj[part] : undefined;
    }, root);
    const error = check(value, target);
    if (error) return error;
  }
  const type = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
  const allowed = Array.isArray(schema.type) ? schema.type : schema.type ? [schema.type] : [];
  if (allowed.length && !allowed.includes(type) && !(allowed.includes('integer') && Number.isInteger(value))) return `${key} 类型应为 ${allowed.join(' / ')}。`;
  const same = (option) => Object.is(value, option) || (typeof option === 'object' && JSON.stringify(value) === JSON.stringify(option));
  if (Array.isArray(schema.enum) && !schema.enum.some(same)) return `${key} 不是允许的取值。`;
  if (Object.hasOwn(schema, 'const') && !same(schema.const)) return `${key} 不是允许的取值。`;
  if (schema.anyOf && !schema.anyOf.some((option) => !check(value, option))) return `${key} 不符合任一参数格式。`;
  if (schema.oneOf && schema.oneOf.filter((option) => !check(value, option)).length !== 1) return `${key} 必须匹配一种参数格式。`;
  for (const rule of schema.allOf || []) {
    const error = check(value, rule);
    if (error) return error;
  }
  if (type === 'object') {
    const properties = schema.properties || {};
    const missing = (schema.required || []).filter((name) => !Object.hasOwn(value, name));
    if (missing.length) return `${key} 缺少必填参数：${missing.join(', ')}。`;
    for (const [name, item] of Object.entries(value)) {
      const rule = Object.hasOwn(properties, name) ? properties[name] : schema.additionalProperties;
      const error = check(item, rule, `${key}.${name}`);
      if (error) return error;
    }
  }
  if (type === 'array') {
    if (value.length < schema.minItems || value.length > schema.maxItems) return `${key} 项数超出允许范围。`;
    for (const [index, item] of value.entries()) {
      const error = check(item, schema.items, `${key}[${index}]`);
      if (error) return error;
    }
  }
  if (type === 'string' && ([...value].length < schema.minLength || [...value].length > schema.maxLength)) return `${key} 长度超出允许范围。`;
  if (type === 'number' && (value < schema.minimum || value > schema.maximum || value <= schema.exclusiveMinimum || value >= schema.exclusiveMaximum)) return `${key} 超出允许范围。`;
  return '';
}

function validateToolArgs(toolName, args, schema) {
  const fails = !args || typeof args !== 'object' || Array.isArray(args)
    ? 'args 必须是 JSON 对象。'
    : schemaError(args, schema, 'args', schema);
  return fails ? { ok: false, message: `工具 "${toolName}"：${fails}` } : { ok: true };
}

function normalizeStartupSearchArgs(args) {
  const mode = String(args.mode || 'context').toLowerCase();
  const limit = Number.isFinite(Number(args.limit)) ? Math.max(1, Math.min(25, Math.round(Number(args.limit)))) : 8;
  const query = String(args.query || '').trim();
  const targetUri = typeof args.target_uri === 'string' && args.target_uri.trim() ? args.target_uri.trim() : undefined;
  return { mode, limit, query, targetUri };
}

module.exports = {
  McpProxyClient,
  STATIC_CATEGORIES,
  CATEGORY_RULES,
  LOCAL_TOOLS,
  EXPOSED_TOOLS,
  STATIC_TOOL_METADATA,
  parseSseMessages,
  buildToolMap,
  formatListToolsResult,
  validateToolArgs,
  normalizeStartupSearchArgs,
  getSessionContext,
};
