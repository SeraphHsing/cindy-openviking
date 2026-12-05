'use strict';

const CHANNEL_NAME = 'openviking-memory';
const DB_PATH = 'openviking.sqlite';
const DEFAULT_ENDPOINT = 'https://api.vikingdb.cn-beijing.volces.com/openviking';
const CREDENTIAL_PENDING_TTL_MS = 120000;
const STATUS_PAGE_REQUEST_KEY = 'ov-status-dashboard';
const STATUS_PAGE_VIEW_ID = 'ov-status-page';
const REMOTE_TEXT_LIMIT_BYTES = 48 * 1024;
const DEVICE_SYNC_MAX_BYTES = 58 * 1024;
const REMOTE_SUBSCRIBE_TTL_MS = 60000;
const REMOTE_PUSH_DEBOUNCE_MS = 800;
const AUTO_FOLLOW_WINDOW_MS = 5 * 60 * 1000;
const REMOTE_FOOTER_LOOKUP_TTL_MS = 30000;
const bc = typeof BroadcastChannel === 'function' ? new BroadcastChannel(CHANNEL_NAME) : null;

let configCache = {};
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
let footerHydrated = false;
let workerHydration = null;
let persistChain = Promise.resolve();
const pendingPolicyWrites = [];
let policyWriteInFlight = null;
let policyWriteSeq = 0;
let lastPolicyPersistError = '';
let policyPersistVersion = 0;
let lastProbeAt = 0;
let probeInFlight = null;
let localBusyCount = 0;
let recallHotPathCount = 0;
const deferredAfterRecall = [];
let blinkWatchdog = null;
const sessionWorkdirs = new Map();
const turnFooters = new Map();
const pendingFooterWrites = new Map();
const composeContextSessions = new Set();
const composeContextExplicit = new Map();
const pendingComposeWrites = new Map();
const recentUserMessageRecallBySession = new Map();
const lastAppendedRecallBlockBySession = new Map();
const USER_MESSAGE_SLASH_RE = /^\/[a-z0-9_-]{1,64}\b/i;

function markComposeContextSeen(sessionId) {
  const sid = String(sessionId || '').trim();
  if (!sid || composeContextExplicit.get(sid) === true) return;
  composeContextExplicit.set(sid, true);
  composeContextSessions.add(sid);
  const record = { sessionId: sid, seen: true, updatedAt: Date.now() };
  if (dbReady) {
    enqueuePersist({ upsertComposeContextSessions: [record] });
  } else {
    pendingComposeWrites.set(sid, record);
  }
}
let footerConsumers = [];
let statusPageTaskId = '';
let lastPublishedPagePreview = '';
let lastPublishedPagePhase = '';
let cachedTasksCaps = null;
let cachedTargets = { at: 0, items: [] };
let cachedHistorySessions = { at: 0, byId: new Map(), checkedIds: new Set() };
const syncedClosedSessionMeta = new Map();
let deviceSyncActiveCount = 0;
const deviceSyncWaitQueue = [];
const remoteSubscribers = new Map();
const remoteWatchState = new Map();
const remoteActiveHints = new Map();
const remotePeerSummaries = new Map();
const remoteFooterLookupCache = new Map();
let lastLocalInteractiveHint = null;
let lastPublishedNavTitle = '';
let lastPublishedTitlebarKey = '';
let lastPublishedSidebarKey = '';
let lastPeerSummaryPollAt = 0;
let localEventSeq = 0;
const turnFooterKey = ({ sessionId, clientId }) => JSON.stringify([sessionId, clientId]);
const disclosureText = 'If this response actually relies on OpenViking memory or uses OpenViking tools, end with one short disclosure of what you read or used and what you wrote. In Chinese use “OpenViking：读取了什么 / 写入了什么”. Receiving unused recalled context alone does not require disclosure.';
const hostTimeoutMcpFallbackText = formatMcpFallbackBlock();

function resolveFooterMode(cfg = configCache) {
  const explicit = String(cfg?.footer_mode || '').trim().toLowerCase();
  if (explicit === 'inline' || explicit === 'native' || explicit === 'off') return explicit;
  if (cfg?.native_footer === false) return 'off';
  return 'inline';
}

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
    visible: resolveFooterMode(configCache) === 'native' && Boolean(title),
  }), { sessionId: target.sessionId, clientId: target.clientId });
}

function describeDeviceStatus(summary = {}) {
  const s = summary || {};
  const attention = (Number(s.heldMessages) || 0) + (Number(s.pausedMessages) || 0);
  const rawPending = Number(s.pendingMessages) || 0;
  const activePending = s.activePendingMessages !== undefined && s.activePendingMessages !== null
    ? (Number(s.activePendingMessages) || 0)
    : Math.max(0, rawPending - attention);
  const queueCount = Math.max(rawPending, attention + activePending);
  if (s.working) return { dot: 'warn', cls: 'warn', emoji: '⏳', text: '工作中', pending: activePending, attention, queueCount };
  if (s.connected === false) return { dot: 'fail', cls: 'fail', emoji: '🔴', text: '未连通', pending: activePending, attention, queueCount };
  if (s.connected === true) {
    if (attention > 0) return { dot: 'warn', cls: 'warn', emoji: '🟡', text: `待处理 ${attention} 条`, pending: activePending, attention, queueCount };
    if (activePending > 0) return { dot: 'ok', cls: 'ok', emoji: '🟢', text: `待传 ${activePending} 条`, pending: activePending, attention, queueCount };
    return { dot: 'ok', cls: 'ok', emoji: '🟢', text: '已连接', pending: activePending, attention, queueCount };
  }
  return { dot: 'pending', cls: '', emoji: '⚪', text: '待检测', pending: activePending, attention, queueCount };
}

function buildDeviceSyncSnapshot(syncStatus) {
  const localEffective = {
    ...statusSummary,
    working: Boolean(statusSummary.working || localBusyCount > 0),
  };
  return {
    supported: syncStatus.supported,
    online: syncStatus.online,
    localStatus: describeDeviceStatus(localEffective),
    peers: (syncStatus.peers || []).map((peer) => {
      const cached = remotePeerSummaries.get(peer.deviceId)?.summary || null;
      return {
        ...peer,
        status: describeDeviceStatus(cached || {}),
      };
    }),
  };
}

function computeGlobalIndicatorMeta() {
  const localEffective = {
    ...statusSummary,
    working: Boolean(statusSummary.working || localBusyCount > 0),
  };
  const now = Date.now();
  const peerList = [];
  for (const [peerId, entry] of remotePeerSummaries.entries()) {
    if (!entry || (now - (entry.updatedAt || 0) > 180000)) continue;
    peerList.push({ peerId, ...entry });
  }
  const allStatuses = [localEffective, ...peerList.map((p) => p.summary || {})].map((s) => describeDeviceStatus(s));
  let combinedDot = allStatuses[0].emoji;
  if (allStatuses.some((s) => s.emoji === '⏳')) {
    combinedDot = '⏳';
  } else if (allStatuses.some((s) => s.emoji === '🔴')) {
    combinedDot = '🔴';
  } else if (allStatuses.some((s) => s.emoji === '🟡')) {
    combinedDot = '🟡';
  } else if (allStatuses.some((s) => s.emoji === '🟢')) {
    combinedDot = '🟢';
  }
  const tooltipParts = [`本机 ${allStatuses[0].text}`];
  for (const p of peerList.slice(0, 3)) {
    tooltipParts.push(`${p.peerName || p.peerId.slice(0, 8)} ${describeDeviceStatus(p.summary).text}`);
  }
  return {
    combinedDot,
    navTitle: configCache.show_nav_status !== false ? `OpenViking ${combinedDot}` : 'OpenViking',
    titlebarVisible: configCache.show_titlebar_button !== false,
    titlebarTitle: `OpenViking ${combinedDot} · ${tooltipParts.join(' · ')}`,
    sidebarVisible: configCache.show_sidebar_status !== false,
    sidebarTitle: `OpenViking 状态 ${combinedDot}`,
  };
}

function updateGlobalIndicators(force = false) {
  if (!cindy.ui || typeof cindy.ui.updateContribution !== 'function') return;
  const meta = computeGlobalIndicatorMeta();
  if (force || meta.navTitle !== lastPublishedNavTitle) {
    lastPublishedNavTitle = meta.navTitle;
    void cindy.ui.updateContribution('nav-ov', () => ({
      title: meta.navTitle,
      visible: true,
    }));
  }
  const tbKey = JSON.stringify([meta.titlebarVisible, meta.titlebarTitle]);
  if (force || tbKey !== lastPublishedTitlebarKey) {
    lastPublishedTitlebarKey = tbKey;
    void cindy.ui.updateContribution('titlebar-ov', () => ({
      title: meta.titlebarTitle,
      visible: meta.titlebarVisible,
    }));
  }
  const sbKey = JSON.stringify([meta.sidebarVisible, meta.sidebarTitle]);
  if (force || sbKey !== lastPublishedSidebarKey) {
    lastPublishedSidebarKey = sbKey;
    void cindy.ui.updateContribution('sidebar-status-ov', () => ({
      title: meta.sidebarTitle,
      visible: meta.sidebarVisible,
    }));
  }
}

function updateStatusbar(force = false) {
  if (!cindy.ui || typeof cindy.ui.updateContribution !== 'function') return;
  updateGlobalIndicators(force);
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
  const next = { ...statusSummary, ...patch, connected };
  if (patch.pendingMessages !== undefined && patch.activePendingMessages === undefined) {
    const attention = (Number(next.heldMessages) || 0) + (Number(next.pausedMessages) || 0);
    next.activePendingMessages = Math.max(0, (Number(next.pendingMessages) || 0) - attention);
  }
  statusSummary = next;
  syncWorkingBlink();
  void syncStatusPageTask(statusSummary, false);
}

const utf8Encoder = typeof TextEncoder === 'function' ? new TextEncoder() : null;

function utf8ByteLength(str) {
  const text = String(str || '');
  if (utf8Encoder) return utf8Encoder.encode(text).length;
  try {
    return unescape(encodeURIComponent(text)).length;
  } catch {
    return text.length * 3;
  }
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

function hasHistoryCallApi() {
  return typeof cindy.host?.call === 'function';
}

async function readSessionHarness(sessionId) {
  if (!hasHistoryCallApi()) return '';
  try {
    const result = await cindy.host.call('cindy_helper', 'get_task_digest', { session_id: sessionId });
    if (!result || result.isError) return '';
    const digest = result.structuredContent ?? JSON.parse(result.content?.find((item) => item?.type === 'text')?.text || 'null');
    return digest?.session_id === sessionId ? String(digest.current_route?.harness || '').trim() : '';
  } catch {
    return '';
  }
}

async function listLocalHistorySessions(neededSessionIds = [], force = false) {
  if (!hasHistoryCallApi()) return cachedHistorySessions.byId;
  if (!force && recallHotPathCount > 0) return cachedHistorySessions.byId;
  const now = Date.now();
  const cleanNeeded = Array.from(new Set((neededSessionIds || []).map((id) => String(id || '').trim()).filter(Boolean)));
  const hasUncheckedNeeded = cleanNeeded.some((id) => !cachedHistorySessions.byId.has(id) && !cachedHistorySessions.checkedIds.has(id));
  const cacheAge = now - cachedHistorySessions.at;
  if (!force && cachedHistorySessions.at > 0 && ((cacheAge < 15000 && !hasUncheckedNeeded) || cacheAge < 3000)) {
    return cachedHistorySessions.byId;
  }

  const byId = new Map();
  const unresolved = new Set(cleanNeeded);
  const maxPages = unresolved.size > 0 ? 3 : 1;
  let cursor;
  let fetchedAnyPage = false;
  try {
    for (let pageIdx = 0; pageIdx < maxPages; pageIdx++) {
      const args = {
        device: 'local',
        time_field: 'activity',
        include_deleted: true,
        limit: 200,
        order: 'desc',
        ...(cursor ? { cursor } : {}),
      };
      const res = await cindy.host.call('cindy_helper', 'list_sessions', args);
      if (!res || res.isError) break;
      let parsed = null;
      if (res.structuredContent && typeof res.structuredContent === 'object') {
        parsed = res.structuredContent;
      } else if (Array.isArray(res.content)) {
        const textBlock = res.content.find((item) => item && item.type === 'text' && typeof item.text === 'string')?.text;
        if (textBlock) {
          try { parsed = JSON.parse(textBlock); } catch { parsed = null; }
        }
      }
      if (!parsed || !Array.isArray(parsed.sessions)) break;
      fetchedAnyPage = true;
      for (const item of parsed.sessions) {
        if (!item || !item.id) continue;
        const sid = String(item.id).trim();
        if (!sid || sid === statusPageTaskId) continue;
        byId.set(sid, {
          sessionId: sid,
          title: String(item.title || '').trim(),
          workdir: String(item.workingDir || '').trim(),
          engine: String(item.agentKind || '').trim(),
          status: String(item.status || '').trim(),
          source: String(item.source || '').trim(),
          hidden: Boolean(item.hiddenAt),
          lastActivityAt: item.lastActivityAt ? Date.parse(item.lastActivityAt) || 0 : 0,
        });
        unresolved.delete(sid);
      }
      if (!parsed.hasMore || !parsed.nextCursor || unresolved.size === 0) break;
      cursor = String(parsed.nextCursor);
    }
    if (fetchedAnyPage) {
      const checkedIds = new Set(cleanNeeded);
      cachedHistorySessions = { at: now, byId, checkedIds };
    }
  } catch {
    // keep previous cache on transient error
  }
  return cachedHistorySessions.byId;
}

function mergeSessionsCatalog(payload, localTargets = [], historyById = new Map()) {
  const overview = Array.isArray(payload?.sessionsOverview) ? payload.sessionsOverview : [];
  const byId = new Map();
  let targetOrder = 0;

  for (const t of localTargets) {
    if (!t?.sessionId || t.sessionId === statusPageTaskId) continue;
    const hist = historyById instanceof Map ? historyById.get(t.sessionId) : null;
    byId.set(t.sessionId, {
      sessionId: t.sessionId,
      title: t.title || hist?.title || '',
      detail: t.detail || '',
      workdir: t.detail || hist?.workdir || '',
      engine: hist?.engine || '',
      state: hist?.status || 'active',
      estPendingTokens: 0,
      commitCount: 0,
      lastActivityAt: hist?.lastActivityAt || 0,
      queuedCount: 0,
      heldCount: 0,
      pausedCount: 0,
      lastRecallCount: 0,
      lastRecallAt: 0,
      lastRecallMode: '',
      lastRecallError: '',
      lastRecallQuery: '',
      recallEnabled: null,
      captureEnabled: null,
      hasTarget: true,
      targetOrder: targetOrder++,
    });
  }

  for (const s of overview) {
    if (!s?.sessionId || s.sessionId === statusPageTaskId) continue;
    const hist = historyById instanceof Map ? historyById.get(s.sessionId) : null;
    const prev = byId.get(s.sessionId);
    if (prev) {
      byId.set(s.sessionId, {
        ...prev,
        ...s,
        title: prev.title || hist?.title || s.title || '',
        detail: prev.detail,
        engine: s.engine || hist?.engine || prev.engine || '',
        workdir: s.workdir || prev.workdir || hist?.workdir || '',
        state: hist?.status && hist.status !== 'active' ? hist.status : (s.state || prev.state || 'active'),
        lastActivityAt: Math.max(Number(s.lastActivityAt) || 0, Number(prev.lastActivityAt) || 0),
        hasTarget: true,
        targetOrder: prev.targetOrder,
      });
    } else {
      byId.set(s.sessionId, {
        ...s,
        title: hist?.title || s.title || '',
        detail: hist?.workdir || '',
        engine: s.engine || hist?.engine || '',
        workdir: s.workdir || hist?.workdir || '',
        state: hist?.status && hist.status !== 'active' ? hist.status : (s.state || 'active'),
        lastActivityAt: Math.max(Number(s.lastActivityAt) || 0, Number(hist?.lastActivityAt) || 0),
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

function isIgnoredAutoFollowSession(sid, hist = null) {
  if (!sid || sid === statusPageTaskId) return true;
  if (hist?.hidden) return true;
  if (hist?.source === 'scheduler' || hist?.source === 'plugin-page') return true;
  return false;
}

function enrichActiveHint(rawHint, targets = [], historyById = new Map()) {
  const sid = String(rawHint?.sessionId || '').trim();
  if (!sid) return null;
  const hist = historyById instanceof Map ? historyById.get(sid) : null;
  if (isIgnoredAutoFollowSession(sid, hist)) return null;
  const target = Array.isArray(targets) ? targets.find((t) => t && t.sessionId === sid) : null;
  return {
    sessionId: sid,
    title: String(target?.title || hist?.title || rawHint.title || '').trim(),
    workdir: String(rawHint.workdir || target?.detail || hist?.workdir || '').trim(),
    at: Number(rawHint.at) || 0,
    kind: String(rawHint.kind || 'activity'),
    running: Boolean(rawHint.running),
  };
}

function mergeObservedHint(prev, next, { isLiveEvent = false } = {}) {
  const sid = String(next?.sessionId || '').trim();
  if (!sid) return null;
  const at = Number(next.at) || 0;
  const running = Boolean(next.running);
  const sameSid = Boolean(prev && prev.sessionId === sid);
  const sameSnapshot = sameSid && Number(prev.at || 0) === at && Boolean(prev.running) === running;
  let observedAt = Number(next.observedAt) || 0;
  if (isLiveEvent) {
    observedAt = Date.now();
  } else if (!observedAt) {
    observedAt = sameSnapshot && Number(prev.observedAt) > 0 ? Number(prev.observedAt) : at;
  }
  return {
    ...next,
    sessionId: sid,
    title: String(next.title || (sameSid ? prev.title : '') || '').trim(),
    workdir: String(next.workdir || (sameSid ? prev.workdir : '') || '').trim(),
    at,
    observedAt,
    kind: String(next.kind || 'activity'),
    running,
  };
}

async function getLocalActiveHint() {
  try {
    const res = await cindy.node.request({ method: 'ov/active-hint', params: {}, timeoutMs: 2500 });
    const raw = res?.ok ? res.result?.activeHint : lastLocalInteractiveHint;
    if (!raw?.sessionId) return null;
    const [targets, historyById] = await Promise.all([
      listLocalTaskTargets(false),
      listLocalHistorySessions([raw.sessionId], false),
    ]);
    const enriched = enrichActiveHint(raw, targets, historyById);
    if (enriched) {
      lastLocalInteractiveHint = mergeObservedHint(lastLocalInteractiveHint, enriched);
      return lastLocalInteractiveHint;
    }
    return null;
  } catch {
    return lastLocalInteractiveHint;
  }
}

function isHintFresh(hint, now, windowMs) {
  if (!hint?.sessionId) return false;
  if (hint.running) return true;
  if (hint.at > 0 && now - hint.at <= windowMs) return true;
  if (hint.observedAt > 0 && now - hint.observedAt <= windowMs) return true;
  return false;
}

function pickBestActiveCandidate(localHint, peers = [], windowMs = AUTO_FOLLOW_WINDOW_MS) {
  const now = Date.now();
  const onlineIds = new Set((peers || []).map((p) => p.deviceId));
  const peerNameById = new Map((peers || []).map((p) => [p.deviceId, p.deviceName]));
  const candidates = [];
  if (isHintFresh(localHint, now, windowMs)) {
    candidates.push({
      peerId: '',
      peerName: '本机',
      ...localHint,
    });
  }
  for (const [peerId, hint] of remoteActiveHints.entries()) {
    if (!onlineIds.has(peerId)) continue;
    if (isHintFresh(hint, now, windowMs)) {
      candidates.push({
        ...hint,
        peerId,
        peerName: peerNameById.get(peerId) || hint.peerName || peerId.slice(0, 8),
      });
    }
  }
  candidates.sort((a, b) => {
    if (Boolean(a.running) !== Boolean(b.running)) return a.running ? -1 : 1;
    const bRank = Number(b.observedAt) || Number(b.at) || 0;
    const aRank = Number(a.observedAt) || Number(a.at) || 0;
    if (bRank !== aRank) return bRank - aRank;
    return (Number(b.at) || 0) - (Number(a.at) || 0);
  });
  return { best: candidates[0] || null, candidates };
}

async function pollPeerActiveHints(peers, { subscribe = true, maxPeers = Infinity } = {}) {
  const targets = Array.isArray(peers) ? peers.slice(0, maxPeers) : [];
  if (targets.length === 0) return;
  await Promise.all(targets.map(async (peer) => {
    try {
      const reply = await raceWithBudget(
        sendDeviceSyncRequest(peer.deviceId, { op: 'active-hint', subscribe: Boolean(subscribe) }),
        2500,
        { ok: false },
      );
      if (!reply?.ok || !reply.data?.ok) return;
      if (reply.data.summary && typeof reply.data.summary === 'object') {
        remotePeerSummaries.set(peer.deviceId, {
          peerName: peer.deviceName,
          summary: reply.data.summary,
          updatedAt: Date.now(),
        });
      }
      const hint = reply.data.activeHint;
      if (hint && hint.sessionId) {
        const merged = mergeObservedHint(remoteActiveHints.get(peer.deviceId), {
          peerId: peer.deviceId,
          peerName: peer.deviceName,
          sessionId: String(hint.sessionId).trim(),
          title: String(hint.title || '').trim(),
          workdir: String(hint.workdir || '').trim(),
          at: Number(hint.at) || 0,
          kind: String(hint.kind || 'activity'),
          running: Boolean(hint.running),
        });
        if (merged) remoteActiveHints.set(peer.deviceId, merged);
      }
    } catch {
      // ignore unreachable peer
    }
  }));
  updateGlobalIndicators(false);
}

async function discoverActiveTarget({ subscribePeers = true } = {}) {
  const [localHint, syncStatus] = await Promise.all([
    getLocalActiveHint(),
    getDeviceSyncStatus(),
  ]);
  const peers = Array.isArray(syncStatus.peers) ? syncStatus.peers : [];
  if (syncStatus.supported && peers.length > 0) {
    await pollPeerActiveHints(peers, { subscribe: subscribePeers });
  }
  const { best, candidates } = pickBestActiveCandidate(localHint, peers, AUTO_FOLLOW_WINDOW_MS);
  return { ok: true, best, candidates, peers };
}

async function getMultiDeviceSummary({ refreshPeers = false, subscribe = true } = {}) {
  const [localHint, syncStatus] = await Promise.all([
    getLocalActiveHint(),
    getDeviceSyncStatus(),
  ]);
  const peers = Array.isArray(syncStatus.peers) ? syncStatus.peers : [];
  const now = Date.now();
  const shouldPollPeers = syncStatus.supported && peers.length > 0 && (refreshPeers || now - lastPeerSummaryPollAt > 20000);
  if (shouldPollPeers) {
    lastPeerSummaryPollAt = now;
    await pollPeerActiveHints(peers, { subscribe, maxPeers: 4 });
  }
  const localSummary = {
    ...statusSummary,
    working: Boolean(statusSummary.working || localBusyCount > 0),
  };
  return {
    ok: true,
    updatedAt: Date.now(),
    local: {
      name: '本机',
      summary: localSummary,
      status: describeDeviceStatus(localSummary),
      activeHint: localHint,
    },
    peers: peers.map((peer) => {
      const peerSummary = remotePeerSummaries.get(peer.deviceId)?.summary || { connected: null, pendingMessages: 0, heldMessages: 0, pausedMessages: 0, working: false };
      return {
        deviceId: peer.deviceId,
        deviceName: peer.deviceName,
        online: true,
        summary: peerSummary,
        status: describeDeviceStatus(peerSummary),
        activeHint: remoteActiveHints.get(peer.deviceId) || null,
      };
    }),
  };
}

async function broadcastTurnFooterToPeers(record) {
  if (!hasDeviceSync() || !record?.sessionId || !record?.clientId || !record?.title) return;
  const syncStatus = await getDeviceSyncStatus();
  if (!syncStatus.supported || syncStatus.peers.length === 0) return;
  const targets = syncStatus.peers.slice(0, 3);
  await Promise.all(targets.map((peer) => (
    sendDeviceSyncRequest(peer.deviceId, {
      op: 'turn-footer-push',
      sessionId: record.sessionId,
      clientId: record.clientId,
      title: record.title,
    }).catch(() => {})
  )));
}

async function syncMissingRemoteTurnFooters(consumers = []) {
  if (!hasDeviceSync() || !Array.isArray(consumers) || consumers.length === 0) return;
  const now = Date.now();
  const missing = [];
  for (const target of consumers) {
    if (!target?.sessionId || !target?.clientId) continue;
    const key = turnFooterKey(target);
    if (turnFooters.has(key)) continue;
    const lastChecked = remoteFooterLookupCache.get(key) || 0;
    if (now - lastChecked < REMOTE_FOOTER_LOOKUP_TTL_MS) continue;
    remoteFooterLookupCache.set(key, now);
    missing.push({ sessionId: target.sessionId, clientId: target.clientId });
    if (missing.length >= 50) break;
  }
  while (remoteFooterLookupCache.size > 600) {
    remoteFooterLookupCache.delete(remoteFooterLookupCache.keys().next().value);
  }
  if (missing.length === 0) return;

  const syncStatus = await getDeviceSyncStatus();
  if (!syncStatus.supported || syncStatus.peers.length === 0) return;
  const remaining = new Map(missing.map((t) => [turnFooterKey(t), t]));
  for (const peer of syncStatus.peers.slice(0, 3)) {
    if (remaining.size === 0) break;
    const reply = await raceWithBudget(
      sendDeviceSyncRequest(peer.deviceId, {
        op: 'lookup-turn-footers',
        targets: Array.from(remaining.values()),
      }),
      3000,
      { ok: false },
    );
    const footers = reply?.ok && reply.data?.ok && Array.isArray(reply.data.footers) ? reply.data.footers : [];
    for (const f of footers) {
      const sid = String(f?.sessionId || '').trim();
      const cid = String(f?.clientId || '').trim();
      const title = String(f?.title || '').trim().slice(0, 240);
      if (!sid || !cid || !title) continue;
      const key = turnFooterKey({ sessionId: sid, clientId: cid });
      setTurnFooterEntry(key, title);
      remaining.delete(key);
      void publishTurnFooter({ sessionId: sid, clientId: cid });
    }
  }
}

function scheduleRemotePush(meta = {}) {
  if (!hasDeviceSync() || remoteSubscribers.size === 0) return;
  pruneExpiredSubscribers();
  localEventSeq++;
  const seq = localEventSeq;
  for (const [peerId, sub] of remoteSubscribers.entries()) {
    const prev = sub.pendingMeta;
    const keepPrevInteractive = Boolean(prev?.interactive && !meta.interactive);
    sub.pendingMeta = keepPrevInteractive
      ? {
        ...meta,
        seq,
        interactive: true,
        interactiveAt: prev.interactiveAt,
        sessionId: prev.sessionId,
        running: prev.running,
        title: prev.title,
        workdir: prev.workdir,
      }
      : { ...meta, seq };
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
  if (recallHotPathCount > 0) {
    if (!sub.timer) {
      sub.timer = setTimeout(() => {
        sub.timer = null;
        void flushRemotePush(peerId);
      }, 250);
    }
    return;
  }
  if (sub.inFlight) {
    sub.dirty = true;
    return;
  }
  sub.inFlight = true;
  sub.dirty = false;
  const meta = sub.pendingMeta || {};
  sub.pendingMeta = null;
  const sid = String(meta.sessionId || '').trim();
  const hist = sid ? cachedHistorySessions.byId.get(sid) : null;
  const target = sid ? cachedTargets.items.find((t) => t && t.sessionId === sid) : null;
  const interactive = Boolean(meta.interactive && sid && !isIgnoredAutoFollowSession(sid, hist));
  const payload = {
    op: 'state-changed',
    revision: meta.seq || localEventSeq,
    at: Date.now(),
    kind: meta.kind || 'state',
    sessionId: sid,
    interactive,
    interactiveAt: interactive ? (Number(meta.interactiveAt) || Date.now()) : 0,
    running: interactive ? Boolean(meta.running) : false,
    title: interactive ? String(target?.title || hist?.title || meta.title || '').trim() : '',
    workdir: interactive ? String(meta.workdir || target?.detail || hist?.workdir || '').trim() : '',
    summary: {
      connected: statusSummary.connected,
      pendingMessages: statusSummary.pendingMessages,
      activePendingMessages: statusSummary.activePendingMessages,
      heldMessages: statusSummary.heldMessages,
      pausedMessages: statusSummary.pausedMessages,
      working: Boolean(statusSummary.working || localBusyCount > 0),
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
  let deferredTimer = null;
  if (localBusyCount === 1) {
    deferredTimer = setTimeout(() => {
      deferredTimer = null;
      if (localBusyCount > 0) syncWorkingBlink();
    }, 25);
  }
  try {
    return await fn();
  } finally {
    if (deferredTimer) {
      clearTimeout(deferredTimer);
      deferredTimer = null;
    }
    localBusyCount = Math.max(0, localBusyCount - 1);
    syncWorkingBlink();
  }
}

function deferIfRecallHotPath(task) {
  if (recallHotPathCount <= 0) return false;
  if (deferredAfterRecall.length < 16) deferredAfterRecall.push(task);
  return true;
}

function flushDeferredAfterRecall() {
  if (recallHotPathCount > 0 || deferredAfterRecall.length === 0) return;
  const queued = deferredAfterRecall.splice(0, deferredAfterRecall.length);
  setTimeout(() => {
    if (recallHotPathCount > 0) {
      for (const fn of queued) deferIfRecallHotPath(fn);
      return;
    }
    for (const fn of queued) {
      try { void fn(); } catch { /* ignore deferred background error */ }
    }
  }, 50);
}

function scheduleHealthProbe(force = false) {
  if (probeInFlight) return probeInFlight;
  if (!force && deferIfRecallHotPath(() => scheduleHealthProbe(false))) {
    return Promise.resolve(null);
  }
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

function createConfigGate() {
  let kvFetchedAt = 0;
  let syncInFlight = null;
  let syncInFlightSeq = -1;
  let lastSyncedWorkerKey = '';
  let lastSyncedRevision;
  let lastSyncedSnapshot = null;
  let lastSyncedConfigJson = '';
  let lastSyncedSeq = -1;
  let invalidationSeq = 0;
  let workerEpoch = 0;

  async function readKv() {
    try {
      const res = await fetch('/kv');
      if (res && res.ok) {
        const json = await res.json();
        if (json && typeof json === 'object' && !Array.isArray(json)) {
          configCache = json;
          kvFetchedAt = Date.now();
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

  async function readFreshKv(maxAgeMs = 5000) {
    if (kvFetchedAt > 0 && Date.now() - kvFetchedAt <= maxAgeMs) {
      return configCache;
    }
    return await readKv();
  }

  function invalidate() {
    invalidationSeq++;
    kvFetchedAt = 0;
    lastSyncedSnapshot = null;
    lastSyncedConfigJson = '';
    syncedClosedSessionMeta.clear();
  }

  function resetWorker() {
    workerEpoch++;
    invalidationSeq++;
    lastSyncedWorkerKey = '';
    lastSyncedRevision = undefined;
    lastSyncedSnapshot = null;
    lastSyncedConfigJson = '';
    lastSyncedSeq = -1;
    syncedClosedSessionMeta.clear();
  }

  function syncFull(prefetchedConfig = null) {
    if (syncInFlight && !prefetchedConfig && syncInFlightSeq === invalidationSeq) {
      return syncInFlight;
    }
    const prior = syncInFlight;
    const seqAtStart = invalidationSeq;
    const epochAtStart = workerEpoch;
    const job = (async () => {
      if (prior) {
        await prior.catch(() => null);
      }
      const usePrefetched = prefetchedConfig && invalidationSeq === seqAtStart && workerEpoch === epochAtStart
        ? prefetchedConfig
        : null;
      const predicted = predictIdentitySource(usePrefetched || configCache);
      const prefetchPromise = predicted === 'secrets'
        ? fetchJsonList('/secrets').then((list) => ({ kind: 'secrets', list }))
        : predicted === 'connections'
          ? fetchJsonList('/connections').then((list) => ({ kind: 'connections', list }))
          : Promise.resolve(null);
      const [config, prefetched] = await Promise.all([
        usePrefetched ? Promise.resolve(usePrefetched) : readKv(),
        prefetchPromise,
      ]);
      if (!config) return null;
      const connectionIdentity = await readConnectionIdentity(config, prefetched);
      const { credential_revisions, status_page_task_id: _ignoredStatusPageTaskId, ...workerConfig } = config;
      const workerPayload = { ...workerConfig, connectionIdentity };
      const workerKey = JSON.stringify(workerPayload);
      const configJson = JSON.stringify(config);
      if (workerEpoch === epochAtStart && lastSyncedWorkerKey && workerKey === lastSyncedWorkerKey) {
        const snap = { config, connectionIdentity, revision: lastSyncedRevision, epoch: workerEpoch };
        if (invalidationSeq === seqAtStart) {
          lastSyncedSnapshot = snap;
          lastSyncedConfigJson = configJson;
          lastSyncedSeq = seqAtStart;
        }
        return snap;
      }
      const result = await cindy.node.request({
        method: 'ov/init',
        params: { config: workerPayload },
        timeoutMs: 5000,
      });
      if (!result?.ok) return null;
      const snap = { config, connectionIdentity, revision: result.result?.revision, epoch: epochAtStart };
      if (workerEpoch === epochAtStart && invalidationSeq === seqAtStart) {
        lastSyncedWorkerKey = workerKey;
        lastSyncedRevision = result.result?.revision;
        lastSyncedSnapshot = snap;
        lastSyncedConfigJson = configJson;
        lastSyncedSeq = seqAtStart;
      }
      return snap;
    })().catch(() => null).finally(() => {
      if (syncInFlight === job) {
        syncInFlight = null;
        syncInFlightSeq = -1;
      }
    });
    syncInFlight = job;
    syncInFlightSeq = seqAtStart;
    return job;
  }

  async function verifyQuick(expectedSeq = invalidationSeq) {
    if (invalidationSeq !== expectedSeq) {
      return await syncFull();
    }
    const kvConfig = await readKv();
    if (!kvConfig) return null;
    if (invalidationSeq !== expectedSeq) {
      return await syncFull();
    }
    const kvJson = JSON.stringify(kvConfig);
    if (
      lastSyncedSnapshot &&
      lastSyncedSnapshot.connectionIdentity != null &&
      lastSyncedSeq === invalidationSeq &&
      lastSyncedConfigJson === kvJson &&
      lastSyncedSnapshot.revision === lastSyncedRevision &&
      lastSyncedSnapshot.epoch === workerEpoch
    ) {
      return {
        config: kvConfig,
        connectionIdentity: lastSyncedSnapshot.connectionIdentity,
        revision: lastSyncedSnapshot.revision,
        epoch: lastSyncedSnapshot.epoch,
      };
    }
    return await syncFull(kvConfig);
  }

  function currentSeq() {
    return invalidationSeq;
  }

  return { readKv, readFreshKv, invalidate, resetWorker, syncFull, verifyQuick, currentSeq, workerEpoch: () => workerEpoch };
}

const configGate = createConfigGate();
const readKvConfig = () => configGate.readKv();
const readFreshKvConfig = (maxAgeMs) => configGate.readFreshKv(maxAgeMs);
const syncConfigToWorker = () => configGate.syncFull();

function predictIdentitySource(config) {
  try {
    const url = new URL(String(config?.endpoint || '').trim() || DEFAULT_ENDPOINT);
    const host = url.hostname;
    if (url.username || url.password || url.search || url.hash) return 'none';
    if (url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(host)) return 'loopback';
    if (url.protocol !== 'https:' || url.port) return 'none';
    return host === 'api.vikingdb.cn-beijing.volces.com' ? 'secrets' : 'connections';
  } catch {
    return 'none';
  }
}

async function fetchJsonList(path) {
  try {
    const res = await fetch(path);
    return res && res.ok ? await res.json() : [];
  } catch {
    return [];
  }
}

async function readConnectionIdentity(config, prefetched = null) {
  try {
    const url = new URL(String(config.endpoint || '').trim() || DEFAULT_ENDPOINT);
    const host = url.hostname;
    if (url.username || url.password || url.search || url.hash) return null;
    if (url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(host)) return 'loopback';
    if (url.protocol !== 'https:' || url.port) return null;
    const mutation = config.credential_revisions?.[host];
    if (mutation?.pending && (!mutation.pendingAt || Date.now() - Number(mutation.pendingAt) < CREDENTIAL_PENDING_TTL_MS)) return null;
    if (host === 'api.vikingdb.cn-beijing.volces.com') {
      const list = prefetched && prefetched.kind === 'secrets'
        ? prefetched.list
        : await fetchJsonList('/secrets');
      const secret = Array.isArray(list) ? list.find((entry) => entry.key === 'ov_api_key') : null;
      return secret?.saved ? JSON.stringify(['vault', secret.tail || '', mutation?.id || '']) : null;
    }
    const list = prefetched && prefetched.kind === 'connections'
      ? prefetched.list
      : await fetchJsonList('/connections');
    const connection = Array.isArray(list)
      ? list
        .find((entry) => entry.key === 'ov_custom')
        ?.connections?.find((entry) => String(entry.host || '').toLowerCase() === host)
      : null;
    return connection?.id ? JSON.stringify([connection.id, connection.tail || '', mutation?.id || '']) : null;
  } catch {
    return null;
  }
}

function allowsAutoRecall(snapshot) {
  return snapshot?.connectionIdentity != null &&
    snapshot.config.enabled !== false && snapshot.config.recall_enabled !== false;
}

function sameConfig(before, after) {
  return Boolean(before && after && before.revision === after.revision &&
    before.epoch === after.epoch &&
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

async function readSessionPolicyRows() {
  const rows = [];
  const pageSize = 100;
  let cursor = '';
  for (;;) {
    const page = await cindy.library({
      op: 'db.exec', dbPath: DB_PATH,
      sql: 'SELECT session_id, recall_enabled, capture_enabled, updated_at FROM ov_session_policies WHERE session_id > ? ORDER BY session_id LIMIT ?',
      params: [cursor, pageSize],
    });
    if (!page?.ok || !Array.isArray(page.rows)) throw new Error('Could not restore OpenViking session policies');
    rows.push(...page.rows);
    if (page.rows.length < pageSize) return rows;
    cursor = page.rows.at(-1).session_id;
  }
}

const HYDRATE_CHUNK_MAX_BYTES = 128 * 1024;
const HYDRATE_OVERSIZED_PIECE_BYTES = 96 * 1024;

function sliceSafeUtf16(str, maxLen) {
  if (str.length <= maxLen) return str;
  let end = maxLen;
  if (end > 0) {
    const code = str.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end--;
  }
  return str.slice(0, end);
}

function sliceUtf8StringsByBytes(text, maxBytes) {
  const slices = [];
  let start = 0;
  while (start < text.length) {
    let lo = start + 1;
    let hi = Math.min(text.length, start + maxBytes);
    let best = lo;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (utf8ByteLength(JSON.stringify(text.slice(start, mid))) <= maxBytes) {
        best = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (best < text.length && best - 1 > start) {
      const prev = text.charCodeAt(best - 1);
      const next = text.charCodeAt(best);
      if (prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
        best--;
      }
    }
    slices.push(text.slice(start, best));
    start = best;
  }
  return slices;
}

function clampCoreItemToBudget(key, item, maxBytes) {
  if (!item || typeof item !== 'object') return item;
  if (utf8ByteLength(JSON.stringify(item)) + 1 <= maxBytes) return item;
  const copy = { ...item };
  if (key === 'sessions') {
    if (typeof copy.title === 'string') copy.title = sliceSafeUtf16(copy.title, 512);
    if (typeof copy.lastError === 'string') copy.lastError = sliceSafeUtf16(copy.lastError, 512);
    if (typeof copy.workdir === 'string') copy.workdir = sliceSafeUtf16(copy.workdir, 512);
    if (utf8ByteLength(JSON.stringify(copy)) + 1 > maxBytes) {
      if (typeof copy.title === 'string') copy.title = sliceSafeUtf16(copy.title, 120);
      if (typeof copy.lastError === 'string') copy.lastError = sliceSafeUtf16(copy.lastError, 120);
      if (typeof copy.workdir === 'string') copy.workdir = sliceSafeUtf16(copy.workdir, 120);
    }
  } else if (key === 'audits') {
    if (typeof copy.triggerReason === 'string') copy.triggerReason = sliceSafeUtf16(copy.triggerReason, 512);
    if (typeof copy.queryPreview === 'string') copy.queryPreview = sliceSafeUtf16(copy.queryPreview, 256);
    if (Array.isArray(copy.items)) {
      copy.items = copy.items.slice(0, 10).map((it) => ({ ...it, preview: sliceSafeUtf16(String(it?.preview || ''), 120) }));
      if (utf8ByteLength(JSON.stringify(copy)) + 1 > maxBytes) copy.items = [];
    }
  } else if (key === 'prewarms') {
    if (typeof copy.blockText === 'string') copy.blockText = sliceSafeUtf16(copy.blockText, 4800);
    if (typeof copy.lastError === 'string') copy.lastError = sliceSafeUtf16(copy.lastError, 512);
    if (utf8ByteLength(JSON.stringify(copy)) + 1 > maxBytes && typeof copy.lastError === 'string') copy.lastError = '';
  }
  return copy;
}

function buildCoreHydrateBatches({ sessions, audits, prewarms, sessionPolicies }, revision) {
  const emptyShell = () => ({ sessions: [], audits: [], prewarms: [], sessionPolicies: [], pending: [] });
  const whole = { sessions, audits, prewarms, sessionPolicies, pending: [], resetPolicies: true, recallReady: true, configRevision: revision };
  if (utf8ByteLength(JSON.stringify(whole)) + 64 <= HYDRATE_CHUNK_MAX_BYTES) {
    return [whole];
  }
  const shellBytes = utf8ByteLength(JSON.stringify({
    ...emptyShell(), resetPolicies: true, recallReady: false, startup: false, hasMorePending: true, configRevision: revision,
  })) + 32;
  const maxItemBytes = Math.max(1024, HYDRATE_CHUNK_MAX_BYTES - shellBytes);
  const batches = [];
  let current = emptyShell();
  let batchBytes = shellBytes;
  const pushBatch = (isFinal = false) => {
    batches.push({
      ...current,
      resetPolicies: batches.length === 0,
      recallReady: isFinal,
      startup: false,
      configRevision: revision,
    });
    current = emptyShell();
    batchBytes = shellBytes;
  };
  for (const [key, list] of [['sessions', sessions], ['audits', audits], ['prewarms', prewarms], ['sessionPolicies', sessionPolicies]]) {
    for (const rawItem of list) {
      const item = clampCoreItemToBudget(key, rawItem, maxItemBytes);
      const itemBytes = utf8ByteLength(JSON.stringify(item)) + 1;
      if (batchBytes > shellBytes && batchBytes + itemBytes > HYDRATE_CHUNK_MAX_BYTES) {
        pushBatch(false);
      }
      current[key].push(item);
      batchBytes += itemBytes;
    }
  }
  pushBatch(true);
  return batches;
}

async function hydratePendingInBackground(epoch, pending, revision) {
  if (!Array.isArray(pending) || pending.length === 0) return;
  const shellBytes = utf8ByteLength(JSON.stringify({
    pending: [], startup: true, pendingDone: true, configRevision: revision,
  })) + 32;
  const maxBatchBodyBytes = Math.max(1024, HYDRATE_CHUNK_MAX_BYTES - shellBytes);
  const requests = [];
  let current = [];
  let batchBytes = 0;
  const flushCurrent = () => {
    if (current.length > 0) {
      requests.push({ params: { pending: current }, groupStart: requests.length });
      current = [];
      batchBytes = 0;
    }
  };
  for (let i = 0; i < pending.length; i++) {
    const item = pending[i];
    const itemJson = JSON.stringify(item);
    const itemBytes = utf8ByteLength(itemJson) + 1;
    if (itemBytes > maxBatchBodyBytes) {
      flushCurrent();
      const pieces = sliceUtf8StringsByBytes(itemJson, HYDRATE_OVERSIZED_PIECE_BYTES);
      const id = `${epoch}:${Date.now()}:${i}`;
      const groupStart = requests.length;
      for (let idx = 0; idx < pieces.length; idx++) {
        requests.push({
          params: { pendingChunk: { id, index: idx, total: pieces.length, slice: pieces[idx] } },
          groupStart,
        });
      }
      continue;
    }
    if (current.length > 0 && batchBytes + itemBytes > maxBatchBodyBytes) {
      flushCurrent();
    }
    current.push(item);
    batchBytes += itemBytes;
  }
  flushCurrent();

  let activeRevision = revision;
  let revisionRetries = 0;
  let transientRetries = 0;
  let sentFinalPendingDone = false;
  for (let i = 0; i < requests.length; ) {
    if (configGate.workerEpoch() !== epoch) return;
    const entry = requests[i];
    const isLast = i === requests.length - 1;
    const res = await cindy.node.request({
      method: 'ov/hydrate',
      params: {
        ...entry.params,
        configRevision: activeRevision,
        startup: isLast,
        ...(isLast ? { pendingDone: true } : {}),
      },
      timeoutMs: 8000,
    }).catch(() => null);
    if (res?.ok && res.result?.hydrated === true) {
      // Only reset transient retry budget after finishing an entire group (batch or final chunk slice).
      if (requests[i + 1]?.groupStart !== entry.groupStart) {
        transientRetries = 0;
      }
      if (isLast) sentFinalPendingDone = true;
      i++;
      continue;
    }
    if (configGate.workerEpoch() !== epoch) return;
    const latest = await syncConfigToWorker();
    if (configGate.workerEpoch() !== epoch || (latest && latest.epoch !== epoch)) return;
    if (!latest) break;
    if (latest.revision !== activeRevision) {
      activeRevision = latest.revision;
      if (++revisionRetries > 8) break;
      transientRetries = 0;
      i = entry.groupStart;
      continue;
    }
    if (++transientRetries <= 2) {
      await new Promise((r) => setTimeout(r, 150 * transientRetries));
      i = entry.groupStart;
      continue;
    }
    break;
  }
  if (!sentFinalPendingDone && configGate.workerEpoch() === epoch) {
    // Ensure worker never stays blocked on pendingHydrateGate if background chunks exited early.
    const sendDone = (rev) => cindy.node.request({
      method: 'ov/hydrate',
      params: { pending: [], configRevision: rev, startup: true, pendingDone: true },
      timeoutMs: 8000,
    }).catch(() => null);
    const doneRes = await sendDone(activeRevision);
    if (!doneRes?.ok && configGate.workerEpoch() === epoch) {
      const latest = await syncConfigToWorker();
      if (latest && latest.epoch === epoch && configGate.workerEpoch() === epoch && latest.revision !== activeRevision) {
        await sendDone(latest.revision);
      }
    }
  }
}

function ensureWorkerHydration() {
  const epoch = configGate.workerEpoch();
  if (workerHydration?.epoch === epoch && workerHydration.state !== 'failed') return workerHydration;
  const hydration = { epoch, state: 'pending' };
  workerHydration = hydration;
  hydration.promise = initLibraryAndHydrate(epoch).then((ok) => {
    hydration.state = ok ? 'ready' : 'failed';
  });
  return hydration;
}

function isWorkerHydrated(epoch = configGate.workerEpoch()) {
  return workerHydration?.epoch === epoch && workerHydration.state === 'ready';
}

async function initLibraryAndHydrate(epoch) {
  if (typeof cindy.library !== 'function') {
    footerHydrated = true;
    return;
  }
  try {
    const opened = await cindy.library({ op: 'open' });
    if (!opened || !opened.ok || opened.state === 'unavailable') return;

    const openDb = await cindy.library({ op: 'db.open', dbPath: DB_PATH });
    if (!openDb || !openDb.ok) return;

    const uvRes = await cindy.library({ op: 'db.userVersion', dbPath: DB_PATH }).catch(() => null);
    const currentVersion = uvRes && uvRes.ok ? (Number(uvRes.version ?? uvRes.userVersion) || 0) : 0;

    if (currentVersion < 9) {
      const migrated = await cindy.library({
        op: 'db.migrate',
        dbPath: DB_PATH,
        targetVersion: 9,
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
          {
            toVersion: 6,
            sql: [
              "ALTER TABLE ov_sessions_scoped ADD COLUMN title TEXT DEFAULT ''",
            ],
          },
          {
            toVersion: 7,
            sql: [
              `CREATE TABLE IF NOT EXISTS ov_prewarm_cache (
                cache_key TEXT PRIMARY KEY,
                kind TEXT NOT NULL,
                payload_json TEXT NOT NULL,
                updated_at INTEGER DEFAULT 0
              )`,
            ],
          },
          {
            toVersion: 8,
            sql: [
              "ALTER TABLE ov_pending ADD COLUMN parts_json TEXT DEFAULT ''",
            ],
          },
          {
            toVersion: 9,
            sql: [
              `CREATE TABLE IF NOT EXISTS ov_compose_context_sessions (
                session_id TEXT PRIMARY KEY,
                seen INTEGER NOT NULL DEFAULT 1,
                updated_at INTEGER DEFAULT 0
              )`,
            ],
          },
        ],
      });
      if (!migrated || !migrated.ok) return;
    }
    dbReady = true;
    policyPersistVersion++;
    await flushPolicyWrites();
    if (pendingPolicyWrites.length > 0) return false;
    const policySeqAtRead = policyWriteSeq;

    const [sessionRows, pendingRows, auditRes, footerRows, policyRows, prewarmRows, composeRows] = await Promise.all([
      readCaptureRows('SELECT * FROM ov_sessions_scoped ORDER BY last_activity_at DESC, session_id, scope'),
      readCaptureRows('SELECT * FROM ov_pending ORDER BY created_at, rowid'),
      cindy.library({
        op: 'db.exec',
        dbPath: DB_PATH,
        sql: 'SELECT payload_json FROM ov_recall_audit ORDER BY updated_at DESC LIMIT 100',
      }),
      readCaptureRows('SELECT footer_key, session_id, client_id, title FROM ov_turn_footers ORDER BY updated_at DESC, rowid DESC', 500),
      readSessionPolicyRows(),
      readCaptureRows('SELECT cache_key, kind, payload_json FROM ov_prewarm_cache ORDER BY updated_at DESC', 64).catch(() => []),
      readCaptureRows('SELECT session_id, seen, updated_at FROM ov_compose_context_sessions ORDER BY updated_at DESC, session_id').catch(() => []),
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

    footerHydrated = true;
    if (footerConsumers.length > 0) {
      await readKvConfig();
      for (const target of footerConsumers) void publishTurnFooter(target);
      void syncMissingRemoteTurnFooters(footerConsumers);
    }

    const sessions = sessionRows.map((r) => ({
      sessionId: r.session_id,
      scope: r.scope,
      ovSessionId: r.ov_session_id,
      title: r.title || '',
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

    const pending = pendingRows.map((r) => {
      let parts = null;
      if (typeof r.parts_json === 'string' && r.parts_json.trim()) {
        try {
          const parsed = JSON.parse(r.parts_json);
          if (Array.isArray(parsed) && parsed.length > 0) parts = parsed;
        } catch {
          // ignore malformed parts_json
        }
      }
      return {
        msgKey: r.msg_key,
        scope: r.scope || '',
        sessionId: r.session_id,
        messageId: r.message_id || '',
        role: r.role,
        contentClean: r.content_clean,
        parts,
        contentHash: r.content_hash,
        peerId: r.peer_id || '',
        createdAt: Number(r.created_at) || 0,
        attempts: Number(r.attempts) || 0,
        nextRetryAt: Number(r.next_retry_at) || 0,
        lastStatus: Number(r.last_status) || 0,
        lastError: r.last_error || '',
        heldAt: Number(r.held_at) || 0,
        holdReason: r.hold_reason || '',
      };
    });

    const audits = (auditRes?.rows || [])
      .map((r) => {
        try {
          return JSON.parse(r.payload_json);
        } catch {
          return null;
        }
      })
      .filter(Boolean);

    for (const r of [...(composeRows || [])].reverse()) {
      const sid = String(r?.session_id || '').trim();
      if (!sid || composeContextExplicit.has(sid)) continue;
      const seen = Number(r.seen) !== 0;
      composeContextExplicit.set(sid, seen);
      if (seen) composeContextSessions.add(sid);
      else composeContextSessions.delete(sid);
    }
    for (const a of audits) {
      const sid = String(a?.sessionId || '').trim();
      if (!sid || composeContextExplicit.has(sid)) continue;
      if (a.trigger !== 'will-user-message') {
        composeContextSessions.add(sid);
      }
    }
    if (pendingComposeWrites.size > 0) {
      const bufferedCompose = Array.from(pendingComposeWrites.values());
      pendingComposeWrites.clear();
      enqueuePersist({ upsertComposeContextSessions: bufferedCompose });
    }

    const sessionPolicies = (policyRows || []).map((r) => ({
      sessionId: r.session_id,
      recallEnabled: r.recall_enabled === null || r.recall_enabled === undefined ? null : Boolean(Number(r.recall_enabled)),
      captureEnabled: r.capture_enabled === null || r.capture_enabled === undefined ? null : Boolean(Number(r.capture_enabled)),
      updatedAt: Number(r.updated_at) || 0,
    }));

    const prewarms = (prewarmRows || [])
      .map((r) => {
        try {
          const parsed = JSON.parse(r.payload_json);
          return parsed && typeof parsed === 'object' ? { ...parsed, cacheKey: r.cache_key, kind: r.kind } : null;
        } catch {
          return null;
        }
      })
      .filter(Boolean);

    const snapshot = await syncConfigToWorker();
    if (snapshot?.epoch !== epoch || configGate.workerEpoch() !== epoch ||
      pendingPolicyWrites.length > 0 || policyWriteSeq !== policySeqAtRead) return false;
    const coreBatches = buildCoreHydrateBatches({ sessions, audits, prewarms, sessionPolicies }, snapshot.revision);
    for (let i = 0; i < coreBatches.length; i++) {
      if (configGate.workerEpoch() !== epoch) return false;
      const isLastCore = i === coreBatches.length - 1;
      const hydrated = await cindy.node.request({
        method: 'ov/hydrate',
        params: {
          ...coreBatches[i],
          startup: isLastCore && pending.length === 0,
          hasMorePending: isLastCore && pending.length > 0,
        },
        timeoutMs: 8000,
      });
      if (configGate.workerEpoch() !== epoch || hydrated?.ok !== true || hydrated.result?.hydrated !== true) {
        return false;
      }
    }
    if (pending.length > 0) {
      void hydratePendingInBackground(epoch, pending, snapshot.revision);
    }
    return configGate.workerEpoch() === epoch;
  } catch {
    // keep running cleanly in memory if library is temporarily unavailable
  } finally {
    footerHydrated = true;
  }
}

function hasUnconfirmedPolicyWrite(sessionId) {
  const sid = String(sessionId || '').trim();
  return Boolean(sid && pendingPolicyWrites.some((entry) => entry.sessionId === sid));
}

function policyPersistRevisionTag(sessionId) {
  const sid = String(sessionId || '').trim();
  const persisted = dbReady && !hasUnconfirmedPolicyWrite(sid);
  return `;p=${policyPersistVersion}:${persisted ? 1 : 0}`;
}

function splitPolicyRevision(revision) {
  const raw = String(revision || '');
  const idx = raw.lastIndexOf(';p=');
  if (idx < 0) return { workerRevision: raw, policyTag: '' };
  return { workerRevision: raw.slice(0, idx), policyTag: raw.slice(idx) };
}

function queuePolicyWrites({ upsertSessionPolicies, deleteSessionPolicyIds }) {
  const previousLength = pendingPolicyWrites.length;
  for (const p of upsertSessionPolicies || []) {
    if (!p?.sessionId) continue;
    pendingPolicyWrites.push({
      sessionId: p.sessionId,
      sql: `INSERT INTO ov_session_policies (session_id, recall_enabled, capture_enabled, updated_at) VALUES (?, ?, ?, ?)
        ON CONFLICT(session_id) DO UPDATE SET
          recall_enabled = CASE WHEN ? THEN excluded.recall_enabled ELSE recall_enabled END,
          capture_enabled = CASE WHEN ? THEN excluded.capture_enabled ELSE capture_enabled END,
          updated_at = excluded.updated_at`,
      params: [
        p.sessionId,
        p.recallEnabled == null ? null : Number(p.recallEnabled),
        p.captureEnabled == null ? null : Number(p.captureEnabled),
        Number(p.updatedAt) || Date.now(),
        Number(p.recallEnabled !== undefined),
        Number(p.captureEnabled !== undefined),
      ],
    }, {
      sessionId: p.sessionId,
      sql: 'DELETE FROM ov_session_policies WHERE session_id = ? AND recall_enabled IS NULL AND capture_enabled IS NULL',
      params: [p.sessionId],
    });
  }
  for (const sid of deleteSessionPolicyIds || []) {
    const cleanSid = String(sid || '').trim();
    if (!cleanSid) continue;
    pendingPolicyWrites.push({
      sessionId: cleanSid,
      sql: 'DELETE FROM ov_session_policies WHERE session_id = ?',
      params: [cleanSid],
    });
  }
  if (pendingPolicyWrites.length !== previousLength) {
    policyWriteSeq++;
    policyPersistVersion++;
    void flushPolicyWrites();
  }
}

async function flushPolicyWrites() {
  while (policyWriteInFlight) {
    const prev = await policyWriteInFlight;
    if (!prev?.ok || pendingPolicyWrites.length === 0) {
      return prev || { ok: false, error: lastPolicyPersistError || '写入本机数据库失败' };
    }
  }
  if (typeof cindy.library !== 'function') {
    const error = '当前宿主不支持本机持久化存储';
    if (lastPolicyPersistError !== error) policyPersistVersion++;
    lastPolicyPersistError = error;
    return { ok: false, error };
  }
  if (!dbReady) {
    const error = lastPolicyPersistError || '本机数据库尚未就绪';
    if (lastPolicyPersistError !== error) policyPersistVersion++;
    lastPolicyPersistError = error;
    return { ok: false, error };
  }
  if (pendingPolicyWrites.length === 0) {
    await persistChain;
    if (pendingPolicyWrites.length === 0) {
      if (lastPolicyPersistError) {
        lastPolicyPersistError = '';
        policyPersistVersion++;
      }
      return { ok: true, error: '' };
    }
  }
  const prevHadError = Boolean(lastPolicyPersistError);
  const startPersistVersion = policyPersistVersion;
  let didDrain = false;
  const run = persistChain.then(async () => {
    while (pendingPolicyWrites.length > 0) {
      const batch = pendingPolicyWrites.slice(0, 100);
      const result = await cindy.library({
        op: 'db.batch',
        dbPath: DB_PATH,
        statements: batch.map(({ sql, params }) => ({ sql, params })),
      });
      if (result?.ok !== true) {
        const error = String(result?.error || '写入本机数据库失败');
        if (lastPolicyPersistError !== error) policyPersistVersion++;
        lastPolicyPersistError = error;
        return { ok: false, error };
      }
      pendingPolicyWrites.splice(0, batch.length);
      didDrain = true;
    }
    if (prevHadError || didDrain) policyPersistVersion++;
    lastPolicyPersistError = '';
    return { ok: true, error: '' };
  }).catch((err) => {
    const error = err instanceof Error ? err.message : String(err || '写入本机数据库失败');
    if (lastPolicyPersistError !== error) policyPersistVersion++;
    lastPolicyPersistError = error;
    return { ok: false, error };
  }).finally(() => {
    if (policyWriteInFlight === run) policyWriteInFlight = null;
    if (policyPersistVersion !== startPersistVersion) {
      scheduleRemotePush({ kind: 'panel-changed', revision: policyPersistVersion });
    }
  });
  policyWriteInFlight = run;
  persistChain = run.then(() => {});
  return await run;
}

function enqueuePersist(payload) {
  if (!payload || typeof cindy.library !== 'function') return;
  queuePolicyWrites(payload);
  if (!dbReady) return;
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
            state, last_error, updated_at, title
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
            s.title || '',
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
            msg_key, session_id, message_id, role, content_clean, content_hash, peer_id, created_at, attempts, next_retry_at, last_status, last_error, held_at, hold_reason, scope, parts_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
            Array.isArray(m.parts) && m.parts.length > 0 ? JSON.stringify(m.parts) : '',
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

      const prewarmItems = payload.upsertPrewarms || [];
      for (const pw of prewarmItems) {
        if (!pw || !pw.cacheKey) continue;
        statements.push({
          sql: 'INSERT OR REPLACE INTO ov_prewarm_cache (cache_key, kind, payload_json, updated_at) VALUES (?, ?, ?, ?)',
          params: [String(pw.cacheKey), String(pw.kind || 'user'), JSON.stringify(pw), Number(pw.fetchedAt) || now],
        });
      }
      if (prewarmItems.length > 0) {
        statements.push({
          sql: `DELETE FROM ov_prewarm_cache WHERE cache_key NOT IN (
            SELECT cache_key FROM ov_prewarm_cache ORDER BY updated_at DESC LIMIT 64
          )`,
          params: [],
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

      const composeItems = payload.upsertComposeContextSessions || [];
      for (const c of composeItems) {
        if (!c || !c.sessionId) continue;
        statements.push({
          sql: 'INSERT OR REPLACE INTO ov_compose_context_sessions (session_id, seen, updated_at) VALUES (?, ?, ?)',
          params: [String(c.sessionId), c.seen ? 1 : 0, Number(c.updatedAt) || now],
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
  if (/(?:^|[:_./-])(?:cindy[-_]openviking|openviking[-_]memory)(?:$|[:_./-])/i.test(name)) {
    return true;
  }
  if (/(?:^|[:_./-])(?:ghost_call|ghost_manual|ghost_info)$/i.test(name)) {
    const gid = String(input?.ghost_id || '').trim();
    return gid === 'openviking-memory' || gid === 'cindy-openviking';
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
    }, Math.max(0, budgetMs));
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

async function requestAutoRecall(method, prepareParams, hardBudgetMs) {
  if (!isWorkerHydrated()) {
    ensureWorkerHydration();
    return null;
  }
  if (pendingPolicyWrites.length > 0) {
    void flushPolicyWrites();
    return null;
  }
  const policySeq = policyWriteSeq;
  const startedAt = Date.now();
  const expiresAt = startedAt + hardBudgetMs;
  const invalidationSeqBefore = configGate.currentSeq();
  let before;
  const diag = { hardBudgetMs, stage: 'before', syncBeforeMs: 0, workerBudgetMs: 0, workerRpcMs: 0, syncAfterMs: 0 };
  const execute = async () => {
    before = await configGate.verifyQuick(invalidationSeqBefore);
    diag.syncBeforeMs = Date.now() - startedAt;
    if (!allowsAutoRecall(before) || expiresAt <= Date.now()) return null;
    const params = typeof prepareParams === 'function' ? await prepareParams(before.config, expiresAt) : prepareParams;
    const remaining = expiresAt - Date.now();
    if (!params || remaining <= 140 || configGate.currentSeq() !== invalidationSeqBefore) return null;
    if (!isWorkerHydrated(before.epoch) || policyWriteSeq !== policySeq) return null;
    const { postWorkerReserveMs, workerBudgetMs } = planWorkerRecallBudget({
      hardBudgetMs,
      syncBeforeMs: diag.syncBeforeMs,
      remainingMs: remaining,
    });
    const workerDeadlineAt = expiresAt - postWorkerReserveMs;
    diag.stage = 'worker';
    diag.workerBudgetMs = workerBudgetMs;
    const rpcStartedAt = Date.now();
    const response = await cindy.node.request({
      method,
      params: { ...params, budgetMs: workerBudgetMs, deadlineAt: workerDeadlineAt, configRevision: before.revision },
      timeoutMs: Math.max(1000, remaining + 100),
    });
    diag.workerRpcMs = Date.now() - rpcStartedAt;
    if (!response?.ok || expiresAt <= Date.now()) return null;
    diag.stage = 'after';
    const afterStartedAt = Date.now();
    const after = await configGate.verifyQuick(invalidationSeqBefore);
    const checkedAt = Date.now();
    diag.syncAfterMs = checkedAt - afterStartedAt;
    diag.stage = 'done';
    return checkedAt < expiresAt && allowsAutoRecall(after) && sameConfig(before, after)
      ? { response, revision: after.revision, diag }
      : null;
  };
  const checked = await withLocalBusy(() => raceWithBudget(execute(), hardBudgetMs, null));
  if (policyWriteSeq !== policySeq) return null;
  if (checked && Date.now() < expiresAt) return checked;
  if (diag.stage === 'worker' && allowsAutoRecall(before) && isWorkerHydrated(before.epoch) &&
    configGate.currentSeq() === invalidationSeqBefore && Date.now() >= expiresAt) {
    diag.elapsedMs = Date.now() - startedAt;
    return { timedOut: true, revision: before.revision, diag };
  }
  return null;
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

  if (msg.name === 'will-user-message') {
    try {
      const sid = String(msg.data?.sessionId || '').trim();
      const rawText = typeof msg.data?.text === 'string' ? msg.data.text : '';
      const trimmedText = rawText.trim();
      const now = Date.now();
      const hardBudgetMs = msg.deadline ? Math.min(2400, msg.deadline - now - 250)
        : Number.isFinite(msg.ts) ? Math.min(2200, msg.ts + 2200 - now) : 2200;
      if (!sid || !trimmedText || USER_MESSAGE_SLASH_RE.test(trimmedText) || hardBudgetMs <= 0) {
        await cindy.send({ type: 'event-verdict', hookId: msg.hookId, action: 'allow' });
        return true;
      }
      if (composeContextSessions.has(sid)) {
        await cindy.send({ type: 'event-verdict', hookId: msg.hookId, action: 'allow' });
        return true;
      }
      const workdir = sessionWorkdirs.get(sid) || '';
      const checked = await requestAutoRecall('ov/recall-user-message', async (config, expiresAt) => {
        const mode = normalizeUserMessageRecallMode(config.user_message_recall_mode ?? config.userMessageRecallMode);
        if (mode === 'off' ||
          normalizeRecallFallbackMode(config.recall_fallback_mode ?? config.recallFallbackMode) === 'mcp-only') return null;
        if (composeContextSessions.has(sid) || expiresAt <= Date.now()) return null;
        const bypassEngines = String(config.bypass_engines ?? config.bypassEngines ?? '')
          .toLowerCase().split(/[\n,;]/).map((name) => name.trim()).filter(Boolean);
        const needsEngine = bypassEngines.length > 0;
        const bypassPatterns = String(config.bypass_session_patterns ?? config.bypassSessionPatterns ?? '').trim();
        const needsWorkspace = !workdir && (mode === 'pointer' || Boolean(bypassPatterns));
        const [harness, history] = await Promise.all([
          needsEngine ? readSessionHarness(sid) : '',
          needsWorkspace || needsEngine ? listLocalHistorySessions([sid], !cachedHistorySessions.byId.has(sid)) : null,
        ]);
        const session = history?.get(sid);
        const engine = harness || session?.engine || '';
        if (needsEngine && !engine) return null;
        // Older Cindy task digests can report an ACP session as Claude Code.
        if (harness === 'claude-code' && bypassEngines.includes('acp') &&
          (!session?.engine || session.engine === 'acp')) return null;
        const hostWorkdir = workdir || session?.workdir;
        if (needsWorkspace && hostWorkdir === undefined) return null;
        return {
          sessionId: sid,
          text: rawText,
          previousBlock: lastAppendedRecallBlockBySession.get(sid),
          engine,
          mode,
          workdir: hostWorkdir,
          // History can identify a workspace, but only the tool context proves locality.
          workdirIsLocal: workdir ? true : undefined,
        };
      }, hardBudgetMs);
      const res = checked?.response;
      const verdict = res && res.ok && res.result ? res.result : null;
      if (verdict && verdict.action === 'rewrite' && typeof verdict.text === 'string' && verdict.text.trim()) {
        const mark = { ts: Date.now() };
        const previousMark = recentUserMessageRecallBySession.get(sid);
        recentUserMessageRecallBySession.set(sid, mark);
        try {
          await cindy.send({ type: 'event-verdict', hookId: msg.hookId, action: 'rewrite', text: verdict.text });
        } catch (error) {
          if (recentUserMessageRecallBySession.get(sid) === mark) {
            if (previousMark) recentUserMessageRecallBySession.set(sid, previousMark);
            else recentUserMessageRecallBySession.delete(sid);
          }
          throw error;
        }
        if (recentUserMessageRecallBySession.size > 200) {
          recentUserMessageRecallBySession.delete(recentUserMessageRecallBySession.keys().next().value);
        }
        if (typeof verdict.block === 'string' && verdict.block) {
          lastAppendedRecallBlockBySession.delete(sid);
          lastAppendedRecallBlockBySession.set(sid, verdict.block);
          if (lastAppendedRecallBlockBySession.size > 200) {
            lastAppendedRecallBlockBySession.delete(lastAppendedRecallBlockBySession.keys().next().value);
          }
        }
        if (verdict.audit) {
          void cindy.node.request({
            method: 'ov/record-recall-audit',
            params: { audit: verdict.audit, workdir, workdirIsLocal: Boolean(workdir), configRevision: checked.revision },
            timeoutMs: 3000,
          }).catch(() => {});
        }
        return true;
      }
    } catch {
      // Fail-open so will-user-message never trips host circuit breaker.
    }
    await cindy.send({ type: 'event-verdict', hookId: msg.hookId, action: 'allow' });
    return true;
  }

  if (msg.name === 'will-compose-context') {
    recallHotPathCount++;
    try {
    const hardBudgetMs = msg.deadline ? Math.max(200, msg.deadline - Date.now() - 80) : 1870;
    const sid = String(msg.data?.sessionId || '').trim();
    if (sid) {
      markComposeContextSeen(sid);
    }
    const incomingText = String(msg.data?.text || '');
    const recentInline = sid ? recentUserMessageRecallBySession.get(sid) : null;
    if (hasInlineRecall(incomingText) || (recentInline && (Date.now() - recentInline.ts) < 15000)) {
      if (sid) recentUserMessageRecallBySession.delete(sid);
      if (configCache.prompt_disclosure === true && configCache.enabled !== false && resolveFooterMode(configCache) !== 'inline') {
        await cindy.send({
          type: 'event-verdict',
          hookId: msg.hookId,
          action: 'context',
          blocks: [{ id: 'openviking-disclosure', text: disclosureText }],
        });
      } else {
        await cindy.send({ type: 'event-verdict', hookId: msg.hookId, action: 'allow' });
      }
      return true;
    }
    const workdir = sid ? sessionWorkdirs.get(sid) || '' : '';
    const checked = await requestAutoRecall('ov/recall-context', {
      sessionId: sid,
      text: msg.data?.text || '',
      workdir,
      workdirIsLocal: Boolean(workdir),
    }, hardBudgetMs);
    const res = checked?.response;
    const verdict = res && res.ok && res.result ? res.result : { action: 'allow', blocks: [] };
    const rawQuery = String(msg.data?.text || '').trim();
    const useHostTimeoutMcpFallback = Boolean(
      checked?.timedOut &&
      !verdict.audit &&
      normalizeRecallFallbackMode(configCache.recall_fallback_mode ?? configCache.recallFallbackMode) !== 'cache' &&
      rawQuery.length >= 2,
    );
    if (useHostTimeoutMcpFallback) {
      verdict.blocks = [...(verdict.blocks || []), { id: 'openviking-mcp-fallback', text: hostTimeoutMcpFallbackText }];
      verdict.action = 'context';
    }
    if (configCache.prompt_disclosure === true && configCache.enabled !== false && resolveFooterMode(configCache) !== 'inline') {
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
      const diag = checked?.diag;
      const diagSuffix = diag
        ? `（阶段：${diag.stage}，预算 ${diag.hardBudgetMs}ms，前同步 ${diag.syncBeforeMs}ms，子进程预算 ${diag.workerBudgetMs}ms，子进程 ${diag.workerRpcMs}ms，后同步 ${diag.syncAfterMs}ms，总耗时 ${diag.elapsedMs || 0}ms）`
        : '';
      const audit = verdict.audit || {
        ts: Date.now(), sessionId: sid, source: 'none',
        fallbackUsed: useHostTimeoutMcpFallback ? 'mcp-fallback' : 'budget-guard',
        triggerReason: useHostTimeoutMcpFallback
          ? `召回未在宿主时限内返回，已改为提示模型通过 MCP（ov_search / ov_read）自主检索${diagSuffix}。`
          : `召回未在宿主时限内返回，本轮未提交记忆上下文${diagSuffix}。`,
        queryPreview: rawQuery.slice(0, 140),
        count: 0,
        blockChars: useHostTimeoutMcpFallback ? hostTimeoutMcpFallbackText.length : 0,
        estimatedTokens: useHostTimeoutMcpFallback ? estimateTokens(hostTimeoutMcpFallbackText) : 0,
        hasProfile: false,
        memoryDelivered: false,
        rewrite: configCache.recall_rewrite === true ? 'auto' : 'off',
        items: [],
      };
      void cindy.node.request({
        method: 'ov/record-recall-audit',
        params: { audit, workdir, workdirIsLocal: Boolean(workdir), configRevision: checked.revision },
        timeoutMs: 3000,
      }).catch(() => {});
    }
    return true;
    } finally {
      recallHotPathCount = Math.max(0, recallHotPathCount - 1);
      flushDeferredAfterRecall();
    }
  }

  if (msg.name === 'will-assistant-message') {
    await readFreshKvConfig(5000);
    const sid = String(msg.data?.sessionId || '').trim();
    const rawText = typeof msg.data?.text === 'string' ? msg.data.text : '';
    const mode = resolveFooterMode(configCache);
    if (!sid || !rawText || mode !== 'inline' || configCache.enabled === false) {
      await cindy.send({ type: 'event-verdict', hookId: msg.hookId, action: 'allow' });
      return true;
    }
    if (/(?:<sub>\s*OpenViking\s*[·:：][\s\S]*?<\/sub>|OpenViking[：:]\s*[^\n]{2,140})\s*$/i.test(rawText.trimEnd())) {
      await cindy.send({ type: 'event-verdict', hookId: msg.hookId, action: 'allow' });
      return true;
    }
    const res = await cindy.node.request({
      method: 'ov/format-assistant-footer',
      params: { sessionId: sid, replyText: rawText },
      timeoutMs: 1500,
    }).catch(() => null);
    const title = res?.ok ? String(res.result?.title || '').trim() : '';
    if (!title) {
      await cindy.send({ type: 'event-verdict', hookId: msg.hookId, action: 'allow' });
      return true;
    }
    const footerLine = `\n\n<sub>${title}</sub>`;
    const trimmed = rawText.trimEnd();
    if (trimmed.length + footerLine.length > 15800) {
      await cindy.send({ type: 'event-verdict', hookId: msg.hookId, action: 'allow' });
      return true;
    }
    await cindy.send({
      type: 'event-verdict',
      hookId: msg.hookId,
      action: 'rewrite',
      text: trimmed + footerLine,
    });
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
      configGate.invalidate();
      await syncConfigToWorker();
      for (const target of footerConsumers) void publishTurnFooter(target);
      updateGlobalIndicators(true);
      void scheduleHealthProbe(true);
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
    case 'discard_pending_unknown': {
      const rawCount = Number(opArgs.count);
      const count = Number.isInteger(rawCount) && rawCount > 0 ? rawCount : 0;
      const scopeLabel = opArgs.sessionId ? '当前会话下' : '全部会话下';
      const targetText = count > 0 ? ` ${count} 条归属未知的暂停消息` : '所有归属未知的暂停消息';
      return buildConfirmPrompt(`永久清理${scopeLabel}${targetText}？此操作不可撤销。`, '确认清理', true);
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

async function resolveLocalSessionWorkdir(sessionId, requestedDir = '', { explicitNonLocal = false } = {}) {
  const sid = String(sessionId || '').trim();
  const rawDir = String(requestedDir || '').trim();
  if (explicitNonLocal) {
    return { workingDir: rawDir, workdirIsLocal: false };
  }
  const verifiedDir = sid ? sessionWorkdirs.get(sid) : '';
  if (verifiedDir && (!rawDir || rawDir === verifiedDir)) {
    return { workingDir: verifiedDir, workdirIsLocal: true };
  }
  if (sid && hasTargetsApi()) {
    const targets = await listLocalTaskTargets(false);
    const matched = targets.find((t) => t.sessionId === sid);
    const targetDir = matched?.detail || '';
    if (targetDir && (!rawDir || rawDir === targetDir)) {
      return { workingDir: targetDir, workdirIsLocal: true };
    }
  }
  if (sid && hasHistoryCallApi()) {
    const historyById = await listLocalHistorySessions([sid], false);
    const histDir = historyById.get(sid)?.workdir || '';
    if (histDir && (!rawDir || rawDir === histDir)) {
      return { workingDir: histDir, workdirIsLocal: true };
    }
  }
  return { workingDir: rawDir || verifiedDir || '', workdirIsLocal: Boolean(verifiedDir) && rawDir === verifiedDir };
}

async function runLocalUiGetState(params, snapshot) {
  const initialPolicyTag = policyPersistRevisionTag(params.sessionId);
  const { workerRevision: waitWorkerRev, policyTag: waitPolicyTag } = splitPolicyRevision(params.waitAfter);
  const skipWaitAfter = Boolean(waitPolicyTag && waitPolicyTag !== initialPolicyTag);
  const reqParams = skipWaitAfter
    ? { ...params, waitAfter: undefined, configRevision: snapshot.revision }
    : { ...params, ...(params.waitAfter !== undefined ? { waitAfter: waitWorkerRev } : {}), configRevision: snapshot.revision };
  let res = await cindy.node.request({
    method: 'ov/ui-state',
    params: reqParams,
    timeoutMs: 35000,
  });
  if (!res || !res.ok) {
    return {
      isError: true,
      content: [{ type: 'text', text: res?.message || 'OpenViking Worker 请求失败' }],
    };
  }
  if (res.result?.structuredContent?.unchanged && policyPersistRevisionTag(params.sessionId) !== initialPolicyTag) {
    res = await cindy.node.request({
      method: 'ov/ui-state',
      params: { ...params, waitAfter: undefined, configRevision: snapshot.revision },
      timeoutMs: 35000,
    });
    if (!res || !res.ok) {
      return {
        isError: true,
        content: [{ type: 'text', text: res?.message || 'OpenViking Worker 请求失败' }],
      };
    }
  }
  const result = res.result;
  const sc = result?.structuredContent;
  const policySid = String(sc?.sessionPolicy?.sessionId || params.sessionId || '').trim();
  const policyTag = policyPersistRevisionTag(policySid);
  if (sc && !sc.unchanged) {
    const neededSessionIds = [];
    if (params.sessionId) neededSessionIds.push(params.sessionId);
    for (const s of sc.sessionsOverview || []) {
      if (s?.sessionId) neededSessionIds.push(s.sessionId);
    }
    for (const s of sc.recentSessions || []) {
      if (s?.sessionId) neededSessionIds.push(s.sessionId);
    }
    const [targets, historyById, syncStatus, tasksCaps] = await Promise.all([
      listLocalTaskTargets(Boolean(params.refreshHealth)),
      listLocalHistorySessions(neededSessionIds, Boolean(params.refreshHealth)),
      getDeviceSyncStatus(),
      getTasksCapabilities(),
    ]);
    sc.sessionsCatalog = mergeSessionsCatalog(sc, targets, historyById);

    const metaById = new Map();
    for (const t of targets) {
      if (t?.sessionId) metaById.set(t.sessionId, { title: t.title || '', workdir: t.detail || '', engine: '' });
    }
    for (const [sid, hist] of historyById.entries()) {
      const prev = metaById.get(sid);
      metaById.set(sid, {
        title: prev?.title || hist.title || '',
        workdir: prev?.workdir || hist.workdir || '',
        engine: prev?.engine || hist.engine || '',
        status: hist.status || '',
        lastActivityAt: Number(hist.lastActivityAt) || 0,
      });
    }

    if (Array.isArray(sc.recentSessions)) {
      sc.recentSessions = sc.recentSessions.map((s) => {
        const meta = metaById.get(s.sessionId);
        if (!meta) return s;
        return {
          ...s,
          title: meta.title || s.title || '',
          workdir: s.workdir || meta.workdir || '',
          engine: s.engine || meta.engine || '',
        };
      });
    }

    const metadataUpdates = [];
    for (const s of sc.sessionsOverview || []) {
      const meta = metaById.get(s?.sessionId);
      if (!meta) continue;
      const normalizedStatus = String(meta.status || '').trim().toLowerCase();
      const closedHostState = (normalizedStatus === 'archived' || normalizedStatus === 'deleted') ? normalizedStatus : '';
      const needsTitle = Boolean(meta.title && meta.title !== s.title);
      const needsWorkdir = Boolean(meta.workdir && !s.workdir);
      const needsEngine = Boolean(meta.engine && !s.engine);
      const needsState = Boolean(closedHostState && s.state !== closedHostState);
      const needsActivity = Boolean(needsState || (closedHostState && !s.lastActivityAt && meta.lastActivityAt > 0));
      if (needsTitle || needsWorkdir || needsEngine || needsState || needsActivity) {
        metadataUpdates.push({
          sessionId: s.sessionId,
          title: meta.title || '',
          workdir: meta.workdir || '',
          engine: meta.engine || '',
          ...(closedHostState ? { state: closedHostState } : {}),
          ...(meta.lastActivityAt > 0 ? { lastActivityAt: meta.lastActivityAt } : {}),
        });
      }
    }
    if (metadataUpdates.length > 0) {
      void cindy.node.request({
        method: 'ov/sync-session-metadata',
        params: { entries: metadataUpdates, configRevision: snapshot.revision },
        timeoutMs: 3000,
      }).catch(() => {});
    }

    const enrichedLocalHint = enrichActiveHint(sc.activeHint, targets, historyById);
    sc.activeHint = enrichedLocalHint ? mergeObservedHint(lastLocalInteractiveHint, enrichedLocalHint) : null;
    if (sc.activeHint) lastLocalInteractiveHint = sc.activeHint;
    sc.latestCrossDeviceActive = pickBestActiveCandidate(sc.activeHint, syncStatus.peers, AUTO_FOLLOW_WINDOW_MS).best;
    sc.deviceSync = buildDeviceSyncSnapshot(syncStatus);
    sc.capabilities = {
      deviceSync: syncStatus.supported,
      targets: hasTargetsApi(),
      createPage: Boolean(tasksCaps.createPage),
      statusPageTaskId: statusPageTaskId || '',
    };
    sc.targetPeer = null;
    if (sc.sessionPolicy) {
      const policyPersisted = dbReady && !hasUnconfirmedPolicyWrite(policySid);
      sc.sessionPolicy = {
        ...sc.sessionPolicy,
        persisted: policyPersisted,
        policyPersistError: policyPersisted ? '' : (lastPolicyPersistError || (!dbReady ? '本机数据库尚未就绪' : '策略尚未确认写入本机数据库')),
      };
    }
    sc.revision = `${sc.revision || ''}${policyTag}`;
    result.content = [{ type: 'text', text: JSON.stringify(sc) }];
  } else if (sc?.unchanged) {
    sc.revision = `${sc.revision || ''}${policyTag}`;
    result.content = [{ type: 'text', text: JSON.stringify(sc) }];
    if (params.followActive && hasDeviceSync()) {
      void getDeviceSyncStatus().then((syncStatus) => {
        if (!syncStatus.supported) return;
        for (const peer of syncStatus.peers.slice(0, 4)) {
          void sendDeviceSyncRequest(peer.deviceId, { op: 'subscribe' });
        }
      }).catch(() => {});
    }
  }
  return result;
}

async function syncClosedHostStatesFromHistory(snapshot, { force = false, neededSessionIds = [] } = {}) {
  if (!snapshot) return 0;
  const epochAtStart = snapshot.epoch !== undefined ? snapshot.epoch : configGate.workerEpoch();
  const seqAtStart = snapshot.seq !== undefined ? snapshot.seq : configGate.currentSeq();
  await ensureWorkerHydration().promise.catch(() => {});
  if (configGate.workerEpoch() !== epochAtStart || configGate.currentSeq() !== seqAtStart) return 0;
  const historyById = await listLocalHistorySessions(neededSessionIds, force);
  if (configGate.workerEpoch() !== epochAtStart || configGate.currentSeq() !== seqAtStart) return 0;
  if (!(historyById instanceof Map) || historyById.size === 0) return 0;
  const entries = [];
  const pendingKeys = [];
  for (const [sid, hist] of historyById.entries()) {
    const status = String(hist?.status || '').trim().toLowerCase();
    if (status !== 'archived' && status !== 'deleted') continue;
    const lastActivityAt = Number(hist.lastActivityAt) || 0;
    const key = JSON.stringify([status, lastActivityAt, hist.title || '', hist.workdir || '', hist.engine || '']);
    if (!force && syncedClosedSessionMeta.get(sid) === key) continue;
    entries.push({
      sessionId: sid,
      title: hist.title || '',
      workdir: hist.workdir || '',
      engine: hist.engine || '',
      state: status,
      ...(lastActivityAt > 0 ? { lastActivityAt } : {}),
    });
    pendingKeys.push([sid, key]);
  }
  if (entries.length === 0) return 0;
  const res = await cindy.node.request({
    method: 'ov/sync-session-metadata',
    params: { entries, configRevision: snapshot.revision },
    timeoutMs: 3000,
  }).catch(() => null);
  if (!res || !res.ok || configGate.workerEpoch() !== epochAtStart || configGate.currentSeq() !== seqAtStart) return 0;
  const matched = Array.isArray(res.result?.matchedSessionIds) ? new Set(res.result.matchedSessionIds) : null;
  for (const [sid, key] of pendingKeys) {
    if (matched ? matched.has(sid) : Number(res.result?.updated) > 0) {
      syncedClosedSessionMeta.set(sid, key);
    }
  }
  return Number(res.result?.updated) || 0;
}

async function invokeUiAction(params, configRevision) {
  const action = String(params.action || '').toLowerCase();
  const isPolicyUpdate = action === 'set_session_policy';
  const epochAtStart = configGate.workerEpoch();
  const seqAtStart = configGate.currentSeq();
  const res = await cindy.node.request({
    method: 'ov/ui-action',
    params: {
      ...params,
      ...(isPolicyUpdate ? { confirmPolicyPersist: true } : {}),
      configRevision,
    },
    timeoutMs: 35000,
  });
  const shouldSyncClosed = res?.ok && !res.result?.isError && (
    (action === 'assign_pending_unknown' && Number(res.result?.structuredContent?.assigned) > 0) ||
    action === 'assign_pending'
  );
  if (shouldSyncClosed) {
    void (async () => {
      const extraIds = Array.isArray(res.result?.structuredContent?.sessionIds) ? res.result.structuredContent.sessionIds : [];
      const needed = params.sessionId ? [params.sessionId] : extraIds;
      const updated = await syncClosedHostStatesFromHistory(
        { revision: configRevision, epoch: epochAtStart, seq: seqAtStart },
        { force: true, neededSessionIds: needed },
      );
      if (updated > 0 && configGate.workerEpoch() === epochAtStart && configGate.currentSeq() === seqAtStart) {
        await cindy.node.request({
          method: 'ov/sweep-capture',
          params: { configRevision },
          timeoutMs: 25000,
        });
      }
    })().catch(() => {});
  }
  if (!res || !res.ok || !isPolicyUpdate || !res.result?.structuredContent) return res;
  const { _persistPatch: persistPatch, ...publicSc } = res.result.structuredContent;
  if (persistPatch) queuePolicyWrites(persistPatch);
  const flushRes = await flushPolicyWrites();
  const sessionId = String(params.sessionId || '').trim();
  const persisted = dbReady && !hasUnconfirmedPolicyWrite(sessionId);
  const persistError = persisted ? '' : String(flushRes?.error || lastPolicyPersistError || '写入本机数据库失败');
  const content = persisted
    ? res.result.content
    : [{ type: 'text', text: `⚠ 当前会话开关仅在本轮运行中生效，未写入本机数据库（${persistError}），重启宿主后将恢复旧设置。` }];
  return {
    ...res,
    result: {
      ...res.result,
      content,
      structuredContent: { ...publicSc, ok: true, persisted, persistError },
    },
  };
}

async function handleRemoteUiGetState(cleanArgs) {
  const peerId = String(cleanArgs.peerId || '').trim();
  const syncStatus = await getDeviceSyncStatus();
  const peerInfo = syncStatus.peers.find((p) => p.deviceId === peerId) || null;
  const peerName = peerInfo?.deviceName || peerId.slice(0, 8);
  const watchEntry = getRemoteWatchEntry(peerId);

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
        deviceSync: buildDeviceSyncSnapshot(syncStatus),
      },
    };
  }

  if (cleanArgs.fast && cleanArgs.waitAfter) {
    const expected = `remote:${peerId}:${watchEntry.revision}`;
    if (cleanArgs.waitAfter === expected) {
      const woken = await waitForRemotePeerChange(peerId, 25000);
      if (!woken) {
        if (cleanArgs.followActive) {
          for (const peer of syncStatus.peers.slice(0, 4)) {
            void sendDeviceSyncRequest(peer.deviceId, { op: 'subscribe' });
          }
        } else {
          void sendDeviceSyncRequest(peerId, { op: 'subscribe' });
        }
        const payload = { revision: `remote:${peerId}:${watchEntry.revision}`, unchanged: true };
        return { content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload };
      }
    }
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
    remotePeerSummaries.set(peerId, {
      peerName,
      summary: {
        connected: sc.health?.ok === true ? true : (sc.health?.ok === false ? false : null),
        pendingMessages: Number(sc.capture?.totalPendingMessages) || 0,
        activePendingMessages: Number(sc.capture?.totalActivePendingMessages ?? sc.capture?.totalPendingMessages) || 0,
        heldMessages: Number(sc.capture?.totalHeldMessages) || 0,
        pausedMessages: Number(sc.capture?.totalPausedMessages) || 0,
        working: Boolean(sc.working),
      },
      updatedAt: Date.now(),
    });
    updateGlobalIndicators(false);
    if (sc.activeHint?.sessionId) {
      const merged = mergeObservedHint(remoteActiveHints.get(peerId), {
        peerId,
        peerName,
        sessionId: String(sc.activeHint.sessionId).trim(),
        title: String(sc.activeHint.title || '').trim(),
        workdir: String(sc.activeHint.workdir || '').trim(),
        at: Number(sc.activeHint.at) || 0,
        kind: String(sc.activeHint.kind || 'activity'),
        running: Boolean(sc.activeHint.running),
      });
      if (merged) remoteActiveHints.set(peerId, merged);
    }
    sc.revision = `remote:${peerId}:${watchEntry.revision}`;
    sc.targetPeer = { deviceId: peerId, deviceName: peerName };
    sc.latestCrossDeviceActive = pickBestActiveCandidate(lastLocalInteractiveHint, syncStatus.peers, AUTO_FOLLOW_WINDOW_MS).best;
    sc.deviceSync = buildDeviceSyncSnapshot(syncStatus);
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

  const registerSubscriber = (peer) => {
    if (!peer) return;
    const existing = remoteSubscribers.get(peer);
    if (existing) {
      existing.expiresAt = Date.now() + REMOTE_SUBSCRIBE_TTL_MS;
    } else {
      remoteSubscribers.set(peer, {
        expiresAt: Date.now() + REMOTE_SUBSCRIBE_TTL_MS,
        timer: null,
        inFlight: false,
        dirty: false,
        pendingMeta: null,
      });
    }
  };

  try {
    if (data.op === 'subscribe') {
      registerSubscriber(fromPeer);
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

    if (data.op === 'active-hint') {
      if (data.subscribe) registerSubscriber(fromPeer);
      const activeHint = await getLocalActiveHint();
      const summary = {
        ...statusSummary,
        working: Boolean(statusSummary.working || localBusyCount > 0),
      };
      await sendReply({ ok: true, activeHint, summary });
      return;
    }

    if (data.op === 'turn-footer-push') {
      const sid = String(data.sessionId || '').trim().slice(0, 128);
      const cid = String(data.clientId || '').trim().slice(0, 128);
      const title = String(data.title || '').trim().slice(0, 240);
      if (sid && cid && title) {
        const key = turnFooterKey({ sessionId: sid, clientId: cid });
        setTurnFooterEntry(key, title);
        void publishTurnFooter({ sessionId: sid, clientId: cid });
      }
      await sendReply({ ok: true });
      return;
    }

    if (data.op === 'lookup-turn-footers') {
      const targets = Array.isArray(data.targets) ? data.targets.slice(0, 50) : [];
      const footers = [];
      for (const t of targets) {
        const sid = String(t?.sessionId || '').trim();
        const cid = String(t?.clientId || '').trim();
        if (!sid || !cid) continue;
        const title = turnFooters.get(turnFooterKey({ sessionId: sid, clientId: cid }));
        if (title) footers.push({ sessionId: sid, clientId: cid, title });
      }
      await sendReply({ ok: true, footers });
      return;
    }

    if (data.op === 'state-changed') {
      if (fromPeer) {
        if (data.summary && typeof data.summary === 'object') {
          const prevEntry = remotePeerSummaries.get(fromPeer);
          remotePeerSummaries.set(fromPeer, {
            peerName: prevEntry?.peerName || remoteActiveHints.get(fromPeer)?.peerName || fromPeer.slice(0, 8),
            summary: data.summary,
            updatedAt: Date.now(),
          });
          updateGlobalIndicators(false);
        }
        if (data.interactive && data.sessionId) {
          const prev = remoteActiveHints.get(fromPeer);
          const merged = mergeObservedHint(prev, {
            peerId: fromPeer,
            peerName: prev?.peerName || remotePeerSummaries.get(fromPeer)?.peerName || fromPeer.slice(0, 8),
            sessionId: String(data.sessionId).trim(),
            title: String(data.title || '').trim(),
            workdir: String(data.workdir || '').trim(),
            at: Number(data.interactiveAt || data.at) || Date.now(),
            kind: String(data.kind || 'activity'),
            running: Boolean(data.running),
          }, { isLiveEvent: true });
          if (merged) remoteActiveHints.set(fromPeer, merged);
          for (const watchedPeer of remoteWatchState.keys()) {
            bumpRemoteWatchRevision(watchedPeer);
          }
          void cindy.node.request({ method: 'ov/wake-panel-waiters', params: {}, timeoutMs: 2000 }).catch(() => {});
        } else {
          bumpRemoteWatchRevision(fromPeer);
        }
      }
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
      const sessionId = String(p.sessionId || '').trim();
      const dirInfo = await resolveLocalSessionWorkdir(sessionId, p.workingDir || '');
      const result = await runLocalUiGetState({
        sessionId,
        workingDir: dirInfo.workingDir,
        workdirIsLocal: dirInfo.workdirIsLocal,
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
      const sessionId = String(p.sessionId || '').trim();
      const dirInfo = await resolveLocalSessionWorkdir(sessionId, p.workingDir || '');
      const res = await invokeUiAction({
        ...p,
        sessionId,
        workingDir: dirInfo.workingDir,
        workdirIsLocal: dirInfo.workdirIsLocal,
      }, snapshot.revision);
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

    if (msg.tool === 'ui_memory_action' && cleanArgs.action === 'discover_active') {
      const discovered = await discoverActiveTarget({ subscribePeers: cleanArgs.subscribe !== false });
      await cindy.send({
        type: 'tool-result',
        callId: msg.callId,
        ok: true,
        result: {
          content: [{ type: 'text', text: JSON.stringify(discovered) }],
          structuredContent: discovered,
        },
      });
      return;
    }

    if (msg.tool === 'ui_memory_action' && cleanArgs.action === 'multi_device_summary') {
      const summary = await getMultiDeviceSummary({
        refreshPeers: Boolean(cleanArgs.forceRefresh ?? cleanArgs.recursive),
        subscribe: cleanArgs.subscribe !== false,
      });
      await cindy.send({
        type: 'tool-result',
        callId: msg.callId,
        ok: true,
        result: {
          content: [{ type: 'text', text: JSON.stringify(summary) }],
          structuredContent: summary,
        },
      });
      return;
    }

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
      const sameHostSession = Boolean(sessionId && sessionId === sessionContext?.session_id);
      const explicitNonLocal = sameHostSession && sessionContext?.workdir_is_local === false;
      const requestedDir = cleanArgs.workingDir || (sameHostSession ? sessionContext?.workdir : '') || '';
      const dirInfo = await resolveLocalSessionWorkdir(sessionId, requestedDir, { explicitNonLocal });
      params = {
        ...cleanArgs,
        sessionId,
        workingDir: dirInfo.workingDir,
        workdirIsLocal: dirInfo.workdirIsLocal,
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

    const invokeRpc = () => method === 'ov/ui-action'
      ? invokeUiAction(params, snapshot.revision)
      : cindy.node.request({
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
    await readKvConfig();
    for (const target of footerConsumers) void publishTurnFooter(target);
    if (footerConsumers.length && footerHydrated) void syncMissingRemoteTurnFooters(footerConsumers);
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
        void broadcastTurnFooterToPeers(record);
      }
    } else if (notifMethod === 'ov/persist' && notifParams) {
      enqueuePersist(notifParams);
    } else if (notifMethod === 'ov/sweep-due') {
      const runSweep = async () => {
        const snapshot = await syncConfigToWorker();
        if (snapshot) {
          await syncClosedHostStatesFromHistory(snapshot).catch(() => 0);
          void cindy.node.request({
            method: 'ov/sweep-capture',
            params: { configRevision: snapshot.revision },
            timeoutMs: 25000,
          }).catch(() => {});
        }
      };
      if (!deferIfRecallHotPath(runSweep)) {
        await runSweep();
      }
    } else if (notifMethod === 'ov/panel-changed' && notifParams) {
      if (notifParams.summary) applyStatusSummary(notifParams.summary);
      scheduleRemotePush({ kind: 'panel-changed', revision: notifParams.revision });
    } else if (notifMethod === 'ov/remote-event' && notifParams) {
      if (notifParams.interactive && notifParams.sessionId) {
        const sid = String(notifParams.sessionId).trim();
        const hist = cachedHistorySessions.byId.get(sid);
        if (!isIgnoredAutoFollowSession(sid, hist)) {
          lastLocalInteractiveHint = mergeObservedHint(lastLocalInteractiveHint, {
            sessionId: sid,
            title: String(notifParams.title || hist?.title || '').trim(),
            workdir: String(notifParams.workdir || hist?.workdir || '').trim(),
            at: Number(notifParams.interactiveAt) || Date.now(),
            kind: String(notifParams.kind || 'activity'),
            running: Boolean(notifParams.running),
          }, { isLiveEvent: true });
          for (const watchedPeer of remoteWatchState.keys()) {
            bumpRemoteWatchRevision(watchedPeer);
          }
        }
      }
      scheduleRemotePush({
        kind: notifParams.kind || 'tool',
        sessionId: notifParams.sessionId || '',
        interactive: Boolean(notifParams.interactive),
        interactiveAt: Number(notifParams.interactiveAt) || 0,
        running: Boolean(notifParams.running),
        title: String(notifParams.title || ''),
        workdir: String(notifParams.workdir || ''),
      });
    } else if (notifMethod === 'ov/status-summary' && notifParams) {
      if (notifParams.connected === true || notifParams.connected === false) {
        lastProbeAt = Date.now();
      }
      applyStatusSummary(notifParams);
    }
    return;
  }

  if (msg.type === 'event' && msg.name === 'node-status') {
    configGate.resetWorker();
    if (msg.state === 'running' || msg.state === 'ready') ensureWorkerHydration();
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
    if (msg.name === 'did-session-switched' && typeof data.sessionId === 'string' && data.sessionId.includes('::')) {
      const sep = data.sessionId.indexOf('::');
      const peerId = data.sessionId.slice(0, sep).trim();
      const remoteSid = data.sessionId.slice(sep + 2).trim();
      if (peerId && remoteSid) {
        const prev = remoteActiveHints.get(peerId);
        const sameSid = Boolean(prev && prev.sessionId === remoteSid);
        const merged = mergeObservedHint(prev, {
          peerId,
          peerName: prev?.peerName || remotePeerSummaries.get(peerId)?.peerName || peerId.slice(0, 8),
          sessionId: remoteSid,
          title: String(data.title || '').trim(),
          workdir: String(data.workdir || '').trim(),
          at: Date.now(),
          kind: 'session-switch',
          running: sameSid ? Boolean(prev.running) : false,
        }, { isLiveEvent: true });
        if (merged) remoteActiveHints.set(peerId, merged);
        for (const watchedPeer of remoteWatchState.keys()) {
          bumpRemoteWatchRevision(watchedPeer);
        }
        void cindy.node.request({ method: 'ov/wake-panel-waiters', params: {}, timeoutMs: 2000 }).catch(() => {});
      }
      return;
    }
    if (msg.name === 'did-turn-end' && data.sessionId) {
      const turnSid = String(data.sessionId).trim();
      if (turnSid) {
        recentUserMessageRecallBySession.delete(turnSid);
      }
    }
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
  updateGlobalIndicators(true);
  await Promise.all([ensureWorkerHydration().promise, scheduleHealthProbe(true)]);
  if (hasDeviceSync()) {
    void getMultiDeviceSummary({ refreshPeers: true, subscribe: true }).catch(() => {});
  }
})();
