'use strict';

const { connectionScope, parseListSetting } = require('./config.cjs');
const {
  getSystemStatus,
  listFs,
  readContent,
  listSkills,
  searchContext,
  recallContext,
  findMemories,
} = require('./ov-http.cjs');

const PREWARM_TTL_MS = 8 * 60 * 1000;
const RECALL_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const FRESH_EXACT_CACHE_TTL_MS = 60 * 1000;
const FRESH_EXACT_REVALIDATE_BUDGET_MS = 300;
const SESSION_RECENT_CACHE_TTL_MS = 30 * 60 * 1000;
const RECALL_CACHE_MAX_ENTRIES = 64;
const CINDY_MAX_CONTEXT_CHARS = 28000; // safe margin below Cindy's 32768 JSON wrapper cap
const CINDY_MAX_MEMORY_CHARS = 30000;

const PURE_ACK_PHRASES = new Set([
  '好', '好的', '好吧', '好呀', '好哦', '好嘞', '行', '行吧', '可以', '没问题',
  '收到', '明白', '知道了', '了解', '懂了', '嗯', '嗯嗯', '哦', '哦哦',
  '是', '是的', '对', '对的', '没错', '继续', '继续吧', '接着', '接着做',
  '开始', '开始吧', '来吧', '走起', '谢谢', '感谢', '多谢', '辛苦了',
  '不用了', '算了', '你好', '嗨', '哈喽', '在吗',
  'ok', 'okay', 'k', 'kk', 'yes', 'yep', 'yeah', 'yup', 'sure', 'fine',
  'good', 'great', 'nice', 'cool', 'done', 'go', 'go ahead', 'continue',
  'proceed', 'next', 'thanks', 'thank you', 'thx', 'ty', 'got it', 'roger',
  'ack', 'hi', 'hello', 'hey', 'nope', 'no', 'cancel', 'never mind', 'nvm',
]);

function isAckOrFillerQuery(text) {
  const cleaned = String(text || '')
    .trim()
    .toLowerCase()
    .replace(/^[\s.,!?;:~`"'()[\]{}<>《》【】，。！？；：、·…—-]+|[\s.,!?;:~`"'()[\]{}<>《》【】，。！？；：、·…—-]+$/g, '')
    .replace(/\s+/g, ' ');
  if (!cleaned || cleaned.length > 16) return false;
  return PURE_ACK_PHRASES.has(cleaned);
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

function estimateTokens(text) {
  if (!text) return 0;
  let cjk = 0;
  const s = String(text);
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) >= 0x3000) cjk++;
  }
  const other = s.length - cjk;
  return Math.ceil(cjk * 1.5 + other / 4);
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
  const bypassedEngines = parseListSetting(cfg?.bypassEngines).map((e) => e.toLowerCase());
  if (engine && bypassedEngines.includes(String(engine).toLowerCase())) {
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

function elideProfileText(content, maxChars = 2800) {
  const text = String(content || '').trim();
  if (!text || text.length <= maxChars) return text;
  const lines = text.split('\n');
  if (lines.length <= 12) return text.slice(0, maxChars).trimEnd() + '\n... [profile truncated]';
  const head = lines.slice(0, 6).join('\n');
  const marker = '\n... [profile middle elided] ...\n';
  const remaining = Math.max(200, maxChars - head.length - marker.length);
  const tailLines = [];
  let used = 0;
  for (let i = lines.length - 1; i >= 6; i--) {
    const cost = lines[i].length + 1;
    if (used + cost > remaining) break;
    tailLines.unshift(lines[i]);
    used += cost;
  }
  if (tailLines.length === 0) return text.slice(0, maxChars).trimEnd() + '\n... [profile truncated]';
  return head + marker + tailLines.join('\n');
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

function buildTriggerReason({ source, fallbackUsed, cacheMatchKind, rewriteState, hasProfile, error }) {
  if (rewriteState === 'no_relevant') {
    return '服务端 Query Rewrite 判定本轮对话无需注入历史记忆';
  }
  if (fallbackUsed === 'budget-guard') {
    if (source === 'cache-6h') {
      if (cacheMatchKind === 'similar') return '剩余时间不足，命中同工作区近邻 6 小时缓存兜底';
      if (cacheMatchKind === 'session-recent') return '剩余时间不足，复用本会话近 30 分钟有效缓存兜底';
      return '剩余时间不足，命中 6 小时本地记忆缓存兜底';
    }
    return '剩余时间不足，跳过远端检索' + (hasProfile ? '，仅注入预热画像' : '');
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
  constructor() {
    this.cache = new Map();
    this.inflight = new Map();
    this.peerCache = new Map();
    this.peerInflight = new Map();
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

  invalidateScope(scope) {
    this.userSpaceByEndpoint.delete(scope);
    for (const map of [this.cache, this.inflight, this.peerCache, this.peerInflight]) {
      for (const key of map.keys()) {
        if (key === scope || key.startsWith(scope + ':')) map.delete(key);
      }
    }
  }

  getSnapshot(cfg, peerId = '') {
    const userEntry = this.cache.get(this.cacheKey(cfg)) || null;
    const pid = String(peerId || '').trim();
    const peerKey = this.peerCacheKey(cfg, pid);
    const peerEntry = peerKey ? (this.peerCache.get(peerKey) || null) : null;
    if (!userEntry && !peerEntry) return null;
    const combinedText = [userEntry?.blockText || '', peerEntry?.blockText || '']
      .filter(Boolean)
      .join('\n\n')
      .slice(0, 4800);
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

  getFreshOrTrigger(cfg, peerId = '') {
    const key = this.cacheKey(cfg);
    const entry = this.cache.get(key);
    const now = Date.now();
    if (!entry || now - entry.fetchedAt > PREWARM_TTL_MS) {
      void this.refreshUser(cfg, peerId);
    }
    const pid = String(peerId || '').trim();
    const peerKey = this.peerCacheKey(cfg, pid);
    if (peerKey) {
      const peerEntry = this.peerCache.get(peerKey);
      if (!peerEntry || now - peerEntry.fetchedAt > PREWARM_TTL_MS) {
        void this.refreshPeer(cfg, pid);
      }
    }
    return this.getSnapshot(cfg, pid);
  }

  async resolveUserSpace(cfg, peerId = '') {
    const epKey = connectionScope(cfg);
    if (this.userSpaceByEndpoint.has(epKey)) return this.userSpaceByEndpoint.get(epKey);

    let fallback = cfg.user || 'default';
    try {
      const st = await getSystemStatus(cfg, 3000);
      if (st.ok && typeof st.result?.user === 'string' && st.result.user.trim()) {
        fallback = st.result.user.trim();
      }
      const ls = await listFs(cfg, 'viking://user&output=original'.replace('&', '%26'), 3000);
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
        const collect = (res, kind) => (res.ok && Array.isArray(res.result) ? res.result : [])
          .filter((item) => item && !item.isDir && (item.rel_path || item.name))
          .map((item) => ({
            kind,
            rel: String(item.rel_path || item.name).replace(/^\/+/, ''),
            abstract: typeof item.abstract === 'string' ? item.abstract.trim() : '',
            modMs: item.modTime ? (Date.parse(item.modTime) || 0) : 0,
          }));
        const allItems = [...collect(prefsRes, 'preferences'), ...collect(entitiesRes, 'entities')]
          .sort((a, b) => b.modMs - a.modMs)
          .slice(0, 14);
        const safePeer = sanitizeWrapperTags(pid).replace(/"/g, "'");
        const lines = allItems.map((it) => `- ${it.kind}/${it.rel}${it.abstract ? ': ' + it.abstract.slice(0, 90) : ''}`);
        const blockText = lines.length > 0
          ? `<workspace-memories peer="${safePeer}">\n${sanitizeWrapperTags(lines.join('\n')).slice(0, 1500)}\n</workspace-memories>`
          : '';
        if (this.peerCache.size >= 32) {
          const oldest = this.peerCache.keys().next().value;
          if (oldest) this.peerCache.delete(oldest);
        }
        const entry = {
          fetchedAt: Date.now(),
          space,
          peerId: pid,
          blockText,
          memoryCount: allItems.length,
        };
        this.peerCache.set(peerKey, entry);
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

        const [profileRes, prefsRes, skillsRes] = await Promise.all([
          readContent(cfg, profileUri, 5000).catch(() => ({ ok: false })),
          listFs(cfg, prefsUri, 5000).catch(() => ({ ok: false })),
          listSkills(cfg, 5000).catch(() => ({ ok: false })),
        ]);
        if (this.inflight.get(key) !== job) return null;
        if ([profileRes, prefsRes, skillsRes].some(authRejected)) {
          this.invalidateScope(connectionScope(cfg));
          return null;
        }
        if (!profileRes.ok && !prefsRes.ok && !skillsRes.ok) {
          return this.cache.get(key) || null;
        }

        const parts = [];
        if (profileRes.ok && typeof profileRes.result === 'string' && profileRes.result.trim()) {
          parts.push(`<user-profile>\n${sanitizeWrapperTags(elideProfileText(profileRes.result, 2400))}\n</user-profile>`);
        }

        if (prefsRes.ok && Array.isArray(prefsRes.result) && prefsRes.result.length > 0) {
          const lines = prefsRes.result
            .filter((item) => item && !item.isDir && item.name)
            .slice(0, 12)
            .map((item) => `- ${item.rel_path || item.name}${item.abstract ? ': ' + item.abstract.trim() : ''}`);
          if (lines.length > 0) {
            parts.push(`<user-preferences>\n${lines.join('\n')}\n</user-preferences>`);
          }
        }

        const rawSkills = skillsRes.ok
          ? (Array.isArray(skillsRes.result)
              ? skillsRes.result
              : (Array.isArray(skillsRes.result?.skills) ? skillsRes.result.skills : []))
          : [];
        const skillNames = [];
        if (rawSkills.length > 0) {
          const lines = rawSkills
            .filter((s) => s && (s.name || s.uri))
            .slice(0, 16)
            .map((s) => {
              const name = String(s.name || s.uri).trim();
              skillNames.push(name);
              const desc = s.description ? ` — ${String(s.description).trim().slice(0, 120)}` : '';
              return `- ${name}${desc}`;
            });
          if (lines.length > 0) {
            parts.push(`<available-skills>\n${lines.join('\n')}\n</available-skills>`);
          }
        }

        const entry = {
          fetchedAt: Date.now(),
          space,
          peerId,
          blockText: parts.join('\n\n').slice(0, 4800),
          skillCount: skillNames.length,
          hasProfile: parts.some((p) => p.startsWith('<user-profile>')),
          lastError: '',
        };
        this.cache.set(key, entry);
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
    for (const item of entries) {
      if (item && item.cacheKey && item.blockText !== undefined) {
        this.cache.set(item.cacheKey, item);
      }
    }
  }
}

class RecallManager {
  constructor(prewarmManager) {
    this.prewarm = prewarmManager || new PrewarmManager();
    this.resultCache = new Map();
    this.bgWarmInFlight = new Set();
    this.auditsBySession = new Map();
    this.latestAudit = null;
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
    return `${connectionScope(cfg)}:${JSON.stringify([peerId, ovSessionId, q])}`;
  }

  invalidateOnAuthError(cfg, reply) {
    if (!authRejected(reply)) return false;
    const scope = connectionScope(cfg);
    for (const key of this.resultCache.keys()) if (key.startsWith(scope + ':')) this.resultCache.delete(key);
    this.prewarm.invalidateScope(scope);
    return true;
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
  async recallForContext({ cfg, sessionId = '', ovSessionId = '', text = '', peerId = '', engine = '', workdir = '', budgetMs = 1500, recordAudit = true } = {}) {
    const startedAt = Date.now();
    if (!cfg?.enabled || !cfg.recallEnabled || !connectionScope(cfg)) {
      return { action: 'allow', blocks: [], audit: null };
    }
    if (isBypassed(cfg, { sessionId, engine, workdir })) {
      return { action: 'allow', blocks: [], audit: null };
    }

    const prewarmEntry = this.prewarm.getFreshOrTrigger(cfg, peerId);
    const query = String(text || '').trim();
    const hardLimit = Math.min(Number(cfg.recallMaxContentChars) || 12000, CINDY_MAX_CONTEXT_CHARS);
    const prewarmChars = prewarmEntry && prewarmEntry.blockText ? prewarmEntry.blockText.length : 0;
    const recallCharCap = Math.max(1500, hardLimit - prewarmChars - 300);

    const parsedBudget = Number(budgetMs);
    const reqTimeout = Math.max(0, Math.min(Number(cfg.recallTimeoutMs) || 1550, Number.isFinite(parsedBudget) ? parsedBudget : 1550));
    const cacheKey = this.buildSearchCacheKey(cfg, ovSessionId, peerId, query);
    const scope = connectionScope(cfg);
    const cacheMeta = { scope, peerId, ovSessionId, keywords: extractRecallKeywords(query) };

    let source = 'none';
    let fallbackUsed = '';
    let cacheMatchKind = '';
    let renderedText = '';
    let items = [];
    let errorMsg = '';
    let serverStats = null;
    let rewriteState = '';

    const isAck = isAckOrFillerQuery(query);
    if (query.length >= 2 && !isAck && reqTimeout > 250) {
      const searchBody = {
        query: query.slice(0, 2000),
        mode: 'context',
        purpose: 'coding',
        limit: cfg.recallLimit || 8,
        score_threshold: 0.35,
        // Disable 5s expansion fuse inside Cindy's 2s hook unless rewrite is explicitly requested.
        query_expansion: 'off',
        rewrite: cfg.recallRewrite ? 'auto' : 'off',
        ...(ovSessionId ? { session_id: ovSessionId, dedup_turns: 5 } : {}),
      };

      const exactHit = this.getValidCache(cacheKey);
      const hasFreshExact = Boolean(
        exactHit &&
        (Date.now() - (exactHit.cachedAt || 0)) <= FRESH_EXACT_CACHE_TTL_MS &&
        (exactHit.renderedText || (Array.isArray(exactHit.items) && exactHit.items.length > 0)),
      );
      const basePrimaryBudget = Math.max(200, reqTimeout - 40);
      const primaryBudget = hasFreshExact
        ? Math.min(basePrimaryBudget, FRESH_EXACT_REVALIDATE_BUDGET_MS)
        : basePrimaryBudget;
      const searchPromise = searchContext(cfg, searchBody, peerId, Math.max(6000, basePrimaryBudget + 2000));
      const raced = await raceLocalTimeout(searchPromise, primaryBudget);
      const res = raced.timedOut
        ? { ok: false, status: 0, result: null, error: { message: `请求超时(${primaryBudget}ms)` } }
        : (raced.value || { ok: false, status: 0, result: null, error: { message: 'Empty response' } });
      if (!raced.timedOut && this.invalidateOnAuthError(cfg, res)) return { action: 'allow', blocks: [], audit: null };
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
        const timedOut = raced.timedOut || /timeout|超时|abort/i.test(errorMsg);
        const elapsed = Date.now() - startedAt;
        const leftMs = reqTimeout - elapsed;
        if (!timedOut && leftMs >= 420 && (!res.status || res.status === 404 || res.status === 405 || res.status === 422 || res.status >= 500)) {
          const recBudget = Math.max(300, leftMs - 20);
          const recRaced = await raceLocalTimeout(
            recallContext(
              cfg,
              { query: query.slice(0, 2000), max_chars: recallCharCap, min_score: 0.35, render: true },
              peerId,
              recBudget,
            ),
            recBudget,
          );
          const recRes = recRaced.timedOut ? null : recRaced.value;
          if (recRes && this.invalidateOnAuthError(cfg, recRes)) return { action: 'allow', blocks: [], audit: null };
          if (recRes && recRes.ok && recRes.result) {
            source = 'recall';
            fallbackUsed = 'recall';
            renderedText = String(recRes.result.rendered || '').trim();
            items = Array.isArray(recRes.result.entries) ? recRes.result.entries : [];
            if (renderedText || items.length > 0) this.putCache(cacheKey, items, renderedText, cacheMeta);
          }
        }
        if (source === 'none' && !timedOut) {
          const finalLeft = reqTimeout - (Date.now() - startedAt);
          if (finalLeft >= 400) {
            const findBudget = Math.max(300, finalLeft - 20);
            const findRaced = await raceLocalTimeout(
              findMemories(
                cfg,
                { query: query.slice(0, 2000), target_uri: 'viking://~/memories', limit: cfg.recallLimit || 8, read_content: true },
                peerId,
                findBudget,
              ),
              findBudget,
            );
            const findRes = findRaced.timedOut ? null : findRaced.value;
            if (findRes && this.invalidateOnAuthError(cfg, findRes)) return { action: 'allow', blocks: [], audit: null };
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
            this.warmSearchCacheInBackground(cfg, searchBody, peerId, cacheKey, cacheMeta, query);
          }
        }
      }
    } else {
      fallbackUsed = isAck ? 'ack-skip' : (reqTimeout <= 250 ? 'budget-guard' : 'short-query');
      if (fallbackUsed === 'budget-guard' && query.length >= 2) {
        const hit = this.findFallbackCache(cfg, ovSessionId, peerId, query, cacheKey);
        if (hit) {
          source = 'cache-6h';
          cacheMatchKind = hit.kind;
          items = hit.entry.items || [];
          renderedText = hit.entry.renderedText || '';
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

    const keywords = extractRecallKeywords(query, serverStats);
    const rewrittenQuery = String(serverStats?.rewritten_query || serverStats?.rewrittenQuery || '').trim();
    const triggerReason = buildTriggerReason({
      source,
      fallbackUsed,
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

    return {
      action: blocks.length > 0 ? 'context' : 'allow',
      blocks,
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
