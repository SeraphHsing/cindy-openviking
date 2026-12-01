'use strict';

/**
 * Shared input policy deep module for OpenViking recall and capture:
 * - CJK-aware token estimation & char budget conversion
 * - Injected wrapper / self-feedback sanitization (including <workspace-memories>)
 * - Unified pure acknowledgement / filler query gating
 * - Official sed-style s/d/k regex filter pipeline (recallQueryFilters / captureFilters)
 */

const PURE_ACK_PHRASES = new Set([
  '好', '好的', '好吧', '好呀', '好哦', '好嘞', '好了', '行', '行吧', '可以', '没问题',
  '收到', '明白', '知道了', '了解', '懂了', '嗯', '嗯嗯', '哦', '哦哦',
  '是', '是的', '对', '对的', '没错', '继续', '继续吧', '接着', '接着做',
  '开始', '开始吧', '来吧', '走起', '谢谢', '感谢', '多谢', '辛苦了',
  '不用', '不用了', '不需要', '没了', '算了', '你好', '嗨', '哈喽', '在吗',
  'ok', 'okay', 'k', 'kk', 'yes', 'yep', 'yeah', 'yup', 'sure', 'fine',
  'good', 'great', 'nice', 'cool', 'done', 'go', 'go ahead', 'continue',
  'proceed', 'next', 'thanks', 'thank you', 'thx', 'ty', 'got it', 'roger',
  'ack', 'hi', 'hello', 'hey', 'nope', 'no', 'cancel', 'never mind', 'nvm',
]);

const FILTER_OPS = new Set(['s', 'd', 'k']);
const FILTER_SCOPES = ['user', 'assistant'];
const ALLOWED_FILTER_FLAGS = 'imsug';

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

function tokensToCharsBudget(content, maxTokens) {
  const s = String(content || '');
  if (!s || !Number.isFinite(maxTokens) || maxTokens <= 0) return 0;
  let cjk = 0;
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) >= 0x3000) cjk++;
  }
  const ratio = cjk / s.length;
  const tokensPerChar = ratio * 1.5 + (1 - ratio) * 0.25;
  return Math.floor(maxTokens / Math.max(tokensPerChar, 0.25));
}

function isAckOrFillerQuery(text) {
  const cleaned = String(text || '')
    .trim()
    .toLowerCase()
    .replace(/^[\s.,!?;:~`"'()[\]{}<>《》【】，。！？；：、·…—-]+|[\s.,!?;:~`"'()[\]{}<>《》【】，。！？；：、·…—-]+$/g, '')
    .replace(/\s+/g, ' ');
  if (!cleaned || cleaned.length > 16) return false;
  return PURE_ACK_PHRASES.has(cleaned);
}

/**
 * Strip injected OpenViking wrappers, Cindy system reminders, and metadata headers
 * before sending messages back to OpenViking so memory recall never feeds on itself.
 */
function sanitizeCapturedText(text) {
  let value = String(text || '');
  value = value
    .replace(/\u0000/g, '')
    .replace(/<openviking-context\b[^>]*>[\s\S]*?<\/openviking-context>/gi, ' ')
    .replace(/<user-profile\b[^>]*>[\s\S]*?<\/user-profile>/gi, ' ')
    .replace(/<user-preferences\b[^>]*>[\s\S]*?<\/user-preferences>/gi, ' ')
    .replace(/<available-memories\b[^>]*>[\s\S]*?<\/available-memories>/gi, ' ')
    .replace(/<workspace-memories\b[^>]*>[\s\S]*?<\/workspace-memories>/gi, ' ')
    .replace(/<available-skills\b[^>]*>[\s\S]*?<\/available-skills>/gi, ' ')
    .replace(/<relevant-memor(?:y|ies)\b[^>]*>[\s\S]*?<\/relevant-memor(?:y|ies)>/gi, ' ')
    .replace(/<system-reminder\b[^>]*>[\s\S]*?<\/system-reminder>/gi, ' ')
    .replace(/<!--\s*ov:[\s\S]*?-->/gi, ' ')
    .replace(/\n*<sub>\s*OpenViking\s*[·:：][\s\S]*?<\/sub>\s*$/gim, '')
    .replace(/^[ \t]*\[Subagent Context\][^\n]*$/gim, ' ')
    .replace(/^\s*Sender\s*\([^)]+\)\s*```[\s\S]*?```\s*/gim, ' ')
    .replace(/^\s*Conversation (?:metadata|info):\s*```[\s\S]*?```\s*/gim, ' ')
    .replace(/^\s*More detail: use the OpenViking MCP .*$/gim, ' ')
    .replace(/^[ \t]*\[\d{4}-\d{2}-\d{2}[T ][-+0-9:.Z]{5,35}\][ \t]*/gm, '');

  return value
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function scanDelimitedField(source, start, delim) {
  let out = '';
  let i = start;
  while (i < source.length) {
    const c = source[i];
    if (c === '\\') {
      const next = source[i + 1];
      if (next === undefined) {
        out += '\\';
        i += 1;
        continue;
      }
      out += next === delim ? next : '\\' + next;
      i += 2;
      continue;
    }
    if (c === delim) return { value: out, end: i };
    out += c;
    i += 1;
  }
  return { value: out, end: -1 };
}

function parseInputFilterRule(source) {
  if (typeof source !== 'string') {
    return { source: String(source ?? ''), error: 'rule must be a string' };
  }
  const raw = source.trim();
  if (!raw) return { source: raw, error: 'rule is empty' };

  let scope = '';
  let rest = raw;
  for (const candidate of FILTER_SCOPES) {
    if (rest.startsWith(`${candidate}:`)) {
      scope = candidate;
      rest = rest.slice(candidate.length + 1);
      break;
    }
  }

  const op = rest[0] || '';
  if (!FILTER_OPS.has(op)) {
    return { source: raw, error: `unknown operation "${op}"` };
  }
  const delim = rest[1];
  if (delim === undefined || /[A-Za-z0-9\s\\]/.test(delim)) {
    return { source: raw, error: `invalid delimiter after "${op}"` };
  }

  const first = scanDelimitedField(rest, 2, delim);
  const pattern = first.value;
  let replacement = null;
  let flagsRaw = '';
  if (op === 's') {
    if (first.end < 0) return { source: raw, error: `missing closing delimiter ${delim}` };
    const second = scanDelimitedField(rest, first.end + 1, delim);
    if (second.end < 0) return { source: raw, error: `missing replacement delimiter ${delim}` };
    replacement = second.value;
    flagsRaw = rest.slice(second.end + 1);
  } else {
    flagsRaw = first.end < 0 ? '' : rest.slice(first.end + 1);
  }

  if (!pattern) return { source: raw, error: 'pattern is empty' };

  const flags = new Set();
  for (const flag of flagsRaw) {
    if (!ALLOWED_FILTER_FLAGS.includes(flag)) {
      return { source: raw, error: `unknown flag "${flag}"` };
    }
    if (flags.has(flag)) return { source: raw, error: `duplicate flag "${flag}"` };
    flags.add(flag);
  }
  if (op !== 's') flags.delete('g');

  let re;
  try {
    re = new RegExp(pattern, [...flags].join(''));
  } catch (err) {
    return { source: raw, error: err instanceof Error ? err.message : String(err) };
  }

  return { op, scope, re, replacement, source: raw };
}

function compileInputFilters(rules) {
  const compiled = [];
  const errors = [];
  const list = Array.isArray(rules) ? rules : [];
  list.forEach((entry, index) => {
    if (typeof entry !== 'string') {
      errors.push({ index, source: String(entry ?? ''), message: 'rule must be a string' });
      return;
    }
    if (!entry.trim()) return;
    const parsed = parseInputFilterRule(entry);
    if (parsed.error) errors.push({ index, source: parsed.source, message: parsed.error });
    else compiled.push({ ...parsed, index });
  });
  return { rules: compiled, errors };
}

function applyInputFilters(text, compiled, { role = '', substituteOnly = false, preserveWhitespace = false } = {}) {
  const original = typeof text === 'string' ? text : String(text ?? '');
  let current = original;
  for (const rule of Array.isArray(compiled) ? compiled : []) {
    if (rule.scope && rule.scope !== role) continue;
    if (rule.op === 's') {
      current = current.replace(rule.re, rule.replacement);
      continue;
    }
    if (substituteOnly) continue;
    const matched = rule.re.test(current);
    if ((rule.op === 'd' && matched) || (rule.op === 'k' && !matched)) {
      return { text: '', changed: false, dropped: true, ruleIndex: rule.index, op: rule.op };
    }
  }
  const finalText = preserveWhitespace ? current : current.trim();
  return {
    text: finalText,
    changed: finalText !== original,
    dropped: false,
    ruleIndex: -1,
    op: '',
  };
}

function createMemoizedFilterCompiler() {
  let cachedKey = '';
  let cachedRules = [];
  return function getCompiled(list) {
    if (!Array.isArray(list) || list.length === 0) return [];
    const key = JSON.stringify(list);
    if (key !== cachedKey) {
      cachedKey = key;
      cachedRules = compileInputFilters(list).rules;
    }
    return cachedRules;
  };
}

module.exports = {
  PURE_ACK_PHRASES,
  estimateTokens,
  tokensToCharsBudget,
  isAckOrFillerQuery,
  sanitizeCapturedText,
  parseInputFilterRule,
  compileInputFilters,
  applyInputFilters,
  createMemoizedFilterCompiler,
};
