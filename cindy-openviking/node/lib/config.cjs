'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');

const DEFAULT_ENDPOINT = 'https://api.vikingdb.cn-beijing.volces.com/openviking';

const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  endpoint: DEFAULT_ENDPOINT,
  recallEnabled: true,
  captureEnabled: true,
  recallLimit: 8,
  recallTimeoutMs: 1500,
  recallMaxContentChars: 12000,
  recallRewrite: false,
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

function normalizeConfig(raw = {}) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const recallEnabledVal = src.recall_enabled ?? src.recallEnabled;
  const captureEnabledVal = src.capture_enabled ?? src.captureEnabled;
  const recallRewriteVal = src.recall_rewrite ?? src.recallRewrite;
  const sendIdentityVal = src.send_identity_headers ?? src.sendIdentityHeaders;
  return {
    enabled: src.enabled !== false,
    endpoint: normalizeEndpoint(src.endpoint),
    recallEnabled: recallEnabledVal !== false,
    captureEnabled: captureEnabledVal !== false,
    recallLimit: clampInt(src.recall_limit ?? src.recallLimit, DEFAULT_CONFIG.recallLimit, 1, 25),
    recallTimeoutMs: clampInt(src.recall_timeout_ms ?? src.recallTimeoutMs, DEFAULT_CONFIG.recallTimeoutMs, 500, 1900),
    recallMaxContentChars: clampInt(src.recall_max_content_chars ?? src.recallMaxContentChars, DEFAULT_CONFIG.recallMaxContentChars, 1000, 28000),
    recallRewrite: recallRewriteVal === true,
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
  headers['User-Agent'] = 'cindy-openviking/1.0.0';
  return headers;
}

function parseListSetting(raw) {
  return String(raw || '')
    .split(/[\n,;]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

/**
 * Inspect local ~/.openviking/ovcli.conf metadata WITHOUT ever returning secret plaintext.
 */
function detectOvCliConfHint() {
  const home = os.homedir();
  const candidates = [
    path.join(home, '.openviking', 'ovcli.conf'),
    path.join(home, '.openviking', 'ov.conf'),
  ];
  for (const filePath of candidates) {
    try {
      if (!fs.existsSync(filePath)) continue;
      const raw = fs.readFileSync(filePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') continue;
      const key = trimString(parsed.api_key || parsed.apiKey || '');
      const keyTail = key.length >= 12 ? key.slice(-4) : '';
      return {
        found: true,
        path: filePath,
        url: trimString(parsed.url || parsed.endpoint || parsed.baseUrl || ''),
        account: trimString(parsed.account || ''),
        user: trimString(parsed.user || ''),
        hasApiKey: Boolean(key),
        keyTail,
      };
    } catch {
      // ignore unreadable or invalid local file
    }
  }
  return {
    found: false,
    path: candidates[0],
    url: '',
    account: '',
    user: '',
    hasApiKey: false,
    keyTail: '',
  };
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
  detectOvCliConfHint,
};
