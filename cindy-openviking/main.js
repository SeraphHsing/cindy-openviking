'use strict';

const CHANNEL_NAME = 'cindy-openviking';
const DB_PATH = 'openviking.sqlite';
const DEFAULT_ENDPOINT = 'https://api.vikingdb.cn-beijing.volces.com/openviking';
const CREDENTIAL_PENDING_TTL_MS = 120000;
const STATUS_PAGE_REQUEST_KEY = 'ov-status-dashboard';
const STATUS_PAGE_VIEW_ID = 'ov-status-page';
const REMOTE_TEXT_LIMIT_BYTES = 48 * 1024;
const DEVICE_SYNC_MAX_BYTES = 58 * 1024;
const REMOTE_SUBSCRIBE_TTL_MS = 65000;
const REMOTE_PUSH_DEBOUNCE_MS = 800;
const bc = typeof BroadcastChannel === 'function' ? new BroadcastChannel(CHANNEL_NAME) : null;

let configCache = {};
let configSyncInFlight;
let lastSyncedWorkerKey = '';
let lastSyncedRevision;
let statusSummary = {
  connected: null,
  endpoint: '',
  latencyMs: null,
  pendingMessages: 0,
  activePendingMessages: 0,
  heldMessages: 0,
  pausedMessages: 0,
  working: false,
};
let statusBadgeTitle = 'OV ⚪';
let lastPublishedBadgeTitle = '';
let dbReady = false;
let persistChain = Promise.resolve();
let lastProbeAt = 0;
let probeInFlight = null;
let localBusyCount = 0;
let blinkWatchdog = null;
const sessionWorkdirs = new Map();
const turnFooters = new Map();
const pendingFooterWrites = new Map();
let footerConsumers = [];
let statusPageTaskId = '';
let lastPublishedPagePreview = '';
let lastPublishedPagePhase = '';
let cachedTasksCaps = null;
let cachedTargets = { at: 0, items: [] };
let deviceSyncActiveCount = 0;
const deviceSyncWaitQueue = [];
const remoteSubscribers = new Map();
const remoteWatchState = new Map();
let localEventSeq = 0;
const turnFooterKey = ({ sessionId, clientId }) => JSON.stringify([sessionId, clientId]);
const disclosureText = 'If this response actually relies on OpenViking memory or uses OpenViking tools, end with one short disclosure of what you read or used and what you wrote. In Chinese use “OpenViking：读取了什么 / 写入了什么”. Receiving unused recalled context alone does not require disclosure.';

function setTurnFooterEntry(key, title) {
  if (!key || !title) return;
  if (turnFooters.has(key)) turnFooters.delete(key);
  turnFooters.set(key, title);
  while (turnFooters.size > 500) {
    turnFooters.delete(turnFooters.keys().next().value);
  }
}

function publishTurnFooter(target) {
  if (!target.sessionId || !target.clientId || typeof cindy.ui?.updateContribution !== 'function') return;
  const title = turnFooters.get(turnFooterKey(target));
  return cindy.ui.updateContribution('turn-ov', () => ({
    title: title || 'OpenViking',
    visible: configCache.native_footer !== false && Boolean(title),
  }), { sessionId: target.sessionId, clientId: target.clientId });
}

function updateStatusbar(force = false) {
  if (!cindy.ui || typeof cindy.ui.updateContribution !== 'function') return;
  if (!force && statusBadgeTitle === lastPublishedBadgeTitle) return;
  lastPublishedBadgeTitle = statusBadgeTitle;
  return cindy.ui.updateContribution('statusbar-ov', () => ({
    title: statusBadgeTitle,
    visible: true,
  }));
}

function formatStatusTitle(summary = statusSummary) {
  const working = Boolean(summary.working || localBusyCount > 0);
  if (working) {
    return summary.connected === false ? 'OV 🔴⏳' : 'OV ⏳';
  }
  const dot = summary.connected === true ? '🟢' : summary.connected === false ? '🔴' : '⚪';
  return `OV ${dot}`;
}

function syncWorkingBlink() {
  const active = Boolean(statusSummary.working || localBusyCount > 0);
  if (active) {
    if (!blinkWatchdog) {
      blinkWatchdog = setTimeout(() => {
        localBusyCount = 0;
        statusSummary = { ...statusSummary, working: false };
        syncWorkingBlink();
      }, 15000);
    }
    statusBadgeTitle = formatStatusTitle(statusSummary);
    void updateStatusbar();
    return;
  }
  if (blinkWatchdog) {
    clearTimeout(blinkWatchdog);
    blinkWatchdog = null;
  }
  statusBadgeTitle = formatStatusTitle(statusSummary);
  void updateStatusbar();
}

function applyStatusSummary(patch = {}) {
  const connected = typeof patch.connected === 'boolean' ? patch.connected : statusSummary.connected;
  statusSummary = { ...statusSummary, ...patch, connected };
  syncWorkingBlink();
  void syncStatusPageTask(statusSummary, false);
}

function utf8ByteLength(str) {
  const text = String(str || '');
  if (typeof TextEncoder === 'function') return new TextEncoder().encode(text).length;
  return unescape(encodeURIComponent(text)).length;
}

function truncateUtf8(str, maxBytes, suffix = '') {
  const text = String(str || '');
  if (utf8ByteLength(text) <= maxBytes) return { text, truncated: false };
  const suffixBytes = utf8ByteLength(suffix);
  const limit = Math.max(64, maxBytes - suffixBytes);
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (utf8ByteLength(text.slice(0, mid)) <= limit) lo = mid;
    else hi = mid - 1;
  }
  return { text: text.slice(0, lo) + suffix, truncated: true };
}

function truncateRemoteToolResult(result, maxBytes = REMOTE_TEXT_LIMIT_BYTES) {
  if (!result || typeof result !== 'object') return result;
  const notice = '\n\n[已截断：跨机传输单次上限 48 KiB，请在目标设备本机查看完整正文]';
  const cloned = JSON.parse(JSON.stringify(result));
  let truncated = false;
  if (Array.isArray(cloned.content)) {
    for (const block of cloned.content) {
      if (block && block.type === 'text' && typeof block.text === 'string') {
        const res = truncateUtf8(block.text, maxBytes, notice);
        if (res.truncated) {
          block.text = res.text;
          truncated = true;
        }
      }
    }
  }
  if (cloned.structuredContent && typeof cloned.structuredContent === 'object') {
    for (const key of ['text', 'content', 'abstract', 'overview']) {
      if (typeof cloned.structuredContent[key] === 'string') {
        const res = truncateUtf8(cloned.structuredContent[key], maxBytes, notice);
        if (res.truncated) {
          cloned.structuredContent[key] = res.text;
          truncated = true;
        }
      }
    }
    if (truncated) cloned.structuredContent.remoteTruncated = true;
  }
  return cloned;
}

function fitDeviceSyncPayload(envelope, maxBytes = DEVICE_SYNC_MAX_BYTES) {
  if (utf8ByteLength(JSON.stringify(envelope)) <= maxBytes) return envelope;
  const copy = JSON.parse(JSON.stringify(envelope));
  const payload = copy?.result?.structuredContent;
  if (payload && typeof payload === 'object') {
    if (Array.isArray(payload.pendingQueue) && payload.pendingQueue.length > 20) {
      payload.pendingQueue = payload.pendingQueue.slice(0, 20);
    }
    if (Array.isArray(payload.sessionsCatalog) && payload.sessionsCatalog.length > 25) {
      payload.sessionsCatalog = payload.sessionsCatalog.slice(0, 25);
    }
    if (Array.isArray(payload.sessionsOverview) && payload.sessionsOverview.length > 25) {
      payload.sessionsOverview = payload.sessionsOverview.slice(0, 25);
    }
    if (Array.isArray(payload.lastRecall?.items)) {
      payload.lastRecall.items = payload.lastRecall.items.map((it) => ({
        ...it,
        preview: typeof it.preview === 'string' ? it.preview.slice(0, 220) : '',
      }));
    }
    if (copy.result && Array.isArray(copy.result.content)) {
      copy.result.content = [{ type: 'text', text: '' }];
    }
  }
  if (utf8ByteLength(JSON.stringify(copy)) <= maxBytes) return copy;
  if (copy?.result) {
    copy.result = truncateRemoteToolResult(copy.result, 24 * 1024);
    if (Array.isArray(copy.result.content) && copy.result.structuredContent) {
      copy.result.content = [{ type: 'text', text: '' }];
    }
  }
  if (utf8ByteLength(JSON.stringify(copy)) <= maxBytes) return copy;
  return {
    ok: false,
    errorCode: 'PAYLOAD_TOO_LARGE',
    error: '跨机响应超过 64 KiB 上限，请在目标设备本机查看完整内容。',
  };
}

function hasDeviceSync() {
  return typeof cindy.deviceSync === 'function';
}

function hasTargetsApi() {
  return typeof cindy.targets?.list === 'function';
}

async function getTasksCapabilities() {
  if (cachedTasksCaps) return cachedTasksCaps;
  if (typeof cindy.tasks?.capabilities !== 'function') {
    cachedTasksCaps = { createPage: false, updatePage: false };
    return cachedTasksCaps;
  }
  try {
    const caps = await cindy.tasks.capabilities();
    const ops = Array.isArray(caps?.operations) ? caps.operations : [];
    cachedTasksCaps = {
      createPage: ops.includes('createPage'),
      updatePage: ops.includes('updatePage'),
    };
  } catch {
    cachedTasksCaps = { createPage: false, updatePage: false };
  }
  return cachedTasksCaps;
}

async function getDeviceSyncStatus() {
  if (!hasDeviceSync()) {
    return { supported: false, online: false, peers: [], maxBytes: 0 };
  }
  try {
    const res = await cindy.deviceSync({ op: 'status' });
    if (!res?.ok) return { supported: true, online: false, peers: [], maxBytes: 0 };
    const peers = Array.isArray(res.peers)
      ? res.peers
        .filter((p) => p && typeof p.deviceId === 'string' && p.deviceId)
        .map((p) => ({ deviceId: p.deviceId, deviceName: String(p.deviceName || p.deviceId.slice(0, 8)) }))
      : [];
    return {
      supported: true,
      online: Boolean(res.online),
      peers,
      maxBytes: Number(res.maxBytes) || 65536,
    };
  } catch {
    return { supported: true, online: false, peers: [], maxBytes: 0 };
  }
}

async function withDeviceSyncSlot(fn) {
  if (deviceSyncActiveCount >= 2) {
    await new Promise((resolve) => deviceSyncWaitQueue.push(resolve));
  }
  deviceSyncActiveCount++;
  try {
    return await fn();
  } finally {
    deviceSyncActiveCount = Math.max(0, deviceSyncActiveCount - 1);
    const next = deviceSyncWaitQueue.shift();
    if (next) next();
  }
}

async function sendDeviceSyncRequest(peer, data) {
  if (!hasDeviceSync()) {
    return { ok: false, errorCode: 'UNSUPPORTED', error: '当前 Cindy 版本不支持跨设备同步。' };
  }
  return withDeviceSyncSlot(async () => {
    try {
      const reply = await cindy.deviceSync({ op: 'request', peer, data });
      if (!reply || !reply.ok) {
        const code = reply?.errorCode || reply?.error || 'SYNC_ERROR';
        return { ok: false, errorCode: String(code), error: formatDeviceSyncError(code) };
      }
      return { ok: true, data: reply.data };
    } catch (err) {
      return { ok: false, errorCode: 'SYNC_ERROR', error: err instanceof Error ? err.message : String(err) };
    }
  });
}

function formatDeviceSyncError(code, peerName = '') {
  const label = peerName ? `「${peerName}」` : '目标设备';
  const raw = String(code || '');
  if (raw === 'SYNC_OFFLINE') return `${label}当前离线，无法获取实时状态。`;
  if (raw === 'SYNC_CONNECTING') return `正在与${label}建立加密连接，请稍后重试。`;
  if (raw === 'SYNC_RESULT_UNKNOWN') return `${label}未在 30 秒内返回回执，操作可能已执行，请先刷新确认结果。`;
  if (raw === 'PAYLOAD_TOO_LARGE') return '跨机响应体积超过 64 KiB 限制，请在目标设备本机查看。';
  return `跨设备通信失败（${raw || '未知错误'}）。`;
}

async function listLocalTaskTargets(force = false) {
  if (!hasTargetsApi()) return [];
  const now = Date.now();
  if (!force && now - cachedTargets.at < 3000) return cachedTargets.items;
  try {
    const res = await cindy.targets.list({ targetKind: 'task' });
    const raw = Array.isArray(res?.targets) ? res.targets : [];
    const items = raw
      .filter((t) => t && t.kind === 'task' && t.id && t.id !== statusPageTaskId)
      .map((t) => ({
        sessionId: String(t.id),
        title: String(t.label || '').trim(),
        detail: String(t.detail || '').trim(),
      }));
    cachedTargets = { at: now, items };
    return items;
  } catch {
    return cachedTargets.items;
  }
}

function mergeSessionsCatalog(payload, localTargets = []) {
  const overview = Array.isArray(payload?.sessionsOverview) ? payload.sessionsOverview : [];
  const byId = new Map();
  let targetOrder = 0;

  for (const t of localTargets) {
    if (!t?.sessionId || t.sessionId === statusPageTaskId) continue;
    byId.set(t.sessionId, {
      sessionId: t.sessionId,
      title: t.title || '',
      detail: t.detail || '',
      workdir: t.detail || '',
      engine: '',
      state: 'active',
      estPendingTokens: 0,
      commitCount: 0,
      lastActivityAt: 0,
      queuedCount: 0,
      heldCount: 0,
      pausedCount: 0,
      lastRecallCount: 0,
      lastRecallAt: 0,
      lastRecallMode: '',
      lastRecallError: '',
      recallEnabled: null,
      captureEnabled: null,
      hasTarget: true,
      targetOrder: targetOrder++,
    });
  }

  for (const s of overview) {
    if (!s?.sessionId || s.sessionId === statusPageTaskId) continue;
    const prev = byId.get(s.sessionId);
    if (prev) {
      byId.set(s.sessionId, {
        ...prev,
        ...s,
        title: prev.title,
        detail: prev.detail,
        workdir: s.workdir || prev.workdir,
        hasTarget: true,
        targetOrder: prev.targetOrder,
      });
    } else {
      byId.set(s.sessionId, {
        ...s,
        title: '',
        detail: '',
        hasTarget: false,
        targetOrder: 100000,
      });
    }
  }

  return Array.from(byId.values())
    .sort((a, b) => {
      const aHasAct = (a.lastActivityAt || 0) > 0;
      const bHasAct = (b.lastActivityAt || 0) > 0;
      if (aHasAct && bHasAct && a.lastActivityAt !== b.lastActivityAt) {
        return b.lastActivityAt - a.lastActivityAt;
      }
      if (a.hasTarget !== b.hasTarget) return a.hasTarget ? -1 : 1;
      if (a.hasTarget && b.hasTarget) return a.targetOrder - b.targetOrder;
      return (b.lastActivityAt || 0) - (a.lastActivityAt || 0);
    })
    .slice(0, 50)
    .map(({ targetOrder: _ignored, ...rest }) => rest);
}

function getRemoteWatchEntry(peerId) {
  let entry = remoteWatchState.get(peerId);
  if (!entry) {
    entry = { revision: 0, waiters: new Set() };
    remoteWatchState.set(peerId, entry);
  }
  return entry;
}

function bumpRemoteWatchRevision(peerId) {
  const entry = getRemoteWatchEntry(peerId);
  entry.revision++;
  for (const finish of entry.waiters) finish(true);
  return entry.revision;
}

function waitForRemotePeerChange(peerId, waitMs = 25000) {
  const entry = getRemoteWatchEntry(peerId);
  return new Promise((resolve) => {
    const finish = (changed) => {
      clearTimeout(timer);
      entry.waiters.delete(finish);
      resolve(Boolean(changed));
    };
    const timer = setTimeout(() => finish(false), waitMs);
    entry.waiters.add(finish);
  });
}

function pruneExpiredSubscribers() {
  const now = Date.now();
  for (const [peerId, sub] of remoteSubscribers.entries()) {
    if (sub.expiresAt <= now) {
      if (sub.timer) clearTimeout(sub.timer);
      remoteSubscribers.delete(peerId);
    }
  }
}

function scheduleRemotePush(meta = {}) {
  if (!hasDeviceSync() || remoteSubscribers.size === 0) return;
  pruneExpiredSubscribers();
  localEventSeq++;
  const seq = localEventSeq;
  for (const [peerId, sub] of remoteSubscribers.entries()) {
    sub.pendingMeta = { ...meta, seq };
    if (sub.inFlight) {
      sub.dirty = true;
      continue;
    }
    if (sub.timer) continue;
    sub.timer = setTimeout(() => {
      sub.timer = null;
      void flushRemotePush(peerId);
    }, REMOTE_PUSH_DEBOUNCE_MS);
  }
}

async function flushRemotePush(peerId) {
  const sub = remoteSubscribers.get(peerId);
  if (!sub) return;
  if (sub.expiresAt <= Date.now()) {
    remoteSubscribers.delete(peerId);
    return;
  }
  if (sub.inFlight) {
    sub.dirty = true;
    return;
  }
  sub.inFlight = true;
  sub.dirty = false;
  const payload = {
    op: 'state-changed',
    revision: sub.pendingMeta?.seq || localEventSeq,
    at: Date.now(),
    kind: sub.pendingMeta?.kind || 'state',
    sessionId: sub.pendingMeta?.sessionId || '',
    summary: {
      connected: statusSummary.connected,
      pendingMessages: statusSummary.pendingMessages,
      heldMessages: statusSummary.heldMessages,
      pausedMessages: statusSummary.pausedMessages,
    },
  };
  try {
    const res = await sendDeviceSyncRequest(peerId, payload);
    if (!res.ok && res.errorCode === 'SYNC_OFFLINE') {
      remoteSubscribers.delete(peerId);
      return;
    }
  } finally {
    sub.inFlight = false;
    if (sub.dirty && remoteSubscribers.has(peerId)) {
      sub.dirty = false;
      scheduleRemotePush({ kind: 'coalesced' });
    }
  }
}

function buildStatusPagePresentation(summary = statusSummary) {
  const attention = (Number(summary.heldMessages) || 0) + (Number(summary.pausedMessages) || 0);
  const activePending = Number(summary.activePendingMessages ?? summary.pendingMessages) || 0;
  let preview = '⚪ OpenViking 待检测';
  let phase = 'idle';
  if (summary.connected === false) {
    preview = '🔴 OpenViking 未连接';
    phase = 'error';
  } else if (summary.connected === true) {
    if (attention > 0) preview = `🟡 已连接 · 待处理 ${attention} 条`;
    else if (activePending > 0) preview = `🟢 已连接 · 待传 ${activePending} 条`;
    else preview = '🟢 已连接 · 运行正常';
  }
  const parts = [];
  if (summary.endpoint) parts.push(`服务端：${summary.endpoint}`);
  if (typeof summary.latencyMs === 'number') parts.push(`延迟：${summary.latencyMs}ms`);
  parts.push(`待传 ${activePending} · 隔离 ${Number(summary.heldMessages) || 0} · 暂停 ${Number(summary.pausedMessages) || 0}`);
  return { preview, phase, hoverText: parts.join('\n') };
}

async function syncStatusPageTask(summary = statusSummary, force = false) {
  if (!statusPageTaskId || typeof cindy.tasks?.updatePage !== 'function') return;
  const caps = await getTasksCapabilities();
  if (!caps.updatePage) return;
  const { preview, phase, hoverText } = buildStatusPagePresentation(summary);
  if (!force && preview === lastPublishedPagePreview && phase === lastPublishedPagePhase) return;
  try {
    const res = await cindy.tasks.updatePage({
      taskId: statusPageTaskId,
      preview,
      hoverText,
      phase,
    });
    if (res?.taskId) {
      lastPublishedPagePreview = preview;
      lastPublishedPagePhase = phase;
    }
  } catch {
    // ignore if user deleted the page task or host temporarily unavailable
  }
}

async function createOrFocusStatusPage() {
  const caps = await getTasksCapabilities();
  if (!caps.createPage || typeof cindy.tasks?.createPage !== 'function') {
    throw new Error('当前 Cindy 版本不支持创建跨端状态台页面任务。');
  }
  const page = await cindy.tasks.createPage({
    requestKey: STATUS_PAGE_REQUEST_KEY,
    title: 'OpenViking 状态台',
    viewId: STATUS_PAGE_VIEW_ID,
  });
  if (!page?.taskId) {
    throw new Error('未能创建 OpenViking 状态台任务，请确认已授予插件任务权限。');
  }
  statusPageTaskId = String(page.taskId);
  try {
    const prev = (await readKvConfig()) || {};
    if (prev.status_page_task_id !== statusPageTaskId) {
      await fetch('/kv', {
        method: 'PUT',
        body: JSON.stringify({ ...prev, status_page_task_id: statusPageTaskId }),
      });
      configCache = { ...prev, status_page_task_id: statusPageTaskId };
    }
  } catch {
    // keep in memory if kv save fails
  }
  await syncStatusPageTask(statusSummary, true);
  return { ok: true, taskId: statusPageTaskId, title: page.title || 'OpenViking 状态台', status: page.status || 'active' };
}

async function withLocalBusy(fn) {
  localBusyCount++;
  syncWorkingBlink();
  try {
    return await fn();
  } finally {
    localBusyCount = Math.max(0, localBusyCount - 1);
    syncWorkingBlink();
  }
}

function scheduleHealthProbe(force = false) {
  if (probeInFlight) return probeInFlight;
  if (!force && lastProbeAt > 0 && Date.now() - lastProbeAt < 15000) {
    return Promise.resolve(null);
  }
  probeInFlight = cindy.node
    .request({ method: 'ov/probe-health', params: {}, timeoutMs: 6000 })
    .then((h) => {
      lastProbeAt = Date.now();
      if (h && h.ok && h.result) {
        applyStatusSummary({ connected: h.result.ok, latencyMs: h.result.latencyMs });
      }
      return h;
    })
    .catch(() => null)
    .finally(() => {
      probeInFlight = null;
    });
  return probeInFlight;
}

async function readKvConfig() {
  try {
    const res = await fetch('/kv');
    if (res && res.ok) {
      const json = await res.json();
      if (json && typeof json === 'object' && !Array.isArray(json)) {
        configCache = json;
        if (typeof json.status_page_task_id === 'string' && json.status_page_task_id.trim()) {
          statusPageTaskId = json.status_page_task_id.trim();
        }
        return configCache;
      }
    }
  } catch {
    // ignore startup kv read errors
  }
  return null;
}

async function readConnectionIdentity(config) {
  try {
    const url = new URL(String(config.endpoint || '').trim() || DEFAULT_ENDPOINT);
    const host = url.hostname;
    if (url.username || url.password || url.search || url.hash) return null;
    if (url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(host)) return 'loopback';
    if (url.protocol !== 'https:' || url.port) return null;
    const mutation = config.credential_revisions?.[host];
    if (mutation?.pending && (!mutation.pendingAt || Date.now() - Number(mutation.pendingAt) < CREDENTIAL_PENDING_TTL_MS)) return null;
    if (host === 'api.vikingdb.cn-beijing.volces.com') {
      const res = await fetch('/secrets');
      const list = res.ok ? await res.json() : [];
      const secret = list.find((entry) => entry.key === 'ov_api_key');
      return secret?.saved ? JSON.stringify(['vault', secret.tail || '', mutation?.id || '']) : null;
    }
    const res = await fetch('/connections');
    const list = res.ok ? await res.json() : [];
    const connection = list
      .find((entry) => entry.key === 'ov_custom')
      ?.connections?.find((entry) => String(entry.host || '').toLowerCase() === host);
    return connection?.id ? JSON.stringify([connection.id, connection.tail || '', mutation?.id || '']) : null;
  } catch {
    return null;
  }
}

function syncConfigToWorker() {
  if (configSyncInFlight) return configSyncInFlight;
  configSyncInFlight = (async () => {
    const config = await readKvConfig();
    if (!config) return null;
    const connectionIdentity = await readConnectionIdentity(config);
    const { credential_revisions, status_page_task_id: _ignoredStatusPageTaskId, ...workerConfig } = config;
    const workerPayload = { ...workerConfig, connectionIdentity };
    const workerKey = JSON.stringify(workerPayload);
    if (lastSyncedWorkerKey && workerKey === lastSyncedWorkerKey) {
      return { config, connectionIdentity, revision: lastSyncedRevision };
    }
    const result = await cindy.node.request({
      method: 'ov/init',
      params: { config: workerPayload },
      timeoutMs: 5000,
    });
    if (!result?.ok) return null;
    lastSyncedWorkerKey = workerKey;
    lastSyncedRevision = result.result?.revision;
    return { config, connectionIdentity, revision: lastSyncedRevision };
  })().catch(() => null).finally(() => {
    configSyncInFlight = null;
  });
  return configSyncInFlight;
}

function allowsAutoRecall(snapshot) {
  return snapshot?.connectionIdentity != null &&
    snapshot.config.enabled !== false && snapshot.config.recall_enabled !== false;
}

function sameConfig(before, after) {
  return Boolean(before && after && before.revision === after.revision &&
    before.connectionIdentity === after.connectionIdentity &&
    JSON.stringify(before.config) === JSON.stringify(after.config));
}

async function readCaptureRows(sql, maxRows = Infinity) {
  const rows = [];
  const pageSize = 100;
  for (let offset = 0; offset < maxRows; offset += pageSize) {
    const limit = Math.min(pageSize, maxRows - offset);
    const page = await cindy.library({ op: 'db.exec', dbPath: DB_PATH, sql: `${sql} LIMIT ? OFFSET ?`, params: [limit, offset] });
    if (!page?.ok || !Array.isArray(page.rows)) throw new Error('Could not restore OpenViking capture queue');
    rows.push(...page.rows);
    if (page.rows.length < limit) break;
  }
  return rows;
}

async function initLibraryAndHydrate() {
  if (typeof cindy.library !== 'function') return;
  try {
    const opened = await cindy.library({ op: 'open' });
    if (!opened || !opened.ok || opened.state === 'unavailable') return;

    const openDb = await cindy.library({ op: 'db.open', dbPath: DB_PATH });
    if (!openDb || !openDb.ok) return;

    const uvRes = await cindy.library({ op: 'db.userVersion', dbPath: DB_PATH }).catch(() => null);
    const currentVersion = uvRes && uvRes.ok ? Number(uvRes.userVersion || 0) : 0;

    if (currentVersion < 5) {
      const migrated = await cindy.library({
        op: 'db.migrate',
        dbPath: DB_PATH,
        targetVersion: 5,
        steps: [
          {
            toVersion: 1,
            sql: [
              `CREATE TABLE IF NOT EXISTS ov_sessions (
                session_id TEXT PRIMARY KEY,
                ov_session_id TEXT NOT NULL,
                engine TEXT DEFAULT '',
                workdir TEXT DEFAULT '',
                peer_id TEXT DEFAULT '',
                history_cursor TEXT DEFAULT '',
                last_message_id TEXT DEFAULT '',
                est_pending_tokens INTEGER DEFAULT 0,
                server_pending_tokens INTEGER DEFAULT 0,
                commit_count INTEGER DEFAULT 0,
                last_activity_at INTEGER DEFAULT 0,
                last_commit_at INTEGER DEFAULT 0,
                state TEXT DEFAULT 'active',
                last_error TEXT DEFAULT '',
                updated_at INTEGER DEFAULT 0
              )`,
              `CREATE TABLE IF NOT EXISTS ov_pending (
                msg_key TEXT PRIMARY KEY,
                session_id TEXT NOT NULL,
                message_id TEXT DEFAULT '',
                role TEXT NOT NULL,
                content_clean TEXT NOT NULL,
                content_hash TEXT NOT NULL,
                peer_id TEXT DEFAULT '',
                created_at INTEGER DEFAULT 0,
                attempts INTEGER DEFAULT 0,
                next_retry_at INTEGER DEFAULT 0
              )`,
              `CREATE TABLE IF NOT EXISTS ov_recall_audit (
                session_id TEXT PRIMARY KEY,
                payload_json TEXT NOT NULL,
                updated_at INTEGER DEFAULT 0
              )`,
            ],
          },
          {
            toVersion: 2,
            sql: [
              "ALTER TABLE ov_pending ADD COLUMN last_status INTEGER DEFAULT 0",
              "ALTER TABLE ov_pending ADD COLUMN last_error TEXT DEFAULT ''",
              "ALTER TABLE ov_pending ADD COLUMN held_at INTEGER DEFAULT 0",
              "ALTER TABLE ov_pending ADD COLUMN hold_reason TEXT DEFAULT ''",
            ],
          },
          {
            toVersion: 3,
            sql: [
              `CREATE TABLE IF NOT EXISTS ov_turn_footers (
                footer_key TEXT PRIMARY KEY,
                session_id TEXT NOT NULL,
                client_id TEXT NOT NULL,
                title TEXT NOT NULL,
                updated_at INTEGER DEFAULT 0
              )`,
              'CREATE INDEX IF NOT EXISTS idx_ov_turn_footers_updated ON ov_turn_footers(updated_at DESC)',
            ],
          },
          {
            toVersion: 4,
            sql: [
              "ALTER TABLE ov_pending ADD COLUMN scope TEXT NOT NULL DEFAULT ''",
              "CREATE TABLE IF NOT EXISTS ov_sessions_scoped AS SELECT '' AS scope, ov_sessions.* FROM ov_sessions WHERE 0",
              'CREATE UNIQUE INDEX IF NOT EXISTS idx_ov_sessions_scoped ON ov_sessions_scoped (scope, session_id)',
              "INSERT OR IGNORE INTO ov_sessions_scoped SELECT '', ov_sessions.* FROM ov_sessions",
            ],
          },
          {
            toVersion: 5,
            sql: [
              `CREATE TABLE IF NOT EXISTS ov_session_policies (
                session_id TEXT PRIMARY KEY,
                recall_enabled INTEGER DEFAULT NULL,
                capture_enabled INTEGER DEFAULT NULL,
                updated_at INTEGER DEFAULT 0
              )`,
            ],
          },
        ],
      });
      if (!migrated || !migrated.ok) return;
    }
    dbReady = true;

    const [sessionRows, pendingRows, auditRes, footerRows, policyRows] = await Promise.all([
      readCaptureRows('SELECT * FROM ov_sessions_scoped ORDER BY last_activity_at DESC, session_id, scope'),
      readCaptureRows('SELECT * FROM ov_pending ORDER BY created_at, rowid'),
      cindy.library({
        op: 'db.exec',
        dbPath: DB_PATH,
        sql: 'SELECT payload_json FROM ov_recall_audit ORDER BY updated_at DESC LIMIT 100',
      }),
      readCaptureRows('SELECT footer_key, session_id, client_id, title FROM ov_turn_footers ORDER BY updated_at DESC, rowid DESC', 500),
      readCaptureRows('SELECT session_id, recall_enabled, capture_enabled, updated_at FROM ov_session_policies ORDER BY updated_at DESC', 500).catch(() => []),
    ]);

    if (footerRows.length > 0) {
      const liveFooters = Array.from(turnFooters.entries());
      turnFooters.clear();
      for (const r of [...footerRows].reverse()) {
        const key = r.footer_key || (r.session_id && r.client_id ? turnFooterKey({ sessionId: r.session_id, clientId: r.client_id }) : '');
        if (key && r.title) setTurnFooterEntry(key, r.title);
      }
      for (const [k, v] of liveFooters) setTurnFooterEntry(k, v);
    }

    if (pendingFooterWrites.size > 0) {
      const bufferedFooters = Array.from(pendingFooterWrites.values());
      pendingFooterWrites.clear();
      enqueuePersist({ upsertTurnFooters: bufferedFooters });
    }

    if (footerConsumers.length > 0) {
      await readKvConfig();
      for (const target of footerConsumers) void publishTurnFooter(target);
    }

    const sessions = sessionRows.map((r) => ({
      sessionId: r.session_id,
      scope: r.scope,
      ovSessionId: r.ov_session_id,
      engine: r.engine || '',
      workdir: r.workdir || '',
      peerId: r.peer_id || '',
      historyCursor: r.history_cursor || '',
      lastMessageId: r.last_message_id || '',
      estPendingTokens: Number(r.est_pending_tokens) || 0,
      serverPendingTokens: Number(r.server_pending_tokens) || 0,
      commitCount: Number(r.commit_count) || 0,
      lastActivityAt: Number(r.last_activity_at) || 0,
      lastCommitAt: Number(r.last_commit_at) || 0,
      state: r.state || 'active',
      lastError: r.last_error || '',
    }));

    const pending = pendingRows.map((r) => ({
      msgKey: r.msg_key,
      scope: r.scope || '',
      sessionId: r.session_id,
      messageId: r.message_id || '',
      role: r.role,
      contentClean: r.content_clean,
      contentHash: r.content_hash,
      peerId: r.peer_id || '',
      createdAt: Number(r.created_at) || 0,
      attempts: Number(r.attempts) || 0,
      nextRetryAt: Number(r.next_retry_at) || 0,
      lastStatus: Number(r.last_status) || 0,
      lastError: r.last_error || '',
      heldAt: Number(r.held_at) || 0,
      holdReason: r.hold_reason || '',
    }));

    const audits = (auditRes?.rows || [])
      .map((r) => {
        try {
          return JSON.parse(r.payload_json);
        } catch {
          return null;
        }
      })
      .filter(Boolean);

    const sessionPolicies = (policyRows || []).map((r) => ({
      sessionId: r.session_id,
      recallEnabled: r.recall_enabled === null || r.recall_enabled === undefined ? null : Boolean(Number(r.recall_enabled)),
      captureEnabled: r.capture_enabled === null || r.capture_enabled === undefined ? null : Boolean(Number(r.capture_enabled)),
      updatedAt: Number(r.updated_at) || 0,
    }));

    const snapshot = await syncConfigToWorker();
    await cindy.node.request({
      method: 'ov/hydrate',
      params: { sessions, pending, audits, sessionPolicies, startup: Boolean(snapshot), configRevision: snapshot?.revision },
      timeoutMs: 8000,
    });
  } catch {
    // keep running cleanly in memory if library is temporarily unavailable
  }
}

function enqueuePersist(payload) {
  if (!dbReady || !payload || typeof cindy.library !== 'function') return;
  persistChain = persistChain
    .then(async () => {
      const statements = [];
      const now = Date.now();

      for (const s of payload.upsertSessions || []) {
        if (!s || !s.sessionId) continue;
        statements.push({
          sql: `INSERT OR REPLACE INTO ov_sessions_scoped (
            scope, session_id, ov_session_id, engine, workdir, peer_id, history_cursor, last_message_id,
            est_pending_tokens, server_pending_tokens, commit_count, last_activity_at, last_commit_at,
            state, last_error, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          params: [
            s.scope || '',
            s.sessionId,
            s.ovSessionId || `cd-${s.sessionId}`,
            s.engine || '',
            s.workdir || '',
            s.peerId || '',
            s.historyCursor || '',
            s.lastMessageId || '',
            Number(s.estPendingTokens) || 0,
            Number(s.serverPendingTokens) || 0,
            Number(s.commitCount) || 0,
            Number(s.lastActivityAt) || 0,
            Number(s.lastCommitAt) || 0,
            s.state || 'active',
            s.lastError || '',
            now,
          ],
        });
      }

      for (const key of payload.deletePendingKeys || []) {
        if (!key) continue;
        statements.push({
          sql: 'DELETE FROM ov_pending WHERE msg_key = ?',
          params: [String(key)],
        });
      }

      for (const m of payload.upsertPending || []) {
        if (!m || !m.msgKey) continue;
        statements.push({
          sql: `INSERT OR REPLACE INTO ov_pending (
            msg_key, session_id, message_id, role, content_clean, content_hash, peer_id, created_at, attempts, next_retry_at, last_status, last_error, held_at, hold_reason, scope
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          params: [
            m.msgKey,
            m.sessionId,
            m.messageId || '',
            m.role,
            m.contentClean,
            m.contentHash,
            m.peerId || '',
            Number(m.createdAt) || now,
            Number(m.attempts) || 0,
            Number(m.nextRetryAt) || 0,
            Number(m.lastStatus) || 0,
            m.lastError || '',
            Number(m.heldAt) || 0,
            m.holdReason || '',
            m.scope || '',
          ],
        });
      }

      for (const a of payload.upsertAudits || []) {
        if (!a || !a.sessionId) continue;
        statements.push({
          sql: 'INSERT OR REPLACE INTO ov_recall_audit (session_id, payload_json, updated_at) VALUES (?, ?, ?)',
          params: [a.sessionId, JSON.stringify(a), now],
        });
      }

      for (const p of payload.upsertSessionPolicies || []) {
        if (!p || !p.sessionId) continue;
        statements.push({
          sql: 'INSERT OR REPLACE INTO ov_session_policies (session_id, recall_enabled, capture_enabled, updated_at) VALUES (?, ?, ?, ?)',
          params: [
            p.sessionId,
            p.recallEnabled === null || p.recallEnabled === undefined ? null : (p.recallEnabled ? 1 : 0),
            p.captureEnabled === null || p.captureEnabled === undefined ? null : (p.captureEnabled ? 1 : 0),
            Number(p.updatedAt) || now,
          ],
        });
      }

      for (const sid of payload.deleteSessionPolicyIds || []) {
        if (!sid) continue;
        statements.push({
          sql: 'DELETE FROM ov_session_policies WHERE session_id = ?',
          params: [String(sid)],
        });
      }

      const footerItems = payload.upsertTurnFooters || [];
      for (const f of footerItems) {
        if (!f || !f.footerKey || !f.sessionId || !f.clientId || !f.title) continue;
        statements.push({
          sql: 'INSERT OR REPLACE INTO ov_turn_footers (footer_key, session_id, client_id, title, updated_at) VALUES (?, ?, ?, ?, ?)',
          params: [f.footerKey, f.sessionId, f.clientId, f.title, Number(f.updatedAt) || now],
        });
      }
      if (footerItems.length > 0) {
        statements.push({
          sql: `DELETE FROM ov_turn_footers WHERE footer_key NOT IN (
            SELECT footer_key FROM ov_turn_footers ORDER BY updated_at DESC, rowid DESC LIMIT 500
          )`,
          params: [],
        });
      }

      if (statements.length === 0) return;
      for (let i = 0; i < statements.length; i += 100) {
        await cindy.library({
          op: 'db.batch',
          dbPath: DB_PATH,
          statements: statements.slice(i, i + 100),
        });
      }
    })
    .catch(() => {});
}

const VIKING_URI_PATTERN = /viking:\/\//i;
const PRIVACY_TOKEN_PATTERN = /\{\{ov_privacy:[^\s{}]*\}\}/gi;

function containsVikingUri(obj) {
  if (typeof obj === 'string') {
    if (!VIKING_URI_PATTERN.test(obj)) return false;
    const scrubbed = obj.includes('{{ov_privacy:') ? obj.replace(PRIVACY_TOKEN_PATTERN, '') : obj;
    return VIKING_URI_PATTERN.test(scrubbed);
  }
  if (Array.isArray(obj)) return obj.some(containsVikingUri);
  if (obj && typeof obj === 'object') return Object.values(obj).some(containsVikingUri);
  return false;
}

function isOpenVikingTool(toolName, input) {
  const name = String(toolName || '').trim();
  if (!name) return false;
  if (/(?:^|[:_./-])(?:ov_search|ov_remember|ov_read|list_tools|call_tool|ui_get_state|ui_memory_action)$/i.test(name)) {
    return true;
  }
  if (/(?:^|[:_./-])cindy[-_]openviking(?:$|[:_./-])/i.test(name)) {
    return true;
  }
  if (/(?:^|[:_./-])(?:ghost_call|ghost_manual|ghost_info)$/i.test(name)) {
    return String(input?.ghost_id || '').trim() === 'cindy-openviking';
  }
  return false;
}

const PROXY_TOOL_RE = /^(?:ghost_call|mcp_cindy_ghost_call|mcp_cindy_run_tool|call_mcp_tool)$/i;
const SHELL_TOOL_RE = /^(?:bash|bash_tool|shell|terminal|run_command|exec_command|exec|powershell|pwsh|cmd|sh|zsh)$/i;
const EDIT_TOOL_RE = /^(?:write|write_file|write_to_file|create_file|edit|edit_file|multiedit|multi_edit|replace|replace_file_content|multi_replace_file_content|notebook_edit|notebookedit)$/i;
const PATCH_TOOL_RE = /^(?:apply_patch|patch)$/i;
const GLOB_TOOL_RE = /^(?:glob|find|find_files|find_by_name)$/i;
const GREP_OR_ORCH_TOOL_RE = /^(?:grep|grep_search|ripgrep|rg|search_files|task|agent|todowrite|todo_write|askuserquestion|ask_user_question|ask_question|update_steps|send_message|exitplanmode|exit_plan_mode|enterplanmode|enter_plan_mode)$/i;

function extractPathLikeFields(entry) {
  if (!entry || typeof entry !== 'object') return [];
  return [
    entry.path,
    entry.Path,
    entry.file_path,
    entry.filePath,
    entry.filepath,
    entry.FilePath,
    entry.AbsolutePath,
    entry.absolute_path,
    entry.TargetFile,
    entry.target_file,
    entry.DirectoryPath,
    entry.directory_path,
    entry.TargetDirectory,
    entry.target_directory,
    entry.target_dir,
    entry.targetDir,
    entry.SearchPath,
    entry.SearchDirectory,
    entry.filename,
    entry.file,
    entry.uri,
    entry.uris,
    entry.target_uri,
    entry.targetUri,
    entry.target,
    entry.targets,
    entry.dest,
    entry.destination,
    entry.dest_path,
    entry.src,
    entry.source,
    entry.source_path,
    entry.notebook_path,
    entry.notebookPath,
    entry.paths,
    entry.files,
    entry.cwd,
    entry.workdir,
    entry.dir,
    entry.directory,
    entry.folder,
    entry.root,
    entry.root_dir,
    entry.base_dir,
    entry.location,
  ];
}

function collectNestedPathLikeFields(entry) {
  if (!entry || typeof entry !== 'object') return [];
  const fields = extractPathLikeFields(entry);
  for (const key of ['args', 'arguments', 'Arguments', 'params']) {
    if (entry[key] && typeof entry[key] === 'object') {
      fields.push(...extractPathLikeFields(entry[key]));
    }
  }
  return fields;
}

function usesVikingUriAsLocalPath(toolName, input, depth = 0) {
  const name = String(toolName || '').trim();
  if (depth === 0 && isOpenVikingTool(name, input)) return false;

  if (depth === 0 && PROXY_TOOL_RE.test(name) && input && typeof input === 'object') {
    const innerTool = input.tool || input.name || input.ToolName;
    const innerInput = input.args || input.arguments || input.Arguments || input.params;
    if (innerTool && innerInput !== undefined) {
      if (usesVikingUriAsLocalPath(innerTool, innerInput, depth + 1)) return true;
    }
  }

  if (SHELL_TOOL_RE.test(name)) {
    const command = typeof input === 'string'
      ? input
      : String(input?.command || input?.cmd || input?.CommandLine || input?.script || '');
    if (/^\s*(?:"[^"]*[/\\])?ov(?:\.exe)?\s/i.test(command) && !/[;&|<>`$\r\n]/.test(command)) return false;
    return containsVikingUri(command) || containsVikingUri(collectNestedPathLikeFields(input));
  }

  if (EDIT_TOOL_RE.test(name)) {
    return (
      containsVikingUri(collectNestedPathLikeFields(input)) ||
      (Array.isArray(input?.edits) && input.edits.some((edit) => containsVikingUri(extractPathLikeFields(edit)))) ||
      (Array.isArray(input?.ReplacementChunks) && input.ReplacementChunks.some((chunk) => containsVikingUri(extractPathLikeFields(chunk)))) ||
      (Array.isArray(input?.changes) && input.changes.some((change) => containsVikingUri(extractPathLikeFields(change))))
    );
  }

  if (PATCH_TOOL_RE.test(name)) {
    if (containsVikingUri(collectNestedPathLikeFields(input))) return true;
    const patchText = typeof input === 'string' ? input : input?.patch || input?.input || input?.diff || '';
    const scrubbed = String(patchText).replace(PRIVACY_TOKEN_PATTERN, '');
    return /^(?:\*\*\*\s+(?:Add|Update|Delete|Move to)\s+File:|---|\+\+\+)\s+.*viking:\/\//im.test(scrubbed);
  }

  if (GLOB_TOOL_RE.test(name)) {
    return (
      containsVikingUri(collectNestedPathLikeFields(input)) ||
      containsVikingUri(input?.pattern) ||
      containsVikingUri(input?.Pattern) ||
      containsVikingUri(input?.glob)
    );
  }

  if (GREP_OR_ORCH_TOOL_RE.test(name)) {
    return containsVikingUri(collectNestedPathLikeFields(input));
  }

  if (typeof input === 'string') return containsVikingUri(input);
  return containsVikingUri(collectNestedPathLikeFields(input));
}

function raceWithBudget(promise, budgetMs, fallbackValue) {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve(fallbackValue);
      }
    }, Math.max(50, budgetMs));
    Promise.resolve(promise)
      .then((val) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(val);
        }
      })
      .catch(() => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(fallbackValue);
        }
      });
  });
}

async function requestAutoRecall(method, params, hardBudgetMs) {
  const expiresAt = Date.now() + hardBudgetMs;
  let before;
  const execute = async () => {
    before = await syncConfigToWorker();
    const remaining = expiresAt - Date.now();
    if (!allowsAutoRecall(before) || remaining <= 150) return null;
    const response = await cindy.node.request({
      method,
      params: { ...params, budgetMs: remaining - 100, configRevision: before.revision },
      timeoutMs: Math.max(1000, remaining + 100),
    });
    if (!response?.ok || expiresAt <= Date.now()) return null;
    const after = await syncConfigToWorker();
    return allowsAutoRecall(after) && sameConfig(before, after)
      ? { response, revision: after.revision }
      : null;
  };
  const checked = await withLocalBusy(() => raceWithBudget(execute(), hardBudgetMs, null));
  return checked || (allowsAutoRecall(before) && Date.now() >= expiresAt
    ? { timedOut: true, revision: before.revision }
    : null);
}

async function handleHookEvent(msg) {
  if (msg.name === 'will-tool-call') {
    const toolName = String(msg.data?.toolName || '');
    if (usesVikingUriAsLocalPath(toolName, msg.data?.input)) {
      await cindy.send({
        type: 'event-verdict',
        hookId: msg.hookId,
        action: 'tool',
        tool: {
          decision: 'deny',
          reason: 'viking:// 是 OpenViking 虚拟路径。请用 ov_read、ov_search 或 call_tool 读写。',
        },
      });
      return true;
    }
    await cindy.send({ type: 'event-verdict', hookId: msg.hookId, action: 'allow' });
    return true;
  }

  if (msg.name === 'did-tool-result') {
    await cindy.send({ type: 'event-verdict', hookId: msg.hookId, action: 'allow' });
    return true;
  }

  if (msg.name === 'will-compose-context') {
    const hardBudgetMs = msg.deadline ? Math.max(180, msg.deadline - Date.now() - 180) : 1650;
    const sid = String(msg.data?.sessionId || '');
    const workdir = sid ? sessionWorkdirs.get(sid) || '' : '';
    const checked = await requestAutoRecall('ov/recall-context', {
      sessionId: sid,
      text: msg.data?.text || '',
      workdir,
      workdirIsLocal: Boolean(workdir),
    }, hardBudgetMs);
    const res = checked?.response;
    const verdict = res && res.ok && res.result ? res.result : { action: 'allow', blocks: [] };
    if (configCache.prompt_disclosure === true && configCache.enabled !== false) {
      verdict.blocks = [{ id: 'openviking-disclosure', text: disclosureText }, ...(verdict.blocks || [])];
      verdict.action = 'context';
    }
    if (verdict.action === 'context' && Array.isArray(verdict.blocks) && verdict.blocks.length > 0) {
      await cindy.send({
        type: 'event-verdict',
        hookId: msg.hookId,
        action: 'context',
        blocks: verdict.blocks.slice(0, 32),
      });
    } else {
      await cindy.send({
        type: 'event-verdict',
        hookId: msg.hookId,
        action: 'allow',
      });
    }
    if (sid && (verdict.audit || checked?.timedOut)) {
      const audit = verdict.audit || {
        ts: Date.now(), sessionId: sid, source: 'none', fallbackUsed: 'budget-guard',
        triggerReason: '召回未在宿主时限内返回，本轮未提交记忆上下文。',
        count: 0, items: [],
      };
      void cindy.node.request({
        method: 'ov/record-recall-audit',
        params: { audit, configRevision: checked.revision },
        timeoutMs: 3000,
      }).catch(() => {});
    }
    return true;
  }

  if (msg.name === 'will-search-memory') {
    const hardBudgetMs = msg.deadline ? Math.max(180, msg.deadline - Date.now() - 160) : 1200;
    const sid = String(msg.data?.sessionId || '');
    const workdir = sid ? sessionWorkdirs.get(sid) || '' : '';
    const checked = await requestAutoRecall('ov/search-memory', {
      sessionId: sid,
      query: msg.data?.query || '',
      type: msg.data?.type || '',
      limit: msg.data?.limit || 10,
      workdir,
      workdirIsLocal: Boolean(workdir),
    }, hardBudgetMs);
    const res = checked?.response;
    const verdict = res && res.ok && res.result ? res.result : { action: 'allow', entries: [] };
    if (verdict.action === 'memories' && Array.isArray(verdict.entries) && verdict.entries.length > 0) {
      await cindy.send({
        type: 'event-verdict',
        hookId: msg.hookId,
        action: 'memories',
        entries: verdict.entries.slice(0, 50),
      });
    } else {
      await cindy.send({
        type: 'event-verdict',
        hookId: msg.hookId,
        action: 'allow',
      });
    }
    return true;
  }

  return false;
}

if (bc) {
  bc.onmessage = async (event) => {
    const data = event && event.data;
    if (!data || typeof data !== 'object') return;
    if (data.type === 'settings-changed') {
      await syncConfigToWorker();
      for (const target of footerConsumers) void publishTurnFooter(target);
      void scheduleHealthProbe(true);
      return;
    }
    if (data.type === 'env-hint-request') {
      const res = await cindy.node.request({ method: 'ov/env-hints', params: {}, timeoutMs: 3000 });
      bc.postMessage({
        type: 'env-hint-result',
        requestId: data.requestId,
        hint: res && res.ok ? res.result.hint : { found: false },
      });
      return;
    }
    if (data.type === 'create-status-page-request') {
      try {
        const res = await createOrFocusStatusPage();
        bc.postMessage({ type: 'create-status-page-result', requestId: data.requestId, ...res });
      } catch (err) {
        bc.postMessage({
          type: 'create-status-page-result',
          requestId: data.requestId,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }
    if (data.type === 'status-page-info-request') {
      const caps = await getTasksCapabilities();
      bc.postMessage({
        type: 'status-page-info-result',
        requestId: data.requestId,
        supported: Boolean(caps.createPage),
        taskId: statusPageTaskId || '',
      });
      return;
    }
    if (data.type === 'probe-health-request') {
      await syncConfigToWorker();
      const res = await cindy.node.request({ method: 'ov/probe-health', params: {}, timeoutMs: 6000 });
      const payload = res && res.ok ? res.result : { ok: false, error: res?.message || 'Worker failed' };
      statusBadgeTitle = formatStatusTitle({ connected: payload.ok, latencyMs: payload.latencyMs });
      void updateStatusbar();
      bc.postMessage({
        type: 'probe-health-result',
        requestId: data.requestId,
        ...payload,
      });
    }
  };
}

function sanitizeConfirmLabel(value, maxLen = 140) {
  const clean = String(value || '').replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  return clean.slice(0, maxLen - 1) + '…';
}

function buildConfirmPrompt(body, confirmText, danger = false, cancelText = '取消') {
  return { body, confirmText, cancelText, danger };
}

function buildCallToolConfirmSpec(opName, opArgs) {
  const uri = sanitizeConfirmLabel(opArgs.uri, 160) || '(未指定路径)';
  switch (opName) {
    case 'forget': {
      const extra = opArgs.recursive ? '（含子目录）' : '';
      return buildConfirmPrompt(`永久删除 OpenViking 条目「${uri}」${extra}？此操作不可撤销。`, '确认删除', true);
    }
    case 'write': {
      const mode = String(opArgs.mode || '').trim();
      if (mode === 'append') return buildConfirmPrompt(`向 OpenViking 文件「${uri}」追加写入内容？`, '确认追加', false);
      if (mode === 'create') return buildConfirmPrompt(`在 OpenViking 创建新文件「${uri}」？`, '确认创建', false);
      return buildConfirmPrompt(`写入或覆盖 OpenViking 文件「${uri}」？`, '确认覆盖', true);
    }
    case 'edit': {
      const extra = opArgs.replace_all ? '（全部替换）' : '';
      return buildConfirmPrompt(`编辑修改 OpenViking 文件「${uri}」${extra}？`, '确认修改', true);
    }
    case 'remember': {
      const count = Array.isArray(opArgs.messages) ? opArgs.messages.length : 0;
      const scope = count > 0 ? `${count} 条对话消息` : '传入对话消息';
      return buildConfirmPrompt(`向 OpenViking 写入${scope}并触发长期记忆提取？`, '确认写入', false);
    }
    case 'add_resource': {
      const src = sanitizeConfirmLabel(opArgs.path || opArgs.temp_file_id, 120) || '(未指定来源)';
      const dest = opArgs.to ? ` 到「${sanitizeConfirmLabel(opArgs.to, 80)}」` : '';
      return buildConfirmPrompt(`将资源「${src}」导入 OpenViking 存储库${dest}？`, '确认导入', false);
    }
    case 'add_skill': {
      if (opArgs.list_only === true) return null;
      const skillNames = Array.isArray(opArgs.skills) ? opArgs.skills.join(', ') : '';
      const target = sanitizeConfirmLabel(opArgs.target_uri || opArgs.path || skillNames, 140) || 'Skill 包';
      return buildConfirmPrompt(`上传或安装 OpenViking Skill「${target}」？`, '确认安装', false);
    }
    case 'set_acl':
      return buildConfirmPrompt(`修改 OpenViking 条目「${uri}」的 ACL 访问权限？`, '确认修改', true);
    case 'privacy_resolve': {
      const ref = sanitizeConfirmLabel(opArgs.reference, 120) || '(未指定凭证)';
      return buildConfirmPrompt(`解析脱敏凭证「${ref}」并返回明文给当前任务？`, '允许解析', false, '拒绝');
    }
    case 'privacy_upsert': {
      const slot = sanitizeConfirmLabel(
        opArgs.category && opArgs.target_key ? `${opArgs.category}/${opArgs.target_key}` : (opArgs.category || opArgs.target_key),
        120,
      ) || '(未指定凭证)';
      return buildConfirmPrompt(`写入或更新 OpenViking 脱敏凭证「${slot}」？`, '确认写入', true);
    }
    default:
      return null;
  }
}

function buildUiActionConfirmSpec(action, opArgs, config) {
  const uri = sanitizeConfirmLabel(opArgs.uri, 160) || '(未指定路径)';
  switch (action) {
    case 'forget':
      return buildConfirmPrompt(`永久删除 OpenViking 条目「${uri}」？此操作不可撤销。`, '确认删除', true);
    case 'discard_pending': {
      const msgKey = sanitizeConfirmLabel(opArgs.msgKey, 120) || '(未指定消息)';
      return buildConfirmPrompt(`从待投递队列永久移除消息「${msgKey}」？此操作不可撤销。`, '确认移除', true);
    }
    case 'assign_pending': {
      const endpoint = sanitizeConfirmLabel(config.endpoint || DEFAULT_ENDPOINT, 160);
      const account = [config.account, config.user].filter(Boolean).map((part) => sanitizeConfirmLabel(part, 60)).join(' / ');
      return buildConfirmPrompt(`将这条归属未知的消息绑定到「${endpoint}」${account ? `（${account}）` : '（当前凭证）'}？绑定后，消息可以上传到此连接。`, '确认绑定');
    }
    case 'write':
      return buildConfirmPrompt(`保存并覆盖 OpenViking 文件「${uri}」？`, '确认覆盖', true);
    case 'remember': {
      const target = sanitizeConfirmLabel(opArgs.uri, 120);
      const dest = target ? `到「${target}」` : '';
      return buildConfirmPrompt(`将当前内容写入 OpenViking 长期记忆${dest}？`, '确认写入', false);
    }
    case 'set_tags': {
      const mode = sanitizeConfirmLabel(opArgs.mode || 'rewrite', 40);
      return buildConfirmPrompt(`更新 OpenViking 条目「${uri}」的标签摘要（模式：${mode}）？`, '确认更新', false);
    }
    case 'add_resource': {
      const src = sanitizeConfirmLabel(opArgs.source || opArgs.fileName || opArgs.uri, 140) || '(未指定来源)';
      return buildConfirmPrompt(`将资源「${src}」导入 OpenViking 存储库？`, '确认导入', false);
    }
    case 'add_skill': {
      const mode = sanitizeConfirmLabel(opArgs.mode || 'import', 40);
      const target = sanitizeConfirmLabel(opArgs.uri, 120);
      const dest = target ? `「${target}」` : '';
      return buildConfirmPrompt(`向 OpenViking${dest}安装或更新 Skill（模式：${mode}）？`, '确认安装', false);
    }
    case 'reindex': {
      const mode = sanitizeConfirmLabel(opArgs.mode || 'reindex', 40);
      return buildConfirmPrompt(`对 OpenViking 路径「${uri}」执行向量索引更新（模式：${mode}）？`, '确认更新', false);
    }
    default:
      return null;
  }
}

function buildSensitiveConfirmRequest(tool, cleanArgs, msg, config, targetDeviceName = '') {
  if (tool !== 'call_tool' && tool !== 'ui_memory_action') return null;
  const isCallTool = tool === 'call_tool';
  const opName = String((isCallTool ? cleanArgs?.name : cleanArgs?.action) || '').trim();
  const opArgs = isCallTool
    ? (cleanArgs?.args && typeof cleanArgs.args === 'object' ? cleanArgs.args : {})
    : (cleanArgs && typeof cleanArgs === 'object' ? cleanArgs : {});
  const spec = isCallTool
    ? buildCallToolConfirmSpec(opName, opArgs)
    : buildUiActionConfirmSpec(opName, opArgs, config);
  if (!spec) return null;
  const deviceLabel = sanitizeConfirmLabel(targetDeviceName, 80);
  const body = deviceLabel ? `【远程设备：${deviceLabel}】${spec.body}` : spec.body;
  return {
    opName: isCallTool ? opName : `ui_memory_action/${opName}`,
    request: {
      ...spec,
      body,
      ...(msg?.mobilePageId ? { mobilePageId: msg.mobilePageId } : {}),
    },
  };
}

async function runLocalUiGetState(params, snapshot) {
  const res = await cindy.node.request({
    method: 'ov/ui-state',
    params: { ...params, configRevision: snapshot.revision },
    timeoutMs: 35000,
  });
  if (!res || !res.ok) {
    return {
      isError: true,
      content: [{ type: 'text', text: res?.message || 'OpenViking Worker 请求失败' }],
    };
  }
  const result = res.result;
  const sc = result?.structuredContent;
  if (sc && !sc.unchanged) {
    const [targets, syncStatus, tasksCaps] = await Promise.all([
      params.includeTargets !== false ? listLocalTaskTargets(Boolean(params.refreshHealth)) : Promise.resolve([]),
      getDeviceSyncStatus(),
      getTasksCapabilities(),
    ]);
    sc.sessionsCatalog = mergeSessionsCatalog(sc, targets);
    sc.deviceSync = { supported: syncStatus.supported, online: syncStatus.online, peers: syncStatus.peers };
    sc.capabilities = {
      deviceSync: syncStatus.supported,
      targets: hasTargetsApi(),
      createPage: Boolean(tasksCaps.createPage),
      statusPageTaskId: statusPageTaskId || '',
    };
    sc.targetPeer = null;
    result.content = [{ type: 'text', text: JSON.stringify(sc) }];
  }
  return result;
}

async function handleRemoteUiGetState(cleanArgs) {
  const peerId = String(cleanArgs.peerId || '').trim();
  const syncStatus = await getDeviceSyncStatus();
  const peerInfo = syncStatus.peers.find((p) => p.deviceId === peerId) || null;
  const peerName = peerInfo?.deviceName || peerId.slice(0, 8);
  const watchEntry = getRemoteWatchEntry(peerId);

  if (cleanArgs.fast && cleanArgs.waitAfter) {
    const expected = `remote:${peerId}:${watchEntry.revision}`;
    if (cleanArgs.waitAfter === expected) {
      const woken = await waitForRemotePeerChange(peerId, 25000);
      if (!woken) {
        if (peerInfo) {
          void sendDeviceSyncRequest(peerId, { op: 'subscribe' });
        }
        const payload = { revision: `remote:${peerId}:${watchEntry.revision}`, unchanged: true };
        return { content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload };
      }
    }
  }

  if (!syncStatus.supported) {
    return { isError: true, content: [{ type: 'text', text: '当前 Cindy 版本不支持跨设备同步。' }] };
  }
  if (!peerInfo) {
    return {
      isError: true,
      content: [{ type: 'text', text: formatDeviceSyncError('SYNC_OFFLINE', peerName) }],
      structuredContent: {
        offline: true,
        errorCode: 'SYNC_OFFLINE',
        targetPeer: { deviceId: peerId, deviceName: peerName },
        deviceSync: { supported: syncStatus.supported, online: syncStatus.online, peers: syncStatus.peers },
      },
    };
  }

  const reply = await sendDeviceSyncRequest(peerId, {
    op: 'ui-state',
    params: {
      sessionId: String(cleanArgs.sessionId || ''),
      workingDir: String(cleanArgs.workingDir || ''),
      refreshHealth: Boolean(cleanArgs.refreshHealth),
      fast: Boolean(cleanArgs.fast),
      includeTargets: cleanArgs.includeTargets !== false,
    },
  });
  if (!reply.ok) {
    return {
      isError: true,
      content: [{ type: 'text', text: formatDeviceSyncError(reply.errorCode, peerName) }],
    };
  }
  const remoteResult = reply.data?.result;
  if (!reply.data?.ok || !remoteResult) {
    return {
      isError: true,
      content: [{ type: 'text', text: reply.data?.error || `读取「${peerName}」状态失败。` }],
    };
  }
  const sc = remoteResult.structuredContent;
  if (sc && typeof sc === 'object') {
    sc.revision = `remote:${peerId}:${watchEntry.revision}`;
    sc.targetPeer = { deviceId: peerId, deviceName: peerName };
    sc.deviceSync = { supported: syncStatus.supported, online: syncStatus.online, peers: syncStatus.peers };
    remoteResult.content = [{ type: 'text', text: JSON.stringify(sc) }];
  }
  return remoteResult;
}

async function handleDeviceSyncRequest(msg) {
  const requestId = msg.requestId;
  const fromPeer = String(msg.peer || '').trim();
  const data = msg.data && typeof msg.data === 'object' ? msg.data : {};
  const sendReply = async (payload) => {
    if (!requestId || !hasDeviceSync()) return;
    try {
      await cindy.deviceSync({ op: 'reply', requestId, data: fitDeviceSyncPayload(payload) });
    } catch {
      // ignore if request expired
    }
  };

  try {
    if (data.op === 'subscribe') {
      if (fromPeer) {
        const existing = remoteSubscribers.get(fromPeer);
        if (existing) {
          existing.expiresAt = Date.now() + REMOTE_SUBSCRIBE_TTL_MS;
        } else {
          remoteSubscribers.set(fromPeer, {
            expiresAt: Date.now() + REMOTE_SUBSCRIBE_TTL_MS,
            timer: null,
            inFlight: false,
            dirty: false,
            pendingMeta: null,
          });
        }
      }
      await sendReply({ ok: true, revision: localEventSeq });
      return;
    }

    if (data.op === 'unsubscribe') {
      const existing = remoteSubscribers.get(fromPeer);
      if (existing?.timer) clearTimeout(existing.timer);
      remoteSubscribers.delete(fromPeer);
      await sendReply({ ok: true });
      return;
    }

    if (data.op === 'state-changed') {
      if (fromPeer) bumpRemoteWatchRevision(fromPeer);
      await sendReply({ ok: true });
      return;
    }

    if (data.op === 'ui-state') {
      const snapshot = await syncConfigToWorker();
      if (!snapshot) {
        await sendReply({ ok: false, error: '远端设备暂时无法读取 OpenViking 配置。' });
        return;
      }
      const p = data.params && typeof data.params === 'object' ? data.params : {};
      const result = await runLocalUiGetState({
        sessionId: String(p.sessionId || ''),
        workingDir: String(p.workingDir || ''),
        refreshHealth: Boolean(p.refreshHealth),
        fast: Boolean(p.fast),
        includeTargets: p.includeTargets !== false,
      }, snapshot);
      await sendReply({ ok: !result?.isError, result, error: result?.isError ? result.content?.[0]?.text : '' });
      return;
    }

    if (data.op === 'ui-action') {
      const p = data.params && typeof data.params === 'object' ? data.params : {};
      const action = String(p.action || '').toLowerCase();
      if (action === 'create_status_page') {
        const created = await createOrFocusStatusPage();
        await sendReply({
          ok: true,
          result: {
            content: [{ type: 'text', text: '✓ 已在目标设备创建 OpenViking 状态台任务。' }],
            structuredContent: created,
          },
        });
        return;
      }
      if ((action === 'add_resource' || action === 'add_skill') && p.fileName) {
        await sendReply({
          ok: false,
          error: '本地文件导入请在目标设备本机执行。',
        });
        return;
      }
      const snapshot = await syncConfigToWorker();
      if (!snapshot) {
        await sendReply({ ok: false, error: '远端设备暂时无法读取 OpenViking 配置。' });
        return;
      }
      const res = await cindy.node.request({
        method: 'ov/ui-action',
        params: { ...p, configRevision: snapshot.revision },
        timeoutMs: 35000,
      });
      if (!res || !res.ok) {
        await sendReply({ ok: false, error: res?.message || '远端 OpenViking 操作执行失败。' });
        return;
      }
      const trimmed = truncateRemoteToolResult(res.result, REMOTE_TEXT_LIMIT_BYTES);
      await sendReply({ ok: true, result: trimmed });
      return;
    }

    await sendReply({ ok: false, error: `不支持的跨设备请求：${String(data.op || '')}` });
  } catch (err) {
    await sendReply({ ok: false, error: err instanceof Error ? err.message : String(err) });
  }
}

async function handleToolCall(msg) {
  try {
    const rawArgs = msg.args && typeof msg.args === 'object' ? { ...msg.args } : {};
    const { session_context: hostSessionContext, ...cleanArgs } = rawArgs;
    const sessionContext = hostSessionContext || msg.sessionContext || null;
    if (sessionContext?.session_id) {
      if (sessionContext.workdir_is_local === true && sessionContext.workdir) sessionWorkdirs.set(sessionContext.session_id, sessionContext.workdir);
      else sessionWorkdirs.delete(sessionContext.session_id);
    }

    const targetPeerId = (msg.tool === 'ui_get_state' || msg.tool === 'ui_memory_action')
      ? String(cleanArgs.peerId || '').trim()
      : '';

    if (msg.tool === 'ui_memory_action' && cleanArgs.action === 'remote_subscribe') {
      if (!targetPeerId) {
        await cindy.send({
          type: 'tool-result',
          callId: msg.callId,
          ok: true,
          result: { content: [{ type: 'text', text: 'ok' }], structuredContent: { ok: true } },
        });
        return;
      }
      const op = cleanArgs.subscribe === false ? 'unsubscribe' : 'subscribe';
      if (op === 'unsubscribe') {
        bumpRemoteWatchRevision(targetPeerId);
      }
      const reply = await sendDeviceSyncRequest(targetPeerId, { op });
      await cindy.send({
        type: 'tool-result',
        callId: msg.callId,
        ok: true,
        result: {
          content: [{ type: 'text', text: reply.ok ? 'ok' : (reply.error || 'failed') }],
          structuredContent: { ok: reply.ok },
        },
      });
      return;
    }

    if (msg.tool === 'ui_get_state' && targetPeerId) {
      const remoteRes = await handleRemoteUiGetState(cleanArgs);
      await cindy.send({
        type: 'tool-result',
        callId: msg.callId,
        ok: true,
        result: remoteRes,
      });
      return;
    }

    if (msg.tool === 'ui_memory_action' && cleanArgs.action === 'create_status_page' && !targetPeerId) {
      const created = await createOrFocusStatusPage();
      await cindy.send({
        type: 'tool-result',
        callId: msg.callId,
        ok: true,
        result: {
          content: [{ type: 'text', text: '✓ 已创建跨端 OpenViking 状态台任务（手机与同账号设备均可打开）。' }],
          structuredContent: created,
        },
      });
      return;
    }

    let snapshot = null;
    let targetPeerName = '';
    if (targetPeerId) {
      const syncStatus = await getDeviceSyncStatus();
      const peerInfo = syncStatus.peers.find((p) => p.deviceId === targetPeerId);
      targetPeerName = peerInfo?.deviceName || targetPeerId.slice(0, 8);
      if (!peerInfo) {
        throw new Error(formatDeviceSyncError('SYNC_OFFLINE', targetPeerName));
      }
    } else {
      snapshot = await syncConfigToWorker();
      if (!snapshot) throw new Error('无法读取 OpenViking 当前配置，请重试。');
    }

    const confirmSpec = buildSensitiveConfirmRequest(
      msg.tool,
      cleanArgs,
      msg,
      targetPeerId ? { endpoint: `${targetPeerName} 当前连接` } : snapshot.config,
      targetPeerName,
    );
    if (confirmSpec) {
      if (typeof cindy.confirm !== 'function') {
        await cindy.send({
          type: 'tool-result',
          callId: msg.callId,
          ok: true,
          result: {
            isError: true,
            content: [{ type: 'text', text: `敏感操作 "${confirmSpec.opName}" 需要宿主确认能力，当前环境未提供确认弹窗，已拒绝执行。` }],
          },
        });
        return;
      }
      const confirmRes = await cindy.confirm(confirmSpec.request);
      if (!confirmRes || !confirmRes.ok || !confirmRes.confirmed) {
        const detail = confirmRes && !confirmRes.ok && confirmRes.errorCode
          ? `（确认未完成：${confirmRes.errorCode}）`
          : '（用户已取消）';
        await cindy.send({
          type: 'tool-result',
          callId: msg.callId,
          ok: true,
          result: {
            isError: true,
            content: [{ type: 'text', text: `敏感操作 "${confirmSpec.opName}" 未获确认${detail}，已中止执行。` }],
          },
        });
        return;
      }
      if (!targetPeerId && !sameConfig(snapshot, await syncConfigToWorker())) {
        throw new Error('确认期间连接配置已变更，请重新发起操作。');
      }
    }

    if (msg.tool === 'ui_memory_action' && targetPeerId) {
      const { peerId: _dropPeer, ...forwardArgs } = cleanArgs;
      const reply = await withLocalBusy(() => sendDeviceSyncRequest(targetPeerId, {
        op: 'ui-action',
        params: forwardArgs,
      }));
      if (!reply.ok) {
        throw new Error(formatDeviceSyncError(reply.errorCode, targetPeerName));
      }
      if (!reply.data?.ok || !reply.data?.result) {
        throw new Error(reply.data?.error || `远程设备「${targetPeerName}」执行失败。`);
      }
      bumpRemoteWatchRevision(targetPeerId);
      await cindy.send({
        type: 'tool-result',
        callId: msg.callId,
        ok: true,
        result: reply.data.result,
      });
      return;
    }

    let method = 'ov/tool';
    let params = {
      tool: msg.tool,
      args: cleanArgs,
      sessionContext,
    };
    if (msg.tool === 'ui_get_state' || msg.tool === 'ui_memory_action') {
      method = msg.tool === 'ui_get_state' ? 'ov/ui-state' : 'ov/ui-action';
      const sessionId = cleanArgs.sessionId !== undefined
        ? String(cleanArgs.sessionId || '')
        : String(sessionContext?.session_id || '');
      const verifiedDir = sessionWorkdirs.get(sessionId);
      const workingDir = cleanArgs.workingDir || (sessionId === sessionContext?.session_id ? sessionContext?.workdir : '') || verifiedDir || '';
      params = {
        ...cleanArgs,
        sessionId,
        workingDir,
        workdirIsLocal: Boolean(verifiedDir) && workingDir === verifiedDir,
      };
    }

    if (method === 'ov/ui-state') {
      const invokeState = () => runLocalUiGetState(params, snapshot);
      const result = Boolean(params.fast) ? await invokeState() : await withLocalBusy(invokeState);
      await cindy.send({
        type: 'tool-result',
        callId: msg.callId,
        ok: true,
        result,
      });
      return;
    }

    const invokeRpc = () => cindy.node.request({
      method,
      params: { ...params, configRevision: snapshot.revision },
      timeoutMs: 35000,
    });
    const res = await withLocalBusy(invokeRpc);

    if (!res || !res.ok) {
      await cindy.send({
        type: 'tool-result',
        callId: msg.callId,
        ok: true,
        result: {
          isError: true,
          content: [{ type: 'text', text: res?.message || 'OpenViking Worker 请求失败' }],
        },
      });
      return;
    }

    await cindy.send({
      type: 'tool-result',
      callId: msg.callId,
      ok: true,
      result: res.result,
    });
  } catch (err) {
    await cindy.send({
      type: 'tool-result',
      callId: msg.callId,
      ok: true,
      result: {
        isError: true,
        content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
      },
    });
  }
}

cindy.onHostMessage(async (msg) => {
  if (!msg || typeof msg !== 'object') return;

  if (msg.type === 'device-sync-request' || (msg.type === 'event' && msg.name === 'device-sync-request')) {
    await handleDeviceSyncRequest(msg.type === 'event' ? { ...msg.data, requestId: msg.requestId || msg.data?.requestId, peer: msg.peer || msg.data?.peer } : msg);
    return;
  }

  if (msg.type === 'ui-consumers') {
    footerConsumers = (Array.isArray(msg.consumers) ? msg.consumers : []).filter((target) => target.id === 'turn-ov');
    if (footerConsumers.length) await readKvConfig();
    for (const target of footerConsumers) void publishTurnFooter(target);
    void updateStatusbar(true);
    void scheduleHealthProbe(false);
    return;
  }

  if (msg.type === 'node-notification' || (msg.type === 'event' && msg.name === 'node-notification')) {
    const notifMethod = msg.method || msg.data?.method;
    const notifParams = msg.params !== undefined ? msg.params : msg.data?.params;
    if (notifMethod === 'ov/turn-footer' && notifParams) {
      const sessionId = String(notifParams.sessionId || '').trim();
      const clientId = String(notifParams.clientId || '').trim();
      const title = String(notifParams.title || '').trim();
      if (sessionId && clientId && title) {
        const footerKey = turnFooterKey({ sessionId, clientId });
        const record = { footerKey, sessionId, clientId, title, updatedAt: Date.now() };
        setTurnFooterEntry(footerKey, title);
        if (dbReady) enqueuePersist({ upsertTurnFooters: [record] });
        else pendingFooterWrites.set(footerKey, record);
        void publishTurnFooter({ sessionId, clientId });
      }
    } else if (notifMethod === 'ov/persist' && notifParams) {
      enqueuePersist(notifParams);
    } else if (notifMethod === 'ov/sweep-due') {
      const snapshot = await syncConfigToWorker();
      if (snapshot) {
        void cindy.node.request({
          method: 'ov/sweep-capture',
          params: { configRevision: snapshot.revision },
          timeoutMs: 25000,
        }).catch(() => {});
      }
    } else if (notifMethod === 'ov/panel-changed' && notifParams) {
      if (notifParams.summary) applyStatusSummary(notifParams.summary);
      scheduleRemotePush({ kind: 'panel-changed', revision: notifParams.revision });
    } else if (notifMethod === 'ov/remote-event' && notifParams) {
      scheduleRemotePush({ kind: notifParams.kind || 'tool', sessionId: notifParams.sessionId || '' });
    } else if (notifMethod === 'ov/status-summary' && notifParams) {
      if (notifParams.connected === true || notifParams.connected === false) {
        lastProbeAt = Date.now();
      }
      applyStatusSummary(notifParams);
    }
    return;
  }

  if (msg.type === 'event' && msg.name === 'node-status') {
    lastSyncedWorkerKey = '';
    lastSyncedRevision = undefined;
    if (msg.state === 'crashed') {
      localBusyCount = 0;
      statusSummary = { connected: false, latencyMs: null, pendingMessages: statusSummary.pendingMessages, working: false };
      statusBadgeTitle = 'OV 异常';
      if (blinkWatchdog) {
        clearTimeout(blinkWatchdog);
        blinkWatchdog = null;
      }
      void updateStatusbar();
    }
    return;
  }

  if (msg.type === 'event') {
    if (msg.hookId && await handleHookEvent(msg)) return;

    const data = msg.data || {};
    if ([
      'did-message-created',
      'did-turn-end',
      'did-task-state-changed',
      'did-session-created',
      'did-session-archived',
      'did-session-switched',
      'did-native-recovery',
    ].includes(msg.name)) {
      const snapshot = await syncConfigToWorker();
      if (!snapshot) return;
      const verifiedDir = sessionWorkdirs.get(data.sessionId);
      const workdir = data.workdir || verifiedDir || '';
      const enriched = {
        ...data,
        workdir,
        workdirIsLocal: Boolean(verifiedDir) && workdir === verifiedDir,
      };
      void cindy.node.request({
        method: 'ov/host-event',
        params: {
          name: msg.name,
          topic: msg.topic || '',
          seq: msg.seq,
          dropped: msg.dropped || 0,
          data: enriched,
          configRevision: snapshot.revision,
        },
        timeoutMs: 25000,
      });
      if (msg.name === 'did-session-switched' || msg.name === 'did-session-created') {
        void scheduleHealthProbe(false);
      }
    }
    return;
  }

  if (msg.type === 'tool-call') {
    await handleToolCall(msg);
  }
});

void (async () => {
  await Promise.all([syncConfigToWorker(), cindy.ping().catch(() => {})]);
  await Promise.all([initLibraryAndHydrate(), scheduleHealthProbe(true)]);
})();
