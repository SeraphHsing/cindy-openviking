'use strict';

const {
  RECALL_TIMEOUT_MIN_MS,
  RECALL_TIMEOUT_MAX_MS,
  DEFAULT_RECALL_TIMEOUT_MS,
  normalizeRecallFallbackMode,
  normalizeUserMessageRecallMode,
} = require('../../recall-policy.js');

const { createHash } = require('node:crypto');

const DEFAULT_ENDPOINT = 'https://api.vikingdb.cn-beijing.volces.com/openviking';

const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  endpoint: DEFAULT_ENDPOINT,
  recallEnabled: true,
  captureEnabled: true,
  recallLimit: 8,
  recallTimeoutMs: DEFAULT_RECALL_TIMEOUT_MS,
  recallMaxContentChars: 12000,
  recallMaxTokens: 1600,
  recallPeerScope: 'all',
  recallFallbackMode: 'mcp',
  userMessageRecallMode: 'off',
  recallRewrite: false,
  recallQueryFilters: [],
  captureFilters: [],
  commitTokenThreshold: 20000,
  idleCommitMinutes: 30,
  account: '',
  user: '',
  sendIdentityHeaders: false,
  bypassEngines: '',
  bypassSessionPatterns: '',
});

function trimString(value, fallback = '') {
  return typeof value === 'string' ? value.trim() : fallback;
}

function clampInt(value, fallback, min, max) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.round(num)));
}

function normalizeEndpoint(rawUrl) {
  const text = trimString(rawUrl, DEFAULT_ENDPOINT) || DEFAULT_ENDPOINT;
  return text.replace(/\/+$/, '');
}

function normalizeFilterRules(raw) {
  if (Array.isArray(raw)) {
    return raw.map((item) => (typeof item === 'string' ? item.trim() : '')).filter(Boolean).slice(0, 64);
  }
  if (typeof raw === 'string' && raw.trim()) {
    return raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).slice(0, 64);
  }
  return [];
}

function normalizeConfig(raw = {}) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const recallEnabledVal = src.recall_enabled ?? src.recallEnabled;
  const captureEnabledVal = src.capture_enabled ?? src.captureEnabled;
  const recallRewriteVal = src.recall_rewrite ?? src.recallRewrite;
  const sendIdentityVal = src.send_identity_headers ?? src.sendIdentityHeaders;
  const rawPeerScope = trimString(src.recall_peer_scope ?? src.recallPeerScope, DEFAULT_CONFIG.recallPeerScope).toLowerCase();
  const recallPeerScope = rawPeerScope === 'actor' ? 'actor' : 'all';
  const recallFallbackMode = normalizeRecallFallbackMode(src.recall_fallback_mode ?? src.recallFallbackMode);
  const userMessageRecallMode = normalizeUserMessageRecallMode(src.user_message_recall_mode ?? src.userMessageRecallMode);
  return {
    enabled: src.enabled !== false,
    endpoint: normalizeEndpoint(src.endpoint),
    recallEnabled: recallEnabledVal !== false,
    captureEnabled: captureEnabledVal !== false,
    recallLimit: clampInt(src.recall_limit ?? src.recallLimit, DEFAULT_CONFIG.recallLimit, 1, 25),
    recallTimeoutMs: clampInt(src.recall_timeout_ms ?? src.recallTimeoutMs, DEFAULT_CONFIG.recallTimeoutMs, RECALL_TIMEOUT_MIN_MS, RECALL_TIMEOUT_MAX_MS),
    recallMaxContentChars: clampInt(src.recall_max_content_chars ?? src.recallMaxContentChars, DEFAULT_CONFIG.recallMaxContentChars, 1000, 28000),
    recallMaxTokens: clampInt(src.recall_max_tokens ?? src.recallMaxTokens, DEFAULT_CONFIG.recallMaxTokens, 200, 8000),
    recallPeerScope,
    recallFallbackMode,
    userMessageRecallMode,
    recallRewrite: recallRewriteVal === true,
    recallQueryFilters: normalizeFilterRules(src.recall_query_filters ?? src.recallQueryFilters),
    captureFilters: normalizeFilterRules(src.capture_filters ?? src.captureFilters),
    commitTokenThreshold: clampInt(src.commit_token_threshold ?? src.commitTokenThreshold, DEFAULT_CONFIG.commitTokenThreshold, 2000, 100000),
    idleCommitMinutes: clampInt(src.idle_commit_minutes ?? src.idleCommitMinutes, DEFAULT_CONFIG.idleCommitMinutes, 5, 240),
    account: trimString(src.account, ''),
    user: trimString(src.user, ''),
    sendIdentityHeaders: sendIdentityVal === true,
    connectionIdentity: src.connectionIdentity === null ? null : trimString(src.connectionIdentity),
    bypassEngines: trimString(src.bypass_engines ?? src.bypassEngines, ''),
    bypassSessionPatterns: trimString(src.bypass_session_patterns ?? src.bypassSessionPatterns, ''),
  };
}

function connectionScope(cfg) {
  if (!cfg || cfg.connectionIdentity === null) return '';
  const identity = [normalizeEndpoint(cfg.endpoint), cfg.connectionIdentity || '',
    cfg.sendIdentityHeaders === true, cfg.account || '', cfg.user || ''];
  return createHash('sha256').update(JSON.stringify(identity)).digest('hex');
}

function resolveOvUrl(cfg, apiPath) {
  const base = normalizeEndpoint(cfg && cfg.endpoint);
  const suffix = apiPath.startsWith('/') ? apiPath : '/' + apiPath;
  return base + suffix;
}

function buildOvHeaders(cfg, { actorPeerId = '', contentType = 'application/json', accept = '' } = {}) {
  const headers = {};
  if (contentType) headers['Content-Type'] = contentType;
  if (accept) headers['Accept'] = accept;
  if (cfg && cfg.sendIdentityHeaders) {
    if (cfg.account) headers['X-OpenViking-Account'] = cfg.account;
    if (cfg.user) headers['X-OpenViking-User'] = cfg.user;
  }
  if (actorPeerId) headers['X-OpenViking-Actor-Peer'] = actorPeerId;
  headers['User-Agent'] = 'openviking-memory/1.1.0';
  return headers;
}

function parseListSetting(raw) {
  return String(raw || '')
    .split(/[\n,;]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

module.exports = {
  DEFAULT_ENDPOINT,
  DEFAULT_CONFIG,
  normalizeEndpoint,
  normalizeConfig,
  connectionScope,
  resolveOvUrl,
  buildOvHeaders,
  parseListSetting,
};
