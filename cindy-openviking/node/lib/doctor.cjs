'use strict';

const { connectionScope, detectOvCliConfHint } = require('./config.cjs');
const { getSystemStatus, getSession } = require('./ov-http.cjs');

const WORKSPACE_PEER_HINT = '{"version": 1, "peer": {"id": "my-project"}}';

function sanitizePeerSource(source) {
  const raw = String(source || '').trim();
  if (!raw) return 'none';
  if (raw.startsWith('file:')) {
    const normalized = raw.slice(5).replace(/\\/g, '/');
    const tail = normalized.split('/').filter(Boolean).slice(-2).join('/');
    return tail ? `workspace-config (${tail})` : 'workspace-config';
  }
  return raw;
}

async function buildDoctorReport({
  cfg,
  peerInfo,
  recallManager,
  captureManager,
  prewarmManager,
  probeHealthFn,
  sessionId = '',
  ovSessionId = '',
  mcpClient,
  fast = false,
  cachedHealth = null,
  cachedSysStatus = null,
  cachedSessionMeta = null,
  onRemoteFetched = null,
} = {}) {
  let health;
  let sysStatus = cachedSysStatus || null;
  let sessionMeta = cachedSessionMeta || null;

  if (fast) {
    health = cachedHealth || (typeof probeHealthFn === 'function' ? await probeHealthFn() : { ok: null, error: '' });
  } else {
    const [h, sys, sess] = await Promise.all([
      typeof probeHealthFn === 'function' ? probeHealthFn() : Promise.resolve({ ok: false, error: 'Unavailable' }),
      getSystemStatus(cfg, 4000).catch(() => null),
      ovSessionId ? getSession(cfg, ovSessionId, false, 4000).catch(() => null) : Promise.resolve(null),
    ]);
    health = h || { ok: false, error: 'Unavailable' };
    sysStatus = health.ok && sys ? sys : null;
    sessionMeta = health.ok && sess ? sess : null;
    if (typeof onRemoteFetched === 'function') {
      onRemoteFetched({ health, sysStatus, sessionMeta });
    }
  }

  const prewarm = prewarmManager ? prewarmManager.getSnapshot(cfg, peerInfo?.peerId || '') : null;
  const lastRecall = recallManager ? recallManager.getAudit(sessionId) : null;
  const captureStats = captureManager ? captureManager.getSessionStats(sessionId, cfg) : null;
  const ovcliHint = detectOvCliConfHint();

  const findings = [];

  if (!cfg.enabled) {
    findings.push({ level: 'warn', area: 'plugin', message: '插件总开关当前已关闭（enabled=false）。' });
  } else {
    findings.push({ level: 'ok', area: 'plugin', message: '插件总开关已启用（常驻 resident 模式）。' });
  }

  if (cfg.enabled && !connectionScope(cfg)) {
    findings.push({
      level: 'warn',
      area: 'auth',
      message: '当前连接尚未确认凭证或地址格式不受支持（请在设置页保存默认 Vault API Key、添加对应自定义 HTTPS 连接，或使用本地 http://127.0.0.1 / localhost），自动召回、对话采集与 MCP 工具已暂停。',
    });
  }

  if (health.ok === true) {
    findings.push({
      level: 'ok',
      area: 'health',
      message: `服务端 /health 连通正常（HTTP ${health.status} · ${health.latencyMs}ms）。`,
    });
  } else if (health.ok === false) {
    findings.push({
      level: 'fail',
      area: 'health',
      message: `服务端 /health 不可达：${health.error || '请检查地址与 Vault API Key'}。`,
    });
  } else {
    findings.push({
      level: 'info',
      area: 'health',
      message: '正在后台检测服务端 /health 连通性…',
    });
  }

  if (cfg.endpoint.startsWith('http://') && !/^http:\/\/(?:127\.0\.0\.1|localhost)(?::|\/|$)/i.test(cfg.endpoint)) {
    findings.push({
      level: 'warn',
      area: 'network',
      message: 'Cindy 沙盒凭证仅向 HTTPS 地址注入；非回环 HTTP 无法携带托管 API Key。',
    });
  }

  const safePeerSource = sanitizePeerSource(peerInfo?.source);
  if (peerInfo && peerInfo.peerId) {
    findings.push({
      level: 'ok',
      area: 'workspace',
      message: `工作区 peerId="${peerInfo.peerId}"（来源：${safePeerSource}）。`,
    });
  } else {
    findings.push({
      level: 'info',
      area: 'workspace',
      message: `当前未解析到工作区 peerId（来源：${safePeerSource}），记忆落在用户级全局空间。如需固定项目标识可创建 .openviking/config.json：${WORKSPACE_PEER_HINT}`,
    });
  }

  if (cfg.recallRewrite) {
    findings.push({
      level: 'warn',
      area: 'recall',
      message: '已开启服务端 Query Rewrite；由于 Cindy will-compose-context 硬限时 2 秒，高延迟时将自动触发本地缓存降级。',
    });
  } else {
    findings.push({
      level: 'ok',
      area: 'recall',
      message: `每轮召回预算 ${cfg.recallTimeoutMs}ms（Rewrite 已关闭以适配 2s 硬限）。`,
    });
  }

  if (prewarm && prewarm.fetchedAt) {
    findings.push({
      level: 'ok',
      area: 'prewarm',
      message: `Profile 预热就绪（空间：${prewarm.space}，画像：${prewarm.hasProfile ? '有' : '无'}，技能：${prewarm.skillCount}）。`,
    });
  } else {
    findings.push({
      level: 'info',
      area: 'prewarm',
      message: 'Profile 预热缓存尚未完成首轮拉取，将在连通后自动后台加载。',
    });
  }

  if (captureStats && captureStats.totalActivePendingMessages > 0) {
    findings.push({
      level: 'warn',
      area: 'capture',
      message: `待发送消息队列尚有 ${captureStats.totalActivePendingMessages} 条（将在下次联网恢复或 60s 巡检后自动补传）。`,
    });
  }
  if (captureStats && captureStats.totalHeldMessages > 0) {
    findings.push({
      level: 'warn',
      area: 'capture',
      message: `有 ${captureStats.totalHeldMessages} 条消息被服务端永久拒绝 (4xx) 并已隔离保留，未阻塞后续对话提交；可在「队列」标签页查看原因并手动重试或删除。`,
    });
  }
  if (captureStats?.totalPausedMessages > 0) {
    findings.push({
      level: 'warn',
      area: 'capture',
      message: `有 ${captureStats.totalPausedMessages} 条消息因连接不同或归属未知而暂停。请到「队列」查看。`,
    });
  }

  findings.push({
    level: 'info',
    area: 'engines',
    message: '3B 全引擎统一口径：请在确认本插件稳定后停用原 Pi openviking-pi-extension 并清理 ACP 直连 MCP，避免重复采集与双份工具。',
  });

  return {
    generatedAt: Date.now(),
    health,
    identity: {
      account: cfg.account || (sysStatus?.result?.account || '(unset)'),
      user: cfg.user || (sysStatus?.result?.user || prewarm?.space || '(server-resolved)'),
      sendIdentityHeaders: cfg.sendIdentityHeaders,
      resolvedSpace: prewarm?.space || '',
    },
    workspace: peerInfo
      ? { peerId: peerInfo.peerId || '', source: safePeerSource }
      : { peerId: '', source: 'none' },
    config: {
      endpoint: cfg.endpoint,
      recallEnabled: cfg.recallEnabled,
      captureEnabled: cfg.captureEnabled,
      recallLimit: cfg.recallLimit,
      recallTimeoutMs: cfg.recallTimeoutMs,
      recallRewrite: cfg.recallRewrite,
      commitTokenThreshold: cfg.commitTokenThreshold,
      idleCommitMinutes: cfg.idleCommitMinutes,
      bypassEngines: cfg.bypassEngines,
      bypassSessionPatterns: cfg.bypassSessionPatterns,
    },
    mcp: {
      sessionActive: Boolean(mcpClient && mcpClient.mcpSessionId),
      cachedToolCount: mcpClient && Array.isArray(mcpClient.liveTools) ? mcpClient.liveTools.length : 0,
    },
    prewarm: prewarm || null,
    lastRecall: lastRecall || null,
    capture: captureStats,
    sessionServerMeta: sessionMeta?.ok ? sessionMeta.result : null,
    ovcliHint,
    engineMatrix: [
      { engine: 'Antigravity ACP', tools: '3 startup + 2-stage MCP + Manual', recall: 'will-compose-context / will-search-memory (需在任务插件开启)', capture: '消息入队，轮次结束上传，归档时提交' },
      { engine: 'Pi', tools: 'startup + MCP + 4 Skills', recall: 'Hooks + static systemPrompt', capture: '轮次结束上传，收到 compaction_start 时补齐并提交' },
      { engine: 'Claude Code', tools: 'startup + MCP + 4 Skills', recall: 'Hooks + static systemPrompt + uri-guard', capture: '轮次结束上传，收到 PreCompact 时补齐并提交' },
      { engine: 'Codex', tools: 'startup + MCP + 4 Skills', recall: 'Hooks + static systemPrompt', capture: '轮次结束上传，收到 contextCompaction 时补齐并提交' },
    ],
    findings,
  };
}

module.exports = {
  WORKSPACE_PEER_HINT,
  buildDoctorReport,
};
