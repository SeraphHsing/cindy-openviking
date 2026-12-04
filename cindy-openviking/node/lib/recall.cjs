'use strict';

const crypto = require('node:crypto');
const {
  INLINE_RECALL_DEFAULT_MAX_CHARS,
  RECALLED_POINTER_URI_PREFIX,
  normalizeRecallFallbackMode,
  normalizeUserMessageRecallMode,
  getSearchTailSafetyMs,
  planPrimarySearchBudget,
  compactRecallQuery,
  formatMcpFallbackBlock,
  appendInlineRecall,
  removeAppendedRecall,
} = require('../../recall-policy.js');

const { connectionScope, parseListSetting } = require('./config.cjs');
const {
  estimateTokens,
  tokensToCharsBudget,
  isAckOrFillerQuery,
  applyInputFilters,
  createMemoizedFilterCompiler,
} = require('./input-policy.cjs');
const {
  getSystemStatus,
  listFs,
  readContent,
  listSkills,
  searchContext,
  recallContext,
  findMemories,
} = require('./ov-http.cjs');

const PREWARM_TTL_MS = 20 * 60 * 1000;
const PREWARM_HYDRATE_MAX_FRESH_MS = 5 * 60 * 1000;
const PREWARM_DEFER_AFTER_RECALL_MS = 250;
const FAST_RETRY_MIN_LEFT_MS = 800;
const RECALL_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const FRESH_EXACT_CACHE_TTL_MS = 60 * 1000;
const FRESH_EXACT_REVALIDATE_BUDGET_MS = 300;
const SESSION_RECENT_CACHE_TTL_MS = 30 * 60 * 1000;
const RECALL_CACHE_MAX_ENTRIES = 64;
const PRE_RECALLED_TTL_MS = 5 * 60 * 1000;
const PRE_RECALLED_MAX_ENTRIES = 64;
const USER_MESSAGE_SLASH_COMMAND_RE = /^\/[a-z0-9_-]{1,64}\b/i;
const CINDY_MAX_CONTEXT_CHARS = 28000; // safe margin below Cindy's 32768 JSON wrapper cap
const CINDY_MAX_MEMORY_CHARS = 30000;
const CODING_QUOTA_WEIGHTS = {
  events: 1,
  entities: 2,
  preferences: 1,
  experiences: 1,
  resources: 3,
  skills: 2,
};

function scaleCodingQuotas(limit = 8) {
  const slots = Math.max(1, Math.floor(Number(limit) || 8));
  const order = Object.keys(CODING_QUOTA_WEIGHTS);
  const quotas = Object.fromEntries(order.map((key) => [key, 0]));
  if (slots < order.length) {
    const byWeight = [...order].sort((a, b) => CODING_QUOTA_WEIGHTS[b] - CODING_QUOTA_WEIGHTS[a]);
    for (let i = 0; i < slots; i++) quotas[byWeight[i]] = 1;
    return quotas;
  }
  for (const key of order) quotas[key] = 1;
  const totalWeight = Object.values(CODING_QUOTA_WEIGHTS).reduce((sum, w) => sum + w, 0);
  const ideals = Object.fromEntries(order.map((key) => [key, (slots * CODING_QUOTA_WEIGHTS[key]) / totalWeight]));
  while (order.reduce((sum, key) => sum + quotas[key], 0) < slots) {
    const best = order.reduce((acc, cand) => (ideals[cand] - quotas[cand] > ideals[acc] - quotas[acc] ? cand : acc));
    quotas[best] += 1;
  }
  return quotas;
}

function collectSortedLeafItems(res, prefix = '') {
  const list = res && res.ok && Array.isArray(res.result) ? res.result : [];
  return list
    .filter((item) => item && !item.isDir && (item.rel_path || item.name))
    .map((item) => ({
      rel: String(item.rel_path || item.name).replace(/^\/+/, ''),
      prefix,
      abstract: typeof item.abstract === 'string' ? item.abstract.trim() : '',
      modMs: item.modTime ? (Date.parse(item.modTime) || 0) : 0,
    }));
}

function collectSortedLeafLines(res, { maxCount = 12, prefix = '' } = {}) {
  return collectSortedLeafItems(res, prefix)
    .sort((a, b) => b.modMs - a.modMs)
    .slice(0, maxCount)
    .map((it) => `- ${it.prefix ? it.prefix + '/' : ''}${it.rel}${it.abstract ? ': ' + it.abstract.slice(0, 90) : ''}`);
}

function formatBoundedXmlSection(openTag, closeTag, lines, maxTokens, maxChars) {
  if (!Array.isArray(lines) || lines.length === 0) return '';
  const overheadChars = openTag.length + closeTag.length + 2;
  const overheadTokens = estimateTokens(openTag) + estimateTokens(closeTag) + 2;
  if (maxChars <= overheadChars + 10 || maxTokens <= overheadTokens + 4) return '';
  const kept = [];
  let usedChars = overheadChars;
  let usedTokens = overheadTokens;
  for (const rawLine of lines) {
    const line = sanitizeWrapperTags(rawLine);
    const addChars = line.length + (kept.length > 0 ? 1 : 0);
    const addTokens = estimateTokens(line);
    if (usedChars + addChars > maxChars || usedTokens + addTokens > maxTokens) break;
    kept.push(line);
    usedChars += addChars;
    usedTokens += addTokens;
  }
  return kept.length > 0 ? `${openTag}\n${kept.join('\n')}\n${closeTag}` : '';
}

const AUTH_INVALIDATED = Symbol('AUTH_INVALIDATED');

function isTimeoutMessage(msg) {
  return /timeout|超时|abort/i.test(String(msg || ''));
}

function isFastRetryableFailure(res, localTimedOut) {
  if (localTimedOut || !res || res.ok) return false;
  return !res.status || res.status === 502 || res.status === 503 || res.status === 504;
}

function looksLikeUnknownField(res) {
  if (!res || (res.status !== 400 && res.status !== 422)) return false;
  let raw = '';
  if (typeof res.error === 'string') {
    raw = res.error;
  } else if (typeof res.error?.message === 'string') {
    raw = res.error.message;
  } else if (res.error) {
    try {
      raw = JSON.stringify(res.error);
    } catch {
      raw = String(res.error);
    }
  }
  const msg = raw.toLowerCase();
  return /extra_forbidden|extra inputs are not permitted|unknown field|unrecognized|unexpected keyword|additional properties|peer_scope/.test(msg);
}

function authRejected(response) {
  return response?.status === 401 || response?.status === 403;
}

function raceLocalTimeout(promise, ms) {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve({ timedOut: true, value: null });
      }
    }, Math.max(50, Math.round(Number(ms) || 50)));
    if (typeof timer.unref === 'function') timer.unref();
    Promise.resolve(promise)
      .then((value) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve({ timedOut: false, value });
        }
      })
      .catch((err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve({
            timedOut: false,
            value: {
              ok: false,
              status: 0,
              result: null,
              error: { message: err instanceof Error ? err.message : String(err) },
            },
          });
        }
      });
  });
}

function globToRegex(glob) {
  let re = '^';
  const pat = String(glob || '');
  for (let i = 0; i < pat.length; i++) {
    const ch = pat[i];
    if (ch === '*') {
      if (pat[i + 1] === '*') {
        re += '.*';
        i++;
      } else {
        re += '[^/]*';
      }
    } else if (/[.+?^${}()|[\]\\]/.test(ch)) {
      re += '\\' + ch;
    } else {
      re += ch;
    }
  }
  re += '$';
  return new RegExp(re, 'i');
}

function isBypassed(cfg, { sessionId = '', engine = '', workdir = '' } = {}) {
  const normalizeEngine = (value) => String(value).toLowerCase().replace(/^claude-code$/, 'cc');
  const bypassedEngines = parseListSetting(cfg?.bypassEngines).map(normalizeEngine);
  if (engine && bypassedEngines.includes(normalizeEngine(engine))) {
    return true;
  }
  const patterns = parseListSetting(cfg?.bypassSessionPatterns);
  if (patterns.length === 0) return false;
  const slashDir = typeof workdir === 'string' && workdir.includes('\\') ? workdir.replace(/\\/g, '/') : '';
  const haystacks = [sessionId, workdir, slashDir].filter(Boolean);
  for (const pat of patterns) {
    try {
      const re = globToRegex(pat);
      if (haystacks.some((h) => re.test(String(h)))) return true;
    } catch {
      // ignore invalid user glob
    }
  }
  return false;
}

function sanitizeWrapperTags(body) {
  return String(body || '')
    .replace(/<\/?relevant-memor(?:y|ies)\b[^>]*>/gi, 'legacy-memory-tag')
    .replace(/<\/?openviking-context\b[^>]*>/gi, 'openviking-context-tag');
}

function truncateToBudget(text, maxChars, maxTokens, suffix = '\n... [profile truncated]') {
  let limit = Math.min(text.length, Math.max(40, maxChars - suffix.length));
  let out = text.slice(0, limit).trimEnd() + suffix;
  while (limit > 40 && estimateTokens(out) > maxTokens) {
    limit = Math.max(40, Math.floor(limit * 0.8));
    out = text.slice(0, limit).trimEnd() + suffix;
  }
  return out;
}

function elideProfileText(content, maxChars = 2400, maxTokens = 900) {
  const text = String(content || '').trim();
  if (!text) return '';
  const tokenCharCap = tokensToCharsBudget(text, maxTokens);
  const effectiveCap = Math.max(200, Math.min(maxChars, tokenCharCap || maxChars));
  if (text.length <= effectiveCap && estimateTokens(text) <= maxTokens) return text;
  const lines = text.split('\n');
  if (lines.length <= 12) return truncateToBudget(text, effectiveCap, maxTokens);
  const head = lines.slice(0, 6).join('\n');
  const marker = '\n... [profile middle elided] ...\n';
  const remainingChars = effectiveCap - head.length - marker.length;
  const remainingTokens = maxTokens - estimateTokens(head) - estimateTokens(marker);
  if (remainingChars < 120 || remainingTokens < 40) {
    return truncateToBudget(text, effectiveCap, maxTokens);
  }
  const tailLines = [];
  let usedChars = 0;
  let usedTokens = 0;
  for (let i = lines.length - 1; i >= 6; i--) {
    const costChars = lines[i].length + 1;
    const costTokens = estimateTokens(lines[i]);
    if (usedChars + costChars > remainingChars || usedTokens + costTokens > remainingTokens) break;
    tailLines.unshift(lines[i]);
    usedChars += costChars;
    usedTokens += costTokens;
  }
  if (tailLines.length === 0) return truncateToBudget(text, effectiveCap, maxTokens);
  const candidate = head + marker + tailLines.join('\n');
  return candidate.length <= effectiveCap && estimateTokens(candidate) <= maxTokens
    ? candidate
    : truncateToBudget(candidate, effectiveCap, maxTokens);
}

function inferCindyMemoryType(item, requestedType) {
  if (requestedType && ['user', 'feedback', 'project', 'reference'].includes(requestedType)) {
    return requestedType;
  }
  const uri = String(item?.uri || '').toLowerCase();
  const cat = String(item?.category || item?.type || '').toLowerCase();
  if (uri.includes('/preferences/') || cat === 'preferences' || cat === 'profile') return 'user';
  if (uri.includes('/experiences/') || uri.includes('/cases/') || cat === 'experiences' || cat === 'cases') return 'feedback';
  if (uri.includes('/entities/') || uri.includes('/resources/') || cat === 'entities' || cat === 'resources') return 'reference';
  return 'project';
}

const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'have', 'what', 'when', 'where', 'which', 'about',
  'into', 'please', 'help', 'check', 'make', 'sure', 'could', 'would', 'should', 'can', 'will', 'how', 'why',
  '为什么', '怎么', '如何', '什么', '能否', '可以', '看看', '一下', '这个', '那个', '现在', '目前', '同时',
  '应该', '需要', '必须', '但是', '然后', '或者', '还是', '因为', '所以', '进行', '完成', '测试', '继续',
  '好的', '收到', '如果', '已经', '没有', '显示', '似乎', '之类', '一个', '这样',
]);

function extractRecallKeywords(query = '', serverStats = null) {
  const seen = new Set();
  const out = [];
  const pushTerm = (term) => {
    const clean = typeof term === 'string' ? term.trim() : '';
    if (!clean || clean.length < 2) return;
    const lower = clean.toLowerCase();
    if (STOPWORDS.has(lower) || STOPWORDS.has(clean)) return;
    if (seen.has(lower)) return;
    seen.add(lower);
    out.push(clean.slice(0, 32));
  };

  if (serverStats && typeof serverStats === 'object') {
    for (const k of [serverStats.keywords, serverStats.queries, serverStats.terms]) {
      if (Array.isArray(k)) {
        for (const t of k) pushTerm(t);
      } else if (typeof k === 'string') {
        for (const t of k.split(/[,，\s]+/)) pushTerm(t);
      }
    }
  }

  const text = String(query || '').slice(0, 600);
  for (const m of text.matchAll(/[a-zA-Z0-9][a-zA-Z0-9_.:/-]{1,30}/g)) {
    pushTerm(m[0]);
    if (out.length >= 8) return out;
  }
  const cjkParts = text
    .split(/[\s,，。！？；：、“”‘’（）()\[\]{}<>《》/|\\、·…\d a-zA-Z_.:-]+/)
    .flatMap((chunk) => chunk.split(/(?:能不能|可不可以|是否可以|是不是|有没有|为什么|怎么样|如何|怎么|通过|的方式|方式|可以|应该|需要|已经|正在|并且|另外|同时|然后|但是|如果|或者|还是|因为|所以|让|在|把|将|对|为|与|和|的|了|吗|呢|吧)/))
    .map((p) => p.trim())
    .filter((p) => p && p.length >= 2);
  for (const part of cjkParts) {
    const stripped = part.replace(/^(请|帮我|查看|按|用|从|向|给|去|来|做|看|想)+|(中|里|下|上|后|前|时)+$/g, '');
    const candidate = stripped || part;
    if (candidate.length >= 2) {
      pushTerm(candidate.length > 10 ? candidate.slice(0, 10) : candidate);
    }
    if (out.length >= 8) break;
  }
  return out.slice(0, 8);
}

function buildTriggerReason({ source, fallbackUsed, mcpFallbackReason, cacheMatchKind, rewriteState, hasProfile, error }) {
  if (rewriteState === 'no_relevant') {
    return '服务端 Query Rewrite 判定本轮对话无需注入历史记忆';
  }
  if (fallbackUsed === 'mcp-only') {
    return '已配置为 MCP 按需模式，跳过发前远端检索并提示模型按需调用 MCP（ov_search / ov_read）';
  }
  if (fallbackUsed === 'mcp-fallback') {
    if (mcpFallbackReason === 'budget') {
      return '剩余时间不足，已跳过远端检索并提示模型通过 MCP（ov_search / ov_read）自主检索';
    }
    if (mcpFallbackReason === 'error') {
      return '远端检索不可用，已改为提示模型通过 MCP（ov_search / ov_read）自主检索';
    }
    return '远端检索超时，已改为提示模型通过 MCP（ov_search / ov_read）自主检索';
  }
  if (fallbackUsed === 'budget-guard') {
    if (source === 'cache-6h') {
      if (cacheMatchKind === 'similar') return '剩余时间不足，命中同工作区近邻 6 小时缓存兜底';
      if (cacheMatchKind === 'session-recent') return '剩余时间不足，复用本会话近 30 分钟有效缓存兜底';
      return '剩余时间不足，命中 6 小时本地记忆缓存兜底';
    }
    return '剩余时间不足，跳过远端检索' + (hasProfile ? '，仅注入预热画像' : '');
  }
  if (fallbackUsed === 'filter-skip') {
    return '命中自定义召回过滤规则，跳过远端语义检索' + (hasProfile ? '，仅保留画像预热' : '');
  }
  if (fallbackUsed === 'ack-skip') {
    return '纯确认或寒暄短语，跳过远端语义检索' + (hasProfile ? '，仅保留画像预热' : '');
  }
  if (fallbackUsed === 'short-query') {
    return '用户输入较短，跳过远端语义检索' + (hasProfile ? '，仅保留画像预热' : '');
  }
  if (fallbackUsed === 'timeout-profile') {
    return '远端检索超时，本轮已降级交付预热画像，并在后台补搜缓存';
  }
  if (fallbackUsed === 'cache-6h') {
    if (cacheMatchKind === 'exact-fresh') return '命中 60 秒内精确缓存快速返回，并在后台静默刷新';
    if (cacheMatchKind === 'similar') return '远端检索超时或不可达，命中同工作区近邻 6 小时缓存兜底';
    if (cacheMatchKind === 'session-recent') return '远端检索超时或不可达，复用本会话近 30 分钟有效缓存兜底';
    return '远端搜索超时或不可达，命中 6 小时本地记忆缓存兜底';
  }
  if (fallbackUsed === 'recall') {
    return '上下文检索降级至 /api/v1/search/recall 语义匹配';
  }
  if (fallbackUsed === 'find') {
    return '上下文检索降级至 /api/v1/search/find 记忆向量检索';
  }
  if (source === 'search') {
    return '发送前自动触发语义检索（score >= 0.35 · context/coding）';
  }
  return error ? '远端检索失败，未找到可用缓存' : '本轮未触发语义召回';
}

class PrewarmManager {
  constructor({ onPersist } = {}) {
    this.onPersist = typeof onPersist === 'function' ? onPersist : () => {};
    this.cache = new Map();
    this.inflight = new Map();
    this.peerCache = new Map();
    this.peerInflight = new Map();
    this.pendingTimers = new Map();
    this.pausedTimers = new Map();
    this.userSpaceByEndpoint = new Map();
  }

  cacheKey(cfg) {
    return connectionScope(cfg);
  }

  peerCacheKey(cfg, peerId = '') {
    const scope = connectionScope(cfg);
    const pid = String(peerId || '').trim();
    return scope && pid ? `${scope}:${pid}` : '';
  }

  clearPendingTimer(timerKey) {
    const entry = this.pendingTimers.get(timerKey);
    if (entry) {
      clearTimeout(entry.timer);
      this.pendingTimers.delete(timerKey);
    }
    this.pausedTimers.delete(timerKey);
  }

  pauseScheduledRefreshes() {
    for (const [timerKey, entry] of this.pendingTimers.entries()) {
      clearTimeout(entry.timer);
      this.pausedTimers.set(timerKey, {
        cfg: entry.cfg,
        peerId: entry.peerId,
        kind: entry.kind,
        delayMs: entry.delayMs,
      });
    }
    this.pendingTimers.clear();
  }

  resumeScheduledRefreshes(fallbackDelayMs = PREWARM_DEFER_AFTER_RECALL_MS) {
    if (this.pausedTimers.size === 0) return;
    const entries = Array.from(this.pausedTimers.entries());
    this.pausedTimers.clear();
    for (const [timerKey, entry] of entries) {
      if (!entry.cfg?.enabled || !entry.cfg.recallEnabled) continue;
      if (entry.cfg.isCurrent && !entry.cfg.isCurrent()) continue;
      const delayMs = Math.max(0, Number(fallbackDelayMs) || entry.delayMs || 0);
      this.scheduleTimerEntry(timerKey, { ...entry, delayMs });
    }
  }

  matchesScopeTimerKey(timerKey, scope) {
    return (
      timerKey === `user:${scope}` ||
      timerKey === `peer:${scope}` ||
      timerKey.startsWith(`peer:${scope}:`)
    );
  }

  invalidateScope(scope) {
    this.userSpaceByEndpoint.delete(scope);
    for (const [timerKey, entry] of this.pendingTimers.entries()) {
      if (this.matchesScopeTimerKey(timerKey, scope)) {
        clearTimeout(entry.timer);
        this.pendingTimers.delete(timerKey);
      }
    }
    for (const timerKey of Array.from(this.pausedTimers.keys())) {
      if (this.matchesScopeTimerKey(timerKey, scope)) {
        this.pausedTimers.delete(timerKey);
      }
    }
    for (const map of [this.cache, this.inflight, this.peerCache, this.peerInflight]) {
      for (const key of map.keys()) {
        if (key === scope || key.startsWith(scope + ':')) map.delete(key);
      }
    }
  }

  scheduleTimerEntry(timerKey, { cfg, peerId = '', kind = 'user', delayMs = 0 }) {
    const scopeKey = kind === 'peer' ? this.peerCacheKey(cfg, peerId) : this.cacheKey(cfg);
    if (!scopeKey) return;
    const inflightMap = kind === 'peer' ? this.peerInflight : this.inflight;
    const runRefresh = () => {
      if (cfg.isCurrent && !cfg.isCurrent()) return;
      if (kind === 'peer') void this.refreshPeer(cfg, peerId);
      else void this.refreshUser(cfg, peerId);
    };
    const waitMs = Math.max(0, Math.round(Number(delayMs) || 0));
    if (waitMs <= 0) {
      this.clearPendingTimer(timerKey);
      runRefresh();
      return;
    }
    if (inflightMap.has(scopeKey) || this.pendingTimers.has(timerKey)) return;
    this.pausedTimers.delete(timerKey);
    const timer = setTimeout(() => {
      this.pendingTimers.delete(timerKey);
      runRefresh();
    }, waitMs);
    if (typeof timer.unref === 'function') timer.unref();
    this.pendingTimers.set(timerKey, { timer, cfg, peerId, kind, delayMs: waitMs });
  }

  getSnapshot(cfg, peerId = '') {
    const userEntry = this.cache.get(this.cacheKey(cfg)) || null;
    const pid = String(peerId || '').trim();
    const peerKey = this.peerCacheKey(cfg, pid);
    const peerEntry = peerKey ? (this.peerCache.get(peerKey) || null) : null;
    if (!userEntry && !peerEntry) return null;
    const userText = userEntry?.blockText || '';
    const peerText = peerEntry?.blockText || '';
    const combinedText = userText && peerText
      ? (userText.length + 2 + peerText.length <= 4800 ? `${userText}\n\n${peerText}` : userText)
      : (userText || peerText);
    return {
      fetchedAt: Math.max(userEntry?.fetchedAt || 0, peerEntry?.fetchedAt || 0),
      space: userEntry?.space || peerEntry?.space || 'default',
      peerId: pid || userEntry?.peerId || '',
      blockText: combinedText,
      skillCount: userEntry?.skillCount || 0,
      hasProfile: Boolean(userEntry?.hasProfile),
      workspaceMemoryCount: peerEntry?.memoryCount || 0,
      lastError: userEntry?.lastError || '',
    };
  }

  scheduleRefreshIfStale(cfg, peerId = '', { delayMs = 0 } = {}) {
    if (!cfg?.enabled || !cfg.recallEnabled) return;
    if (cfg.isCurrent && !cfg.isCurrent()) return;
    const key = this.cacheKey(cfg);
    if (!key) return;
    const now = Date.now();

    const entry = this.cache.get(key);
    if (!entry || now - entry.fetchedAt > PREWARM_TTL_MS) {
      this.scheduleTimerEntry(`user:${key}`, { cfg, peerId, kind: 'user', delayMs });
    }

    const pid = String(peerId || '').trim();
    const peerKey = this.peerCacheKey(cfg, pid);
    if (peerKey) {
      const peerEntry = this.peerCache.get(peerKey);
      if (!peerEntry || now - peerEntry.fetchedAt > PREWARM_TTL_MS) {
        this.scheduleTimerEntry(`peer:${peerKey}`, { cfg, peerId: pid, kind: 'peer', delayMs });
      }
    }
  }

  queuePausedRefreshIfStale(cfg, peerId = '', { delayMs = PREWARM_DEFER_AFTER_RECALL_MS } = {}) {
    if (!cfg?.enabled || !cfg.recallEnabled) return;
    if (cfg.isCurrent && !cfg.isCurrent()) return;
    const key = this.cacheKey(cfg);
    if (!key) return;
    const now = Date.now();
    const waitMs = Math.max(0, Math.round(Number(delayMs) || 0));

    const entry = this.cache.get(key);
    if ((!entry || now - entry.fetchedAt > PREWARM_TTL_MS) && !this.inflight.has(key)) {
      this.pausedTimers.set(`user:${key}`, { cfg, peerId, kind: 'user', delayMs: waitMs });
    }

    const pid = String(peerId || '').trim();
    const peerKey = this.peerCacheKey(cfg, pid);
    if (peerKey) {
      const peerEntry = this.peerCache.get(peerKey);
      if ((!peerEntry || now - peerEntry.fetchedAt > PREWARM_TTL_MS) && !this.peerInflight.has(peerKey)) {
        this.pausedTimers.set(`peer:${peerKey}`, { cfg, peerId: pid, kind: 'peer', delayMs: waitMs });
      }
    }
  }

  getFreshOrTrigger(cfg, peerId = '', options = {}) {
    this.scheduleRefreshIfStale(cfg, peerId, options);
    return this.getSnapshot(cfg, peerId);
  }

  async resolveUserSpace(cfg, peerId = '') {
    const epKey = connectionScope(cfg);
    if (this.userSpaceByEndpoint.has(epKey)) return this.userSpaceByEndpoint.get(epKey);

    let fallback = cfg.user || 'default';
    try {
      const st = await getSystemStatus(cfg, 3000);
      if (st.ok && typeof st.result?.user === 'string' && st.result.user.trim()) {
        const resolved = st.result.user.trim();
        this.userSpaceByEndpoint.set(epKey, resolved);
        return resolved;
      }
      const ls = await listFs(cfg, 'viking://user', 3000, { outputOriginal: true });
      if (ls.ok && Array.isArray(ls.result)) {
        const dirs = ls.result
          .filter((e) => e && e.isDir && typeof e.name === 'string')
          .map((e) => e.name.trim())
          .filter((n) => n && !n.startsWith('.') && n !== 'memories' && n !== 'skills');
        if (dirs.includes(fallback)) {
          this.userSpaceByEndpoint.set(epKey, fallback);
          return fallback;
        }
        if (dirs.includes('default')) {
          this.userSpaceByEndpoint.set(epKey, 'default');
          return 'default';
        }
        if (dirs.length === 1) {
          this.userSpaceByEndpoint.set(epKey, dirs[0]);
          return dirs[0];
        }
      }
    } catch {
      // fall back cleanly
    }
    this.userSpaceByEndpoint.set(epKey, fallback);
    return fallback;
  }

  async refresh(cfg, peerId = '') {
    const pid = String(peerId || '').trim();
    await Promise.all([
      this.refreshUser(cfg, pid),
      pid ? this.refreshPeer(cfg, pid) : Promise.resolve(null),
    ]);
    return this.getSnapshot(cfg, pid);
  }

  async refreshPeer(cfg, peerId = '') {
    const pid = String(peerId || '').trim();
    const peerKey = this.peerCacheKey(cfg, pid);
    if (!peerKey) return null;
    if (this.peerInflight.has(peerKey)) return this.peerInflight.get(peerKey);

    const job = (async () => {
      try {
        const space = await this.resolveUserSpace(cfg, pid);
        const prefsUri = `viking://user/${space}/peers/${pid}/memories/preferences`;
        const entitiesUri = `viking://user/${space}/peers/${pid}/memories/entities`;
        const [prefsRes, entitiesRes] = await Promise.all([
          listFs(cfg, prefsUri, 5000, { recursive: true }).catch(() => ({ ok: false })),
          listFs(cfg, entitiesUri, 5000, { recursive: true }).catch(() => ({ ok: false })),
        ]);
        if (this.peerInflight.get(peerKey) !== job) return null;
        if ([prefsRes, entitiesRes].some(authRejected)) {
          this.invalidateScope(connectionScope(cfg));
          return null;
        }
        if (!prefsRes.ok && !entitiesRes.ok) {
          return this.peerCache.get(peerKey) || null;
        }
        const allLines = [
          ...collectSortedLeafItems(prefsRes, 'preferences'),
          ...collectSortedLeafItems(entitiesRes, 'entities'),
        ]
          .sort((a, b) => b.modMs - a.modMs)
          .slice(0, 14)
          .map((it) => `- ${it.prefix}/${it.rel}${it.abstract ? ': ' + it.abstract.slice(0, 90) : ''}`);
        const safePeer = sanitizeWrapperTags(pid).replace(/"/g, "'");
        const blockText = formatBoundedXmlSection(
          `<workspace-memories peer="${safePeer}">`,
          '</workspace-memories>',
          allLines,
          550,
          1500,
        );
        if (this.peerCache.size >= 32) {
          const oldest = this.peerCache.keys().next().value;
          if (oldest) this.peerCache.delete(oldest);
        }
        const entry = {
          fetchedAt: Date.now(),
          space,
          peerId: pid,
          blockText,
          memoryCount: allLines.length,
        };
        this.peerCache.set(peerKey, entry);
        this.onPersist({
          upsertPrewarms: [{ cacheKey: peerKey, kind: 'peer', ...entry }],
        });
        return entry;
      } catch {
        return this.peerCache.get(peerKey) || null;
      } finally {
        if (this.peerInflight.get(peerKey) === job) this.peerInflight.delete(peerKey);
      }
    })();

    this.peerInflight.set(peerKey, job);
    return job;
  }

  async refreshUser(cfg, peerId = '') {
    const key = this.cacheKey(cfg);
    if (this.inflight.has(key)) return this.inflight.get(key);

    const job = (async () => {
      try {
        const space = await this.resolveUserSpace(cfg, peerId);
        const profileUri = `viking://user/${space}/memories/profile.md`;
        const prefsUri = `viking://user/${space}/memories/preferences`;
        const entitiesUri = `viking://user/${space}/memories/entities`;

        const [profileRes, prefsRes, entitiesRes, skillsRes] = await Promise.all([
          readContent(cfg, profileUri, 5000).catch(() => ({ ok: false })),
          listFs(cfg, prefsUri, 5000, { recursive: true }).catch(() => ({ ok: false })),
          listFs(cfg, entitiesUri, 5000, { recursive: true }).catch(() => ({ ok: false })),
          listSkills(cfg, 5000).catch(() => ({ ok: false })),
        ]);
        if (this.inflight.get(key) !== job) return null;
        if ([profileRes, prefsRes, entitiesRes, skillsRes].some(authRejected)) {
          this.invalidateScope(connectionScope(cfg));
          return null;
        }
        if (!profileRes.ok && !prefsRes.ok && !entitiesRes.ok && !skillsRes.ok) {
          return this.cache.get(key) || null;
        }

        const MAX_USER_PREWARM_TOKENS = 1500;
        const MAX_USER_PREWARM_CHARS = 3200;
        const parts = [];
        let usedTokens = 0;
        let usedChars = 0;
        const appendSection = (sec) => {
          if (!sec) return;
          const sep = parts.length > 0 ? 2 : 0;
          const t = estimateTokens(sec);
          if (usedChars + sep + sec.length <= MAX_USER_PREWARM_CHARS && usedTokens + t <= MAX_USER_PREWARM_TOKENS) {
            parts.push(sec);
            usedChars += sep + sec.length;
            usedTokens += t;
          }
        };

        if (profileRes.ok && typeof profileRes.result === 'string' && profileRes.result.trim()) {
          const profBody = sanitizeWrapperTags(elideProfileText(profileRes.result, 2000, 750));
          appendSection(`<user-profile>\n${profBody}\n</user-profile>`);
        }

        const prefLines = collectSortedLeafLines(prefsRes, { maxCount: 12 });
        if (prefLines.length > 0) {
          appendSection(formatBoundedXmlSection(
            '<user-preferences>',
            '</user-preferences>',
            prefLines,
            Math.min(350, MAX_USER_PREWARM_TOKENS - usedTokens),
            Math.min(1100, MAX_USER_PREWARM_CHARS - usedChars - 2),
          ));
        }

        const entityLines = collectSortedLeafLines(entitiesRes, { maxCount: 10 });
        if (entityLines.length > 0) {
          appendSection(formatBoundedXmlSection(
            '<available-memories>',
            '</available-memories>',
            entityLines,
            Math.min(300, MAX_USER_PREWARM_TOKENS - usedTokens),
            Math.min(900, MAX_USER_PREWARM_CHARS - usedChars - 2),
          ));
        }

        const rawSkills = skillsRes.ok
          ? (Array.isArray(skillsRes.result)
              ? skillsRes.result
              : (Array.isArray(skillsRes.result?.skills) ? skillsRes.result.skills : []))
          : [];
        const skillNames = [];
        if (rawSkills.length > 0) {
          const skillLines = rawSkills
            .filter((s) => s && (s.name || s.uri))
            .slice(0, 16)
            .map((s) => {
              const name = String(s.name || s.uri).trim();
              skillNames.push(name);
              const desc = s.description ? ` — ${String(s.description).trim().slice(0, 120)}` : '';
              return `- ${name}${desc}`;
            });
          appendSection(formatBoundedXmlSection(
            '<available-skills>',
            '</available-skills>',
            skillLines,
            Math.min(350, MAX_USER_PREWARM_TOKENS - usedTokens),
            Math.min(1100, MAX_USER_PREWARM_CHARS - usedChars - 2),
          ));
        }

        const entry = {
          fetchedAt: Date.now(),
          space,
          peerId,
          blockText: parts.join('\n\n'),
          skillCount: skillNames.length,
          hasProfile: parts.some((p) => p.startsWith('<user-profile>')),
          lastError: '',
        };
        this.cache.set(key, entry);
        this.onPersist({
          upsertPrewarms: [{ cacheKey: key, kind: 'user', ...entry }],
        });
        return entry;
      } catch (err) {
        if (this.inflight.get(key) !== job) return null;
        const prev = this.cache.get(key) || {
          fetchedAt: Date.now() - PREWARM_TTL_MS + 60000,
          space: 'default',
          peerId,
          blockText: '',
          skillCount: 0,
          hasProfile: false,
        };
        prev.lastError = err instanceof Error ? err.message : String(err);
        this.cache.set(key, prev);
        return prev;
      } finally {
        if (this.inflight.get(key) === job) this.inflight.delete(key);
      }
    })();

    this.inflight.set(key, job);
    return job;
  }

  hydrateFromList(entries = []) {
    if (!Array.isArray(entries)) return;
    const maxHydratedFetchedAt = Date.now() - PREWARM_TTL_MS + PREWARM_HYDRATE_MAX_FRESH_MS;
    for (const item of entries) {
      if (!item || !item.cacheKey || item.blockText === undefined) continue;
      const normalized = Number.isFinite(Number(item.fetchedAt)) && item.fetchedAt > maxHydratedFetchedAt
        ? { ...item, fetchedAt: maxHydratedFetchedAt }
        : item;
      if (normalized.kind === 'peer') {
        if (!this.peerCache.has(normalized.cacheKey)) this.peerCache.set(normalized.cacheKey, normalized);
      } else if (!this.cache.has(normalized.cacheKey)) {
        this.cache.set(normalized.cacheKey, normalized);
      }
    }
  }
}

class RecallManager {
  constructor(prewarmManager) {
    this.prewarm = prewarmManager || new PrewarmManager();
    this.resultCache = new Map();
    this.preRecalledSnapshots = new Map();
    this.bgWarmInFlight = new Set();
    this.peerScopeUnsupportedScopes = new Set();
    this.getCompiledQueryFiltersFromList = createMemoizedFilterCompiler();
    this.auditsBySession = new Map();
    this.latestAudit = null;
    this.activeRecallCount = 0;
    this.inFlightTimedOutSearches = 0;
  }

  hasInFlightRecallNetwork() {
    return this.activeRecallCount > 0 || this.inFlightTimedOutSearches > 0;
  }

  schedulePrewarmAfterIdle(cfg, peerId = '', { delayMs = 0, allowColdPeerDuringLateHttp = false } = {}) {
    const pid = String(peerId || '').trim();
    const peerKey = pid && typeof this.prewarm.peerCacheKey === 'function'
      ? this.prewarm.peerCacheKey(cfg, pid)
      : '';
    const isColdPeer = Boolean(peerKey && this.prewarm.peerCache && !this.prewarm.peerCache.has(peerKey));
    const shouldDefer = this.activeRecallCount > 0 || (
      this.inFlightTimedOutSearches > 0 && !(allowColdPeerDuringLateHttp && isColdPeer)
    );
    if (shouldDefer) {
      if (typeof this.prewarm.queuePausedRefreshIfStale === 'function') {
        this.prewarm.queuePausedRefreshIfStale(cfg, peerId, { delayMs: Math.max(delayMs, PREWARM_DEFER_AFTER_RECALL_MS) });
      }
      return;
    }
    if (typeof this.prewarm.scheduleRefreshIfStale === 'function') {
      this.prewarm.scheduleRefreshIfStale(cfg, peerId, { delayMs });
    }
  }

  getCompiledQueryFilters(cfg) {
    return this.getCompiledQueryFiltersFromList(cfg?.recallQueryFilters);
  }

  hydrate({ audits = [], resultCache = [], prewarms = [] } = {}) {
    if (Array.isArray(audits)) {
      for (const item of audits) {
        if (item && item.sessionId) {
          this.auditsBySession.set(item.sessionId, item);
          if (!this.latestAudit || (item.ts || 0) >= (this.latestAudit.ts || 0)) {
            this.latestAudit = item;
          }
        }
      }
    }
    if (Array.isArray(resultCache)) {
      const now = Date.now();
      for (const entry of resultCache) {
        if (entry && entry.key && entry.expiresAt > now) {
          this.resultCache.set(entry.key, entry);
        }
      }
    }
    this.prewarm.hydrateFromList(prewarms);
  }

  getAudit(sessionId = '') {
    return sessionId ? this.auditsBySession.get(sessionId) || null : this.latestAudit;
  }

  storeAudit(audit) {
    if (audit.sessionId && (this.getAudit(audit.sessionId)?.ts || 0) > audit.ts) return;
    if (audit.sessionId) this.auditsBySession.set(audit.sessionId, audit);
    if (!this.latestAudit || this.latestAudit.ts <= audit.ts) this.latestAudit = audit;
  }

  putCache(key, items, renderedText, meta = {}) {
    if (this.resultCache.size >= RECALL_CACHE_MAX_ENTRIES) {
      const oldestKey = this.resultCache.keys().next().value;
      if (oldestKey) this.resultCache.delete(oldestKey);
    }
    const entry = {
      key,
      scope: meta.scope || '',
      peerScope: meta.peerScope || 'all',
      peerId: meta.peerId || '',
      ovSessionId: meta.ovSessionId || '',
      keywords: Array.isArray(meta.keywords) ? meta.keywords.map((k) => String(k).toLowerCase()) : [],
      items,
      renderedText,
      expiresAt: Date.now() + RECALL_CACHE_TTL_MS,
      cachedAt: Date.now(),
    };
    this.resultCache.set(key, entry);
    return entry;
  }

  getValidCache(key) {
    const hit = this.resultCache.get(key);
    if (!hit) return null;
    if (hit.expiresAt <= Date.now()) {
      this.resultCache.delete(key);
      return null;
    }
    return hit;
  }

  findFallbackCache(cfg, ovSessionId, peerId, query, exactKey) {
    const exact = this.getValidCache(exactKey);
    if (exact) return { entry: exact, kind: 'exact' };

    const scope = connectionScope(cfg);
    if (!scope) return null;
    const wantPeerScope = cfg?.recallPeerScope === 'actor' ? 'actor' : 'all';
    const now = Date.now();
    const queryKeywords = new Set(extractRecallKeywords(query).map((k) => k.toLowerCase()));

    let bestSimilar = null;
    let bestOverlap = 0;
    let bestSessionRecent = null;

    for (const [key, entry] of this.resultCache.entries()) {
      if (!entry || entry.expiresAt <= now) {
        this.resultCache.delete(key);
        continue;
      }
      const entryScope = entry.scope || (key.startsWith(scope + ':') ? scope : '');
      if (entryScope !== scope) continue;
      if ((entry.peerScope || 'all') !== wantPeerScope) continue;
      if ((entry.peerId || '') !== (peerId || '')) continue;
      if (!entry.renderedText && (!Array.isArray(entry.items) || entry.items.length === 0)) continue;

      if (queryKeywords.size > 0 && Array.isArray(entry.keywords) && entry.keywords.length > 0) {
        let overlap = 0;
        for (const kw of entry.keywords) {
          if (queryKeywords.has(kw)) overlap++;
        }
        if (overlap > 0 && (overlap > bestOverlap || (overlap === bestOverlap && (entry.cachedAt || 0) > (bestSimilar?.cachedAt || 0)))) {
          bestOverlap = overlap;
          bestSimilar = entry;
        }
      }

      if (ovSessionId && entry.ovSessionId === ovSessionId && now - (entry.cachedAt || 0) <= SESSION_RECENT_CACHE_TTL_MS) {
        if (!bestSessionRecent || (entry.cachedAt || 0) > (bestSessionRecent.cachedAt || 0)) {
          bestSessionRecent = entry;
        }
      }
    }

    if (bestSimilar) return { entry: bestSimilar, kind: 'similar' };
    if (bestSessionRecent) return { entry: bestSessionRecent, kind: 'session-recent' };
    return null;
  }

  captureInFlightSearchForCache(cfg, searchPromise, cacheKey, meta = {}, query = '') {
    if (!cacheKey || this.bgWarmInFlight.has(cacheKey)) return;
    if (cfg?.isCurrent && !cfg.isCurrent()) return;
    this.bgWarmInFlight.add(cacheKey);
    void Promise.resolve(searchPromise)
      .then((res) => {
        if (cfg?.isCurrent && !cfg.isCurrent()) return;
        if (this.invalidateOnAuthError(cfg, res)) return;
        if (!res?.ok || !res.result) return;
        const r = res.result;
        const rw = String(r.stats?.rewrite || '').toLowerCase();
        if (rw === 'no_relevant') return;
        const rendered = String(r.digest || '').trim() || String(r.rendered || '').trim();
        const list = Array.isArray(r.entries) ? r.entries : [];
        if (rendered || list.length > 0) {
          this.putCache(cacheKey, list, rendered, {
            ...meta,
            keywords: extractRecallKeywords(query, r.stats && typeof r.stats === 'object' ? r.stats : null),
          });
        }
      })
      .catch(() => {})
      .finally(() => {
        this.bgWarmInFlight.delete(cacheKey);
      });
  }

  warmSearchCacheInBackground(cfg, searchBody, peerId, cacheKey, meta = {}, query = '') {
    if (!cacheKey || this.bgWarmInFlight.has(cacheKey)) return;
    if (cfg?.isCurrent && !cfg.isCurrent()) return;
    this.captureInFlightSearchForCache(cfg, searchContext(cfg, searchBody, peerId, 6000), cacheKey, meta, query);
  }

  buildSearchCacheKey(cfg, ovSessionId, peerId, query) {
    const q = String(query || '').trim().toLowerCase().slice(0, 200);
    const peerScope = cfg?.recallPeerScope === 'actor' ? 'actor' : 'all';
    return `${connectionScope(cfg)}:${JSON.stringify([peerScope, peerId, ovSessionId, q])}`;
  }

  invalidateOnAuthError(cfg, reply) {
    if (!authRejected(reply)) return false;
    const scope = connectionScope(cfg);
    for (const key of this.resultCache.keys()) if (key.startsWith(scope + ':')) this.resultCache.delete(key);
    for (const [token, snap] of this.preRecalledSnapshots.entries()) {
      if (!scope || snap.scope === scope) this.preRecalledSnapshots.delete(token);
    }
    this.prewarm.invalidateScope(scope);
    return true;
  }

  putPreRecalledSnapshot({ sessionId, scope, workdir, workdirIsLocal, items, body, count }) {
    const now = Date.now();
    for (const [key, entry] of this.preRecalledSnapshots.entries()) {
      if (entry.expiresAt <= now) this.preRecalledSnapshots.delete(key);
    }
    while (this.preRecalledSnapshots.size >= PRE_RECALLED_MAX_ENTRIES) {
      const oldest = this.preRecalledSnapshots.keys().next().value;
      if (!oldest) break;
      this.preRecalledSnapshots.delete(oldest);
    }
    const token = crypto.randomBytes(4).toString('hex');
    const uris = Array.isArray(items)
      ? items.map((it) => String(it?.uri || '').trim()).filter(Boolean)
      : [];
    this.preRecalledSnapshots.set(token, {
      token,
      sessionId,
      scope,
      workdir,
      workdirIsLocal,
      uris,
      body: String(body || ''),
      count: Math.max(1, Number(count) || uris.length || 1),
      createdAt: now,
      expiresAt: now + PRE_RECALLED_TTL_MS,
    });
    return token;
  }

  getPreRecalledSnapshot(token, { sessionId, scope, workdir, workdirIsLocal }) {
    const key = String(token || '').trim();
    if (!key) return null;
    const entry = this.preRecalledSnapshots.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= Date.now()) {
      this.preRecalledSnapshots.delete(key);
      return null;
    }
    if (!sessionId || !scope || entry.sessionId !== sessionId || entry.scope !== scope ||
      entry.workdir !== workdir || (entry.workdirIsLocal != null && entry.workdirIsLocal !== workdirIsLocal)) return null;
    return entry;
  }

  formatInlineMemoryBody(renderedText, items = [], { maxItemChars = 280, maxTotalChars = 12000 } = {}) {
    const lines = [];
    if (Array.isArray(items) && items.length > 0) {
      for (const it of items) {
        if (!it || typeof it !== 'object') continue;
        const uri = String(it.uri || '').trim();
        const rawText = String(it.abstract || it.overview || it.text || it.content || '').replace(/\s+/g, ' ').trim();
        const clipped = rawText.length > maxItemChars ? rawText.slice(0, maxItemChars - 1).trimEnd() + '…' : rawText;
        const line = uri && clipped ? `- [${uri}] ${clipped}` : (clipped ? `- ${clipped}` : (uri ? `- [${uri}]` : ''));
        if (line) lines.push(line);
      }
    }
    let body = lines.join('\n').trim();
    if (!body && renderedText) {
      body = sanitizeWrapperTags(String(renderedText))
        .replace(/<\/?(?:openviking-context|relevant-memor(?:y|ies)|memory)\b[^>]*>/gi, '')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
    }
    if (!body) return '';
    if (body.length > maxTotalChars) {
      body = body.slice(0, Math.max(0, maxTotalChars - 18)).trimEnd() + '\n... [已按预算截断]';
    }
    return body;
  }

  formatContextBlock(renderedText, items = [], maxChars = 12000) {
    let body = String(renderedText || '').trim();
    if (!body && Array.isArray(items) && items.length > 0) {
      body = items
        .map((it) => {
          const uri = it.uri ? `[${it.uri}] ` : '';
          const txt = String(it.text || it.content || it.abstract || it.overview || '').trim();
          return `- ${uri}${txt}`;
        })
        .filter((line) => line.length > 3)
        .join('\n');
    }
    if (!body) return '';
    body = sanitizeWrapperTags(body);
    if (body.length > maxChars) {
      body = body.slice(0, maxChars - 24).trimEnd() + '\n... [context truncated]';
    }
    return [
      '<openviking-context>',
      'Relevant memory from OpenViking (historical context from past sessions/notes; verify against current files and use ov_search / ov_read when deeper details are needed).',
      body,
      '</openviking-context>',
    ].join('\n');
  }

  /**
   * 2-second hard-capped recall path for Cindy `will-compose-context`.
   */
  async recallForContext({
    cfg,
    sessionId = '',
    ovSessionId = '',
    text = '',
    peerId = '',
    engine = '',
    workdir = '',
    budgetMs = 1500,
    recordAudit = true,
    _inlineOnly = false,
    hasUploadedSessionMessages = true,
    prewarmDeferMs = PREWARM_DEFER_AFTER_RECALL_MS,
  } = {}) {
    const startedAt = Date.now();
    if (!cfg?.enabled || !cfg.recallEnabled || !connectionScope(cfg)) {
      return { action: 'allow', blocks: [], audit: null };
    }
    if (isBypassed(cfg, { sessionId, engine, workdir })) {
      return { action: 'allow', blocks: [], audit: null };
    }

    this.activeRecallCount++;
    if (typeof this.prewarm.pauseScheduledRefreshes === 'function') {
      this.prewarm.pauseScheduledRefreshes();
    }
    const prewarmEntry = _inlineOnly ? null : typeof this.prewarm.getSnapshot === 'function'
      ? this.prewarm.getSnapshot(cfg, peerId)
      : this.prewarm.getFreshOrTrigger(cfg, peerId);
    let authInvalidated = false;
    let pendingTimedOutHttp = null;
    const guardAuth = (resp) => {
      if (resp && this.invalidateOnAuthError(cfg, resp)) {
        authInvalidated = true;
        throw AUTH_INVALIDATED;
      }
    };
    try {
    const rawQuery = String(text || '').trim();
    let query = rawQuery;
    let droppedByFilter = false;
    const compiledQueryFilters = this.getCompiledQueryFilters(cfg);
    if (compiledQueryFilters.length > 0) {
      const filtered = applyInputFilters(query, compiledQueryFilters, { role: 'user' });
      if (filtered.dropped) {
        droppedByFilter = true;
      } else {
        query = filtered.text;
      }
    }
    const hardLimit = Math.min(Number(cfg.recallMaxContentChars) || 12000, CINDY_MAX_CONTEXT_CHARS);
    const prewarmChars = prewarmEntry && prewarmEntry.blockText ? prewarmEntry.blockText.length : 0;
    const recallCharCap = Math.max(1500, hardLimit - prewarmChars - 300);

    const fallbackMode = normalizeRecallFallbackMode(cfg?.recallFallbackMode);
    const useCacheFallback = !_inlineOnly && fallbackMode === 'cache';
    const cacheKey = this.buildSearchCacheKey(cfg, ovSessionId, peerId, query);
    const scope = connectionScope(cfg);
    const peerScope = cfg.recallPeerScope === 'actor' ? 'actor' : 'all';
    const cacheMeta = { scope, peerScope, peerId, ovSessionId, keywords: extractRecallKeywords(query) };

    const exactHit = useCacheFallback ? this.getValidCache(cacheKey) : null;
    const hasFreshExact = Boolean(
      useCacheFallback &&
      exactHit &&
      (Date.now() - (exactHit.cachedAt || 0)) <= FRESH_EXACT_CACHE_TTL_MS &&
      (exactHit.renderedText || (Array.isArray(exactHit.items) && exactHit.items.length > 0)),
    );
    const { reqTimeout, basePrimaryBudget, primaryBudget } = planPrimarySearchBudget({
      workerBudgetMs: budgetMs,
      configTimeoutMs: cfg.recallTimeoutMs,
      fallbackMode,
      hasFreshExact,
      freshRevalidateBudgetMs: FRESH_EXACT_REVALIDATE_BUDGET_MS,
    });
    let source = 'none';
    let fallbackUsed = '';
    let mcpFallbackReason = '';
    let cacheMatchKind = '';
    let renderedText = '';
    let items = [];
    let errorMsg = '';
    let serverStats = null;
    let rewriteState = '';

    const isAck = !droppedByFilter && isAckOrFillerQuery(query);
    if (!droppedByFilter && query.length >= 2 && !isAck && fallbackMode !== 'mcp-only' && reqTimeout > 250) {
      const usePeerScope = cfg.recallPeerScope === 'actor' && !this.peerScopeUnsupportedScopes.has(scope);
      const searchQuery = compactRecallQuery(query);
      const attachSessionDedup = Boolean(ovSessionId && hasUploadedSessionMessages !== false);
      const searchBody = {
        query: searchQuery,
        mode: 'context',
        purpose: 'coding',
        quotas: scaleCodingQuotas(cfg.recallLimit || 8),
        max_tokens: Number(cfg.recallMaxTokens) || 1600,
        score_threshold: 0.35,
        // Disable 5s expansion fuse inside Cindy's 2s hook unless rewrite is explicitly requested.
        query_expansion: 'off',
        rewrite: cfg.recallRewrite ? 'auto' : 'off',
        ...(usePeerScope ? { peer_scope: 'actor' } : {}),
        ...(attachSessionDedup ? { session_id: ovSessionId, dedup_turns: 5 } : {}),
      };

      let effectiveSearchBody = searchBody;
      const computeHttpTimeoutMs = (localBudget) => (
        useCacheFallback
          ? Math.max(6000, localBudget + 2000)
          : Math.max(1000, localBudget + 150)
      );
      let searchPromise = searchContext(cfg, effectiveSearchBody, peerId, computeHttpTimeoutMs(basePrimaryBudget));
      let raced = await raceLocalTimeout(searchPromise, primaryBudget);
      pendingTimedOutHttp = raced.timedOut ? searchPromise : null;
      let res = raced.timedOut
        ? { ok: false, status: 0, result: null, error: { message: `请求超时(${primaryBudget}ms)` } }
        : (raced.value || { ok: false, status: 0, result: null, error: { message: 'Empty response' } });
      if (!raced.timedOut && usePeerScope && looksLikeUnknownField(res)) {
        this.peerScopeUnsupportedScopes.add(scope);
        const downgradedBody = { ...searchBody };
        delete downgradedBody.peer_scope;
        effectiveSearchBody = downgradedBody;
        const leftAfterReject = reqTimeout - (Date.now() - startedAt);
        if (leftAfterReject >= 220) {
          const retryBudget = Math.max(200, leftAfterReject - 20);
          searchPromise = searchContext(cfg, effectiveSearchBody, peerId, computeHttpTimeoutMs(retryBudget));
          raced = await raceLocalTimeout(searchPromise, retryBudget);
          pendingTimedOutHttp = raced.timedOut ? searchPromise : null;
          res = raced.timedOut
            ? { ok: false, status: 0, result: null, error: { message: `请求超时(${retryBudget}ms)` } }
            : (raced.value || { ok: false, status: 0, result: null, error: { message: 'Empty response' } });
        }
      }
      if (!raced.timedOut) guardAuth(res);
      if (!(res.ok && res.result)) {
        const retryLeftMs = reqTimeout - (Date.now() - startedAt);
        if (isFastRetryableFailure(res, raced.timedOut) && retryLeftMs >= FAST_RETRY_MIN_LEFT_MS) {
          const retryBudget = Math.max(200, retryLeftMs - getSearchTailSafetyMs(fallbackMode));
          searchPromise = searchContext(cfg, effectiveSearchBody, peerId, computeHttpTimeoutMs(retryBudget));
          raced = await raceLocalTimeout(searchPromise, retryBudget);
          pendingTimedOutHttp = raced.timedOut ? searchPromise : null;
          res = raced.timedOut
            ? { ok: false, status: 0, result: null, error: { message: `请求超时(${retryBudget}ms)` } }
            : (raced.value || { ok: false, status: 0, result: null, error: { message: 'Empty response' } });
          if (!raced.timedOut) guardAuth(res);
        }
      }
      if (res.ok && res.result) {
        source = 'search';
        const r = res.result;
        serverStats = r.stats && typeof r.stats === 'object' ? r.stats : null;
        rewriteState = String(r.stats?.rewrite || '').toLowerCase();
        if (rewriteState !== 'no_relevant') {
          renderedText = String(r.digest || '').trim() || String(r.rendered || '').trim();
          items = Array.isArray(r.entries) ? r.entries : [];
        }
        if (renderedText || items.length > 0) {
          this.putCache(cacheKey, items, renderedText, { ...cacheMeta, keywords: extractRecallKeywords(query, serverStats) });
        }
      } else if (raced.timedOut && hasFreshExact) {
        source = 'cache-6h';
        fallbackUsed = 'cache-6h';
        cacheMatchKind = 'exact-fresh';
        items = exactHit.items || [];
        renderedText = exactHit.renderedText || '';
        this.captureInFlightSearchForCache(cfg, searchPromise, cacheKey, cacheMeta, query);
      } else {
        errorMsg = res.error?.message || `HTTP ${res.status || 0}`;
        const timedOut = raced.timedOut || isTimeoutMessage(errorMsg);
        const elapsed = Date.now() - startedAt;
        const leftMs = reqTimeout - elapsed;
        if (!raced.timedOut && leftMs >= 420 && (!res.status || res.status === 404 || res.status === 405 || res.status === 422 || res.status >= 500)) {
          const recBudget = Math.max(300, leftMs - 20);
          const recRaced = await raceLocalTimeout(
            recallContext(
              cfg,
              { query: searchQuery, max_chars: recallCharCap, min_score: 0.35, render: true },
              peerId,
              recBudget,
            ),
            recBudget,
          );
          const recRes = recRaced.timedOut ? null : recRaced.value;
          guardAuth(recRes);
          if (recRes && recRes.ok && recRes.result) {
            source = 'recall';
            fallbackUsed = 'recall';
            renderedText = String(recRes.result.rendered || '').trim();
            items = Array.isArray(recRes.result.entries) ? recRes.result.entries : [];
            if (renderedText || items.length > 0) this.putCache(cacheKey, items, renderedText, cacheMeta);
          }
        }
        if (source === 'none' && !raced.timedOut) {
          const finalLeft = reqTimeout - (Date.now() - startedAt);
          if (finalLeft >= 400) {
            const findBudget = Math.max(300, finalLeft - 20);
            const findRaced = await raceLocalTimeout(
              findMemories(
                cfg,
                { query: searchQuery, target_uri: 'viking://~/memories', limit: cfg.recallLimit || 8, read_content: true },
                peerId,
                findBudget,
              ),
              findBudget,
            );
            const findRes = findRaced.timedOut ? null : findRaced.value;
            guardAuth(findRes);
            if (findRes && findRes.ok && findRes.result) {
              source = 'find';
              fallbackUsed = 'find';
              const list = findRes.result.memories || findRes.result.entries || findRes.result.items || [];
              items = Array.isArray(list) ? list : [];
              if (items.length > 0) this.putCache(cacheKey, items, '', cacheMeta);
            }
          }
        }
        if (source === 'none') {
          if (useCacheFallback) {
            const hit = this.findFallbackCache(cfg, ovSessionId, peerId, query, cacheKey);
            if (hit) {
              source = 'cache-6h';
              fallbackUsed = 'cache-6h';
              cacheMatchKind = hit.kind;
              items = hit.entry.items || [];
              renderedText = hit.entry.renderedText || '';
            } else if (timedOut && prewarmEntry?.blockText) {
              fallbackUsed = 'timeout-profile';
            }
            if (raced.timedOut) {
              this.captureInFlightSearchForCache(cfg, searchPromise, cacheKey, cacheMeta, query);
            } else if (timedOut) {
              this.warmSearchCacheInBackground(cfg, effectiveSearchBody, peerId, cacheKey, cacheMeta, query);
            }
          } else {
            fallbackUsed = 'mcp-fallback';
            mcpFallbackReason = timedOut ? 'timeout' : 'error';
          }
        }
      }
    } else {
      fallbackUsed = droppedByFilter
        ? 'filter-skip'
        : (isAck ? 'ack-skip' : (query.length < 2 ? 'short-query' : (fallbackMode === 'mcp-only' ? 'mcp-only' : 'budget-guard')));
      if (fallbackUsed === 'mcp-only') {
        mcpFallbackReason = 'on-demand';
      } else if (fallbackUsed === 'budget-guard') {
        if (useCacheFallback) {
          const hit = this.findFallbackCache(cfg, ovSessionId, peerId, query, cacheKey);
          if (hit) {
            source = 'cache-6h';
            cacheMatchKind = hit.kind;
            items = hit.entry.items || [];
            renderedText = hit.entry.renderedText || '';
          }
        } else {
          fallbackUsed = 'mcp-fallback';
          mcpFallbackReason = 'budget';
        }
      }
    }

    const blocks = [];
    let totalChars = 0;

    if (prewarmEntry && prewarmEntry.blockText) {
      const blockText = prewarmEntry.blockText.slice(0, 4800);
      blocks.push({ id: 'openviking-profile', text: blockText });
      totalChars += blockText.length;
    }

    const memBlockText = this.formatContextBlock(renderedText, items, Math.min(recallCharCap, CINDY_MAX_CONTEXT_CHARS - totalChars));
    if (memBlockText && totalChars + memBlockText.length <= CINDY_MAX_CONTEXT_CHARS) {
      blocks.push({ id: 'openviking-memory', text: memBlockText });
      totalChars += memBlockText.length;
    }

    if (!_inlineOnly && (fallbackUsed === 'mcp-fallback' || fallbackUsed === 'mcp-only')) {
      const mcpHintText = formatMcpFallbackBlock({
        reason: mcpFallbackReason || 'timeout',
        hasProfile: Boolean(prewarmEntry && prewarmEntry.blockText),
      });
      if (mcpHintText && totalChars + mcpHintText.length <= CINDY_MAX_CONTEXT_CHARS) {
        blocks.push({ id: 'openviking-mcp-fallback', text: mcpHintText });
        totalChars += mcpHintText.length;
      }
    }

    const keywords = extractRecallKeywords(query, serverStats);
    const rewrittenQuery = String(serverStats?.rewritten_query || serverStats?.rewrittenQuery || '').trim();
    const triggerReason = buildTriggerReason({
      source,
      fallbackUsed,
      mcpFallbackReason,
      cacheMatchKind,
      rewriteState,
      hasProfile: Boolean(prewarmEntry && prewarmEntry.blockText),
      error: errorMsg,
    });

    const fullMemory = this.formatContextBlock(renderedText, items, Infinity);
    const sentMemory = blocks.find((block) => block.id === 'openviking-memory')?.text || '';
    const memoryTruncated = Boolean(fullMemory && sentMemory && sentMemory.length < fullMemory.length);
    const normalizedItems = items.slice(0, 25).map((it) => {
      const uri = String(it.uri || '');
      const preview = String(it.text || it.content || it.abstract || it.overview || uri || '').slice(0, 160);
      const score = typeof it.score === 'number' ? Number(it.score.toFixed(3)) : null;
      const detail = String(it.detail || it.tier || '');
      const haystack = `${uri}\n${preview}`.toLowerCase();
      const matchedKeywords = keywords.filter((kw) => haystack.includes(kw.toLowerCase()));
      const reason = [it.match_reason, it.reason]
        .find((value) => typeof value === 'string' && value.trim())?.trim() || '';
      let injection = 'unknown';
      if (mentionsUri(sentMemory, uri)) {
        injection = 'submitted';
      } else if (mentionsUri(fullMemory, uri)) {
        injection = 'budget';
      } else if (sentMemory) {
        const snippet = String(it.abstract || it.overview || it.text || it.content || '').trim().slice(0, 32);
        const basename = uri.split('/').filter(Boolean).pop() || '';
        if (!memoryTruncated || (snippet.length >= 6 && sentMemory.includes(snippet)) || (basename.length >= 4 && sentMemory.includes(basename))) {
          injection = 'submitted';
        } else {
          injection = 'budget';
        }
      }
      return {
        uri,
        category: String(it.category || it.type || 'memory'),
        score,
        detail,
        matchedKeywords,
        reason,
        injection,
        preview,
      };
    });

    const audit = {
      ts: Date.now(),
      startedAt,
      sessionId,
      ovSessionId,
      peerId,
      trigger: 'will-compose-context',
      triggerReason,
      keywords,
      rewrittenQuery,
      rewrite: cfg.recallRewrite ? 'auto' : 'off',
      latencyMs: Date.now() - startedAt,
      source,
      fallbackUsed,
      error: errorMsg,
      count: normalizedItems.length,
      blockChars: totalChars,
      estimatedTokens: estimateTokens(blocks.map((b) => b.text).join('\n')),
      hasProfile: Boolean(prewarmEntry && prewarmEntry.blockText),
      memoryDelivered: Boolean(sentMemory),
      queryPreview: query.slice(0, 140),
      items: normalizedItems,
    };

    if (recordAudit) this.storeAudit(audit);

    const out = {
      action: blocks.length > 0 ? 'context' : 'allow',
      blocks,
      audit,
    };
    if (_inlineOnly) {
      out._raw = {
        renderedText,
        items,
        source,
        fallbackUsed,
        rewriteState,
        errorMsg,
        keywords,
        rewrittenQuery,
        startedAt,
      };
    }
    return out;
    } catch (err) {
      if (err === AUTH_INVALIDATED) return { action: 'allow', blocks: [], audit: null };
      throw err;
    } finally {
      this.activeRecallCount = Math.max(0, this.activeRecallCount - 1);
      const schedulePostRecallPrewarm = () => {
        if (this.activeRecallCount > 0 || this.inFlightTimedOutSearches > 0) return;
        if (typeof this.prewarm.resumeScheduledRefreshes === 'function') {
          this.prewarm.resumeScheduledRefreshes(prewarmDeferMs);
        }
        if (!_inlineOnly && !authInvalidated && typeof this.prewarm.scheduleRefreshIfStale === 'function') {
          this.prewarm.scheduleRefreshIfStale(cfg, peerId, { delayMs: prewarmDeferMs });
        }
      };
      if (pendingTimedOutHttp) {
        this.inFlightTimedOutSearches++;
        Promise.resolve(pendingTimedOutHttp)
          .catch(() => null)
          .finally(() => {
            this.inFlightTimedOutSearches = Math.max(0, this.inFlightTimedOutSearches - 1);
            schedulePostRecallPrewarm();
          });
      } else {
        schedulePostRecallPrewarm();
      }
    }
  }

  /**
   * Bounded pre-send recall handler for Cindy `will-user-message`.
   * Reuses recallForContext search pipeline with no prewarm, no 6h cache fallback, and no MCP fallback block.
   */
  async recallForUserMessage({
    cfg, sessionId = '', ovSessionId = '', text = '', previousBlock = '', peerId = '', engine = '',
    workdir = '', workspace, budgetMs = 1800, mode = '', recordAudit = true,
    hasUploadedSessionMessages = false,
  } = {}) {
    const effectiveMode = normalizeUserMessageRecallMode(mode || cfg?.userMessageRecallMode);
    if (effectiveMode === 'off') {
      return { action: 'allow', text: '', audit: null };
    }
    if (effectiveMode === 'pointer' && (!sessionId || !workspace)) {
      return { action: 'allow', text: '', audit: null };
    }
    const scope = connectionScope(cfg);
    if (!cfg?.enabled || !cfg.recallEnabled || !scope) {
      return { action: 'allow', text: '', audit: null };
    }
    if (isBypassed(cfg, { sessionId, engine, workdir })) {
      return { action: 'allow', text: '', audit: null };
    }
    if (normalizeRecallFallbackMode(cfg?.recallFallbackMode) === 'mcp-only') {
      return { action: 'allow', text: '', audit: null };
    }

    const baseText = removeAppendedRecall(text, previousBlock);
    const query = baseText.trim();
    if (query.length < 2 || USER_MESSAGE_SLASH_COMMAND_RE.test(query) || isAckOrFillerQuery(query)) {
      return { action: 'allow', text: '', audit: null };
    }

    const ctxRes = await this.recallForContext({
      cfg,
      sessionId,
      ovSessionId,
      text: baseText,
      peerId,
      engine,
      workdir,
      budgetMs,
      recordAudit: false,
      _inlineOnly: true,
      hasUploadedSessionMessages,
    });
    const raw = ctxRes?._raw;
    if (!raw || raw.source === 'none' || raw.rewriteState === 'no_relevant') {
      return { action: 'allow', text: '', audit: null };
    }

    const items = Array.isArray(raw.items) ? raw.items : [];
    const inlineBody = this.formatInlineMemoryBody(raw.renderedText, items);
    if (!inlineBody) {
      return { action: 'allow', text: '', audit: null };
    }
    const hitCount = items.length > 0 ? items.length : 1;

    if (effectiveMode === 'pointer') {
      const snapshotBody = this.formatInlineMemoryBody(raw.renderedText, items, { maxItemChars: 800, maxTotalChars: 12000 }) || inlineBody;
      const token = this.putPreRecalledSnapshot({
        sessionId, scope, ...workspace, items, body: snapshotBody, count: hitCount,
      });
      const appended = appendInlineRecall(baseText, { mode: 'pointer', count: hitCount, token });
      if (!appended) {
        this.preRecalledSnapshots.delete(token);
        return { action: 'allow', text: '', audit: null };
      }
      const pointerUri = RECALLED_POINTER_URI_PREFIX + token;
      const auditItems = (ctxRes.audit?.items || []).map((item) => ({ ...item, injection: 'submitted' }));
      const audit = {
        ...(ctxRes.audit || {}),
        ts: Date.now(),
        startedAt: raw.startedAt || Date.now(),
        sessionId,
        ovSessionId,
        peerId,
        trigger: 'will-user-message',
        deliveryMode: 'pointer',
        pointerUri,
        triggerReason: `新对话自动召回（预召回指针）：已缓存 ${hitCount} 条记忆，模型可经 ov_read(${pointerUri}) 读取`,
        count: auditItems.length || hitCount,
        blockChars: appended.block.length,
        estimatedTokens: estimateTokens(appended.block),
        hasProfile: false,
        memoryDelivered: true,
        queryPreview: baseText.slice(0, 140),
        items: auditItems,
      };
      if (recordAudit) this.storeAudit(audit);
      return {
        action: 'rewrite',
        text: appended.text,
        block: appended.block,
        mode: 'pointer',
        pointerUri,
        audit,
      };
    }

    const maxBlockChars = Math.min(INLINE_RECALL_DEFAULT_MAX_CHARS, Number(cfg.recallMaxContentChars) || INLINE_RECALL_DEFAULT_MAX_CHARS);
    const appended = appendInlineRecall(baseText, { mode: 'inline', body: inlineBody, maxBlockChars });
    if (!appended) {
      return { action: 'allow', text: '', audit: null };
    }
    const truncated = appended.block.includes('... [已按预算截断]');
    const auditItems = (ctxRes.audit?.items || []).map((item) => {
      let injection = 'submitted';
      if (truncated && item.uri && !mentionsUri(appended.block, item.uri)) {
        const snippet = String(item.preview || '').trim().slice(0, 24);
        injection = snippet.length >= 6 && appended.block.includes(snippet) ? 'submitted' : 'budget';
      }
      return { ...item, injection };
    });
    const deliveredCount = auditItems.filter((item) => item.injection === 'submitted').length || hitCount;
    const audit = {
      ...(ctxRes.audit || {}),
      ts: Date.now(),
      startedAt: raw.startedAt || Date.now(),
      sessionId,
      ovSessionId,
      peerId,
      trigger: 'will-user-message',
      deliveryMode: 'inline',
      triggerReason: `新对话自动召回（消息附加）：已附加 ${deliveredCount} 条参考资料`,
      count: auditItems.length || deliveredCount,
      blockChars: appended.block.length,
      estimatedTokens: estimateTokens(appended.block),
      hasProfile: false,
      memoryDelivered: true,
      queryPreview: baseText.slice(0, 140),
      items: auditItems,
    };
    if (recordAudit) this.storeAudit(audit);
    return {
      action: 'rewrite',
      text: appended.text,
      block: appended.block,
      mode: 'inline',
      audit,
    };
  }

  /**
   * 1.5s bounded search handler for Cindy `will-search-memory`.
   */
  async searchMemoryForHook({ cfg, sessionId = '', query = '', type = '', limit = 10, peerId = '', engine = '', workdir = '', budgetMs = 1150 } = {}) {
    if (!cfg?.enabled || !cfg.recallEnabled || !connectionScope(cfg)) {
      return { action: 'allow', entries: [] };
    }
    if (isBypassed(cfg, { sessionId, engine, workdir })) {
      return { action: 'allow', entries: [] };
    }
    const q = String(query || '').trim();
    if (!q) return { action: 'allow', entries: [] };

    const cappedLimit = Math.max(1, Math.min(50, Number(limit) || 10));
    const parsedBudget = Number(budgetMs);
    const effectiveBudget = Number.isFinite(parsedBudget) ? parsedBudget : 1150;
    if (effectiveBudget <= 200) return { action: 'allow', entries: [] };
    const timeoutMs = Math.max(200, Math.min(1200, effectiveBudget));

    let targetUri = 'viking://~/memories';
    if (type === 'user') targetUri = 'viking://~/memories/preferences';
    else if (type === 'feedback') targetUri = 'viking://~/memories/experiences';
    else if (type === 'reference') targetUri = 'viking://~/memories/entities';

    const res = await findMemories(
      cfg,
      { query: q.slice(0, 2000), target_uri: targetUri, limit: cappedLimit, read_content: true },
      peerId,
      timeoutMs,
    );

    if (this.invalidateOnAuthError(cfg, res) || !res.ok || !res.result) {
      return { action: 'allow', entries: [] };
    }

    const rawList = res.result.memories || res.result.entries || res.result.items || [];
    if (!Array.isArray(rawList) || rawList.length === 0) {
      return { action: 'allow', entries: [] };
    }

    const entries = [];
    let usedChars = 0;

    for (let i = 0; i < rawList.length && entries.length < 50; i++) {
      const item = rawList[i];
      if (!item || typeof item !== 'object') continue;
      const uri = String(item.uri || `ov-${i}`);
      const id = uri.slice(0, 128);
      const title = String(item.title || uri.split('/').pop() || 'OpenViking Memory').slice(0, 256);
      const memType = inferCindyMemoryType(item, type);
      const rawContent = String(item.text || item.content || item.abstract || item.overview || uri).trim();
      if (!rawContent) continue;

      const remaining = CINDY_MAX_MEMORY_CHARS - usedChars;
      if (remaining < 32) break;
      const content = rawContent.slice(0, remaining);
      entries.push({ id, title, type: memType, content });
      usedChars += content.length;
    }

    return {
      action: entries.length > 0 ? 'memories' : 'allow',
      entries,
    };
  }
}

function mentionsUri(text, uri) {
  if (!uri || !uri.startsWith('viking://')) return false;
  let from = 0;
  while (from < text.length) {
    const index = text.indexOf(uri, from);
    if (index === -1) return false;
    from = index + uri.length;
    if (from === text.length || /[\s"'\x60\])>，。]/.test(text[from])) return true;
  }
  return false;
}

module.exports = {
  PREWARM_TTL_MS,
  RECALL_CACHE_TTL_MS,
  estimateTokens,
  isBypassed,
  sanitizeWrapperTags,
  elideProfileText,
  extractRecallKeywords,
  PrewarmManager,
  RecallManager,
  mentionsUri,
};
