'use strict';

const EMPTY_EXPLORER_TEXT_RE = /^(?:Found 0 item\(s\):?|\(no (?:entries|items|files)(?: under [^\r\n]+)?\)|No (?:matching )?(?:context|items|results|entries|memories|files)(?: found)?[.!]?|(?:Directory|The directory) is empty[.!]?)$/i;

function extractMcpText(res) {
  if (!res || typeof res !== 'object') return '';
  if (Array.isArray(res.content)) {
    return res.content
      .map((b) => (b && typeof b === 'object' ? b.text || '' : String(b || '')))
      .filter(Boolean)
      .join('\n');
  }
  return typeof res.text === 'string' ? res.text : '';
}

function joinExplorerUri(baseUri, name) {
  if (name.startsWith('viking://') || !baseUri) return name;
  const prefix = baseUri === 'viking://' ? baseUri : baseUri.replace(/\/+$/, '') + '/';
  return prefix + name.replace(/^\/+/, '');
}

function normalizeStructuredExplorerItems(rawList, baseUri = '') {
  if (!Array.isArray(rawList)) return [];
  const out = [];
  for (const it of rawList) {
    if (!it) continue;
    if (typeof it === 'string') {
      const s = it.trim();
      if (!s) continue;
      const uri = joinExplorerUri(baseUri, s);
      const name = uri.split('/').filter(Boolean).pop() || s;
      out.push({ uri, name, isDir: false, category: 'file', score: null, text: '', size: null, updatedAt: '' });
      continue;
    }
    if (typeof it !== 'object') continue;
    const rawName = String(it.name || it.rel_path || it.title || '').trim();
    let uri = String(it.uri || it.path || '').trim();
    uri ||= rawName;
    if (!uri) continue;
    uri = joinExplorerUri(baseUri, uri);
    const isDir = Boolean(it.isDir ?? it.is_dir ?? (String(it.type || '').toLowerCase() === 'dir'));
    const name = rawName || uri.split('/').filter(Boolean).pop() || uri;
    const text = String(it.text || it.content || it.abstract || it.overview || '').trim();
    const score = typeof it.score === 'number' ? Number(it.score.toFixed(3)) : null;
    const size = it.size != null && Number.isFinite(Number(it.size)) ? Number(it.size) : null;
    out.push({
      uri,
      name,
      isDir,
      category: String(it.category || it.type || (isDir ? 'dir' : 'memory')),
      score,
      text,
      size,
      updatedAt: String(it.updated_at || it.updatedAt || ''),
    });
  }
  return out;
}

function parseMcpListLines(rawText, baseUri = '') {
  const out = [];
  for (const line of String(rawText || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const m = trimmed.match(/^\[(dir|file)\]\s+(.+)$/i);
    if (!m) continue;
    const isDir = m[1].toLowerCase() === 'dir';
    const raw = m[2].trim();
    if (!raw) continue;
    const uri = joinExplorerUri(baseUri, raw);
    const name = uri.split('/').filter(Boolean).pop() || raw;
    out.push({
      uri,
      name,
      isDir,
      category: isDir ? 'dir' : 'file',
      score: null,
      text: '',
      size: null,
      updatedAt: '',
    });
  }
  return out;
}

function parseMcpFindText(rawText) {
  const text = String(rawText || '').trim();
  if (!text) return [];
  const items = [];
  let current = null;
  for (const line of text.split(/\r?\n/)) {
    const hit = line.match(/^\s*-\s+\[([^\]]+)\]\s+(viking:\/\/.+?)\s*$/);
    if (hit) {
      if (current) items.push(current);
      const tag = hit[1].trim();
      const pctMatch = tag.match(/(\d+(?:\.\d+)?)\s*%/);
      const numMatch = tag.match(/\b(0\.\d+|1(?:\.0+)?)\b/);
      const score = pctMatch
        ? Number((Number(pctMatch[1]) / 100).toFixed(3))
        : (numMatch ? Number(Number(numMatch[1]).toFixed(3)) : null);
      const category = tag.replace(/(\d+(?:\.\d+)?\s*%|\b(?:0\.\d+|1(?:\.0+)?)\b)/g, '').trim() || 'memory';
      const uri = hit[2].trim();
      current = {
        uri,
        name: uri.split('/').filter(Boolean).pop() || uri,
        isDir: false,
        category,
        score,
        lines: [],
        size: null,
        updatedAt: '',
      };
      continue;
    }
    if (current && /^Use the read tool to expand a URI\.$/.test(line)) break;
    if (current) {
      current.lines.push(line.replace(/^\s{2,4}/, ''));
    }
  }
  if (current) items.push(current);
  return items.map((it) => ({
    uri: it.uri,
    name: it.name,
    isDir: false,
    category: it.category,
    score: it.score,
    text: it.lines.join('\n').trim().slice(0, 800),
    size: null,
    updatedAt: '',
  }));
}

function parseExplorerToolResult(result, { targetUri = '', searching = false, limit = 25 } = {}) {
  const rawText = extractMcpText(result).trim();
  let structured = result?.structuredContent;
  if (!structured && rawText) {
    try { structured = JSON.parse(rawText); } catch {}
  }
  const rows = Array.isArray(structured)
    ? structured
    : ['items', 'entries', 'memories', 'resources', 'skills', 'results', 'result']
      .flatMap((key) => Array.isArray(structured?.[key]) ? structured[key] : []);
  let items = normalizeStructuredExplorerItems(rows, targetUri);
  if (!structured) {
    items = searching ? parseMcpFindText(rawText) : parseMcpListLines(rawText, targetUri);
    if (!items.length && rawText && !EMPTY_EXPLORER_TEXT_RE.test(rawText)) {
      throw new Error('OpenViking 返回了无法识别的结果格式。');
    }
  }
  if (!searching) items.sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.name.localeCompare(b.name));
  return items.slice(0, limit);
}

module.exports = { parseExplorerToolResult };
