'use strict';

const { resolveOvUrl, buildOvHeaders, normalizeEndpoint, connectionScope } = require('./config.cjs');

const MIN_TIMEOUT_MS = 1000;
let remoteActivityListener = null;

function setRemoteActivityListener(fn) {
  remoteActivityListener = typeof fn === 'function' ? fn : null;
}

function notifyRemoteActivity(event) {
  if (!remoteActivityListener) return;
  try {
    remoteActivityListener(event);
  } catch {
    // Telemetry listeners must never interfere with HTTP calls
  }
}

function parseMaybeJson(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

function getHeaderCaseInsensitive(headers, targetName) {
  if (!headers || typeof headers !== 'object') return '';
  const want = String(targetName || '').toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (String(k).toLowerCase() === want && v != null) {
      return Array.isArray(v) ? String(v[0] ?? '') : String(v);
    }
  }
  return '';
}

function responseTraceId(body) {
  return (body && (body.result?.trace_id || body.error?.trace_id || body.trace_id)) || undefined;
}

/**
 * Execute an HTTP request via Cindy's host-proxied cindy.fetch API.
 */
async function cindyRawFetch({ url, method = 'GET', headers = {}, body, timeoutMs = 10000 }) {
  if (typeof globalThis.cindy?.fetch !== 'function') {
    return {
      ok: false,
      status: 0,
      headers: {},
      body: '',
      errorCode: 'FETCH_UNAVAILABLE',
      message: 'cindy.fetch is not available in current worker runtime.',
    };
  }
  const req = {
    url,
    method,
    headers,
    timeoutMs: Math.max(MIN_TIMEOUT_MS, Math.min(60000, Math.round(Number(timeoutMs) || 10000))),
  };
  if (body !== undefined && method !== 'GET' && method !== 'HEAD') {
    req.body = typeof body === 'string' ? body : JSON.stringify(body);
  }
  return await globalThis.cindy.fetch(req);
}

/**
 * Call an OpenViking REST API endpoint and normalize its { status, result, error } envelope.
 */
async function ovFetchJson(cfg, apiPath, init = {}, options = {}) {
  const startedAt = Date.now();
  const endpoint = normalizeEndpoint(cfg?.endpoint || '');
  const scope = connectionScope(cfg);
  if (cfg?.isCurrent && !cfg.isCurrent()) {
    return { ok: false, status: 0, error: { message: 'OpenViking 连接已变更。' } };
  }
  const timeoutMs = Math.max(MIN_TIMEOUT_MS, Number(options.timeoutMs) || 10000);
  const url = resolveOvUrl(cfg, apiPath);
  const method = String(init.method || 'GET').toUpperCase();
  const headers = Object.assign(
    buildOvHeaders(cfg, {
      actorPeerId: options.actorPeerId || '',
      contentType: method === 'GET' || method === 'HEAD' ? '' : 'application/json',
      accept: 'application/json',
    }),
    init.headers || {},
  );

  try {
    const res = await cindyRawFetch({
      url,
      method,
      headers,
      body: init.body,
      timeoutMs,
    });

    const now = Date.now();
    const latencyMs = now - startedAt;

    if (!res || res.ok === false) {
      const status = (res && res.status) || 0;
      notifyRemoteActivity({ endpoint, scope, apiPath, ok: false, status, latencyMs, at: now, transportError: true });
      return {
        ok: false,
        status,
        result: null,
        errorCode: res && res.errorCode,
        error: { message: (res && res.message) || 'Network request failed' },
      };
    }

    const contentType = getHeaderCaseInsensitive(res.headers, 'content-type');
    const parsed = parseMaybeJson(res.body);
    if (parsed === null && res.status >= 200 && res.status < 300 && contentType && !/json/i.test(contentType)) {
      notifyRemoteActivity({ endpoint, scope, apiPath, ok: false, status: res.status, latencyMs, at: now, invalidResponse: true });
      return {
        ok: false,
        status: res.status,
        result: null,
        error: { message: `Non-JSON response (${contentType})` },
      };
    }
    if (options.requireJsonBody && parsed === null) {
      notifyRemoteActivity({ endpoint, scope, apiPath, ok: false, status: res.status, latencyMs, at: now, invalidResponse: true });
      return {
        ok: false,
        status: res.status,
        result: null,
        error: { message: 'Empty or invalid JSON response' },
      };
    }

    const traceId = responseTraceId(parsed);
    if (res.status < 200 || res.status >= 300 || (parsed && parsed.status === 'error')) {
      notifyRemoteActivity({ endpoint, scope, apiPath, ok: false, status: res.status, latencyMs, at: now });
      let detailMessage = `HTTP ${res.status}`;
      if (parsed && parsed.detail !== undefined && parsed.detail !== null) {
        if (typeof parsed.detail === 'string') {
          detailMessage = parsed.detail;
        } else {
          try {
            detailMessage = JSON.stringify(parsed.detail);
          } catch {
            detailMessage = String(parsed.detail);
          }
        }
      }
      return {
        ok: false,
        status: res.status,
        result: null,
        error: (parsed && parsed.error) || {
          message: detailMessage,
        },
        traceId,
      };
    }

    notifyRemoteActivity({ endpoint, scope, apiPath, ok: true, status: res.status, latencyMs, at: now });
    const result = parsed && parsed.result !== undefined ? parsed.result : (parsed ?? {});
    return { ok: true, status: res.status, result, traceId };
  } catch (err) {
    const now = Date.now();
    notifyRemoteActivity({ endpoint, scope, apiPath, ok: false, status: 0, latencyMs: now - startedAt, at: now, transportError: true });
    return {
      ok: false,
      status: 0,
      result: null,
      error: { message: err instanceof Error ? err.message : String(err) },
    };
  }
}

async function getHealth(cfg, timeoutMs = 4000) {
  return await ovFetchJson(cfg, '/health', { method: 'GET' }, { timeoutMs });
}

async function getSystemStatus(cfg, timeoutMs = 5000) {
  return await ovFetchJson(cfg, '/api/v1/system/status', { method: 'GET' }, { timeoutMs });
}

async function getSession(cfg, sessionId, autoCreate = false, timeoutMs = 5000) {
  const q = autoCreate ? '?auto_create=true' : '';
  return await ovFetchJson(
    cfg,
    `/api/v1/sessions/${encodeURIComponent(sessionId)}${q}`,
    { method: 'GET' },
    { timeoutMs },
  );
}

async function getSessionContext(cfg, sessionId, tokenBudget = 128000, timeoutMs = 10000) {
  return await ovFetchJson(
    cfg,
    `/api/v1/sessions/${encodeURIComponent(sessionId)}/context?token_budget=${encodeURIComponent(String(tokenBudget))}`,
    { method: 'GET' },
    { timeoutMs },
  );
}

async function sendSessionMessagesBatch(cfg, sessionId, items, actorPeerId = '', timeoutMs = 15000) {
  return await ovFetchJson(
    cfg,
    `/api/v1/sessions/${encodeURIComponent(sessionId)}/messages/batch`,
    { method: 'POST', body: JSON.stringify({ messages: items }) },
    { timeoutMs, actorPeerId, requireJsonBody: true },
  );
}

async function sendSessionMessage(cfg, sessionId, item, actorPeerId = '', timeoutMs = 10000) {
  return await ovFetchJson(
    cfg,
    `/api/v1/sessions/${encodeURIComponent(sessionId)}/messages`,
    { method: 'POST', body: JSON.stringify(item) },
    { timeoutMs, actorPeerId, requireJsonBody: true },
  );
}

async function commitSession(cfg, sessionId, keepRecentCount = 0, actorPeerId = '', timeoutMs = 30000) {
  return await ovFetchJson(
    cfg,
    `/api/v1/sessions/${encodeURIComponent(sessionId)}/commit`,
    { method: 'POST', body: JSON.stringify({ keep_recent_count: keepRecentCount }) },
    { timeoutMs, actorPeerId },
  );
}

async function readContent(cfg, uri, timeoutMs = 3000) {
  return await ovFetchJson(
    cfg,
    `/api/v1/content/read?uri=${encodeURIComponent(uri)}`,
    { method: 'GET' },
    { timeoutMs },
  );
}

async function listFs(cfg, uri, timeoutMs = 3000, options = {}) {
  const parts = [];
  if (options && options.recursive) parts.push('recursive=true');
  if (options && (options.recursive || options.outputOriginal)) parts.push('output=original');
  const suffix = parts.length > 0 ? `&${parts.join('&')}` : '';
  return await ovFetchJson(
    cfg,
    `/api/v1/fs/ls?uri=${encodeURIComponent(uri)}${suffix}`,
    { method: 'GET' },
    { timeoutMs },
  );
}

async function listSkills(cfg, timeoutMs = 3000) {
  return await ovFetchJson(cfg, '/api/v1/skills?node_limit=200', { method: 'GET' }, { timeoutMs });
}

async function searchContext(cfg, body, actorPeerId = '', timeoutMs = 1600) {
  return await ovFetchJson(
    cfg,
    '/api/v1/search/search',
    { method: 'POST', body: JSON.stringify(body) },
    { timeoutMs, actorPeerId },
  );
}

async function recallContext(cfg, body, actorPeerId = '', timeoutMs = 1600) {
  return await ovFetchJson(
    cfg,
    '/api/v1/search/recall',
    { method: 'POST', body: JSON.stringify(body) },
    { timeoutMs, actorPeerId },
  );
}

async function findMemories(cfg, body, actorPeerId = '', timeoutMs = 1600) {
  return await ovFetchJson(
    cfg,
    '/api/v1/search/find',
    { method: 'POST', body: JSON.stringify(body) },
    { timeoutMs, actorPeerId },
  );
}

module.exports = {
  setRemoteActivityListener,
  notifyRemoteActivity,
  parseMaybeJson,
  getHeaderCaseInsensitive,
  cindyRawFetch,
  ovFetchJson,
  getHealth,
  getSystemStatus,
  getSession,
  getSessionContext,
  sendSessionMessagesBatch,
  sendSessionMessage,
  commitSession,
  readContent,
  listFs,
  listSkills,
  searchContext,
  recallContext,
  findMemories,
};
