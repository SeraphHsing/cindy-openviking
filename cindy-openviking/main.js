'use strict';

const CHANNEL_NAME = 'cindy-openviking';
const DB_PATH = 'openviking.sqlite';
const bc = typeof BroadcastChannel === 'function' ? new BroadcastChannel(CHANNEL_NAME) : null;

let configCache = {};
let statusSummary = { connected: null, latencyMs: null, pendingMessages: 0, working: false };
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
        return configCache;
      }
    }
  } catch {
    // ignore startup kv read errors
  }
  return configCache;
}

async function syncConfigToWorker() {
  await readKvConfig();
  for (const target of footerConsumers) void publishTurnFooter(target);
  await cindy.node.request({
    method: 'ov/init',
    params: { config: configCache },
    timeoutMs: 5000,
  });
}

async function readCaptureRows(sql) {
  const rows = [];
  const pageSize = 100;
  for (let offset = 0; ; offset += pageSize) {
    const page = await cindy.library({ op: 'db.exec', dbPath: DB_PATH, sql: `${sql} LIMIT ? OFFSET ?`, params: [pageSize, offset] });
    if (!page?.ok || !Array.isArray(page.rows)) throw new Error('Could not restore OpenViking capture queue');
    rows.push(...page.rows);
    if (page.rows.length < pageSize) return rows;
  }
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

    if (currentVersion < 3) {
      const migrated = await cindy.library({
        op: 'db.migrate',
        dbPath: DB_PATH,
        targetVersion: 3,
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
                next_retry_at INTEGER DEFAULT 0,
                last_status INTEGER DEFAULT 0,
                last_error TEXT DEFAULT '',
                held_at INTEGER DEFAULT 0,
                hold_reason TEXT DEFAULT ''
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
        ],
      });
      if (!migrated || !migrated.ok) return;
    }
    dbReady = true;

    const [sessionRows, pendingRows, auditRes, footerRows] = await Promise.all([
      readCaptureRows('SELECT session_id, ov_session_id, engine, workdir, peer_id, history_cursor, last_message_id, est_pending_tokens, server_pending_tokens, commit_count, last_activity_at, last_commit_at, state, last_error FROM ov_sessions ORDER BY last_activity_at DESC, session_id'),
      readCaptureRows('SELECT msg_key, session_id, message_id, role, content_clean, content_hash, peer_id, created_at, attempts, next_retry_at, last_status, last_error, held_at, hold_reason FROM ov_pending ORDER BY created_at, rowid'),
      cindy.library({
        op: 'db.exec',
        dbPath: DB_PATH,
        sql: 'SELECT payload_json FROM ov_recall_audit ORDER BY updated_at DESC LIMIT 100',
      }),
      readCaptureRows('SELECT footer_key, session_id, client_id, title FROM ov_turn_footers ORDER BY updated_at DESC, rowid DESC LIMIT 500'),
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

    await cindy.node.request({
      method: 'ov/hydrate',
      params: { sessions, pending, audits },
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
          sql: `INSERT OR REPLACE INTO ov_sessions (
            session_id, ov_session_id, engine, workdir, peer_id, history_cursor, last_message_id,
            est_pending_tokens, server_pending_tokens, commit_count, last_activity_at, last_commit_at,
            state, last_error, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          params: [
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
            msg_key, session_id, message_id, role, content_clean, content_hash, peer_id, created_at, attempts, next_retry_at, last_status, last_error, held_at, hold_reason
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
    const rpcPromise = cindy.node.request({
      method: 'ov/recall-context',
      params: {
        sessionId: sid,
        text: msg.data?.text || '',
        workdir,
        workdirIsLocal: Boolean(workdir),
        budgetMs: Math.max(150, hardBudgetMs - 100),
      },
      timeoutMs: hardBudgetMs + 100,
    });

    const withSettings = Promise.all([rpcPromise, readKvConfig()]).then(([reply]) => reply);
    const res = await withLocalBusy(() => raceWithBudget(withSettings, hardBudgetMs, null));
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
    if (sid && (verdict.audit || !res)) {
      const audit = verdict.audit || {
        ts: Date.now(), sessionId: sid, source: 'none', fallbackUsed: 'budget-guard',
        triggerReason: '召回未在宿主时限内返回，本轮未提交记忆上下文。',
        count: 0, items: [],
      };
      void cindy.node.request({ method: 'ov/record-recall-audit', params: { audit }, timeoutMs: 3000 }).catch(() => {});
    }
    return true;
  }

  if (msg.name === 'will-search-memory') {
    const hardBudgetMs = msg.deadline ? Math.max(180, msg.deadline - Date.now() - 160) : 1200;
    const sid = String(msg.data?.sessionId || '');
    const workdir = sid ? sessionWorkdirs.get(sid) || '' : '';
    const rpcPromise = cindy.node.request({
      method: 'ov/search-memory',
      params: {
        sessionId: sid,
        query: msg.data?.query || '',
        type: msg.data?.type || '',
        limit: msg.data?.limit || 10,
        workdir,
        workdirIsLocal: Boolean(workdir),
        budgetMs: Math.max(150, hardBudgetMs - 100),
      },
      timeoutMs: hardBudgetMs + 100,
    });

    const res = await withLocalBusy(() => raceWithBudget(rpcPromise, hardBudgetMs, null));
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

function buildUiActionConfirmSpec(action, opArgs) {
  const uri = sanitizeConfirmLabel(opArgs.uri, 160) || '(未指定路径)';
  switch (action) {
    case 'forget':
      return buildConfirmPrompt(`永久删除 OpenViking 条目「${uri}」？此操作不可撤销。`, '确认删除', true);
    case 'discard_pending': {
      const msgKey = sanitizeConfirmLabel(opArgs.msgKey, 120) || '(未指定消息)';
      return buildConfirmPrompt(`从待投递队列永久移除消息「${msgKey}」？此操作不可撤销。`, '确认移除', true);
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

function buildSensitiveConfirmRequest(tool, cleanArgs, msg) {
  if (tool !== 'call_tool' && tool !== 'ui_memory_action') return null;
  const isCallTool = tool === 'call_tool';
  const opName = String((isCallTool ? cleanArgs?.name : cleanArgs?.action) || '').trim();
  const opArgs = isCallTool
    ? (cleanArgs?.args && typeof cleanArgs.args === 'object' ? cleanArgs.args : {})
    : (cleanArgs && typeof cleanArgs === 'object' ? cleanArgs : {});
  const spec = isCallTool
    ? buildCallToolConfirmSpec(opName, opArgs)
    : buildUiActionConfirmSpec(opName, opArgs);
  if (!spec) return null;
  return {
    opName: isCallTool ? opName : `ui_memory_action/${opName}`,
    request: {
      ...spec,
      ...(msg?.mobilePageId ? { mobilePageId: msg.mobilePageId } : {}),
    },
  };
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

    const confirmSpec = buildSensitiveConfirmRequest(msg.tool, cleanArgs, msg);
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
    }

    let method = 'ov/tool';
    let params = {
      tool: msg.tool,
      args: cleanArgs,
      sessionContext,
    };
    if (msg.tool === 'ui_get_state' || msg.tool === 'ui_memory_action') {
      method = msg.tool === 'ui_get_state' ? 'ov/ui-state' : 'ov/ui-action';
      const sessionId = sessionContext?.session_id || cleanArgs.sessionId || '';
      const verifiedDir = sessionWorkdirs.get(sessionId);
      const workingDir = cleanArgs.workingDir || sessionContext?.workdir || verifiedDir || '';
      params = {
        ...cleanArgs,
        sessionId,
        workingDir,
        workdirIsLocal: Boolean(verifiedDir) && workingDir === verifiedDir,
      };
    }

    const invokeRpc = () => cindy.node.request({
      method,
      params,
      timeoutMs: 35000,
    });
    const isFastRead = method === 'ov/ui-state' && Boolean(params.fast);
    const res = isFastRead ? await invokeRpc() : await withLocalBusy(invokeRpc);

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
    } else if (notifMethod === 'ov/status-summary' && notifParams) {
      if (notifParams.connected === true || notifParams.connected === false) {
        lastProbeAt = Date.now();
      }
      applyStatusSummary(notifParams);
    }
    return;
  }

  if (msg.type === 'event' && msg.name === 'node-status') {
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
