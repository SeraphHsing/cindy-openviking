'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const IDENTITY_CACHE_TTL_MS = 60 * 1000;
const FILE_PEER_CACHE_TTL_MS = 10 * 60 * 1000;
const MISSING_DIR_CACHE_TTL_MS = 30 * 1000;
const MAX_PEER_ID_LENGTH = 100;

const workspaceCache = new Map();

function shortHash(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex').slice(0, 12);
}

function sanitizePeerId(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  let cleaned = raw
    .replace(/[^a-zA-Z0-9_.@-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '');
  if (!cleaned || cleaned === '.' || cleaned === '..') return '';
  const at = cleaned.indexOf('@');
  if (at !== -1) cleaned = cleaned.slice(0, at + 1) + cleaned.slice(at + 1).replace(/@/g, '-');
  if (cleaned.startsWith('ext-')) cleaned = `x-${cleaned}`;
  if (cleaned === '__self') cleaned = 'self';
  if (cleaned.length > MAX_PEER_ID_LENGTH) {
    cleaned = `${cleaned.slice(0, MAX_PEER_ID_LENGTH - 13).replace(/[-.]+$/, '')}-${shortHash(raw)}`;
  }
  return cleaned;
}

function normalizeGitRemote(url) {
  const raw = String(url || '').trim();
  if (!raw || /^[A-Za-z]:[\\/]/.test(raw)) return '';

  let host = '';
  let repoPath = '';
  const scp = /^(?:[^@/\\]+@)?([^:/\\]+):(?!\/)(.+)$/.exec(raw);
  if (scp && !/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw)) {
    host = scp[1];
    repoPath = scp[2];
  } else {
    let parsed;
    try {
      parsed = new URL(raw);
    } catch {
      return '';
    }
    if (parsed.protocol === 'file:' || !parsed.hostname) return '';
    host = parsed.hostname;
    repoPath = parsed.pathname;
  }

  host = host.toLowerCase().replace(/^\[|\]$/g, '');
  repoPath = repoPath.replace(/^\/+/, '').replace(/\/+$/, '').replace(/\.git$/i, '').toLowerCase();
  if (!host || !repoPath) return '';
  return `${host}/${repoPath}`;
}

function readGitRemoteUrl(gitDir, remote = 'origin') {
  try {
    const text = fs.readFileSync(path.join(gitDir, 'config'), 'utf8');
    let inSection = false;
    for (const line of text.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';')) continue;
      const section = /^\[([^\]]+)\]/.exec(trimmed);
      if (section) {
        const quoted = /^remote\s+"(.*)"$/i.exec(section[1].trim());
        inSection = Boolean(quoted && quoted[1] === remote);
        continue;
      }
      if (!inSection) continue;
      const pair = /^url\s*=\s*(.*)$/i.exec(trimmed);
      if (pair) return pair[1].split(/[#;]/)[0].trim().replace(/^["']|["']$/g, '');
    }
  } catch {
    // ignore missing or unreadable git config
  }
  return '';
}

function resolveGitCommonDir(dirPath) {
  const dotGit = path.join(dirPath, '.git');
  try {
    const st = fs.statSync(dotGit);
    if (st.isDirectory()) return dotGit;
    if (st.isFile()) {
      const content = fs.readFileSync(dotGit, 'utf8');
      const m = /^gitdir:\s*(.+)$/im.exec(content);
      if (m) {
        const target = path.resolve(dirPath, m[1].trim());
        const commondirFile = path.join(target, 'commondir');
        if (fs.existsSync(commondirFile)) {
          const rel = fs.readFileSync(commondirFile, 'utf8').trim();
          return path.resolve(target, rel);
        }
        return target;
      }
    }
  } catch {
    // not a git root
  }
  return '';
}

function readWorkspacePeerFile(dirPath) {
  const ovDir = path.join(dirPath, '.openviking');
  for (const filename of ['config.local.json', 'config.json', 'workspace.json']) {
    const full = path.join(ovDir, filename);
    try {
      if (!fs.existsSync(full)) continue;
      const obj = JSON.parse(fs.readFileSync(full, 'utf8'));
      const rawPeer = obj && (obj.peer?.id ?? obj.peerId);
      if (typeof rawPeer === 'string' && rawPeer.trim()) {
        return { peerId: sanitizePeerId(rawPeer), source: `file:${full}`, root: dirPath };
      }
    } catch {
      // ignore invalid config JSON
    }
  }
  return null;
}

/**
 * Resolve OpenViking workspace peerId from a local workdir (explicit peer file cached 10m; git/none 60s; missing-dir 30s).
 */
function resolveWorkspacePeer(workdir, workdirIsLocal = true) {
  const raw = typeof workdir === 'string' ? workdir.trim() : '';
  if (!raw || !workdirIsLocal) {
    return { peerId: '', source: workdirIsLocal ? 'none' : 'remote-skipped', root: '' };
  }

  const cached = workspaceCache.get(raw);
  if (cached && Date.now() - cached.ts < (cached.ttlMs || IDENTITY_CACHE_TTL_MS)) {
    return cached.value;
  }

  let current;
  try {
    current = path.resolve(raw);
    if (!fs.existsSync(current)) {
      const miss = { peerId: '', source: 'missing-dir', root: '' };
      workspaceCache.set(raw, { ts: Date.now(), ttlMs: MISSING_DIR_CACHE_TTL_MS, value: miss });
      return miss;
    }
  } catch {
    return { peerId: '', source: 'invalid-dir', root: '' };
  }

  let resolved = { peerId: '', source: 'none', root: '' };
  const visited = new Set();

  while (current && !visited.has(current)) {
    visited.add(current);

    const filePeer = readWorkspacePeerFile(current);
    if (filePeer && filePeer.peerId) {
      resolved = filePeer;
      break;
    }

    const gitDir = resolveGitCommonDir(current);
    if (gitDir) {
      const remoteUrl = readGitRemoteUrl(gitDir, 'origin');
      const normalized = normalizeGitRemote(remoteUrl);
      if (normalized) {
        resolved = {
          peerId: sanitizePeerId(normalized),
          source: 'git-remote',
          root: current,
        };
      } else {
        resolved = {
          peerId: sanitizePeerId(path.basename(current) || current),
          source: 'git-root',
          root: current,
        };
      }
      break;
    }

    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }

  const ttlMs = resolved.source.startsWith('file:') ? FILE_PEER_CACHE_TTL_MS : IDENTITY_CACHE_TTL_MS;
  workspaceCache.set(raw, { ts: Date.now(), ttlMs, value: resolved });
  return resolved;
}

module.exports = {
  sanitizePeerId,
  normalizeGitRemote,
  resolveWorkspacePeer,
};
