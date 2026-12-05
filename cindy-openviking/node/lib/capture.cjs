'use strict';

const crypto = require('node:crypto');
const {
  getSession,
  sendSessionMessagesBatch,
  sendSessionMessage,
  commitSession,
} = require('./ov-http.cjs');
const { isBypassed } = require('./recall.cjs');
const {
  estimateTokens,
  isAckOrFillerQuery,
  sanitizeCapturedText,
  applyInputFilters,
  createMemoizedFilterCompiler,
} = require('./input-policy.cjs');
const { connectionScope } = require('./config.cjs');
const { isPreRecalledResult } = require('../../recall-policy.js');

const BATCH_LIMIT = 100;
const MAX_SEEN_KEYS = 4000;

const SLASH_COMMAND_RE = /^\/[a-z0-9_-]{1,64}\b/i;
const TOOL_CALL_TYPES = new Set(['tool_call', 'toolcall', 'tool_use', 'tooluse', 'function_call', 'functioncall']);
const TOOL_RESULT_TYPES = new Set(['tool_result', 'toolresult', 'tool_output', 'tooloutput', 'function_call_output', 'functioncalloutput']);
const DEFAULT_TOOL_OUTPUT_MAX_CHARS = 200000;

function normalizeBlockType(value) {
  return String(value || '').toLowerCase().replace(/[-\s]/g, '_');
}

function isClosedSessionState(state) {
  return state === 'archived' || state === 'deleted';
}

function parseMaybeJsonObj(value) {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (!trimmed) return '';
  try {
    return JSON.parse(trimmed);
  } catch {
    return value;
  }
}

function stringifyToolOutput(value, maxChars = DEFAULT_TOOL_OUTPUT_MAX_CHARS) {
  if (value == null) return '';
  let text = '';
  if (typeof value === 'string') {
    text = value;
  } else if (Array.isArray(value)) {
    const chunks = value
      .map((b) => (b && typeof b === 'object' && typeof b.text === 'string' ? b.text : ''))
      .filter(Boolean);
    if (chunks.length > 0) {
      text = chunks.join('\n');
    } else {
      try {
        text = JSON.stringify(value);
      } catch {
        text = String(value);
      }
    }
  } else {
    try {
      text = JSON.stringify(value);
    } catch {
      text = String(value);
    }
  }
  const clean = sanitizeCapturedText(text);
  return clean.length > maxChars ? clean.slice(0, Math.max(0, maxChars - 16)).trimEnd() + '\n[truncated]' : clean;
}

function normalizeToolInputValue(rawInput) {
  const parsed = parseMaybeJsonObj(rawInput);
  if (parsed === undefined || parsed === null || parsed === '') return undefined;
  return typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : { value: parsed };
}

function toolResultOutput(block) {
  const nonBool = (v) => (typeof v === 'boolean' ? undefined : v);
  return nonBool(block.output) ?? nonBool(block.state?.output) ?? nonBool(block.result) ??
    nonBool(block.error) ?? nonBool(block.state?.error) ?? nonBool(block.content) ?? nonBool(block.text);
}

function isPreRecalledToolResult(block, role) {
  const toolRole = role === 'tool_result' || role === 'tool';
  const type = normalizeBlockType(block?.type || block?.kind || '');
  if (!TOOL_RESULT_TYPES.has(type) && !toolRole) return false;
  const output = parseMaybeJsonObj(typeof block === 'string' ? block : block && toolResultOutput(block));
  const body = output?.content ?? output;
  return isPreRecalledResult(body) || isPreRecalledResult(body?.text) ||
    (Array.isArray(body) && body.some((part) => isPreRecalledResult(part?.text ?? part)));
}

function buildStructuredToolPart(block, kind) {
  const id = oneLine(block.call_id || block.callId || block.tool_call_id || block.toolCallId || block.tool_use_id || block.toolUseId || block.id || '');
  const name = oneLine(block.name || block.tool_name || block.toolName || block.tool || block.function?.name || '');
  const status = kind === 'call'
    ? 'running'
    : ((block.is_error || block.isError || block.error || block.state?.error) ? 'error' : (oneLine(block.status || block.state?.status || '') || 'completed'));
  const part = { type: 'tool' };
  if (id) part.tool_id = id;
  if (name) part.tool_name = name;
  part.tool_status = status;
  if (kind === 'call') {
    const rawInput = block.input ?? block.state?.input ?? block.arguments ?? block.args ?? block.params ?? block.function?.arguments ?? block.command;
    const normalizedInput = normalizeToolInputValue(rawInput);
    if (normalizedInput !== undefined) part.tool_input = normalizedInput;
  } else {
    if (block.state?.input !== undefined) {
      const normalizedInput = normalizeToolInputValue(block.state.input);
      if (normalizedInput !== undefined) part.tool_input = normalizedInput;
    }
    part.tool_output = stringifyToolOutput(toolResultOutput(block));
  }
  return part;
}

function substituteValueDeep(value, compiledRules, role, depth = 0) {
  if (depth > 6 || value == null) return value;
  if (typeof value === 'string') {
    return applyInputFilters(value, compiledRules, { role, substituteOnly: true, preserveWhitespace: true }).text;
  }
  if (Array.isArray(value)) {
    return value.map((entry) => substituteValueDeep(entry, compiledRules, role, depth + 1));
  }
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = substituteValueDeep(v, compiledRules, role, depth + 1);
    }
    return out;
  }
  return value;
}

function applyFiltersToStructuredParts(parts, compiledRules, role) {
  if (!Array.isArray(parts) || !Array.isArray(compiledRules) || compiledRules.length === 0) return parts;
  const out = [];
  for (const part of parts) {
    if (!part || typeof part !== 'object') continue;
    const next = { ...part };
    if (typeof next.text === 'string') {
      next.text = applyInputFilters(next.text, compiledRules, { role, substituteOnly: true }).text;
      if (next.type === 'text' && !next.text) continue;
    }
    if (typeof next.tool_output === 'string') {
      next.tool_output = applyInputFilters(next.tool_output, compiledRules, { role, substituteOnly: true, preserveWhitespace: true }).text;
    }
    if (next.tool_input !== undefined) {
      next.tool_input = substituteValueDeep(next.tool_input, compiledRules, role);
    }
    out.push(next);
  }
  return out;
}

function extractStructuredParts(content, rawRole = '') {
  const list = Array.isArray(content) ? content : (content && typeof content === 'object' ? [content] : null);
  if (!list) return null;
  const roleNorm = normalizeBlockType(rawRole);
  const parts = [];
  let hasTool = false;
  for (const block of list) {
    if (!block) continue;
    if (typeof block === 'string') {
      const clean = sanitizeCapturedText(block);
      if (clean) parts.push({ type: 'text', text: clean });
      continue;
    }
    if (typeof block !== 'object') continue;
    const bType = normalizeBlockType(block.type || block.kind || '');
    if (TOOL_CALL_TYPES.has(bType) || (!bType && roleNorm === 'tool_use')) {
      hasTool = true;
      parts.push(buildStructuredToolPart(block, 'call'));
    } else if (TOOL_RESULT_TYPES.has(bType) || (!bType && (roleNorm === 'tool_result' || roleNorm === 'tool'))) {
      hasTool = true;
      parts.push(buildStructuredToolPart(block, 'result'));
    } else if (typeof block.text === 'string' || typeof block.content === 'string') {
      const clean = sanitizeCapturedText(typeof block.text === 'string' ? block.text : block.content);
      if (clean) parts.push({ type: 'text', text: clean });
    }
  }
  return hasTool && parts.length > 0 ? parts : null;
}

function sha256(text) {
  return crypto.createHash('sha256').update(String(text || '')).digest('hex');
}

function oneLine(text) {
  return String(text || '').replace(/\s+/g, ' ').trim();
}

function hasEnoughSignal(text) {
  const cjk = text.match(/[\u3400-\u9fff]/g)?.length || 0;
  const alnum = text.match(/[a-z0-9]/gi)?.length || 0;
  return cjk >= 4 || alnum >= 6 || text.length >= 12;
}

function isPunctuationOnly(text) {
  return !/[\p{L}\p{N}\u3400-\u9fff]/u.test(text);
}

function extractTextFromCindyContent(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const chunks = [];
    for (const part of content) {
      if (!part) continue;
      if (typeof part === 'string') {
        chunks.push(part);
      } else if (typeof part === 'object') {
        if (typeof part.text === 'string') chunks.push(part.text);
        else if (typeof part.content === 'string') chunks.push(part.content);
        else if (typeof part.output === 'string') chunks.push(part.output);
        else if (part.name && part.attachment_index !== undefined) {
          chunks.push(`[attachment: ${part.name}]`);
        } else if (part.type === 'tool_use' || part.tool_name || part.name) {
          const name = part.tool_name || part.name || 'tool';
          chunks.push(`[tool-call ${name}]`);
        }
      }
    }
    return chunks.join('\n');
  }
  if (content && typeof content === 'object') {
    if (typeof content.text === 'string') return content.text;
    if (typeof content.content === 'string') return content.content;
    try {
      return JSON.stringify(content);
    } catch {
      return String(content);
    }
  }
  return '';
}

function normalizeRole(role) {
  const r = String(role || '').toLowerCase();
  if (r === 'user' || r === 'tool_result' || r === 'tool') return 'user';
  if (r === 'assistant' || r === 'tool_use') return 'assistant';
  return '';
}

function shouldCaptureSanitizedText(sanitized, role, maxLength = 24000) {
  if (!sanitized) return { ok: false, text: '' };
  const text = sanitized.length > maxLength ? sanitized.slice(0, maxLength - 16) + '\n[truncated]' : sanitized;
  const compact = oneLine(text);
  const isToolSummary = /^\[tool-(?:call|result)\b/i.test(compact);

  if (!isToolSummary && role === 'user' && SLASH_COMMAND_RE.test(compact)) return { ok: false, text: '' };
  if (!isToolSummary && isAckOrFillerQuery(compact)) return { ok: false, text: '' };
  if (!isToolSummary && isPunctuationOnly(compact)) return { ok: false, text: '' };
  if (!isToolSummary && !hasEnoughSignal(compact)) return { ok: false, text: '' };
  if (/^\[cindy-openviking\]/i.test(compact)) return { ok: false, text: '' };

  return { ok: true, text };
}

function isRetryableFailure(res) {
  const status = Number(res?.status || 0);
  if (!status) return true;
  if (status === 408 || status === 429 || status >= 500) return true;
  return false;
}

function isAuthFailure(res) {
  const status = Number(res?.status || 0);
  return status === 401 || status === 403;
}

function isPermanentItemFailure(res) {
  const status = Number(res?.status || 0);
  return status >= 400 && status < 500 && !isRetryableFailure(res) && !isAuthFailure(res);
}

function formatHttpError(res) {
  const status = Number(res?.status || 0);
  const msg = String(res?.error?.message || '').trim();
  if (msg && status) return `HTTP ${status}: ${msg}`.slice(0, 300);
  if (msg) return msg.slice(0, 300);
  return `HTTP ${status}`;
}

class CaptureManager {
  constructor({ onPersist, isCurrent = () => true } = {}) {
    this.onPersist = typeof onPersist === 'function' ? onPersist : () => {};
    this.isCurrent = isCurrent;
    this.sessions = new Map();
    this.pending = []; // array of queued messages across sessions
    this.seenKeys = new Set();
    this.sessionLocks = new Map();
    this.flushInFlight = false;
    this.getCompiledCaptureFiltersFromList = createMemoizedFilterCompiler();
  }

  getCompiledCaptureFilters(cfg) {
    return this.getCompiledCaptureFiltersFromList(cfg?.captureFilters);
  }

  hydrate({ sessions = [], pending = [] } = {}) {
    for (const s of sessions) {
      if (s && s.sessionId) {
        const key = this.sessionKey(s.sessionId, s.scope);
        if (!this.sessions.has(key)) this.sessions.set(key, { ...s, title: String(s.title || '').trim() });
      }
    }
    const queuedKeys = new Set(this.pending.map((item) => item.msgKey));
    const restored = [];
    for (const m of pending) {
      if (m && m.msgKey && m.sessionId && !queuedKeys.has(m.msgKey) && !this.seenKeys.has(m.msgKey)) {
        restored.push({
          ...m,
          parts: Array.isArray(m.parts) && m.parts.length > 0 ? m.parts : null,
          lastStatus: Number(m.lastStatus) || 0,
          lastError: String(m.lastError || ''),
          heldAt: Number(m.heldAt) || 0,
          holdReason: String(m.holdReason || ''),
        });
        this.trackSeen(m.msgKey);
      }
    }
    const merged = this.pending.length === 0 ? restored : [...restored, ...this.pending];
    merged.sort((a, b) => (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0));
    this.pending = merged;
  }

  trackSeen(key) {
    if (!key) return;
    if (this.seenKeys.size >= MAX_SEEN_KEYS) {
      const first = this.seenKeys.values().next().value;
      if (first) this.seenKeys.delete(first);
    }
    this.seenKeys.add(key);
  }

  ovSessionId(sessionId) {
    const s = String(sessionId || '').trim();
    return s.startsWith('cd-') ? s : `cd-${s}`;
  }

  sessionKey(sessionId, scope = '') {
    return JSON.stringify([scope, sessionId]);
  }

  getSessionState(cfg, sessionId) {
    return this.sessions.get(this.sessionKey(sessionId, connectionScope(cfg)));
  }

  hasUploadedSessionMessages(cfg, sessionId) {
    const st = this.getSessionState(cfg, sessionId);
    return Boolean(st && (st.estPendingTokens > 0 || st.serverPendingTokens > 0 || st.commitCount > 0));
  }

  ensureSessionState(sessionId, meta = {}, scope = '') {
    if (!sessionId) return null;
    const key = this.sessionKey(sessionId, scope);
    let st = this.sessions.get(key);
    const cleanTitle = typeof meta.title === 'string' ? meta.title.trim() : '';
    if (!st) {
      const initActivity = Number(meta.lastActivityAt) > 0 ? Number(meta.lastActivityAt) : Date.now();
      const initState = isClosedSessionState(meta.state) ? meta.state : 'active';
      st = {
        sessionId,
        scope,
        ovSessionId: this.ovSessionId(sessionId),
        title: cleanTitle,
        engine: meta.engine || '',
        workdir: meta.workdir || '',
        peerId: meta.peerId || '',
        historyCursor: '',
        lastMessageId: '',
        estPendingTokens: 0,
        serverPendingTokens: 0,
        commitCount: 0,
        lastActivityAt: initActivity,
        lastCommitAt: 0,
        state: initState,
        lastError: '',
      };
      this.sessions.set(key, st);
    } else {
      if (cleanTitle) st.title = cleanTitle;
      if (meta.engine) st.engine = meta.engine;
      if (meta.workdir) st.workdir = meta.workdir;
      if (typeof meta.peerId === 'string') st.peerId = meta.peerId;
    }
    return st;
  }

  setSessionMetadata(cfg, entries = []) {
    const scope = connectionScope(cfg);
    if (!scope || !Array.isArray(entries) || entries.length === 0) return 0;
    const dirty = [];
    for (const entry of entries) {
      const sid = String(entry?.sessionId || '').trim();
      if (!sid) continue;
      const st = this.getSessionState(cfg, sid);
      if (!st) continue;
      let changed = false;
      const cleanTitle = typeof entry.title === 'string' ? entry.title.trim() : '';
      if (cleanTitle && st.title !== cleanTitle) {
        st.title = cleanTitle;
        changed = true;
      }
      const cleanWorkdir = typeof entry.workdir === 'string' ? entry.workdir.trim() : '';
      if (cleanWorkdir && !st.workdir) {
        st.workdir = cleanWorkdir;
        changed = true;
      }
      const cleanEngine = typeof entry.engine === 'string' ? entry.engine.trim() : '';
      if (cleanEngine && !st.engine) {
        st.engine = cleanEngine;
        changed = true;
      }
      const cleanState = typeof entry.state === 'string' ? entry.state.trim().toLowerCase() : '';
      const closedState = isClosedSessionState(cleanState) ? cleanState : '';
      if (closedState && st.state !== closedState) {
        st.state = closedState;
        changed = true;
      }
      const hostActivityAt = Number(entry.lastActivityAt) || 0;
      if (hostActivityAt > 0 && ((closedState && st.lastActivityAt !== hostActivityAt) || !st.lastActivityAt)) {
        st.lastActivityAt = hostActivityAt;
        changed = true;
      }
      if (changed) dirty.push(st);
    }
    if (dirty.length > 0) {
      this.onPersist({ upsertSessions: dirty });
    }
    return dirty.length;
  }

  getSessionStats(sessionId = '', cfg) {
    const sid = sessionId || '';
    const scope = connectionScope(cfg);
    const st = sid && scope ? this.getSessionState(cfg, sid) : null;
    const eligible = (item) => scope && item.scope === scope;
    const held = (item) => eligible(item) && item.heldAt > 0;
    const active = (item) => eligible(item) && !(item.heldAt > 0);
    const unknown = (item) => !item.scope;
    const sessionItems = sid ? this.pending.filter((m) => m.sessionId === sid) : this.pending;
    return {
      connectionReady: Boolean(scope),
      totalSessions: Array.from(this.sessions.values()).filter(eligible).length,
      totalPendingMessages: this.pending.length,
      totalActivePendingMessages: this.pending.filter(active).length,
      totalHeldMessages: this.pending.filter(held).length,
      totalPausedMessages: this.pending.filter((item) => !eligible(item)).length,
      totalUnknownPausedMessages: this.pending.filter(unknown).length,
      sessionPendingMessages: sessionItems.length,
      sessionActivePendingMessages: sessionItems.filter(active).length,
      sessionHeldMessages: sessionItems.filter(held).length,
      sessionPausedMessages: sessionItems.filter((item) => !eligible(item)).length,
      sessionUnknownPausedMessages: sessionItems.filter(unknown).length,
      currentSession: st || null,
    };
  }

  listSessionsSummary(limit = 20, cfg) {
    const scope = connectionScope(cfg);
    const arr = Array.from(this.sessions.values()).filter((s) => scope && s.scope === scope)
      .sort((a, b) => (b.lastActivityAt || 0) - (a.lastActivityAt || 0));
    return arr.slice(0, limit).map((s) => {
      const items = this.pending.filter((m) => m.sessionId === s.sessionId && m.scope === scope);
      const heldCount = items.filter((m) => m.heldAt > 0).length;
      return {
        ...s,
        queuedCount: items.length - heldCount,
        heldCount,
      };
    });
  }

  async withSessionLock(sessionId, fn) {
    const prev = this.sessionLocks.get(sessionId) || Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.catch(() => {});
    this.sessionLocks.set(sessionId, tail);
    try {
      return await run;
    } finally {
      if (this.sessionLocks.get(sessionId) === tail) {
        this.sessionLocks.delete(sessionId);
      }
    }
  }

  enqueueRawMessage(cfg, sessionState, rawMsg) {
    if (!this.isCurrent(cfg)) return false;
    const scope = sessionState.scope;
    const sessionId = sessionState.sessionId;
    const role = normalizeRole(rawMsg.role);
    if (!role) return false;

    const rawRole = normalizeBlockType(rawMsg.role);
    let content = rawMsg.content;
    if (Array.isArray(content)) {
      content = content.filter((block) => !isPreRecalledToolResult(block, rawRole));
    } else if (isPreRecalledToolResult(content, rawRole)) {
      return false;
    }
    let structuredParts = extractStructuredParts(content, rawMsg.role);
    const rawText = extractTextFromCindyContent(content);
    let sanitized = sanitizeCapturedText(rawText);
    if (!sanitized && structuredParts) {
      sanitized = structuredParts
        .map((p) => (p.type === 'tool' ? `[tool-${p.tool_status === 'running' ? 'call' : 'result'}${p.tool_name ? ' ' + p.tool_name : ''}]` : p.text))
        .filter(Boolean)
        .join('\n');
    }
    const compiledFilters = this.getCompiledCaptureFilters(cfg);
    if (compiledFilters.length > 0) {
      const decisionCorpus = structuredParts
        ? [
            sanitized,
            ...structuredParts.map((p) => [p.text, p.tool_output, p.tool_input ? stringifyToolOutput(p.tool_input, 4000) : ''].filter(Boolean).join('\n')),
          ].filter(Boolean).join('\n')
        : sanitized;
      const decision = applyInputFilters(decisionCorpus, compiledFilters, { role });
      if (decision.dropped) return false;
      sanitized = applyInputFilters(sanitized, compiledFilters, { role, substituteOnly: true }).text;
      if (structuredParts) {
        structuredParts = applyFiltersToStructuredParts(structuredParts, compiledFilters, role);
      }
    }
    const checked = structuredParts
      ? { ok: true, text: sanitized.slice(0, 24000) }
      : shouldCaptureSanitizedText(sanitized, role);
    if (!checked.ok) return false;

    const contentHash = sha256(`${role}\n${checked.text}${structuredParts ? '\n' + JSON.stringify(structuredParts) : ''}`);
    const messageId = String(rawMsg.messageId || rawMsg.id || '');
    const msgKey = sha256(JSON.stringify([scope, sessionId, messageId, contentHash]));

    if (this.seenKeys.has(msgKey)) return false;

    const item = {
      msgKey,
      scope,
      sessionId,
      messageId,
      role,
      contentClean: checked.text,
      parts: structuredParts,
      contentHash,
      peerId: sessionState.peerId || '',
      createdAt: Number(rawMsg.createdAt) || Date.now(),
      attempts: 0,
      nextRetryAt: 0,
      lastStatus: 0,
      lastError: '',
      heldAt: 0,
      holdReason: '',
    };

    this.trackSeen(msgKey);
    this.pending.push(item);

    if (rawMsg.historyCursor) sessionState.historyCursor = String(rawMsg.historyCursor);
    if (messageId) sessionState.lastMessageId = messageId;
    sessionState.lastActivityAt = Math.max(sessionState.lastActivityAt || 0, item.createdAt);
    sessionState.state = 'active';

    this.onPersist({
      upsertSessions: [sessionState],
      upsertPending: [item],
    });
    return true;
  }

  async backfillGap(cfg, sessionState) {
    if (typeof globalThis.cindy?.host?.call !== 'function') return 0;
    // History cursors span the whole Cindy session, including turns captured by another connection.
    const differentScope = (item) => item.sessionId === sessionState.sessionId && item.scope !== sessionState.scope;
    if (!sessionState.scope || this.pending.some(differentScope) ||
        Array.from(this.sessions.values()).some(differentScope)) return 0;
    try {
      const args = {
        session_ids: [sessionState.sessionId],
        roles: ['user', 'assistant', 'tool_use', 'tool_result', 'error'],
        order: 'asc',
        limit: 100,
      };
      if (sessionState.historyCursor) args.cursor = sessionState.historyCursor;
      const res = await globalThis.cindy.host.call('cindy_helper', 'get_chat_history', args);
      if (!res || res.isError) return 0;
      const textBlock = Array.isArray(res.content) ? res.content.find((b) => b && b.type === 'text') : null;
      if (!textBlock || !textBlock.text) return 0;
      let parsed;
      try {
        parsed = JSON.parse(textBlock.text);
      } catch {
        return 0;
      }
      const rows = Array.isArray(parsed) ? parsed : (parsed.messages || parsed.rows || parsed.items || []);
      let added = 0;
      for (const row of rows) {
        if (this.enqueueRawMessage(cfg, sessionState, {
          messageId: row.messageId || row.id,
          role: row.role,
          content: row.content,
          createdAt: row.createdAt,
          historyCursor: row.historyCursor || row.cursor,
        })) {
          added++;
        }
      }
      return added;
    } catch {
      return 0;
    }
  }

  async handleHostEvent(cfg, event, peerResolver, options = {}) {
    if (!cfg || !cfg.enabled || !cfg.captureEnabled) return;
    const scope = connectionScope(cfg);
    const { name, dropped, data = {} } = event || {};
    const sessionId = String(data.sessionId || '').trim();
    if (!sessionId) return;

    const peer = typeof peerResolver === 'function' ? peerResolver(data.workdir || '') : { peerId: '' };
    const st = this.ensureSessionState(sessionId, {
      title: data.title || '',
      engine: data.engine || data.agent || '',
      workdir: data.workdir || '',
      peerId: peer.peerId || '',
    }, scope);
    if (!st) return;

    if (options.captureBypassed === true) {
      if (name === 'did-message-created' || name === 'did-session-created' || name === 'did-session-switched') {
        st.lastActivityAt = Date.now();
        this.onPersist({ upsertSessions: [st] });
      }
      return;
    }

    if (isBypassed(cfg, { sessionId, engine: st.engine, workdir: st.workdir })) {
      return;
    }

    if (Number(dropped) > 0) {
      await this.backfillGap(cfg, st);
    }

    if (name === 'did-message-created') {
      this.enqueueRawMessage(cfg, st, data);
      return;
    }

    if (name === 'did-turn-end') {
      if (!(Number(dropped) > 0) && st.historyCursor) await this.backfillGap(cfg, st);
      await this.flushAndMaybeCommit(cfg, sessionId);
      return;
    }

    if (name === 'did-native-recovery') {
      const ne = String(data.nativeEvent || data.event || '');
      if (ne === 'PreCompact' || ne === 'contextCompaction' || ne === 'compaction_start') {
        await this.backfillGap(cfg, st);
        await this.flushAndForceCommit(cfg, sessionId, { reason: `native-recovery:${ne}` });
      }
      return;
    }

    if (name === 'did-session-archived') {
      await this.backfillGap(cfg, st);
      await this.flushAndForceCommit(cfg, sessionId, { reason: 'did-session-archived', markArchived: true });
      return;
    }

    if (name === 'did-task-state-changed') {
      const status = String(data.state?.status || '').toLowerCase();
      st.lastActivityAt = Date.now();
      if (status === 'archived' || status === 'deleted') {
        await this.backfillGap(cfg, st);
        await this.flushAndForceCommit(cfg, sessionId, { reason: `task-${status}`, markArchived: true, closedState: status });
      } else if (['completed', 'error', 'cancelled', 'interrupted'].includes(status) &&
        this.pending.some((item) => item.sessionId === sessionId && item.scope === scope && !(item.heldAt > 0))) {
        await this.flushAndMaybeCommit(cfg, sessionId);
      } else {
        this.onPersist({ upsertSessions: [st] });
      }
    }
  }

  buildWirePayload(item) {
    const body = {
      role: item.role,
      parts: Array.isArray(item.parts) && item.parts.length > 0
        ? item.parts
        : [{ type: 'text', text: item.contentClean }],
    };
    if (item.peerId) body.peer_id = item.peerId;
    return body;
  }

  async flushSessionLocked(cfg, sessionId, { retryNow = false, targetMsgKey = '', targetMsgKeys = null } = {}) {
    const scope = connectionScope(cfg);
    if (!scope || !this.isCurrent(cfg)) return { deliveryError: '连接配置已变更或无法确认，已暂停上传。' };
    const st = this.getSessionState(cfg, sessionId);
    if (!st) return { sent: 0, tokensAdded: 0, heldAdded: 0 };

    const now = Date.now();
    const ready = [];
    for (const item of this.pending) {
      if (item.sessionId !== sessionId || item.scope !== scope) continue;
      if (targetMsgKey) {
        if (item.msgKey === targetMsgKey) ready.push(item);
        continue;
      }
      if (targetMsgKeys) {
        if (targetMsgKeys.has(item.msgKey) && !(item.heldAt > 0)) ready.push(item);
        continue;
      }
      if (item.heldAt > 0) continue;
      if (!retryNow && item.nextRetryAt > now) break;
      ready.push(item);
    }
    if (ready.length === 0) return { sent: 0, tokensAdded: 0, heldAdded: 0 };

    let totalSent = 0;
    let totalTokens = 0;
    let deliveryError = '';
    let heldAdded = 0;
    const deliveredKeys = [];

    for (let i = 0; i < ready.length; i += BATCH_LIMIT) {
      if (!this.isCurrent(cfg)) {
        deliveryError = '连接配置已变更，已暂停上传。';
        break;
      }
      const slice = ready.slice(i, i + BATCH_LIMIT);
      const wireMsgs = slice.map((m) => this.buildWirePayload(m));
      let res = await sendSessionMessagesBatch(cfg, st.ovSessionId, wireMsgs, st.peerId, 15000);

      if (!res.ok && (res.status === 404 || res.status === 405 || (slice.length > 1 && isPermanentItemFailure(res)))) {
        // Fallback serial delivery when server lacks batch route or a batch contains a rejected 4xx item
        let serialOk = true;
        for (let j = 0; j < slice.length; j++) {
          if (!this.isCurrent(cfg)) {
            deliveryError = '连接配置已变更，已暂停上传。';
            serialOk = false;
            break;
          }
          const singleRes = await sendSessionMessage(cfg, st.ovSessionId, wireMsgs[j], st.peerId, 10000);
          if (singleRes.ok) {
            totalSent++;
            totalTokens += estimateTokens(slice[j].contentClean);
            deliveredKeys.push(slice[j].msgKey);
          } else if (isPermanentItemFailure(singleRes)) {
            this.holdItem(slice[j], singleRes);
            heldAdded++;
          } else {
            this.scheduleRetry(slice.slice(j), singleRes);
            deliveryError = formatHttpError(singleRes);
            serialOk = false;
            break;
          }
        }
        if (!serialOk) break;
        continue;
      }

      if (res.ok) {
        totalSent += slice.length;
        for (const m of slice) {
          totalTokens += estimateTokens(m.contentClean);
          deliveredKeys.push(m.msgKey);
        }
      } else if (isPermanentItemFailure(res)) {
        for (const m of slice) {
          this.holdItem(m, res);
          heldAdded++;
        }
      } else {
        this.scheduleRetry(slice, res);
        deliveryError = formatHttpError(res);
        break;
      }
    }

    if (deliveredKeys.length > 0) {
      const dropSet = new Set(deliveredKeys);
      this.pending = this.pending.filter((m) => !dropSet.has(m.msgKey));
      st.estPendingTokens = (st.estPendingTokens || 0) + totalTokens;
      st.lastError = deliveryError;
      this.onPersist({
        deletePendingKeys: deliveredKeys,
        upsertPending: ready.filter((item) => this.pending.includes(item)),
        upsertSessions: [st],
      });
    } else {
      st.lastError = deliveryError || (heldAdded > 0 ? ready[0]?.holdReason || st.lastError : st.lastError);
      this.onPersist({
        upsertPending: ready.filter((item) => this.pending.includes(item)),
        upsertSessions: [st],
      });
    }

    return { sent: totalSent, tokensAdded: totalTokens, deliveryError, heldAdded };
  }

  holdItem(item, res) {
    const status = Number(res?.status || 0);
    const errText = formatHttpError(res);
    item.attempts = (item.attempts || 0) + 1;
    item.nextRetryAt = 0;
    item.lastStatus = status;
    item.lastError = errText;
    item.heldAt = Date.now();
    item.holdReason = errText;
  }

  scheduleRetry(items, res) {
    const retryable = isRetryableFailure(res);
    const status = Number(res?.status || 0);
    const errText = formatHttpError(res);
    const now = Date.now();
    for (const item of items) {
      item.attempts = (item.attempts || 0) + 1;
      item.lastStatus = status;
      item.lastError = errText;
      item.heldAt = 0;
      item.holdReason = '';
      const delayMs = retryable ? 5000 * 2 ** Math.min(item.attempts - 1, 6) : 300000;
      item.nextRetryAt = now + Math.min(300000, delayMs);
    }
  }

  async retryPendingItem(cfg, msgKey) {
    const key = String(msgKey || '').trim();
    const target = this.pending.find((m) => m.msgKey === key);
    if (!target) return { ok: false, error: '队列中未找到该消息。' };
    return await this.withSessionLock(target.sessionId, async () => {
      const item = this.pending.find((m) => m.msgKey === key);
      if (!item) return { ok: false, error: '队列中未找到该消息。' };
      const scope = connectionScope(cfg);
      if (!scope || item.scope !== scope || !this.isCurrent(cfg)) {
        return { ok: false, error: '消息已暂停。请切回原连接，或为归属未知的消息确认连接。' };
      }
      item.heldAt = 0;
      item.holdReason = '';
      item.nextRetryAt = 0;
      const res = await this.flushSessionLocked(cfg, item.sessionId, { retryNow: true, targetMsgKey: key });
      const stillPending = this.pending.find((m) => m.msgKey === key);
      if (!stillPending) {
        return { ok: true, delivered: true, sessionId: item.sessionId };
      }
      return {
        ok: false,
        held: stillPending.heldAt > 0,
        error: stillPending.holdReason || stillPending.lastError || res.deliveryError || '重试发送失败',
        item: stillPending,
      };
    });
  }

  async assignPendingItem(cfg, msgKey) {
    const target = this.pending.find((item) => item.msgKey === msgKey);
    if (!target) return { ok: false, error: '队列中未找到该消息。' };
    return this.withSessionLock(target.sessionId, async () => {
      const scope = connectionScope(cfg);
      if (!scope || !this.isCurrent(cfg) || target.scope || !this.pending.includes(target)) {
        return { ok: false, error: '当前连接不可用，或消息已经绑定连接。' };
      }
      target.scope = scope;
      const meta = {
        ...(target.peerId ? { peerId: target.peerId } : {}),
        ...(Number(target.createdAt) > 0 ? { lastActivityAt: Number(target.createdAt) } : {}),
      };
      const state = this.ensureSessionState(target.sessionId, meta, scope);
      this.onPersist({ upsertSessions: [state], upsertPending: [target] });
      return { ok: true, sessionId: target.sessionId };
    });
  }

  async commitIfClosedSessionLocked(cfg, sessionId) {
    const scope = connectionScope(cfg);
    if (!scope || !this.isCurrent(cfg)) return null;
    const st = this.getSessionState(cfg, sessionId);
    const hasActivePending = this.pending.some((m) => m.sessionId === sessionId && m.scope === scope && !(m.heldAt > 0));
    if (!st || !isClosedSessionState(st.state) || !(st.estPendingTokens > 0) || hasActivePending) {
      return null;
    }
    return await this.commitLocked(cfg, sessionId, {
      keepRecentCount: 0,
      reason: `batch-assign-${st.state}`,
      markArchived: true,
      closedState: st.state,
    });
  }

  async assignUnknownPending(cfg, sessionId = '') {
    const scope = connectionScope(cfg);
    if (!scope || !this.isCurrent(cfg)) {
      return {
        ok: false,
        errorCode: 'CONNECTION_NOT_READY',
        error: '当前连接尚未就绪，请先在插件设置中配置有效连接凭证，或点击“刷新”重新同步连接状态。',
      };
    }
    const sid = String(sessionId || '').trim();
    const candidateSids = [];
    const seenSids = new Set();
    for (const item of this.pending) {
      if (item.scope || (sid && item.sessionId !== sid)) continue;
      if (!seenSids.has(item.sessionId)) {
        seenSids.add(item.sessionId);
        candidateSids.push(item.sessionId);
      }
    }
    let assigned = 0;
    const assignedBySession = new Map();
    for (const targetSid of candidateSids) {
      await this.withSessionLock(targetSid, async () => {
        if (connectionScope(cfg) !== scope || !this.isCurrent(cfg)) return;
        const matched = this.pending.filter((item) => !item.scope && item.sessionId === targetSid);
        if (matched.length === 0) return;
        const keys = new Set();
        let peerId = '';
        let latestCreatedAt = 0;
        for (const item of matched) {
          item.scope = scope;
          item.nextRetryAt = 0;
          if (!peerId && item.peerId) peerId = item.peerId;
          const ts = Number(item.createdAt) || 0;
          if (ts > latestCreatedAt) latestCreatedAt = ts;
          keys.add(item.msgKey);
        }
        const meta = {
          ...(peerId ? { peerId } : {}),
          ...(latestCreatedAt > 0 ? { lastActivityAt: latestCreatedAt } : {}),
        };
        const st = this.ensureSessionState(targetSid, meta, scope);
        this.onPersist({ upsertSessions: [st], upsertPending: matched });
        assigned += matched.length;
        assignedBySession.set(targetSid, keys);
      });
    }
    if (assigned === 0 && (connectionScope(cfg) !== scope || !this.isCurrent(cfg))) {
      return {
        ok: false,
        errorCode: 'CONNECTION_NOT_READY',
        error: '连接配置已变更，请刷新连接状态后重试。',
      };
    }
    return { ok: true, assigned, assignedBySession };
  }

  async discardPendingItem(msgKey) {
    const key = String(msgKey || '').trim();
    const target = this.pending.find((m) => m.msgKey === key);
    if (!target) return { ok: false, error: '队列中未找到该消息。' };
    return await this.withSessionLock(target.sessionId, async () => {
      const idx = this.pending.findIndex((m) => m.msgKey === key);
      if (idx === -1) return { ok: false, error: '队列中未找到该消息。' };
      const [removed] = this.pending.splice(idx, 1);
      const st = this.sessions.get(this.sessionKey(removed.sessionId, removed.scope));
      if (st && !this.pending.some((m) => m.sessionId === removed.sessionId && m.scope === removed.scope)) {
        st.lastError = '';
      }
      this.onPersist({
        deletePendingKeys: [key],
        ...(st ? { upsertSessions: [st] } : {}),
      });
      return { ok: true, deleted: true, sessionId: removed.sessionId };
    });
  }

  async discardUnknownPending(sessionId = '') {
    const sid = String(sessionId || '').trim();
    const candidateSids = [];
    const seenSids = new Set();
    for (const item of this.pending) {
      if (item.scope || (sid && item.sessionId !== sid)) continue;
      if (!seenSids.has(item.sessionId)) {
        seenSids.add(item.sessionId);
        candidateSids.push(item.sessionId);
      }
    }
    const deletedKeys = [];
    for (const targetSid of candidateSids) {
      await this.withSessionLock(targetSid, async () => {
        const removedKeys = [];
        this.pending = this.pending.filter((item) => {
          if (!item.scope && item.sessionId === targetSid) {
            removedKeys.push(item.msgKey);
            return false;
          }
          return true;
        });
        if (removedKeys.length > 0) {
          deletedKeys.push(...removedKeys);
          this.onPersist({ deletePendingKeys: removedKeys });
        }
      });
    }
    return { ok: true, deleted: deletedKeys.length };
  }

  async commitLocked(cfg, sessionId, { keepRecentCount = 0, reason = 'manual', markArchived = false, closedState = 'archived' } = {}) {
    const scope = connectionScope(cfg);
    if (!scope || !this.isCurrent(cfg)) return { ok: false, error: '连接配置已变更或无法确认，已暂停提交。' };
    const st = this.ensureSessionState(sessionId, {}, scope);
    if (!st) return { ok: false, error: 'Missing sessionId' };
    const targetClosedState = closedState === 'deleted' ? 'deleted' : 'archived';

    if (markArchived) {
      st.state = targetClosedState;
      this.onPersist({ upsertSessions: [st] });
    }
    const retryNow = reason === 'manual' || reason === 'manual-tool' || reason === 'manual-ui';
    const { deliveryError } = await this.flushSessionLocked(cfg, sessionId, { retryNow });
    const sessionItems = this.pending.filter((item) => item.sessionId === sessionId && item.scope === scope);
    const activePending = sessionItems.filter((item) => !(item.heldAt > 0)).length;
    const held = sessionItems.length - activePending;
    if (activePending) {
      const failure = deliveryError || st.lastError;
      const detail = failure ? `（${failure}）` : '';
      return { ok: false, error: `还有 ${activePending} 条消息待上传${detail}，提交已暂缓。`, pending: activePending, held, session: st };
    }
    if (deliveryError) return { ok: false, error: `消息上传失败，提交已暂缓：${deliveryError}`, held, session: st };
    if (!(st.estPendingTokens > 0 || st.serverPendingTokens > 0)) {
      return {
        ok: true,
        skipped: true,
        held,
        result: { skipped: true, reason: held > 0 ? 'only-held-messages' : 'no-pending-messages' },
        session: st,
      };
    }

    if (!this.isCurrent(cfg)) return { ok: false, error: '连接配置已变更，已暂停提交。' };
    const res = await commitSession(cfg, st.ovSessionId, keepRecentCount, st.peerId, 30000);
    if (res.ok) {
      const skipped = res.result?.status === 'skipped' || res.result?.archived === false;
      if (keepRecentCount === 0) {
        st.estPendingTokens = 0;
        st.serverPendingTokens = 0;
      } else {
        const meta = this.isCurrent(cfg) ? await getSession(cfg, st.ovSessionId, false, 4000) : null;
        if (meta?.ok && typeof meta.result?.pending_tokens === 'number') {
          st.estPendingTokens = meta.result.pending_tokens;
          st.serverPendingTokens = meta.result.pending_tokens;
        }
      }
      if (!skipped) {
        st.commitCount = (st.commitCount || 0) + 1;
        st.lastCommitAt = Date.now();
      }
      st.lastError = '';
      if (markArchived) st.state = st.state === 'deleted' ? 'deleted' : targetClosedState;
      else if (reason === 'idle-ttl' && !isClosedSessionState(st.state)) st.state = 'idle_committed';
      this.onPersist({ upsertSessions: [st] });
      return { ok: true, skipped, held, result: res.result, session: st };
    }

    st.lastError = res.error?.message || `Commit HTTP ${res.status || 0}`;
    if (markArchived) st.state = st.state === 'deleted' ? 'deleted' : targetClosedState;
    this.onPersist({ upsertSessions: [st] });
    return { ok: false, status: res.status, error: st.lastError, held, session: st };
  }

  async flushAndMaybeCommit(cfg, sessionId) {
    return await this.withSessionLock(sessionId, async () => {
      const { deliveryError } = await this.flushSessionLocked(cfg, sessionId);
      const scope = connectionScope(cfg);
      const st = this.getSessionState(cfg, sessionId);
      if (!st) return { flushed: true, committed: false };
      if (deliveryError || !this.isCurrent(cfg) || !(st.estPendingTokens || 0) ||
          this.pending.some((item) => item.sessionId === sessionId && item.scope === scope && !(item.heldAt > 0))) {
        return { flushed: true, committed: false };
      }

      const threshold = Number(cfg.commitTokenThreshold) || 20000;
      const meta = await getSession(cfg, st.ovSessionId, false, 4000);
      if (!meta.ok || typeof meta.result?.pending_tokens !== 'number') return { flushed: true, committed: false };
      st.serverPendingTokens = meta.result.pending_tokens;
      st.estPendingTokens = st.serverPendingTokens;
      this.onPersist({ upsertSessions: [st] });
      if ((st.estPendingTokens || 0) < threshold) return { flushed: true, committed: false };

      const commitRes = await this.commitLocked(cfg, sessionId, { keepRecentCount: 0, reason: 'token-threshold' });
      return { flushed: true, committed: commitRes.ok && !commitRes.skipped, commitRes };
    });
  }

  async flushAndForceCommit(cfg, sessionId, opts = {}) {
    return await this.withSessionLock(sessionId, async () => {
      return await this.commitLocked(cfg, sessionId, opts);
    });
  }

  async sweepIdleAndRetry(cfg, { startup = false } = {}) {
    const scope = connectionScope(cfg);
    if (!scope || !cfg.enabled || !cfg.captureEnabled || !this.isCurrent(cfg) || this.flushInFlight) return { swept: 0, committed: 0 };
    this.flushInFlight = true;
    const now = Date.now();
    const idleMs = Math.max(5, Number(cfg.idleCommitMinutes) || 30) * 60 * 1000;
    let swept = 0;
    let committed = 0;

    try {
      const staleUnattemptedMs = 30 * 1000;
      const sessionIds = new Set([
        ...this.pending
          .filter((m) => m.scope === scope && !(m.heldAt > 0) && (
            startup ||
            (m.attempts > 0 && !(m.nextRetryAt > now)) ||
            (!m.attempts && now - (m.createdAt || 0) >= staleUnattemptedMs)
          ))
          .map((m) => m.sessionId),
        ...Array.from(this.sessions.values())
          .filter((s) => s.scope === scope && (s.estPendingTokens || 0) > 0 &&
            (isClosedSessionState(s.state) || (startup && s.state === 'active' && now - (s.lastActivityAt || 0) >= idleMs)))
          .map((s) => s.sessionId),
      ]);

      for (const sid of sessionIds) {
        await this.withSessionLock(sid, async () => {
          const st = this.getSessionState(cfg, sid);
          if (!st || !this.isCurrent(cfg) || isBypassed(cfg, { sessionId: sid, engine: st.engine, workdir: st.workdir })) return;
          swept++;
          const { deliveryError } = await this.flushSessionLocked(cfg, sid);
          const remainingForSid = this.pending.some((m) => m.sessionId === sid && m.scope === scope && !(m.heldAt > 0));
          const closed = isClosedSessionState(st.state);
          const startupIdle = startup && st.state === 'active' && now - (st.lastActivityAt || 0) >= idleMs;
          if (!deliveryError && !remainingForSid && (st.estPendingTokens || 0) > 0 && (closed || startupIdle)) {
            const res = await this.commitLocked(cfg, sid, {
              keepRecentCount: 0,
              reason: 'idle-ttl',
              markArchived: closed,
              closedState: st.state === 'deleted' ? 'deleted' : 'archived',
            });
            if (res.ok && !res.skipped) committed++;
          }
        });
      }
      return { swept, committed };
    } finally {
      this.flushInFlight = false;
    }
  }
}

module.exports = {
  BATCH_LIMIT,
  sanitizeCapturedText,
  extractTextFromCindyContent,
  normalizeRole,
  shouldCaptureSanitizedText,
  CaptureManager,
};
