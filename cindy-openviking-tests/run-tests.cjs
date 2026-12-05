'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const vm = require('node:vm');

const PLUGIN_DIR = path.resolve(__dirname, '..', 'cindy-openviking');

const recallPolicyCode = fs.readFileSync(path.join(PLUGIN_DIR, 'recall-policy.js'), 'utf8');
const {
  RECALL_TIMEOUT_MIN_MS,
  RECALL_TIMEOUT_MAX_MS,
  DEFAULT_RECALL_TIMEOUT_MS,
  planWorkerRecallBudget,
  planPrimarySearchBudget,
  compactRecallQuery,
} = require(path.join(PLUGIN_DIR, 'recall-policy.js'));

const { connectionScope, normalizeConfig, resolveOvUrl, buildOvHeaders } = require(path.join(PLUGIN_DIR, 'node', 'lib', 'config.cjs'));
const { sanitizePeerId, normalizeGitRemote, resolveWorkspacePeer } = require(path.join(PLUGIN_DIR, 'node', 'lib', 'workspace.cjs'));
const { PrewarmManager, RecallManager, PREWARM_TTL_MS, estimateTokens, isBypassed } = require(path.join(PLUGIN_DIR, 'node', 'lib', 'recall.cjs'));
const { sanitizeCapturedText, shouldCaptureSanitizedText, CaptureManager } = require(path.join(PLUGIN_DIR, 'node', 'lib', 'capture.cjs'));
const { McpProxyClient, formatListToolsResult, validateToolArgs } = require(path.join(PLUGIN_DIR, 'node', 'lib', 'mcp-proxy.cjs'));

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`✓ ${name}`);
}

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function runMockOpenVikingServer() {
  const requests = [];
  const commits = [];
  const batchedMessages = [];
  let searchMode = 'ok';
  let failBatch = false;
  let sessionCounter = 0;
  let repositoryText = '# 原始正文\n';

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const rawBody = Buffer.concat(chunks).toString('utf8');
    let body = null;
    try { body = rawBody ? JSON.parse(rawBody) : null; } catch { body = rawBody; }

    requests.push({ method: req.method, url: req.url, headers: req.headers, body });

    const json = (status, obj, extraHeaders = {}) => {
      res.writeHead(status, { 'Content-Type': 'application/json', ...extraHeaders });
      res.end(JSON.stringify(obj));
    };

    if (req.url === '/health') {
      return json(200, { status: 'ok', result: { healthy: true } });
    }
    if (req.url === '/api/v1/system/status') {
      return json(200, { status: 'ok', result: { account: 'acc-test', user: 'test-user' } });
    }
    if (req.url.startsWith('/api/v1/fs/ls')) {
      if (req.url.includes('viking%3A%2F%2Fuser&')) {
        return json(200, { status: 'ok', result: [{ name: 'test-user', isDir: true }] });
      }
      const decodedUrl = decodeURIComponent(req.url);
      const peerMatch = decodedUrl.match(/\/peers\/([^/&]+)\/memories\/(preferences|entities)/);
      if (peerMatch) {
        const [, peerName, kind] = peerMatch;
        if (peerName === 'peer-other') {
          return json(200, { status: 'ok', result: [] });
        }
        if (peerName === 'peer-sort') {
          if (kind === 'preferences') {
            return json(200, {
              status: 'ok',
              result: Array.from({ length: 14 }, (_, idx) => ({
                name: `old-pref-${idx}.md`,
                isDir: false,
                rel_path: `group/old-pref-${idx}.md`,
                modTime: `2026-11-01T00:${String(idx).padStart(2, '0')}:00Z`,
                abstract: `old pref ${idx}`,
              })),
            });
          }
          return json(200, {
            status: 'ok',
            result: [
              {
                name: 'fresh-entity-1.md',
                isDir: false,
                rel_path: 'group/fresh-entity-1.md',
                modTime: '2026-12-01T10:00:00Z',
                abstract: 'newest entity 1',
              },
              {
                name: 'fresh-entity-2.md',
                isDir: false,
                rel_path: 'group/fresh-entity-2.md',
                modTime: '2026-12-01T11:00:00Z',
                abstract: 'newest entity 2',
              },
            ],
          });
        }
        return json(200, {
          status: 'ok',
          result: [
            { name: 'group', isDir: true, rel_path: 'group' },
            {
              name: `${peerName}-${kind}.md`,
              isDir: false,
              rel_path: `group/${peerName}-${kind}.md`,
              modTime: '2026-12-01T02:00:00Z',
              abstract: `${peerName} ${kind} summary`,
            },
          ],
        });
      }
      if (decodedUrl.includes('/memories/preferences')) {
        if (!decodedUrl.includes('recursive=true')) {
          return json(200, { status: 'ok', result: [{ name: 'owner', isDir: true }] });
        }
        return json(200, {
          status: 'ok',
          result: [
            { name: 'owner', isDir: true, rel_path: 'owner' },
            { name: 'pref.md', isDir: false, rel_path: 'owner/pref.md', abstract: 'Use TypeScript' },
          ],
        });
      }
      if (decodedUrl.includes('/memories/entities')) {
        return json(200, {
          status: 'ok',
          result: [
            { name: 'env', isDir: true, rel_path: 'env' },
            { name: 'dev-host.md', isDir: false, rel_path: 'env/dev-host.md', abstract: 'Primary dev machine' },
          ],
        });
      }
      return json(200, { status: 'ok', result: [{ name: 'pref.md', isDir: false, abstract: 'Use TypeScript' }] });
    }
    if (req.url.startsWith('/api/v1/content/read')) {
      if (decodeURIComponent(req.url).includes('/guide 文档.md')) return json(200, { status: 'ok', result: repositoryText });
      return json(200, { status: 'ok', result: 'Senior Engineer preferring strict modularity.' });
    }
    if (req.url.startsWith('/api/v1/content/abstract?')) return json(200, { status: 'ok', result: '目录摘要' });
    if (req.url.startsWith('/api/v1/content/overview?')) return json(200, { status: 'ok', result: '目录概览' });
    if (req.url.startsWith('/api/v1/fs/attrs?')) return json(200, { status: 'ok', result: { attrs: { tags: ['topic=notes'] } } });
    if (req.url === '/api/v1/content/write') {
      repositoryText = body.content;
      return json(200, { status: 'ok', result: { root_uri: body.uri } });
    }
    if (req.url === '/api/v1/content/set_tags') return json(200, { status: 'ok', result: { tags_updated: true } });
    if (req.url === '/api/v1/resources/temp_upload') return json(200, { status: 'ok', result: { temp_file_id: 'upload-1' } });
    if (req.url === '/api/v1/resources') return json(200, { status: 'ok', result: { task_id: 'import-1' } });
    if (req.url === '/api/v1/skills' && req.method === 'POST') return json(200, { status: 'ok', result: { task_id: 'skill-1' } });
    if (req.url === '/api/v1/content/reindex') return json(200, { status: 'ok', result: { status: 'accepted', task_id: 'index-1' } });
    if (req.url === '/api/v1/tasks/index-1') return json(200, { status: 'ok', result: { status: 'completed' } });
    if (req.url.startsWith('/api/v1/skills')) {
      return json(200, { status: 'ok', result: { skills: [{ name: 'cindy-plugin-creator', uri: 'viking://user/test-user/skills/cindy-plugin-creator', description: 'Build Cindy plugins' }] } });
    }
    if (req.url === '/api/v1/search/search') {
      if (searchMode === 'denied') return json(403, { status: 'error' });
      if (searchMode === 'reject-peer-scope' && body && body.peer_scope) {
        return json(422, { status: 'error', error: { message: 'Extra inputs are not permitted: peer_scope' } });
      }
      if (searchMode === 'reject-peer-scope-fastapi' && body && body.peer_scope) {
        return json(422, {
          detail: [{ type: 'extra_forbidden', loc: ['body', 'peer_scope'], msg: 'Extra inputs are not permitted' }],
        });
      }
      if (searchMode === 'oversized') {
        const first = 'viking://~/memories/first.md';
        const second = 'viking://~/memories/second.md';
        return json(200, { status: 'ok', result: {
          rendered: `[${first}] ${'x'.repeat(2000)}\n[${second}] second`,
          entries: [{ uri: first, text: 'first' }, { uri: second, text: 'second' }],
        } });
      }
      if (searchMode === 'slow') {
        await new Promise((r) => setTimeout(r, 3000));
      } else if (/^slow-(\d+)$/.test(searchMode)) {
        await new Promise((r) => setTimeout(r, Number(searchMode.slice(5))));
      }
      if (searchMode === 'fail' || searchMode === 'offline') {
        return json(500, { status: 'error', error: { message: 'boom' } });
      }
      if (searchMode === 'no-relevant') {
        return json(200, {
          status: 'ok',
          result: { rendered: '', entries: [], stats: { rewrite: 'no_relevant', used_tokens: 0 } },
        });
      }
      return json(200, {
        status: 'ok',
        result: {
          rendered: '- Remembered preference: Windows & NAS Cindy',
          entries: [{ uri: 'viking://user/test-user/memories/preferences/env.md', category: 'preferences', score: 0.91, text: 'Windows & NAS Cindy' }],
          stats: { rewrite: 'off', used_tokens: 42 },
        },
      });
    }
    if (req.url === '/api/v1/search/recall') {
      return json(404, { status: 'error', error: { message: 'legacy route missing' } });
    }
    if (req.url === '/api/v1/search/find') {
      if (searchMode === 'offline') return json(503, { status: 'error' });
      return json(200, {
        status: 'ok',
        result: {
          memories: [{ uri: 'viking://user/test-user/memories/preferences/fallback.md', category: 'preferences', score: 0.85, abstract: 'Fallback hit' }],
        },
      });
    }
    if (req.url.endsWith('/messages/batch')) {
      if (failBatch) return json(typeof failBatch === 'number' ? failBatch : 503, { status: 'error', error: { message: 'Upload rejected' } });
      const msgs = body?.messages || [];
      if (msgs.some((m) => String(m?.parts?.[0]?.text || '').includes('[poison-400]'))) {
        return json(400, { status: 'error', error: { message: 'Poisoned batch message rejected' } });
      }
      batchedMessages.push({ url: req.url, messages: msgs });
      return json(200, { status: 'ok', result: { accepted: msgs.length } });
    }
    if (req.url.endsWith('/messages') && req.method === 'POST') {
      if (failBatch) return json(typeof failBatch === 'number' ? failBatch : 503, { status: 'error', error: { message: 'Upload rejected' } });
      if (String(body?.parts?.[0]?.text || '').includes('[poison-400]')) {
        return json(400, { status: 'error', error: { message: 'Poisoned single message rejected' } });
      }
      batchedMessages.push({ url: req.url, messages: [body] });
      return json(200, { status: 'ok', result: { accepted: 1 } });
    }
    if (req.url.endsWith('/commit')) {
      commits.push({ url: req.url, body });
      return json(200, { status: 'ok', result: { status: 'accepted', archived: true } });
    }
    if (/^\/api\/v1\/sessions\/[^/]+$/.test(req.url)) {
      return json(200, { status: 'ok', result: { session_id: req.url.split('/').pop(), pending_tokens: 25000, commit_count: commits.length } });
    }
    if (req.url.endsWith('/context?token_budget=128000')) {
      return json(200, { status: 'ok', result: { latest_archive_overview: 'Summary overview', messages: [] } });
    }
    if (req.url === '/mcp' && req.method === 'POST') {
      const rpc = body;
      const sid = req.headers['mcp-session-id'];
      if (rpc.method === 'initialize') {
        sessionCounter++;
        return json(
          200,
          { jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: '2024-11-05', serverInfo: { name: 'mock-ov', version: '1.0' } } },
          { 'mcp-session-id': 'sid-' + sessionCounter },
        );
      }
      if (!sid) {
        return json(400, { jsonrpc: '2.0', id: rpc.id, error: { message: 'missing session expired' } });
      }
      if (rpc.method === 'notifications/initialized') {
        res.writeHead(202);
        return res.end();
      }
      if (rpc.method === 'tools/list') {
        return json(200, {
          jsonrpc: '2.0',
          id: rpc.id,
          result: {
            tools: [
              { name: 'search', description: 'Live search', inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } },
              { name: 'find', description: 'Live find', inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } },
              { name: 'read', description: 'Live read', inputSchema: { type: 'object', properties: { uris: { type: 'array' } }, required: ['uris'] } },
              { name: 'write', description: 'Live write', inputSchema: { type: 'object', properties: { uri: { type: 'string' }, content: { type: 'string' }, mode: { type: 'string' } }, required: ['uri', 'content'] } },
              { name: 'remember', description: 'Live remember', inputSchema: { type: 'object', properties: { messages: { type: 'array' } }, required: ['messages'] } },
              { name: 'forget', description: 'Live forget', inputSchema: { type: 'object', properties: { uri: { type: 'string' } }, required: ['uri'] } },
              { name: 'session_history', description: 'Live session history', inputSchema: { type: 'object', properties: { action: { type: 'string' }, session: { type: 'string' }, query: { type: 'string' } }, required: ['action'] } },
              { name: 'unknown_server_tool', inputSchema: { type: 'object' } },
            ],
          },
        });
      }
      if (rpc.method === 'tools/call') {
        const { name, arguments: toolArgs } = rpc.params || {};
        if (name === 'write' && toolArgs?.uri?.endsWith('/write-http-400.md')) {
          return json(400, { jsonrpc: '2.0', id: rpc.id, error: { message: 'session expired' } });
        }
        if (name === 'write' && toolArgs?.mode === 'append' && String(toolArgs?.uri || '').includes('new-note.md')) {
          return json(200, { jsonrpc: '2.0', id: rpc.id, result: {
            isError: true, content: [{ type: 'text', text: 'NotFound: target file does not exist' }],
          } });
        }
        if (name === 'list' || name === 'find') {
          const result = { content: [] };
          let text;
          if (name === 'list') {
            if (toolArgs.uri.endsWith('/missing')) {
              result.isError = true;
              text = 'NOT_FOUND: Directory not found';
            } else if (toolArgs.uri.endsWith('/empty')) {
              text = 'Directory is empty.';
            } else if (toolArgs.uri === 'viking://~/peers' || toolArgs.uri === 'viking://~/privacy') {
              text = `(no entries under ${toolArgs.uri})`;
            } else if (toolArgs.uri.endsWith('/garbled')) {
              text = '<html>502 Bad Gateway</html>';
            } else if (toolArgs.uri === 'viking://') {
              result.structuredContent = { entries: [{ path: 'user', isDir: true }] };
            } else {
              text = '[dir] cases\n[file] viking://user/test-user/memories/entities/openviking 记忆插件.md';
            }
          } else {
            text = toolArgs.query === 'no hits' ? 'No matching items found.'
              : toolArgs.query === 'no context' ? 'No matching context found.'
              : 'Found 1 item(s):\n\n- [memory 52%] viking://user/test-user/memories/entities/openviking 记忆插件.md\n    # OpenViking 记忆插件\n';
          }
          if (text) result.content.push({ type: 'text', text });
          return json(200, { jsonrpc: '2.0', id: rpc.id, result });
        }
        return json(200, {
          jsonrpc: '2.0',
          id: rpc.id,
          result: {
            content: [{ type: 'text', text: JSON.stringify({ mockTool: name, args: toolArgs }) }],
            structuredContent: { mockTool: name, args: toolArgs },
          },
        });
      }
    }
    if (req.url === '/mcp' && req.method === 'DELETE') {
      res.writeHead(204);
      return res.end();
    }
    return json(404, { status: 'error', error: { message: 'not found' } });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    commits,
    batchedMessages,
    setSearchMode: (m) => { searchMode = m; },
    setFailBatch: (value) => { failBatch = value; },
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function installGlobalCindyFetchShim() {
  globalThis.cindy = {
    fetch: async ({ url, method = 'GET', headers = {}, body, timeoutMs = 5000 }) => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const resp = await fetch(url, {
          method,
          headers,
          body,
          signal: controller.signal,
        });
        const text = await resp.text();
        const hdrObj = {};
        resp.headers.forEach((v, k) => { hdrObj[k] = v; });
        return { ok: true, status: resp.status, headers: hdrObj, body: text };
      } catch (err) {
        return { ok: false, status: 0, message: err.message };
      } finally {
        clearTimeout(timer);
      }
    },
    host: {
      call: async (_srv, tool, args) => {
        if (tool === 'get_chat_history') {
          return {
            content: [{
              type: 'text',
              text: JSON.stringify({
                messages: [
                  { messageId: 'hist-1', role: 'user', content: 'Recovered earlier question about OpenViking setup', createdAt: 1000, historyCursor: 'c1' },
                ],
              }),
            }],
          };
        }
        return { isError: true, content: [{ type: 'text', text: 'unsupported' }] };
      },
    },
  };
}

async function main() {
  const mock = await runMockOpenVikingServer();
  installGlobalCindyFetchShim();

  try {
    await test('config normalization maps snake_case & legacy camelCase safely', async () => {
      const c1 = normalizeConfig({ endpoint: 'https://example.com///', recall_timeout_ms: 99999, recall_rewrite: true });
      assert.equal(c1.endpoint, 'https://example.com');
      assert.equal(c1.recallTimeoutMs, 1900);
      assert.equal(c1.recallRewrite, true);
      assert.equal(c1.recallFallbackMode, 'mcp');
      assert.equal(normalizeConfig({ recall_fallback_mode: 'cache' }).recallFallbackMode, 'cache');
      assert.equal(normalizeConfig({ recallFallbackMode: 'MCP-ONLY' }).recallFallbackMode, 'mcp-only');
      assert.equal(normalizeConfig({ recall_fallback_mode: 'unknown-mode' }).recallFallbackMode, 'mcp');
      assert.equal(resolveOvUrl(c1, 'health'), 'https://example.com/health');

      const hdrs = buildOvHeaders({ account: 'a1', user: 'u1', sendIdentityHeaders: false }, { actorPeerId: 'repo-x' });
      assert.equal(hdrs['X-OpenViking-Account'], undefined);
      assert.equal(hdrs['X-OpenViking-Actor-Peer'], 'repo-x');

    });

    await test('workspace peerId resolves explicit file & git remote without subprocess', async () => {
      const tmp = makeTempDir('ov-ws-');
      const sub = path.join(tmp, 'nested', 'dir');
      fs.mkdirSync(path.join(tmp, '.openviking'), { recursive: true });
      fs.mkdirSync(sub, { recursive: true });
      fs.writeFileSync(path.join(tmp, '.openviking', 'config.json'), JSON.stringify({ version: 1, peer: { id: 'ext-foo-repo' } }));

      const res = resolveWorkspacePeer(sub, true);
      assert.equal(res.peerId, 'x-ext-foo-repo');
      assert.equal(resolveWorkspacePeer(sub, false).peerId, '');

      assert.equal(normalizeGitRemote('git@github.com:org/MyRepo.git'), 'github.com/org/myrepo');
      assert.equal(sanitizePeerId('__self'), 'self');
      fs.rmSync(tmp, { recursive: true, force: true });
    });

    await test('mcp two-stage list_tools returns overview, rules, and self-correction errors', async () => {
      const overview = formatListToolsResult('', { liveTools: [], liveSource: 'fallback' });
      assert.ok(overview.structuredContent.categories.length >= 6);

      const memCat = formatListToolsResult('memory', { liveTools: [], liveSource: 'fallback' });
      assert.ok(memCat.structuredContent.rules.length > 0);
      assert.ok(memCat.structuredContent.tools.some((t) => t.name === 'ov_commit'));

      const bad = validateToolArgs('read', {}, { required: ['uris'] });
      assert.equal(bad.ok, false);
      assert.match(bad.message, /uris/);
    });

    await test('recall prewarm, fast search, fallback to find, 6h cache, and budget guard', async () => {
      const cfg = normalizeConfig({ endpoint: mock.baseUrl, recall_timeout_ms: 1400, recall_fallback_mode: 'cache' });
      const pm = new PrewarmManager();
      await pm.refresh(cfg, 'peer1');
      assert.equal(pm.getSnapshot(cfg, 'peer1').hasProfile, true);
      assert.match(pm.getSnapshot(cfg, 'peer1').blockText, /<workspace-memories peer="peer1">/);
      assert.match(pm.getSnapshot(cfg, 'peer1').blockText, /peer1-preferences\.md/);
      // Seam 2: user-level prewarm fetches two-level preferences & entities recursively, enforces CJK token budget, and hydrates persisted user+peer caches
      const persistedPrewarms = [];
      const pmPersist = new PrewarmManager({
        onPersist: (patch) => {
          if (Array.isArray(patch?.upsertPrewarms)) persistedPrewarms.push(...patch.upsertPrewarms);
        },
      });
      await pmPersist.refresh(cfg, 'peer1');
      const snap1 = pmPersist.getSnapshot(cfg, 'peer1');
      assert.match(snap1.blockText, /owner\/pref\.md: Use TypeScript/);
      assert.match(snap1.blockText, /env\/dev-host\.md: Primary dev machine/);
      assert.match(snap1.blockText, /<workspace-memories peer="peer1">/);
      assert.ok(persistedPrewarms.some((p) => p.kind === 'user'), 'expected user prewarm persist record');
      assert.ok(persistedPrewarms.some((p) => p.kind === 'peer' && p.peerId === 'peer1'), 'expected peer prewarm persist record');

      // Hydrating into a fresh PrewarmManager restores both user and peer caches immediately without network
      const pmRestored = new PrewarmManager();
      pmRestored.hydrateFromList(persistedPrewarms);
      const restoredSnap = pmRestored.getSnapshot(cfg, 'peer1');
      assert.equal(restoredSnap.hasProfile, true);
      assert.match(restoredSnap.blockText, /<workspace-memories peer="peer1">/);
      assert.doesNotMatch(pmRestored.getSnapshot(cfg, 'peer-other').blockText, /peer1-preferences\.md/);

      const rm = new RecallManager(pm);
      const r1 = await rm.recallForContext({ cfg, sessionId: 's1', ovSessionId: 'cd-s1', text: 'How did we configure NAS Cindy?', peerId: 'peer1', budgetMs: 1400 });
      assert.equal(r1.action, 'context');
      assert.ok(r1.blocks.some((b) => b.id === 'openviking-profile'));
      assert.ok(r1.blocks.some((b) => b.id === 'openviking-memory' && b.text.includes('<openviking-context>')));
      assert.ok(r1.audit.triggerReason && r1.audit.triggerReason.length > 0);
      assert.ok(Array.isArray(r1.audit.keywords) && r1.audit.keywords.includes('NAS'));
      assert.equal(r1.audit.items[0].reason, '');
      assert.equal(r1.audit.items[0].injection, 'submitted');
      assert.ok(r1.audit.items[0].matchedKeywords.includes('NAS'));
      assert.equal(rm.getAudit('another-session'), null);

      // Search body must align with official Context Face: quotas + max_tokens (no legacy limit), query_expansion:"off", rewrite:"off"
      const lastSearchReq = mock.requests.filter((x) => x.url === '/api/v1/search/search').pop();
      assert.equal(lastSearchReq.body.query_expansion, 'off');
      assert.equal(lastSearchReq.body.rewrite, 'off');
      assert.equal(lastSearchReq.body.dedup_turns, 5);
      assert.equal(lastSearchReq.body.limit, undefined, 'mode:context should send quotas/max_tokens instead of limit');
      assert.equal(typeof lastSearchReq.body.quotas, 'object');
      assert.equal(
        Object.values(lastSearchReq.body.quotas).reduce((a, b) => a + b, 0),
        cfg.recallLimit,
      );
      assert.equal(lastSearchReq.body.max_tokens, cfg.recallMaxTokens);

      // Seam 3: recall_peer_scope:"actor" sends peer_scope and auto-downgrades on 422 unknown-field rejection;
      // recall_query_filters s/d rules rewrite or skip before hitting /search
      const actorCfg = normalizeConfig({
        endpoint: mock.baseUrl,
        recall_timeout_ms: 1400,
        recall_peer_scope: 'actor',
        recall_query_filters: ['s/^\\s*ultrathink\\s+//i', 'd/^\\s*NO_RECALL:/'],
      });
      const beforeFilterCount = mock.requests.filter((x) => x.url === '/api/v1/search/search').length;
      const skippedByFilter = await rm.recallForContext({
        cfg: actorCfg, sessionId: 's-filter', ovSessionId: 'cd-s-filter',
        text: 'NO_RECALL: skip this query completely', peerId: 'peer1', budgetMs: 1400,
      });
      assert.equal(skippedByFilter.audit.fallbackUsed, 'filter-skip');
      assert.equal(mock.requests.filter((x) => x.url === '/api/v1/search/search').length, beforeFilterCount);

      mock.setSearchMode('reject-peer-scope');
      const actorRes = await rm.recallForContext({
        cfg: actorCfg, sessionId: 's-filter', ovSessionId: 'cd-s-filter',
        text: 'ultrathink How did we deploy NAS?', peerId: 'peer1', budgetMs: 1400,
      });
      mock.setSearchMode('ok');
      assert.equal(actorRes.audit.source, 'search');
      const actorReqs = mock.requests.filter((x) => x.url === '/api/v1/search/search').slice(beforeFilterCount);
      assert.equal(actorReqs.length, 2, 'expected initial peer_scope attempt + 1 downgraded retry');
      assert.equal(actorReqs[0].body.peer_scope, 'actor');
      assert.equal(actorReqs[0].body.query, 'How did we deploy NAS?');
      assert.equal(actorReqs[1].body.peer_scope, undefined);

      // Review regression: recallLimit < 6 assigns quotas by coding weight (resources/entities/skills first),
      // and switching recall_peer_scope all -> actor does NOT serve cached 'all' entries
      const smallLimitCfg = normalizeConfig({ endpoint: mock.baseUrl, recall_limit: 3, recall_timeout_ms: 1400 });
      await rm.recallForContext({ cfg: smallLimitCfg, sessionId: 's-q3', ovSessionId: 'cd-s-q3', text: 'Check small limit coding quotas', peerId: 'peer1', budgetMs: 1400 });
      const smallLimitReq = mock.requests.filter((x) => x.url === '/api/v1/search/search').pop();
      assert.equal(smallLimitReq.body.quotas.resources, 1);
      assert.equal(smallLimitReq.body.quotas.entities, 1);
      assert.equal(smallLimitReq.body.quotas.skills, 1);
      assert.equal(Object.values(smallLimitReq.body.quotas).reduce((a, b) => a + b, 0), 3);

      const allScopeCfg = normalizeConfig({ endpoint: mock.baseUrl, recall_peer_scope: 'all', recall_timeout_ms: 1400 });
      const actorOnlyCfg = normalizeConfig({ endpoint: mock.baseUrl, recall_peer_scope: 'actor', recall_timeout_ms: 1400 });
      await rm.recallForContext({ cfg: allScopeCfg, sessionId: 's-scope-iso', ovSessionId: 'cd-s-scope-iso', text: 'Shared scope isolation query', peerId: 'peer1', budgetMs: 1400 });
      mock.setSearchMode('offline');
      const actorMiss = await rm.recallForContext({ cfg: actorOnlyCfg, sessionId: 's-scope-iso', ovSessionId: 'cd-s-scope-iso', text: 'Shared scope isolation query', peerId: 'peer1', budgetMs: 1400 });
      mock.setSearchMode('ok');
      assert.notEqual(actorMiss.audit.source, 'cache-6h', 'switching recall_peer_scope all -> actor must not serve cached all-scope results');

      // Review regression: prewarm XML sections never get sliced mid-tag
      for (const tag of ['user-profile', 'user-preferences', 'available-memories', 'available-skills', 'workspace-memories']) {
        const hasOpen = new RegExp(`<${tag}\\b`).test(snap1.blockText);
        const hasClose = new RegExp(`</${tag}>`).test(snap1.blockText);
        assert.equal(hasOpen, hasClose, `prewarm block must keep paired <${tag}> tags intact`);
      }

      // Round-2 review regressions:
      // 1) FastAPI 422 array `detail` triggers peer_scope auto-downgrade cleanly
      const rmFastApi = new RecallManager(pm);
      const beforeFastApiCount = mock.requests.filter((x) => x.url === '/api/v1/search/search').length;
      mock.setSearchMode('reject-peer-scope-fastapi');
      const fastApiActorRes = await rmFastApi.recallForContext({
        cfg: actorCfg, sessionId: 's-fastapi', ovSessionId: 'cd-s-fastapi',
        text: 'Check FastAPI 422 array detail downgrade', peerId: 'peer1', budgetMs: 1400,
      });
      mock.setSearchMode('ok');
      assert.equal(fastApiActorRes.audit.source, 'search');
      const fastApiReqs = mock.requests.filter((x) => x.url === '/api/v1/search/search').slice(beforeFastApiCount);
      assert.equal(fastApiReqs.length, 2, 'FastAPI 422 array detail should trigger peer_scope downgrade retry');
      assert.equal(fastApiReqs[0].body.peer_scope, 'actor');
      assert.equal(fastApiReqs[1].body.peer_scope, undefined);

      // 2) refreshPeer cross-category modMs sort preserves newer entities over 14 older preferences,
      //    and transient dual failure keeps previous peerCache intact without overwriting with empty list
      const peerSortPersisted = [];
      const pmSort = new PrewarmManager({
        onPersist: (patch) => {
          if (Array.isArray(patch?.upsertPrewarms)) peerSortPersisted.push(...patch.upsertPrewarms);
        },
      });
      await pmSort.refreshPeer(cfg, 'peer-sort', { force: true });
      const sortSnap1 = pmSort.getSnapshot(cfg, 'peer-sort');
      assert.match(sortSnap1.blockText, /fresh-entity-2\.md/);
      assert.match(sortSnap1.blockText, /fresh-entity-1\.md/);
      assert.ok(sortSnap1.blockText.indexOf('fresh-entity-2.md') < sortSnap1.blockText.indexOf('old-pref-13.md'));
      const persistCountBeforeFail = peerSortPersisted.length;
      const origFetchForPeer = globalThis.cindy.fetch;
      try {
        globalThis.cindy.fetch = async (req) => {
          if (String(req.url || '').includes('peer-sort')) {
            return { ok: true, status: 503, headers: { 'content-type': 'application/json' }, body: '{"error":"unavailable"}' };
          }
          return origFetchForPeer(req);
        };
        await pmSort.refreshPeer(cfg, 'peer-sort', { force: true });
      } finally {
        globalThis.cindy.fetch = origFetchForPeer;
      }
      const sortSnapAfterFail = pmSort.getSnapshot(cfg, 'peer-sort');
      assert.match(sortSnapAfterFail.blockText, /fresh-entity-2\.md/, 'transient dual failure must not overwrite cached peer entries');
      assert.equal(peerSortPersisted.length, persistCountBeforeFail, 'transient dual failure must not persist empty peer cache');

      // 3) Verbose CJK user profile respects token budget without being dropped by appendSection
      const origFetchForCjk = globalThis.cindy.fetch;
      try {
        const longCjkProfile = Array.from({ length: 24 }, (_, i) => `第${i + 1}条核心档案规则：` + '中文档案配置内容'.repeat(12)).join('\n');
        globalThis.cindy.fetch = async (req) => {
          if (String(req.url || '').includes('/api/v1/content/read') && String(req.url || '').includes('profile.md')) {
            return { ok: true, status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ status: 'ok', result: longCjkProfile }) };
          }
          return origFetchForCjk(req);
        };
        const pmCjk = new PrewarmManager();
        await pmCjk.refresh(cfg, '');
        const cjkSnap = pmCjk.getSnapshot(cfg, '');
        assert.match(cjkSnap.blockText, /<user-profile>/, 'verbose CJK profile must be elided, not dropped');
        assert.match(cjkSnap.blockText, /<\/user-profile>/);
        assert.ok(estimateTokens(cjkSnap.blockText) <= 1500, `expected prewarm tokens <= 1500, got ${estimateTokens(cjkSnap.blockText)}`);
      } finally {
        globalThis.cindy.fetch = origFetchForCjk;
      }

      // Verify /search 500 -> /recall 404 -> /find fallback
      mock.setSearchMode('fail');
      const r2 = await rm.recallForContext({ cfg, sessionId: 's1', ovSessionId: 'cd-s1', text: 'Fallback test query?', peerId: 'peer1', budgetMs: 1400 });
      assert.equal(r2.audit.fallbackUsed, 'find');
      assert.equal(r2.audit.items[0].injection, 'submitted');
      mock.setSearchMode('oversized');
      const capped = await rm.recallForContext({
        cfg: { ...cfg, recallMaxContentChars: 1000 },
        sessionId: 'budget', text: 'Check truncated memory entries', budgetMs: 1400,
      });
      assert.deepEqual(capped.audit.items.map((item) => item.injection), ['submitted', 'budget']);
      mock.setSearchMode('ok');

      // Budget guard (< 380ms skips remote search and serves prewarm cleanly)
      const r3 = await rm.recallForContext({ cfg, sessionId: 's1', ovSessionId: 'cd-s1', text: 'Tight budget check', peerId: 'peer1', budgetMs: 200 });
      assert.equal(r3.audit.fallbackUsed, 'budget-guard');
      assert.equal(r3.action, 'context');

      // Seam 2a: pure acknowledgement / filler phrases skip remote /search and deliver prewarm profile in ~0ms;
      // real short instructions (e.g. 'commit并更新nas') must NOT be skipped.
      const searchCountBeforeAck = mock.requests.filter((x) => x.url === '/api/v1/search/search').length;
      for (const ackText of ['好的', '继续', 'ok', '收到！', '谢谢。']) {
        const ackRes = await rm.recallForContext({ cfg, sessionId: 's-ack', ovSessionId: 'cd-s-ack', text: ackText, peerId: 'peer1', budgetMs: 1400 });
        assert.equal(ackRes.action, 'context');
        assert.equal(ackRes.audit.fallbackUsed, 'ack-skip', `expected ack-skip for "${ackText}"`);
        assert.equal(ackRes.audit.source, 'none');
      }
      assert.equal(mock.requests.filter((x) => x.url === '/api/v1/search/search').length, searchCountBeforeAck, 'pure ack phrases must not call /search');
      const realShort = await rm.recallForContext({ cfg, sessionId: 's-ack', ovSessionId: 'cd-s-ack', text: 'commit并更新nas', peerId: 'peer1', budgetMs: 1400 });
      assert.equal(realShort.audit.source, 'search');
      assert.equal(mock.requests.filter((x) => x.url === '/api/v1/search/search').length, searchCountBeforeAck + 1);

      // Seam 2b: fresh (<60s) exact cache hit caps slow remote /search wait (~300ms) and serves cached memory fast
      mock.setSearchMode('slow-750');
      const fastCacheStart = Date.now();
      const fastCached = await rm.recallForContext({ cfg, sessionId: 's-ack', ovSessionId: 'cd-s-ack', text: 'commit并更新nas', peerId: 'peer1', budgetMs: 1400 });
      const fastCacheElapsed = Date.now() - fastCacheStart;
      mock.setSearchMode('ok');
      assert.ok(fastCacheElapsed < 480, `expected fresh exact cache hit to return under 480ms even when /search takes 750ms, took ${fastCacheElapsed}ms`);
      assert.equal(fastCached.action, 'context');
      assert.equal(fastCached.audit.source, 'cache-6h');
      assert.equal(fastCached.audit.memoryDelivered, true);

      // will-search-memory returns normalized entries
      const sm = await rm.searchMemoryForHook({ cfg, sessionId: 's1', query: 'fallback', type: 'user', limit: 5 });
      assert.equal(sm.action, 'memories');
      assert.equal(sm.entries[0].type, 'user');

      assert.equal(isBypassed({ bypassEngines: 'pi', bypassSessionPatterns: 'tmp-*' }, { engine: 'pi', sessionId: 'a' }), true);
      assert.equal(estimateTokens('中文测试abcd') > 5, true);
    });

    await test('input-policy deep module: sanitize workspace-memories, shared ack, s/d/k filters, CJK tokens', async () => {
      const policy = require(path.join(PLUGIN_DIR, 'node', 'lib', 'input-policy.cjs'));
      // Strips <workspace-memories> along with all injected blocks so prewarm never feeds back into capture
      const cleaned = policy.sanitizeCapturedText(
        '<user-profile>\nprofile\n</user-profile>\n<workspace-memories peer="repo-a">\n- preferences/a.md\n</workspace-memories>\nReal user note.',
      );
      assert.equal(cleaned, 'Real user note.');
      assert.equal(sanitizeCapturedText('<workspace-memories peer="x">secret</workspace-memories>Keep me'), 'Keep me');

      // Shared ack gating & CJK-aware token estimation (CJK ~1.5 tokens/char, ASCII ~0.25)
      assert.equal(policy.isAckOrFillerQuery('好的！'), true);
      assert.equal(policy.isAckOrFillerQuery('commit并更新nas'), false);
      assert.equal(policy.estimateTokens('中文测试'), 6); // 4 CJK chars * 1.5 = 6
      assert.equal(policy.estimateTokens('abcdefgh'), 2); // 8 ASCII chars / 4 = 2
      assert.equal(estimateTokens('中文测试'), 6);

      // Official sed-style s/d/k rules with role scope and malformed-rule safety
      const compiled = policy.compileInputFilters([
        's/^\\s*ultrathink\\s+//i',
        'user:d/^\\s*\\/clear\\b/i',
        'k/deploy|nas/i',
        'invalid_rule_without_op',
        's/[unclosed/x/',
      ]);
      assert.equal(compiled.rules.length, 3);
      assert.equal(compiled.errors.length, 2);

      const subAndKeep = policy.applyInputFilters('ultrathink deploy to NAS', compiled.rules, { role: 'user' });
      assert.equal(subAndKeep.dropped, false);
      assert.equal(subAndKeep.text, 'deploy to NAS');

      const droppedCmd = policy.applyInputFilters('/clear all', compiled.rules, { role: 'user' });
      assert.equal(droppedCmd.dropped, true);

      const droppedMismatch = policy.applyInputFilters('random chat', compiled.rules, { role: 'user' });
      assert.equal(droppedMismatch.dropped, true);

      // Config normalization preserves recall_query_filters / capture_filters arrays safely
      const norm = normalizeConfig({
        recall_query_filters: ['s/^\\s*fast\\s+//i', ''],
        capture_filters: ['assistant:d/^DEBUG:/'],
      });
      assert.deepEqual(norm.recallQueryFilters, ['s/^\\s*fast\\s+//i']);
      assert.deepEqual(norm.captureFilters, ['assistant:d/^DEBUG:/']);
    });

    await test('recall isolates caches and omits cached context after permission errors', async () => {
      const cfg = normalizeConfig({ endpoint: mock.baseUrl, account: 'first', send_identity_headers: true, recall_fallback_mode: 'cache' });
      const other = { ...cfg, account: 'second' };
      const prewarm = new PrewarmManager();
      const recall = new RecallManager(prewarm);
      await prewarm.refresh(cfg);
      const params = { sessionId: 's-isolation', ovSessionId: 'cd-s-isolation', text: 'same cache query', budgetMs: 1500 };
      assert.equal((await recall.recallForContext({ ...params, cfg })).action, 'context');
      try {
        mock.setSearchMode('offline');
        const same = await recall.recallForContext({ ...params, cfg });
        assert.equal(same.audit.source, 'cache-6h');
        // Different phrasing sharing keyword hits similar cache within same scope/peer
        const similar = await recall.recallForContext({ ...params, sessionId: 's-other', ovSessionId: 'cd-s-other', text: 'different phrasing about cache lookup', cfg });
        assert.equal(similar.audit.source, 'cache-6h');
        assert.match(similar.audit.triggerReason, /近邻/);
        // Unrelated follow-up in same session reuses recent 30m session cache
        const recentSess = await recall.recallForContext({ ...params, text: '能不能通过会话匹配的方式让本机插件进行渲染', cfg });
        assert.equal(recentSess.audit.source, 'cache-6h');
        assert.match(recentSess.audit.triggerReason, /近 30 分钟/);
        assert.ok(recentSess.audit.keywords.every((kw) => kw.length <= 10), 'CJK keyword chips must stay compact');
        const switched = await recall.recallForContext({ ...params, cfg: other });
        assert.equal(switched.action, 'allow');
        assert.equal(switched.blocks.length, 0);
        mock.setSearchMode('denied');
        const denied = await recall.recallForContext({ ...params, cfg });
        assert.equal(denied.action, 'allow');
        assert.equal(denied.blocks.length, 0);
        assert.equal(prewarm.getSnapshot(cfg), null);
        mock.setSearchMode('offline');
        assert.notEqual((await recall.recallForContext({ ...params, cfg })).audit.source, 'cache-6h');
      } finally {
        mock.setSearchMode('ok');
      }

      // Local timeout race must return within budget even when proxy/server exceeds MIN_TIMEOUT_MS,
      // and must harvest the already-in-flight search response into the 6h cache without a duplicate request.
      const savedFetch = globalThis.cindy.fetch;
      let slowSearchCalls = 0;
      try {
        globalThis.cindy.fetch = async (req) => {
          if (req.url.includes('/api/v1/search/search')) {
            slowSearchCalls++;
            await new Promise((r) => setTimeout(r, 620));
            return {
              ok: true,
              status: 200,
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                status: 'ok',
                result: {
                  digest: '- [viking://user/default/memories/slow.md] harvested late hit',
                  entries: [{ uri: 'viking://user/default/memories/slow.md', score: 0.81, text: 'harvested late hit' }],
                },
              }),
            };
          }
          return savedFetch(req);
        };
        const prewarmSlow = new PrewarmManager();
        await prewarmSlow.refresh(cfg);
        const recallSlow = new RecallManager(prewarmSlow);
        const tSlow = Date.now();
        const slowTurn = await recallSlow.recallForContext({
          cfg,
          sessionId: 's-slow',
          ovSessionId: 'cd-s-slow',
          text: '排查慢速检索超时降级',
          peerId: 'peer-slow',
          budgetMs: 420,
        });
        const slowElapsed = Date.now() - tSlow;
        assert.ok(slowElapsed < 550, `slow recall took ${slowElapsed}ms, expected < 550ms`);
        assert.equal(slowTurn.action, 'context');
        assert.equal(slowTurn.audit.fallbackUsed, 'timeout-profile');
        assert.equal(slowSearchCalls, 1);

        // Wait for the in-flight search to land into the 6h cache (no second fetch!)
        await new Promise((r) => setTimeout(r, 320));
        assert.equal(slowSearchCalls, 1);

        const nextTurn = await recallSlow.recallForContext({
          cfg,
          sessionId: 's-slow',
          ovSessionId: 'cd-s-slow',
          text: '继续排查慢速检索',
          peerId: 'peer-slow',
          budgetMs: 250,
        });
        assert.equal(nextTurn.audit.source, 'cache-6h');
        assert.equal(nextTurn.audit.count, 1);
        assert.match(nextTurn.audit.triggerReason, /缓存兜底/);
        assert.equal(slowSearchCalls, 1);
      } finally {
        globalThis.cindy.fetch = savedFetch;
      }
    });

    await test('recall mcp fallback guides model on timeout, budget-guard, and remote errors without stale cache or noise', async () => {
      const cfg = normalizeConfig({
        endpoint: mock.baseUrl,
        account: 'mcp-acc',
        send_identity_headers: true,
        recall_query_filters: ['d:ignore-me'],
      });
      assert.equal(cfg.recallFallbackMode, 'mcp');
      const prewarm = new PrewarmManager();
      await prewarm.refresh(cfg, 'peer-mcp');
      const recall = new RecallManager(prewarm);

      // Seed a prior live search so cache would exist if cache fallback were wrongly used
      const warmHit = await recall.recallForContext({
        cfg,
        sessionId: 's-mcp',
        ovSessionId: 'cd-s-mcp',
        text: 'How did we configure OpenViking fallback?',
        peerId: 'peer-mcp',
        budgetMs: 1400,
      });
      assert.equal(warmHit.audit.source, 'search');
      assert.equal(warmHit.blocks.some((b) => b.id === 'openviking-mcp-fallback'), false);

      try {
        // 1. Timeout falls back to MCP hint (not cache-6h, not timeout-profile) and keeps prewarm profile
        mock.setSearchMode('slow-700');
        const timedOut = await recall.recallForContext({
          cfg,
          sessionId: 's-mcp',
          ovSessionId: 'cd-s-mcp',
          text: 'How did we configure OpenViking fallback?',
          peerId: 'peer-mcp',
          budgetMs: 360,
        });
        assert.equal(timedOut.action, 'context');
        assert.equal(timedOut.audit.source, 'none');
        assert.equal(timedOut.audit.fallbackUsed, 'mcp-fallback');
        assert.equal(timedOut.audit.memoryDelivered, false);
        assert.equal(timedOut.audit.count, 0);
        assert.match(timedOut.audit.triggerReason, /MCP/);
        assert.ok(timedOut.blocks.some((b) => b.id === 'openviking-profile'), 'prewarm profile should remain');
        const mcpBlock = timedOut.blocks.find((b) => b.id === 'openviking-mcp-fallback');
        assert.ok(mcpBlock, 'expected openviking-mcp-fallback block on timeout');
        assert.match(mcpBlock.text, /source="mcp-fallback"/);
        assert.match(mcpBlock.text, /ov_search/);
        assert.match(mcpBlock.text, /ov_read/);
        assert.equal(timedOut.blocks.some((b) => b.id === 'openviking-memory'), false, 'must not inject stale cache memory in mcp mode');

        // 2. Budget-guard falls back to MCP hint instead of serving cached memory
        mock.setSearchMode('ok');
        const budgetOut = await recall.recallForContext({
          cfg,
          sessionId: 's-mcp',
          ovSessionId: 'cd-s-mcp',
          text: 'How did we configure OpenViking fallback?',
          peerId: 'peer-mcp',
          budgetMs: 180,
        });
        assert.equal(budgetOut.action, 'context');
        assert.equal(budgetOut.audit.source, 'none');
        assert.equal(budgetOut.audit.fallbackUsed, 'mcp-fallback');
        assert.equal(budgetOut.audit.memoryDelivered, false);
        assert.ok(budgetOut.blocks.some((b) => b.id === 'openviking-mcp-fallback'));
        assert.equal(budgetOut.blocks.some((b) => b.id === 'openviking-memory'), false);

        // 3. Remote offline error (after /search + /recall + /find all fail) falls back to MCP hint
        mock.setSearchMode('offline');
        const offlineOut = await recall.recallForContext({
          cfg,
          sessionId: 's-mcp',
          ovSessionId: 'cd-s-mcp',
          text: 'Investigate remote outage fallback',
          peerId: 'peer-mcp',
          budgetMs: 1400,
        });
        assert.equal(offlineOut.action, 'context');
        assert.equal(offlineOut.audit.source, 'none');
        assert.equal(offlineOut.audit.fallbackUsed, 'mcp-fallback');
        assert.equal(offlineOut.audit.memoryDelivered, false);
        assert.ok(offlineOut.blocks.some((b) => b.id === 'openviking-mcp-fallback'));
        assert.equal(offlineOut.blocks.some((b) => b.id === 'openviking-memory'), false);

        // 4. Silence invariants: ack-skip, short-query, filter-skip, rewrite=no_relevant, and 403 NEVER emit MCP fallback
        mock.setSearchMode('ok');
        for (const [text, wantFallback] of [['ok', 'ack-skip'], ['a', 'short-query'], ['please ignore-me now', 'filter-skip']]) {
          const quiet = await recall.recallForContext({
            cfg,
            sessionId: 's-mcp',
            ovSessionId: 'cd-s-mcp',
            text,
            peerId: 'peer-mcp',
            budgetMs: 180,
          });
          assert.equal(quiet.audit.fallbackUsed, wantFallback);
          assert.equal(quiet.blocks.some((b) => b.id === 'openviking-mcp-fallback'), false, `must stay silent on ${wantFallback}`);
        }

        mock.setSearchMode('no-relevant');
        const noRel = await recall.recallForContext({
          cfg,
          sessionId: 's-mcp',
          ovSessionId: 'cd-s-mcp',
          text: 'General math question 2 plus 2',
          peerId: 'peer-mcp',
          budgetMs: 1400,
        });
        assert.equal(noRel.audit.source, 'search');
        assert.equal(noRel.blocks.some((b) => b.id === 'openviking-mcp-fallback'), false, 'no_relevant must not emit MCP fallback');

        mock.setSearchMode('denied');
        const denied = await recall.recallForContext({
          cfg,
          sessionId: 's-mcp',
          ovSessionId: 'cd-s-mcp',
          text: 'Auth failure must allow without fallback',
          peerId: 'peer-mcp',
          budgetMs: 1400,
        });
        assert.equal(denied.action, 'allow');
        assert.equal(denied.blocks.length, 0);
      } finally {
        mock.setSearchMode('ok');
      }
    });

    await test('recall mcp-only skips remote search with zero network calls and preserves silence invariants', async () => {
      const cfg = normalizeConfig({
        endpoint: mock.baseUrl,
        account: 'mcp-only-acc',
        send_identity_headers: true,
        recall_fallback_mode: 'mcp-only',
        recall_query_filters: ['d:ignore-me'],
      });
      const prewarm = new PrewarmManager();
      await prewarm.refresh(cfg, 'peer-mcp-only');
      const recall = new RecallManager(prewarm);

      const searchCallsBefore = mock.requests.filter((r) => r.url.startsWith('/api/v1/search/')).length;
      const res = await recall.recallForContext({
        cfg,
        sessionId: 's-mcp-only',
        ovSessionId: 'cd-s-mcp-only',
        text: 'Explain our deployment conventions for NAS',
        peerId: 'peer-mcp-only',
        budgetMs: 1400,
      });
      assert.equal(mock.requests.filter((r) => r.url.startsWith('/api/v1/search/')).length, searchCallsBefore, 'mcp-only must make zero remote search requests');
      assert.equal(res.action, 'context');
      assert.equal(res.audit.source, 'none');
      assert.equal(res.audit.fallbackUsed, 'mcp-only');
      assert.equal(res.audit.memoryDelivered, false);
      assert.equal(res.audit.count, 0);
      assert.match(res.audit.triggerReason, /MCP/);
      assert.ok(res.blocks.some((b) => b.id === 'openviking-profile'));
      const hintBlock = res.blocks.find((b) => b.id === 'openviking-mcp-fallback');
      assert.ok(hintBlock, 'expected openviking-mcp-fallback block in mcp-only mode');
      assert.match(hintBlock.text, /source="mcp-on-demand"/);
      assert.match(hintBlock.text, /ov_search/);
      assert.match(hintBlock.text, /ov_read/);
      assert.equal(res.blocks.some((b) => b.id === 'openviking-memory'), false);

      // Tight budget still stays mcp-only cleanly without network
      const tight = await recall.recallForContext({
        cfg,
        sessionId: 's-mcp-only',
        ovSessionId: 'cd-s-mcp-only',
        text: 'Check tight budget in mcp-only mode',
        peerId: 'peer-mcp-only',
        budgetMs: 120,
      });
      assert.equal(tight.audit.fallbackUsed, 'mcp-only');
      assert.ok(tight.blocks.some((b) => b.id === 'openviking-mcp-fallback'));
      assert.equal(mock.requests.filter((r) => r.url.startsWith('/api/v1/search/')).length, searchCallsBefore);

      // Silence invariants remain intact in mcp-only mode
      for (const [text, wantFallback] of [['ok', 'ack-skip'], ['a', 'short-query'], ['please ignore-me now', 'filter-skip']]) {
        const quiet = await recall.recallForContext({
          cfg,
          sessionId: 's-mcp-only',
          ovSessionId: 'cd-s-mcp-only',
          text,
          peerId: 'peer-mcp-only',
          budgetMs: 1400,
        });
        assert.equal(quiet.audit.fallbackUsed, wantFallback);
        assert.equal(quiet.blocks.some((b) => b.id === 'openviking-mcp-fallback'), false);
      }
      assert.equal(mock.requests.filter((r) => r.url.startsWith('/api/v1/search/')).length, searchCallsBefore);
    });

    await test('capture preserves the original queue across switches and requires confirmation for legacy rows', async () => {
      const first = normalizeConfig({ endpoint: mock.baseUrl, account: 'first', send_identity_headers: true });
      const second = { ...first, endpoint: 'https://other.invalid', account: 'second' };
      const rotated = { ...first, connectionIdentity: 'rotated' };
      const manager = new CaptureManager();
      const sessionId = 'capture-switch';
      await manager.handleHostEvent(first, {
        name: 'did-message-created',
        data: { sessionId, messageId: 'scoped', role: 'user', content: 'First server queue message', createdAt: Date.now() - 60000 },
      });
      const saved = JSON.parse(JSON.stringify(manager.pending));
      const restart = new CaptureManager();
      restart.hydrate({
        sessions: [manager.getSessionState(first, sessionId)],
        pending: [...saved, { ...saved[0], scope: '', msgKey: 'legacy', contentClean: 'Legacy queue message' }],
      });
      const sent = mock.batchedMessages.length;
      for (const other of [second, rotated]) {
        assert.equal((await restart.sweepIdleAndRetry(other, { startup: true })).swept, 0);
        assert.equal((await restart.retryPendingItem(other, saved[0].msgKey)).ok, false);
        await restart.flushAndForceCommit(other, sessionId);
        assert.equal(restart.getSessionStats(sessionId, other).sessionPausedMessages, 2);
      }
      assert.equal(mock.batchedMessages.length, sent);
      assert.equal((await restart.assignPendingItem(first, saved[0].msgKey)).ok, false);
      assert.equal((await restart.sweepIdleAndRetry(first)).swept, 1);
      assert.equal(mock.batchedMessages.length, sent + 1);
      assert.equal((await restart.retryPendingItem(first, 'legacy')).ok, false);
      assert.equal((await restart.assignPendingItem(first, 'legacy')).ok, true);
      assert.equal((await restart.retryPendingItem(first, 'legacy')).ok, true);
      assert.equal(restart.pending.length, 0);
    });

    await test('MCP closes the old address and ignores a late old session response', async () => {
      const first = normalizeConfig({ endpoint: 'https://first.invalid' });
      const second = normalizeConfig({ endpoint: 'https://second.invalid' });
      const live = globalThis.cindy.fetch;
      const seen = [];
      let reply;
      globalThis.cindy.fetch = (request) => {
        seen.push(request);
        if (request.method === 'DELETE') return Promise.resolve({ ok: true, status: 204 });
        return new Promise((resolve) => { reply = resolve; });
      };
      try {
        const mcp = new McpProxyClient();
        mcp.setConnection(first);
        mcp.mcpSessionId = 'old-session';
        const response = mcp.postJsonRpc(first, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
        mcp.setConnection(second);
        assert.equal(seen[1].url, 'https://first.invalid/mcp');
        assert.equal(seen[1].headers['mcp-session-id'], 'old-session');
        reply({ ok: true, status: 202, headers: { 'mcp-session-id': 'old-late-id' } });
        await assert.rejects(response, /连接已变更/);
        assert.equal(mcp.mcpSessionId, '');
      } finally {
        globalThis.cindy.fetch = live;
      }
    });

    await test('capture sanitizer strips injected blocks & triggers backfill + commits', async () => {
      const cleaned = sanitizeCapturedText('<openviking-context>secret loop</openviking-context>\n<system-reminder>hi</system-reminder>\nReal technical discussion about 25GbE NAS.');
      assert.equal(cleaned, 'Real technical discussion about 25GbE NAS.');
      assert.equal(shouldCaptureSanitizedText('收到', 'user').ok, false);
      assert.equal(shouldCaptureSanitizedText('/compact', 'user').ok, false);
      assert.equal(shouldCaptureSanitizedText(cleaned, 'user').ok, true);

      const persisted = [];
      const cap = new CaptureManager({ onPersist: (p) => persisted.push(p) });
      const cfg = normalizeConfig({ endpoint: mock.baseUrl, commit_token_threshold: 20000, idle_commit_minutes: 30 });

      // Dropped event backfills get_chat_history + captures new message
      await cap.handleHostEvent(cfg, {
        name: 'did-message-created',
        dropped: 2,
        data: {
          sessionId: 'sessA',
          messageId: 'm2',
          role: 'user',
          content: '<openviking-context>ignore</openviking-context>Please optimize Cindy OpenViking plugin recall latency.',
          createdAt: Date.now(),
          historyCursor: 'c2',
        },
      });
      assert.equal(mock.batchedMessages.some((b) => b.url.includes('cd-sessA')), false);
      assert.ok(persisted.length > 0);

      const beforeTurnCommit = mock.commits.length;
      await cap.handleHostEvent(cfg, { name: 'did-turn-end', data: { sessionId: 'sessA' } });
      assert.ok(mock.batchedMessages.some((b) => b.url.includes('cd-sessA')));
      assert.equal(mock.commits.length, beforeTurnCommit + 1);

      // Seam 5: structured tool_use & tool_result messages are captured as official { type: 'tool', ... } parts
      // and survive pending persistence/hydration cleanly
      await cap.handleHostEvent(cfg, {
        name: 'did-message-created',
        data: {
          sessionId: 'sessToolParts',
          messageId: 'tp-1',
          role: 'assistant',
          content: [
            { type: 'text', text: 'Checking git status now.' },
            { type: 'tool_use', id: 'call-git-1', name: 'Bash', input: { command: 'git status' } },
          ],
        },
      });
      await cap.handleHostEvent(cfg, {
        name: 'did-message-created',
        data: {
          sessionId: 'sessToolParts',
          messageId: 'tp-2',
          role: 'tool_result',
          content: [
            { type: 'tool_result', tool_use_id: 'call-git-1', name: 'Bash', output: 'On branch main\nnothing to commit', is_error: false },
          ],
        },
      });
      const savedToolPending = JSON.parse(JSON.stringify(cap.pending.filter((m) => m.sessionId === 'sessToolParts')));
      assert.equal(savedToolPending.length, 2);
      assert.ok(Array.isArray(savedToolPending[0].parts), 'expected structured parts array on pending item');
      const rehydratedCap = new CaptureManager();
      rehydratedCap.hydrate({
        sessions: [JSON.parse(JSON.stringify(cap.getSessionState(cfg, 'sessToolParts')))],
        pending: savedToolPending,
      });
      await rehydratedCap.handleHostEvent(cfg, { name: 'did-turn-end', data: { sessionId: 'sessToolParts' } });
      const toolBatch = mock.batchedMessages.findLast((b) => b.url.includes('cd-sessToolParts'));
      assert.ok(toolBatch && toolBatch.messages.length === 2);
      assert.deepEqual(toolBatch.messages[0].parts, [
        { type: 'text', text: 'Checking git status now.' },
        { type: 'tool', tool_id: 'call-git-1', tool_name: 'Bash', tool_status: 'running', tool_input: { command: 'git status' } },
      ]);
      assert.deepEqual(toolBatch.messages[1].parts, [
        { type: 'tool', tool_id: 'call-git-1', tool_name: 'Bash', tool_status: 'completed', tool_output: 'On branch main\nnothing to commit' },
      ]);

      // Review regression: captureFilters s/.../.../ redacts structured tool_input & tool_output on the wire,
      // and d/.../ drops tool_result matching output
      const filterCapCfg = normalizeConfig({
        endpoint: mock.baseUrl,
        capture_filters: ['s/SECRET_TOKEN/[REDACTED]/g', 'd/DROP_THIS_OUTPUT/'],
      });
      const filterCap = new CaptureManager();
      await filterCap.handleHostEvent(filterCapCfg, {
        name: 'did-message-created',
        data: {
          sessionId: 'sessToolFilter',
          messageId: 'tf-1',
          role: 'assistant',
          content: [
            { type: 'text', text: 'Using SECRET_TOKEN for deploy' },
            { type: 'tool_use', id: 'call-sec-1', name: 'Bash', input: { command: 'curl -H SECRET_TOKEN https://example.com' } },
          ],
        },
      });
      await filterCap.handleHostEvent(filterCapCfg, {
        name: 'did-message-created',
        data: {
          sessionId: 'sessToolFilter',
          messageId: 'tf-2',
          role: 'tool_result',
          content: [
            { type: 'tool_result', tool_use_id: 'call-sec-1', name: 'Bash', output: 'Returned SECRET_TOKEN ok' },
          ],
        },
      });
      await filterCap.handleHostEvent(filterCapCfg, {
        name: 'did-message-created',
        data: {
          sessionId: 'sessToolFilter',
          messageId: 'tf-3',
          role: 'tool_result',
          content: [
            { type: 'tool_result', tool_use_id: 'call-sec-2', name: 'Bash', output: 'DROP_THIS_OUTPUT noisy dump' },
          ],
        },
      });
      await filterCap.handleHostEvent(filterCapCfg, { name: 'did-turn-end', data: { sessionId: 'sessToolFilter' } });
      const filteredToolBatch = mock.batchedMessages.findLast((b) => b.url.includes('cd-sessToolFilter'));
      assert.equal(filteredToolBatch.messages.length, 2, 'DROP_THIS_OUTPUT tool_result must be dropped by captureFilters');
      assert.equal(filteredToolBatch.messages[0].parts[0].text, 'Using [REDACTED] for deploy');
      assert.equal(filteredToolBatch.messages[0].parts[1].tool_input.command, 'curl -H [REDACTED] https://example.com');
      assert.equal(filteredToolBatch.messages[1].parts[0].tool_output, 'Returned [REDACTED] ok');

      // Round-2 review regressions: boolean error flag preserves content, whitespace in tool_input/tool_output is preserved,
      // and text part emptied by s/// rule is omitted from parts
      const wsCapCfg = normalizeConfig({
        endpoint: mock.baseUrl,
        capture_filters: ['s/SECRET_TOKEN/[REDACTED]/g', 's/^ONLY_SECRET$//'],
      });
      const wsCap = new CaptureManager();
      await wsCap.handleHostEvent(wsCapCfg, {
        name: 'did-message-created',
        data: {
          sessionId: 'sessToolWs',
          messageId: 'tw-1',
          role: 'assistant',
          content: [
            { type: 'text', text: 'ONLY_SECRET' },
            { type: 'tool_use', id: 'call-ws-1', name: 'Edit', input: { new_string: '  const key = SECRET_TOKEN;\n' } },
          ],
        },
      });
      await wsCap.handleHostEvent(wsCapCfg, {
        name: 'did-message-created',
        data: {
          sessionId: 'sessToolWs',
          messageId: 'tw-2',
          role: 'tool_result',
          content: [
            { type: 'tool_result', tool_use_id: 'call-ws-1', name: 'Edit', error: true, content: 'Error:\n  actual stderr line' },
          ],
        },
      });
      await wsCap.handleHostEvent(wsCapCfg, { name: 'did-turn-end', data: { sessionId: 'sessToolWs' } });
      const wsToolBatch = mock.batchedMessages.findLast((b) => b.url.includes('cd-sessToolWs'));
      assert.equal(wsToolBatch.messages.length, 2);
      assert.equal(wsToolBatch.messages[0].parts.length, 1, 'text part emptied by s/// must be omitted');
      assert.equal(wsToolBatch.messages[0].parts[0].type, 'tool');
      assert.equal(wsToolBatch.messages[0].parts[0].tool_input.new_string, '  const key = [REDACTED];\n');
      assert.equal(wsToolBatch.messages[1].parts[0].tool_status, 'error');
      assert.equal(wsToolBatch.messages[1].parts[0].tool_output, 'Error:\n  actual stderr line');

      // A successful threshold commit leaves nothing for compaction or archive.
      const commitsBefore = mock.commits.length;
      await cap.handleHostEvent(cfg, {
        name: 'did-native-recovery',
        data: { sessionId: 'sessA', engine: 'claude-code', nativeEvent: 'PreCompact' },
      });
      await cap.handleHostEvent(cfg, { name: 'did-session-archived', data: { sessionId: 'sessA' } });
      await cap.handleHostEvent(cfg, { name: 'did-task-state-changed', data: { sessionId: 'sessA', state: { status: 'archived' } } });
      assert.equal(mock.commits.length, commitsBefore);

      // Idle TTL commit sweep commits stale active session
      const st = cap.ensureSessionState('sessIdle', {}, connectionScope(cfg));
      st.estPendingTokens = 150;
      st.lastActivityAt = Date.now() - 35 * 60 * 1000;
      assert.equal((await cap.sweepIdleAndRetry(cfg)).committed, 0);
      const sweepRes = await cap.sweepIdleAndRetry(cfg, { startup: true });
      assert.equal(sweepRes.committed, 1);

      // Periodic sweep flushes stale unattempted (attempts === 0) items older than 30s without requiring manual click
      await cap.handleHostEvent(cfg, {
        name: 'did-message-created',
        data: { sessionId: 'sessStale', messageId: 'stale-1', role: 'assistant', content: 'Stale unattempted message waiting without turn-end', createdAt: Date.now() - 40000 },
      });
      await cap.handleHostEvent(cfg, {
        name: 'did-message-created',
        data: { sessionId: 'sessFresh', messageId: 'fresh-1', role: 'assistant', content: 'Brand new message just created in current turn', createdAt: Date.now() },
      });
      const periodicSweep = await cap.sweepIdleAndRetry(cfg);
      assert.equal(periodicSweep.swept, 1);
      assert.equal(cap.getSessionStats('sessStale').sessionPendingMessages, 0);
      assert.equal(cap.getSessionStats('sessFresh').sessionPendingMessages, 1);

      await cap.handleHostEvent(cfg, {
        name: 'did-message-created',
        data: { sessionId: 'sessRetry', messageId: 'retry-1', role: 'user', content: 'Verify no partial commit on failed upload' },
      });
      const beforeFailedUpload = mock.commits.length;
      mock.setFailBatch(true);
      try {
        const deferred = await cap.flushAndForceCommit(cfg, 'sessRetry');
        assert.equal(deferred.ok, false);
        assert.equal(deferred.pending, 1);
        assert.equal(mock.commits.length, beforeFailedUpload);
        assert.equal(cap.getSessionStats('sessRetry').sessionPendingMessages, 1);
      } finally {
        mock.setFailBatch(false);
      }

      const noCommitBefore = mock.commits.length;
      await cap.handleHostEvent(cfg, {
        name: 'did-message-created',
        data: { sessionId: 'sessRejected', messageId: 'rejected-1', role: 'user', content: 'Persist this distinct message across a rejected upload.' },
      });
      mock.setFailBatch(401);
      try {
        const first = await cap.flushAndForceCommit(cfg, 'sessRejected');
        assert.equal(first.ok, false);
        assert.equal(first.pending, 1);
        const saved = JSON.parse(JSON.stringify(cap.pending.filter((item) => item.sessionId === 'sessRejected')));
        assert.equal(saved.length, 1);
        const restarted = new CaptureManager();
        restarted.hydrate({ sessions: [JSON.parse(JSON.stringify(first.session))], pending: saved });
        await restarted.handleHostEvent(cfg, { name: 'did-session-archived', data: { sessionId: 'sessRejected' } });
        assert.ok(restarted.pending.some((item) => item.messageId === 'rejected-1'));
        assert.equal(mock.commits.length, noCommitBefore);
        mock.setFailBatch(false);
        const retry = await restarted.flushAndForceCommit(cfg, 'sessRejected');
        assert.equal(retry.ok, true);
        assert.equal(restarted.getSessionStats('sessRejected').sessionPendingMessages, 0);
        assert.equal(mock.commits.length, noCommitBefore + 1);
        assert.equal(mock.batchedMessages.filter((batch) => batch.url.includes('sessRejected')).length, 1);
      } finally {
        mock.setFailBatch(false);
      }

      // Permanent 400 on one message quarantines ONLY that message, uploads siblings, and unblocks session commits
      const commitsBeforePoison = mock.commits.length;
      await cap.handleHostEvent(cfg, {
        name: 'did-message-created',
        data: { sessionId: 'sessPoison', messageId: 'p-1', role: 'user', content: 'This [poison-400] payload triggers HTTP 400.' },
      });
      await cap.handleHostEvent(cfg, {
        name: 'did-message-created',
        data: { sessionId: 'sessPoison', messageId: 'p-2', role: 'assistant', content: 'Valid sibling reply that should still upload and commit cleanly.' },
      });
      await cap.handleHostEvent(cfg, { name: 'did-turn-end', data: { sessionId: 'sessPoison' } });
      const poisonStats = cap.getSessionStats('sessPoison', cfg);
      assert.equal(poisonStats.sessionHeldMessages, 1);
      assert.equal(poisonStats.sessionActivePendingMessages, 0);
      assert.equal(mock.commits.length, commitsBeforePoison + 1);
      assert.equal(mock.batchedMessages.some((b) => b.url.includes('sessPoison') && b.messages.some((m) => m.parts[0].text.includes('Valid sibling'))), true);

      // Hydrating preserved held state must not block archived/manual commit or subsequent valid messages
      const highThresholdCfg = { ...cfg, commitTokenThreshold: 50000 };
      await cap.handleHostEvent(highThresholdCfg, {
        name: 'did-message-created',
        data: { sessionId: 'sessPoison', messageId: 'p-3', role: 'user', content: 'Follow-up valid message after a quarantined 400 item.' },
      });
      await cap.handleHostEvent(highThresholdCfg, { name: 'did-turn-end', data: { sessionId: 'sessPoison' } });
      const afterFollowup = cap.getSessionStats('sessPoison', cfg);
      assert.ok(afterFollowup.currentSession.estPendingTokens > 0);
      const savedPoison = JSON.parse(JSON.stringify(cap.pending.filter((m) => m.sessionId === 'sessPoison')));
      assert.equal(savedPoison[0].lastStatus, 400);
      assert.ok(savedPoison[0].heldAt > 0);
      const rehydratedPoison = new CaptureManager();
      rehydratedPoison.hydrate({ sessions: [JSON.parse(JSON.stringify(afterFollowup.currentSession))], pending: savedPoison });
      const archiveCommit = await rehydratedPoison.flushAndForceCommit(cfg, 'sessPoison', { reason: 'manual-ui' });
      assert.equal(archiveCommit.ok, true);
      assert.equal(archiveCommit.held, 1);
      assert.equal(mock.commits.length, commitsBeforePoison + 2);

      // Failed manual retry keeps item held; discard removes it cleanly
      const retryFail = await rehydratedPoison.retryPendingItem(cfg, savedPoison[0].msgKey);
      assert.equal(retryFail.ok, false);
      assert.equal(retryFail.held, true);
      const discarded = await rehydratedPoison.discardPendingItem(savedPoison[0].msgKey);
      assert.equal(discarded.ok, true);
      assert.equal(rehydratedPoison.getSessionStats('sessPoison').sessionPendingMessages, 0);
      assert.equal(sanitizeCapturedText('正文回复\n\n<sub>OpenViking · 注入 3 条 · 读取 1 次</sub>'), '正文回复');
    });

    await test('live spawned node/worker.cjs handles JSON-RPC + MCP proxy + UI state', async () => {
      const workerPath = path.join(PLUGIN_DIR, 'node', 'worker.cjs');
      // Spawn worker with an injected preload evaluating globalThis.cindy mock over stdio cleanly
      const preload = `
        const http = require('node:http');
        globalThis.cindy = {
          fetch: async ({ url, method = 'GET', headers = {}, body, timeoutMs = 5000 }) => {
            const resp = await fetch(url, { method, headers, body });
            const text = await resp.text();
            const hdrObj = {};
            resp.headers.forEach((v, k) => { hdrObj[k] = v; });
            return { ok: true, status: resp.status, headers: hdrObj, body: text };
          },
          host: { call: async (_host, _tool, args) => ({
            content: [{ type: 'text', text: JSON.stringify({ messages: args.from ? [
              { id: 'different-row', clientId: 'wrong-client', agentMeta: { turnCompleted: true } },
              { id: 'progress-1', clientId: 'progress-client', agentMeta: { assistantPhase: 'commentary' } },
              { id: 'citation-1', clientId: 'citation-client', agentMeta: { assistantPhase: 'final_answer', turnCompleted: true } },
            ] : [] }) }]
          }) }
        };
        require(${JSON.stringify(workerPath)});
      `;
      const child = spawn(process.execPath, ['-e', preload], { stdio: ['pipe', 'pipe', 'pipe'] });
      const pending = new Map();
      const notifications = [];
      let buf = '';
      child.stdout.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          if (msg.id != null && pending.has(msg.id)) {
            const { resolve, reject } = pending.get(msg.id);
            pending.delete(msg.id);
            if (msg.error) reject(new Error(msg.error.message));
            else resolve(msg.result);
          } else if (msg.id == null && msg.method) {
            notifications.push(msg);
          }
        }
      });

      let rpcId = 1;
      const rpc = (method, params) => new Promise((resolve, reject) => {
        const id = rpcId++;
        pending.set(id, { resolve, reject });
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });

      const beforeWarmup = mock.requests.length;
      const initRes = await rpc('ov/init', { config: { endpoint: mock.baseUrl, recall_timeout_ms: 1500 } });
      assert.equal(initRes.ok, true);
      await rpc('ov/hydrate', { startup: false, sessions: [], pending: [], sessionPolicies: [] });

      const warmDeadline = Date.now() + 1500;
      while (!mock.requests.slice(beforeWarmup).some((request) => request.body?.method === 'tools/list') && Date.now() < warmDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.ok(mock.requests.slice(beforeWarmup).some((request) => request.body?.method === 'tools/list'));

      const healthRes = await rpc('ov/probe-health', {});
      assert.equal(healthRes.ok, true);

      // Sending a host event after health check must NOT flip statusbar summary to connected:false
      notifications.length = 0;
      await rpc('ov/host-event', {
        name: 'did-message-created',
        data: { sessionId: 'abc', messageId: 'm-live-1', role: 'user', content: 'Checking OpenViking persistence' },
      });
      const statusNotif = notifications.find((n) => n.method === 'ov/status-summary');
      assert.ok(statusNotif);
      assert.equal(statusNotif.params.connected, true);

      // refreshHealth:false after prior probe should keep cached ok:true instead of null ("未连通")
      const uiStateCached = await rpc('ov/ui-state', { sessionId: 'abc', refreshHealth: false });
      assert.equal(uiStateCached.structuredContent.health.ok, true);
      assert.equal(uiStateCached.structuredContent.health.cached, true);

      const localDirectory = makeTempDir('ov-locality-test-');
      const configPath = path.join(localDirectory, '.openviking');
      fs.mkdirSync(configPath);
      const peerFile = path.join(configPath, 'workspace.json');
      try {
        fs.writeFileSync(peerFile, JSON.stringify({ version: 1, peer: { id: 'matched-local-directory' } }));
        const local = await rpc('ov/ui-state', { fast: true, workingDir: localDirectory, workdirIsLocal: true });
        const remote = await rpc('ov/ui-state', { fast: true, workingDir: localDirectory, workdirIsLocal: false });
        assert.equal(local.structuredContent.workspace.peerId, 'matched-local-directory');
        assert.equal(local.structuredContent.workspace.source.includes('file:'), false);
        assert.equal(local.structuredContent.workspace.source.includes(localDirectory), false);
        assert.equal('root' in local.structuredContent.workspace, false);
        assert.equal(remote.structuredContent.workspace.peerId, '');
        assert.equal(remote.structuredContent.workspace.source, 'remote-skipped');
      } finally {
        fs.rmSync(peerFile, { force: true });
        fs.rmdirSync(configPath);
        fs.rmdirSync(localDirectory);
      }

      const searchTool = await rpc('ov/tool', { tool: 'ov_search', args: { query: 'NAS Cindy', mode: 'context' }, sessionContext: { session_id: 'abc' } });
      assert.equal(searchTool.structuredContent.mockTool, 'search');
      assert.equal(searchTool.structuredContent.args.mode, 'context');
      assert.equal('read_content' in searchTool.structuredContent.args, false);
      assert.equal('target_uri' in searchTool.structuredContent.args, false);

      const scopedSearch = await rpc('ov/tool', { tool: 'ov_search', args: { query: 'NAS Cindy', target_uri: 'viking://~/resources' } });
      assert.equal(scopedSearch.structuredContent.args.mode, 'list');
      assert.equal(scopedSearch.structuredContent.args.read_content, true);
      assert.equal(scopedSearch.structuredContent.args.target_uri, 'viking://~/resources');

      const rememberTool = await rpc('ov/tool', { tool: 'ov_remember', args: { content: 'Always backup SQLite via Cindy library gate' } });
      assert.equal(rememberTool.structuredContent.mockTool, 'remember');
      assert.equal(rememberTool.structuredContent.args.messages[0].role, 'user');

      const rememberCreate = await rpc('ov/tool', {
        tool: 'ov_remember',
        args: { uri: 'viking://user/default/resources/proj/notes/new-note.md', content: 'First line' },
      });
      assert.equal(rememberCreate.structuredContent.mockTool, 'write');
      assert.equal(rememberCreate.structuredContent.args.mode, 'replace');

      const doctorTool = await rpc('ov/tool', { tool: 'call_tool', args: { name: 'ov_doctor', args: {} }, sessionContext: { session_id: 'abc' } });
      assert.equal(doctorTool.structuredContent.health.ok, true);
      assert.equal(doctorTool.structuredContent.mcp.sessionActive, true);
      assert.ok(doctorTool.structuredContent.mcp.cachedToolCount >= 6);
      assert.equal(doctorTool.structuredContent.engineMatrix.length, 4);

      const uiState = await rpc('ov/ui-state', { sessionId: 'abc', refreshHealth: true });
      assert.equal(uiState.structuredContent.findings.length >= 4, true);

      const uiStateFast = await rpc('ov/ui-state', { sessionId: 'abc', refreshHealth: false, fast: true });
      assert.equal(uiStateFast.structuredContent.health.ok, true);
      assert.equal(uiStateFast.structuredContent.health.cached, true);
      assert.equal(uiStateFast.structuredContent.findings.length >= 4, true);

      mock.setSearchMode('oversized');
      const recall = await rpc('ov/recall-context', { sessionId: 'abc', text: 'Recall NAS Cindy setup' });
      mock.setSearchMode('ok');
      const beforeVerdict = await rpc('ov/ui-state', { sessionId: 'abc', fast: true });
      assert.equal(beforeVerdict.structuredContent.lastRecall, null);
      const wait = rpc('ov/ui-state', {
        sessionId: 'abc', fast: true, waitAfter: beforeVerdict.structuredContent.revision,
      });
      const wake = await Promise.race([wait.then(() => true), new Promise((resolve) => setTimeout(() => resolve(false), 80))]);
      assert.equal(wake, false);
      await rpc('ov/record-recall-audit', { audit: recall.audit });
      const changed = await wait;
      assert.notEqual(changed.structuredContent.revision, beforeVerdict.structuredContent.revision);
      assert.equal(changed.structuredContent.lastRecall.ts, recall.audit.ts);
      await rpc('ov/tool', { tool: 'ov_search', args: { query: 'Confirm NAS setup' }, sessionContext: { session_id: 'abc' } });
      for (const messageId of ['progress-1', 'unknown-row']) {
        await rpc('ov/host-event', {
          name: 'did-message-created',
          data: {
            sessionId: 'abc', messageId, role: 'assistant',
            content: `Checking [${recall.audit.items[0].uri}]`, createdAt: new Date().toISOString(),
          },
        });
      }
      const afterProgress = await rpc('ov/ui-state', { sessionId: 'abc', fast: true });
      assert.notEqual(afterProgress.structuredContent.lastRecall.replyObserved, true);
      assert.equal(notifications.some((event) => event.method === 'ov/turn-footer'), false);
      await rpc('ov/host-event', {
        name: 'did-message-created',
        data: {
          sessionId: 'abc', messageId: 'citation-1', role: 'assistant',
          content: `Cited [${recall.audit.items[0].uri}]`, createdAt: new Date().toISOString(),
        },
      });
      const cited = await rpc('ov/ui-state', { sessionId: 'abc', fast: true });
      assert.deepEqual(cited.structuredContent.lastRecall.items[0].referenceEvidence, ['reply']);
      assert.equal(cited.structuredContent.lastRecall.replyObserved, true);
      const footer = notifications.find((event) => event.method === 'ov/turn-footer');
      assert.equal(footer.params.clientId, 'citation-client');
      assert.match(footer.params.title, /注入 2 条/);
      assert.match(footer.params.title, /明确引用 1 条/);
      assert.match(footer.params.title, /读取 1 次/);

      const uiSearch = await rpc('ov/ui-action', { action: 'search', query: 'OpenViking', category: 'memories' });
      assert.ok(Array.isArray(uiSearch.structuredContent.items) && uiSearch.structuredContent.items.length >= 1);
      assert.equal(uiSearch.structuredContent.items[0].uri, 'viking://user/test-user/memories/entities/openviking 记忆插件.md');
      assert.equal(uiSearch.structuredContent.items[0].score, 0.52);

      const uiList = await rpc('ov/ui-action', { action: 'list', category: 'memories' });
      assert.ok(Array.isArray(uiList.structuredContent.items) && uiList.structuredContent.items.length === 2);

      const uiRemember = await rpc('ov/ui-action', { action: 'remember', content: 'UI remember regression test' });
      assert.notEqual(uiRemember.isError, true);
      assert.equal(uiRemember.structuredContent.mockTool, 'remember');

      await rpc('ov/hydrate', {
        sessions: [],
        pending: [{
          msgKey: 'legacy-ui-assign',
          scope: '',
          sessionId: 'abc',
          messageId: 'legacy-m1',
          role: 'user',
          contentClean: 'Legacy message bound via UI action',
          contentHash: 'hash-legacy-ui-assign',
          peerId: '',
          createdAt: Date.now() - 60000,
          attempts: 0,
          nextRetryAt: 0,
        }],
        audits: [],
        startup: false,
      });
      const uiAssign = await rpc('ov/ui-action', { action: 'assign_pending', msgKey: 'legacy-ui-assign', sessionId: 'abc' });
      assert.notEqual(uiAssign.isError, true);
      assert.equal(uiAssign.structuredContent.ok, true);
      assert.equal(uiAssign.structuredContent.uploaded, true);

      // Per-session recall & capture independent policy toggles
      const setOff = await rpc('ov/ui-action', {
        action: 'set_session_policy',
        sessionId: 'policy-sess',
        recallEnabled: false,
        captureEnabled: false,
      });
      assert.notEqual(setOff.isError, true);
      assert.equal(setOff.structuredContent.policy.recallEnabled, false);
      assert.equal(setOff.structuredContent.policy.captureEnabled, false);
      const blockedRecall = await rpc('ov/recall-context', { sessionId: 'policy-sess', text: 'Should bypass recall completely' });
      assert.equal(blockedRecall.action, 'allow');
      assert.equal(blockedRecall.blocks.length, 0);
      const blockedSearch = await rpc('ov/search-memory', { sessionId: 'policy-sess', query: 'Should bypass search' });
      assert.equal(blockedSearch.action, 'allow');
      assert.equal(blockedSearch.entries.length, 0);
      await rpc('ov/host-event', {
        name: 'did-message-created',
        data: { sessionId: 'policy-sess', messageId: 'p-skip-1', role: 'user', content: 'Must not enqueue when capture disabled' },
      });
      const policyState = await rpc('ov/ui-state', { sessionId: 'policy-sess', fast: true });
      assert.equal(policyState.structuredContent.sessionPolicy.recallEnabled, false);
      assert.equal(policyState.structuredContent.sessionPolicy.captureEnabled, false);
      assert.equal(policyState.structuredContent.pendingQueue.length, 0);
      assert.ok(policyState.structuredContent.sessionsOverview.some((s) => s.sessionId === 'policy-sess' && s.captureEnabled === false));
      const setDefault = await rpc('ov/ui-action', {
        action: 'set_session_policy',
        sessionId: 'policy-sess',
        recallEnabled: null,
        captureEnabled: null,
      });
      assert.equal(setDefault.structuredContent.policy.recallEnabled, null);
      assert.equal(setDefault.structuredContent.policy.captureEnabled, null);

      // Sync & persist session title/metadata on tracked sessions
      const syncMetaRes = await rpc('ov/sync-session-metadata', {
        entries: [{ sessionId: 'abc', title: 'Archived Title From History', workdir: '/srv/archived', engine: 'acp' }],
      });
      assert.equal(syncMetaRes.ok, true);
      assert.equal(syncMetaRes.updated, 1);
      const afterMetaState = await rpc('ov/ui-state', { sessionId: 'abc', fast: true });
      assert.equal(afterMetaState.structuredContent.sessionsOverview.find((s) => s.sessionId === 'abc').title, 'Archived Title From History');
      assert.equal(afterMetaState.structuredContent.recentSessions.find((s) => s.sessionId === 'abc').title, 'Archived Title From History');

      // Active hint tracking: did-task-state-changed object { status } must transition running true -> false (not [object Object])
      await rpc('ov/host-event', { name: 'did-task-state-changed', data: { sessionId: 'state-obj-sess', state: { status: 'running' }, title: 'Object State Task' } });
      const runningHintRes = await rpc('ov/active-hint', {});
      assert.equal(runningHintRes.ok, true);
      assert.equal(runningHintRes.activeHint.sessionId, 'state-obj-sess');
      assert.equal(runningHintRes.activeHint.running, true);
      assert.equal(typeof runningHintRes.summary, 'object');
      await rpc('ov/host-event', { name: 'did-task-state-changed', data: { sessionId: 'state-obj-sess', state: { status: 'completed' } } });
      const completedHintRes = await rpc('ov/active-hint', {});
      assert.equal(completedHintRes.activeHint.running, false);

      // did-task-state-changed with usage-limit / errored clears running flag cleanly
      await rpc('ov/host-event', { name: 'did-task-state-changed', data: { sessionId: 'state-obj-sess', state: { status: 'running' } } });
      assert.equal((await rpc('ov/active-hint', {})).activeHint.running, true);
      await rpc('ov/host-event', { name: 'did-task-state-changed', data: { sessionId: 'state-obj-sess', state: { status: 'usage-limit' } } });
      assert.equal((await rpc('ov/active-hint', {})).activeHint.running, false);

      // did-session-switched MUST bump panelVersion and wake a blocked ov/ui-state waitAfter waiter immediately
      const beforeSwitchState = await rpc('ov/ui-state', { sessionId: 'state-obj-sess', fast: true });
      const revBeforeSwitch = beforeSwitchState.structuredContent.revision;
      assert.equal(beforeSwitchState.structuredContent.working, false);
      const switchWaitStart = Date.now();
      const switchWaitPromise = rpc('ov/ui-state', { sessionId: 'state-obj-sess', fast: true, waitAfter: revBeforeSwitch });
      await new Promise((r) => setTimeout(r, 30));
      await rpc('ov/host-event', { name: 'did-session-switched', data: { sessionId: 'switched-sess-2', title: 'Switched Session' } });
      const afterSwitchState = await switchWaitPromise;
      assert.ok(Date.now() - switchWaitStart < 2000, 'did-session-switched should wake local panel waiters immediately');
      assert.notEqual(afterSwitchState.structuredContent.unchanged, true);
      assert.notEqual(afterSwitchState.structuredContent.revision, revBeforeSwitch);
      assert.equal(afterSwitchState.structuredContent.activeHint.sessionId, 'switched-sess-2');

      // Non-/health slow API calls (e.g. /search) must NOT overwrite a real /health latencyMs
      const cleanHealth = await rpc('ov/probe-health', {});
      assert.equal(cleanHealth.ok, true);
      const baselineHealthLatency = cleanHealth.latencyMs;
      mock.setSearchMode('slow-250');
      await rpc('ov/recall-context', { sessionId: 'health-lat-sess', text: 'Check health latency isolation', budgetMs: 1200 });
      mock.setSearchMode('ok');
      const stateAfterSlowSearch = await rpc('ov/ui-state', { sessionId: 'health-lat-sess', fast: true, refreshHealth: false });
      assert.equal(stateAfterSlowSearch.structuredContent.health.latencyMs, baselineHealthLatency);

      // Absolute deadlineAt caps recallForContext budget when inbound IPC transit eats time
      mock.setSearchMode('slow-600');
      const dlStart = Date.now();
      const dlRes = await rpc('ov/recall-context', {
        sessionId: 'deadline-at-sess',
        text: 'Check worker deadlineAt cap',
        budgetMs: 1400,
        deadlineAt: dlStart + 320,
      });
      mock.setSearchMode('ok');
      const dlElapsed = Date.now() - dlStart;
      assert.ok(dlElapsed < 480, `expected deadlineAt to cap worker recall under 480ms, took ${dlElapsed}ms`);
      assert.equal(dlRes.audit.fallbackUsed, 'mcp-fallback');
      assert.ok(dlRes.blocks.some((b) => b.id === 'openviking-mcp-fallback'));

      // Seam 3: did-session-switched triggers background workspace peerId prewarm and timeout-degraded recall includes it
      const peerWsDir = makeTempDir('ov-peer-prewarm-');
      fs.mkdirSync(path.join(peerWsDir, '.openviking'), { recursive: true });
      fs.writeFileSync(path.join(peerWsDir, '.openviking', 'workspace.json'), JSON.stringify({ version: 1, peer: { id: 'peer-alpha' } }));
      try {
        await rpc('ov/host-event', {
          name: 'did-session-switched',
          data: { sessionId: 'peer-alpha-sess', title: 'Peer Alpha', workdir: peerWsDir, workdirIsLocal: true },
        });
        await new Promise((r) => setTimeout(r, 80));
        mock.setSearchMode('slow-600');
        const peerDlStart = Date.now();
        const peerDegraded = await rpc('ov/recall-context', {
          sessionId: 'peer-alpha-sess',
          workdir: peerWsDir,
          workdirIsLocal: true,
          text: 'Unique workspace query without cache hit',
          budgetMs: 1400,
          deadlineAt: peerDlStart + 310,
        });
        mock.setSearchMode('ok');
        assert.equal(peerDegraded.action, 'context');
        assert.equal(peerDegraded.audit.fallbackUsed, 'mcp-fallback');
        const profileBlock = peerDegraded.blocks.find((b) => b.id === 'openviking-profile');
        assert.ok(profileBlock && profileBlock.text.includes('<workspace-memories peer="peer-alpha">'), 'expected timeout-degraded recall to include workspace prewarm block');
        assert.match(profileBlock.text, /peer-alpha-entities\.md/);
        assert.ok(peerDegraded.blocks.some((b) => b.id === 'openviking-mcp-fallback'), 'expected timeout-degraded recall to include MCP fallback hint');
      } finally {
        fs.rmSync(peerWsDir, { recursive: true, force: true });
      }

      // Seam 4: MCP uses protocolVersion 2025-06-18, exposes session_history with auto-filled cd-<sessionId>,
      // and injects a one-shot <openviking-context source="session-history"> pointer after compaction
      const initReq = mock.requests.findLast((r) => r.url === '/mcp' && r.body?.method === 'initialize');
      assert.equal(initReq?.body?.params?.protocolVersion, '2025-06-18');
      const searchCatTools = await rpc('ov/tool', { tool: 'list_tools', args: { category: 'search' } });
      assert.ok(searchCatTools.structuredContent.tools.some((t) => t.name === 'session_history'), 'expected session_history in search category');
      const shCall = await rpc('ov/tool', {
        tool: 'call_tool',
        args: { name: 'session_history', args: { action: 'search', query: 'timeout' } },
        sessionContext: { session_id: 'hist-sess-1' },
      });
      assert.equal(shCall.isError, undefined);
      assert.equal(shCall.structuredContent.mockTool, 'session_history');
      assert.equal(shCall.structuredContent.args.session, 'cd-hist-sess-1');

      await rpc('ov/host-event', {
        name: 'did-native-recovery',
        data: { sessionId: 'hist-sess-1', nativeEvent: 'PreCompact' },
      });
      const afterCompactRecall = await rpc('ov/recall-context', {
        sessionId: 'hist-sess-1',
        text: 'Continue after compaction',
        budgetMs: 1400,
      });
      const histPointerBlock = afterCompactRecall.blocks.find((b) => b.id === 'openviking-session-history');
      assert.ok(histPointerBlock, 'expected one-shot session-history pointer block after compaction');
      assert.match(histPointerBlock.text, /<openviking-context source="session-history">/);
      assert.match(histPointerBlock.text, /cd-hist-sess-1/);
      assert.match(histPointerBlock.text, /session_history/);
      const secondRecallAfterCompact = await rpc('ov/recall-context', {
        sessionId: 'hist-sess-1',
        text: 'Second turn after compaction',
        budgetMs: 1400,
      });
      assert.equal(secondRecallAfterCompact.blocks.some((b) => b.id === 'openviking-session-history'), false);

      // Review regression: session with captureEnabled === false must NOT receive compaction session-history pointer
      await rpc('ov/ui-action', { action: 'set_session_policy', sessionId: 'hist-nocap-sess', captureEnabled: false });
      await rpc('ov/host-event', {
        name: 'did-native-recovery',
        data: { sessionId: 'hist-nocap-sess', nativeEvent: 'PreCompact' },
      });
      const noCapAfterCompact = await rpc('ov/recall-context', {
        sessionId: 'hist-nocap-sess',
        text: 'Continue without capture enabled',
        budgetMs: 1400,
      });
      assert.equal(noCapAfterCompact.blocks.some((b) => b.id === 'openviking-session-history'), false);

      // Round-2 review regression: pending compaction pointer is consumed even when recallEnabled === false so it cannot fire belatedly
      await rpc('ov/host-event', {
        name: 'did-native-recovery',
        data: { sessionId: 'hist-off-then-on', nativeEvent: 'PreCompact' },
      });
      await rpc('ov/ui-action', { action: 'set_session_policy', sessionId: 'hist-off-then-on', recallEnabled: false });
      const offTurn = await rpc('ov/recall-context', {
        sessionId: 'hist-off-then-on',
        text: 'Turn while recall disabled',
        budgetMs: 1400,
      });
      assert.equal(offTurn.action, 'allow');
      await rpc('ov/ui-action', { action: 'set_session_policy', sessionId: 'hist-off-then-on', recallEnabled: null });
      const laterOnTurn = await rpc('ov/recall-context', {
        sessionId: 'hist-off-then-on',
        text: 'Later turn after re-enabling recall',
        budgetMs: 1400,
      });
      assert.equal(laterOnTurn.blocks.some((b) => b.id === 'openviking-session-history'), false);

      // Assistant footer formatting: delivered recall formats count; short-query & 0-hit-no-tool stay silent
      const deliveredRecall = await rpc('ov/recall-context', { sessionId: 'footer-sess-1', text: 'How did we configure NAS Cindy?', budgetMs: 1400 });
      await rpc('ov/record-recall-audit', { audit: deliveredRecall.audit });
      const footer1 = await rpc('ov/format-assistant-footer', { sessionId: 'footer-sess-1', replyText: 'Normal answer.' });
      assert.equal(footer1.ok, true);
      assert.match(footer1.title, /^OpenViking · 注入 \d+ 条/);

      const shortRecall = await rpc('ov/recall-context', { sessionId: 'footer-sess-short', text: '?', budgetMs: 1400 });
      await rpc('ov/record-recall-audit', { audit: shortRecall.audit });
      const footerShort = await rpc('ov/format-assistant-footer', { sessionId: 'footer-sess-short', replyText: 'Done.' });
      assert.equal(footerShort.ok, true);
      assert.equal(footerShort.title, '');

      const footerUntouched = await rpc('ov/format-assistant-footer', { sessionId: 'never-touched-sess', replyText: 'Hi.' });
      assert.equal(footerUntouched.ok, true);
      assert.equal(footerUntouched.title, '');
      const panelChangedBeforeWake = notifications.filter((n) => n.method === 'ov/panel-changed').length;
      const wakeRes = await rpc('ov/wake-panel-waiters', {});
      assert.equal(wakeRes.ok, true);
      assert.equal(notifications.filter((n) => n.method === 'ov/panel-changed').length, panelChangedBeforeWake);
      assert.equal(uiList.structuredContent.items[0].isDir, true);
      assert.equal(uiList.structuredContent.items[0].uri, 'viking://~/memories/cases');
      assert.equal(uiList.structuredContent.items[1].uri, 'viking://user/test-user/memories/entities/openviking 记忆插件.md');

      const uiBrowse = await rpc('ov/ui-action', { action: 'browse', uri: 'viking://~' });
      assert.ok(Array.isArray(uiBrowse.structuredContent.items) && uiBrowse.structuredContent.items.length >= 1);
      assert.equal(uiBrowse.structuredContent.items[0].uri, 'viking://~/cases');
      const missing = await rpc('ov/ui-action', { action: 'browse', uri: 'viking://~/missing' });
      assert.equal(missing.isError, true);
      assert.match(missing.content[0].text, /NOT_FOUND/);
      const empty = await rpc('ov/ui-action', { action: 'browse', uri: 'viking://~/empty' });
      assert.deepEqual(empty.structuredContent.items, []);
      const emptyPeers = await rpc('ov/ui-action', { action: 'browse', uri: 'viking://~/peers' });
      assert.equal(Boolean(emptyPeers.isError), false);
      assert.deepEqual(emptyPeers.structuredContent.items, []);
      const emptyPrivacyList = await rpc('ov/ui-action', { action: 'list', uri: 'viking://~/privacy' });
      assert.equal(Boolean(emptyPrivacyList.isError), false);
      assert.deepEqual(emptyPrivacyList.structuredContent.items, []);
      const garbled = await rpc('ov/ui-action', { action: 'browse', uri: 'viking://~/garbled' });
      assert.equal(garbled.isError, true);
      assert.match(garbled.content[0].text, /无法识别的结果格式/);
      const noHits = await rpc('ov/ui-action', { action: 'search', query: 'no hits' });
      assert.deepEqual(noHits.structuredContent.items, []);
      const noContext = await rpc('ov/ui-action', { action: 'search', query: 'no context' });
      assert.equal(Boolean(noContext.isError), false);
      assert.deepEqual(noContext.structuredContent.items, []);

      const invalidRead = await rpc('ov/tool', { tool: 'call_tool', args: { name: 'read', args: { uris: 'not-an-array' } } });
      assert.equal(invalidRead.isError, true);
      assert.match(invalidRead.content[0].text, /RULES \(memory\)/);
      const unexpected = await rpc('ov/tool', { tool: 'call_tool', args: { name: 'unknown_server_tool', args: {} } });
      assert.equal(unexpected.isError, true);
      const absent = await rpc('ov/tool', { tool: 'call_tool', args: { name: 'set_acl', args: { uri: 'viking://resources/demo', acl: {} } } });
      assert.equal(absent.isError, true);
      const write400 = await rpc('ov/tool', { tool: 'call_tool', args: { name: 'write', args: { uri: 'viking://resources/write-http-400.md', content: 'mock content' } } });
      assert.equal(write400.isError, true);
      const dispatched = mock.requests.filter((request) => request.body?.method === 'tools/call').map((request) => request.body.params);
      assert.equal(dispatched.filter((call) => call.arguments?.uri?.endsWith?.('/write-http-400.md')).length, 1);
      assert.equal(dispatched.some((call) => call.name === 'unknown_server_tool' || call.name === 'set_acl' || call.arguments?.uris === 'not-an-array'), false);

      const root = await rpc('ov/ui-action', { action: 'browse', uri: 'viking://' });
      assert.equal(root.structuredContent.items[0].uri, 'viking://user');

      const invoke = (action, args) => rpc('ov/ui-action', { action, ...args });
      const folder = 'viking://resources/project/';
      const uri = folder + 'guide 文档.md';
      for (const [action, output] of [['abstract', '目录摘要'], ['overview', '目录概览']]) {
        assert.deepEqual((await invoke(action, { uri: folder })).structuredContent, { text: output });
      }
      assert.deepEqual((await invoke('get_tags', { uri })).structuredContent.tags, ['topic=notes']);
      await invoke('set_tags', { uri, mode: 'append', content: 'topic=插件\nlang=zh' });
      assert.deepEqual(mock.requests.findLast((r) => r.url === '/api/v1/content/set_tags').body, {
        uri, mode: 'append', tags: ['topic=插件', 'lang=zh'], recursive: false,
      });
      const edit = (await invoke('edit_read', { uri })).structuredContent;
      assert.equal(edit.text, '# 原始正文\n');
      const saved = await invoke('write', { uri, revision: edit.revision, content: '# 新正文\n' });
      assert.equal(saved.structuredContent.root_uri, uri);
      const stale = await invoke('write', { uri, revision: edit.revision, content: '# 过期正文' });
      assert.equal(stale.isError, true);
      assert.equal(mock.requests.filter((r) => r.url === '/api/v1/content/write').length, 1);
      const resource = await invoke('add_resource', { uri: folder, source: 'https://example.com/docs' });
      assert.equal(resource.structuredContent.task_id, 'import-1');
      assert.deepEqual(mock.requests.findLast((r) => r.url === '/api/v1/resources').body, {
        parent: folder, path: 'https://example.com/docs', wait: false,
      });
      const upload = await invoke('add_resource', { uri: folder, fileName: '资料.md', content: '# 本地资料\n' });
      assert.equal(upload.structuredContent.task_id, 'import-1');
      const multipart = mock.requests.findLast((r) => r.url === '/api/v1/resources/temp_upload');
      const boundary = multipart.headers['content-type'].split('boundary=')[1];
      assert.ok(multipart.body.startsWith(`--${boundary}\r\n`));
      assert.match(multipart.body, /filename="资料\.md"[\s\S]+# 本地资料/);
      assert.deepEqual(mock.requests.findLast((r) => r.url === '/api/v1/resources').body, {
        parent: folder, temp_file_id: 'upload-1', wait: false,
      });
      const skillData = '---\nname: test\ndescription: Demo\n---\n# Test';
      const skill = await invoke('add_skill', { content: skillData });
      assert.equal(skill.structuredContent.task_id, 'skill-1');
      assert.deepEqual(mock.requests.findLast((r) => r.url === '/api/v1/skills' && r.method === 'POST').body, {
        data: skillData, target_uri: 'viking://~/skills', wait: false,
      });
      const reindex = await invoke('reindex', { uri: folder, mode: 'vectors_only', recursive: true });
      assert.equal(reindex.structuredContent.task_id, 'index-1');
      assert.deepEqual(mock.requests.findLast((r) => r.url === '/api/v1/content/reindex').body, {
        uri: folder, mode: 'vectors_only', recursive: true, force: true, wait: false,
      });
      assert.equal((await invoke('task_status', { taskId: 'index-1' })).structuredContent.status, 'completed');

      // Worker queue UI actions: permanent 400 quarantine, retry_pending failure, and discard_pending
      await rpc('ov/host-event', {
        name: 'did-message-created',
        data: { sessionId: 'ui-q', messageId: 'uq-1', role: 'user', content: 'Bad UI queue [poison-400] payload' },
      });
      await rpc('ov/host-event', { name: 'did-turn-end', data: { sessionId: 'ui-q' } });
      const qState = await rpc('ov/ui-state', { sessionId: 'ui-q', fast: true });
      assert.equal(qState.structuredContent.capture.sessionHeldMessages, 1);
      assert.equal(qState.structuredContent.pendingQueue[0].lastStatus, 400);
      assert.ok(qState.structuredContent.pendingQueue[0].heldAt > 0);
      const qKey = qState.structuredContent.pendingQueue[0].msgKey;
      const retryUi = await invoke('retry_pending', { sessionId: 'ui-q', msgKey: qKey });
      assert.equal(retryUi.isError, true);
      const dropUi = await invoke('discard_pending', { sessionId: 'ui-q', msgKey: qKey });
      assert.equal(dropUi.structuredContent.deleted, true);
      const qStateAfter = await rpc('ov/ui-state', { sessionId: 'ui-q', fast: true });
      assert.equal(qStateAfter.structuredContent.pendingQueue.length, 0);

      child.kill();
    });

    await test('worker optimizes persist debounce, panel wakeups, and remote-activity health polling', async () => {
      const workerPath = path.join(PLUGIN_DIR, 'node', 'worker.cjs');
      const preload = `
        let clockOffsetMs = 0;
        let forceRemoteFail = false;
        let healthPollFn = null;
        const realDateNow = Date.now.bind(Date);
        Date.now = () => realDateNow() + clockOffsetMs;
        const realSetInterval = globalThis.setInterval.bind(globalThis);
        globalThis.setInterval = (fn, ms, ...args) => {
          if (ms === 45000 && typeof fn === 'function') {
            healthPollFn = fn;
          }
          return realSetInterval(fn, ms, ...args);
        };
        globalThis.cindy = {
          fetch: async ({ url, method = 'GET', headers = {}, body }) => {
            if (forceRemoteFail) {
              return { ok: true, status: 500, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ status: 'error', error: { message: 'Injected 500' } }) };
            }
            const resp = await fetch(url, { method, headers, body });
            const text = await resp.text();
            const hdrObj = {};
            resp.headers.forEach((v, k) => { hdrObj[k] = v; });
            return { ok: true, status: resp.status, headers: hdrObj, body: text };
          },
          host: { call: async () => ({ content: [{ type: 'text', text: JSON.stringify({ messages: [] }) }] }) }
        };
        process.on('message', (msg) => {
          if (!msg || typeof msg !== 'object') return;
          if (msg.type === 'advance-clock') {
            clockOffsetMs += Number(msg.ms) || 0;
          } else if (msg.type === 'set-remote-fail') {
            forceRemoteFail = Boolean(msg.value);
          } else if (msg.type === 'run-health-timer' && healthPollFn) {
            healthPollFn();
          }
        });
        require(${JSON.stringify(workerPath)});
      `;
      const child = spawn(process.execPath, ['-e', preload], { stdio: ['pipe', 'pipe', 'pipe', 'ipc'] });
      const pending = new Map();
      const notifications = [];
      let buf = '';
      const exitPromise = new Promise((resolve) => child.once('exit', (code) => resolve(code)));
      child.stdout.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          if (msg.id != null && pending.has(msg.id)) {
            const { resolve, reject } = pending.get(msg.id);
            pending.delete(msg.id);
            if (msg.error) reject(new Error(msg.error.message));
            else resolve(msg.result);
          } else if (msg.id == null && msg.method) {
            notifications.push(msg);
          }
        }
      });

      let rpcId = 1;
      const rpc = (method, params) => new Promise((resolve, reject) => {
        const id = rpcId++;
        pending.set(id, { resolve, reject });
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });

      try {
        await rpc('ov/init', { config: { endpoint: mock.baseUrl, recall_timeout_ms: 1500, commit_token_threshold: 99999 } });
        await rpc('ov/hydrate', { startup: false, sessions: [], pending: [], sessionPolicies: [] });
        await rpc('ov/probe-health', {});

        // Item 2a: rapid did-message-created events coalesce into 1 debounced ov/persist (~500ms)
        notifications.length = 0;
        await rpc('ov/host-event', { name: 'did-message-created', data: { sessionId: 's-deb', messageId: 'm-d1', role: 'user', content: 'First rapid message' } });
        await rpc('ov/host-event', { name: 'did-message-created', data: { sessionId: 's-deb', messageId: 'm-d2', role: 'assistant', content: 'Second rapid message' } });
        await new Promise((r) => setTimeout(r, 80));
        assert.equal(notifications.filter((n) => n.method === 'ov/persist').length, 0);
        await new Promise((r) => setTimeout(r, 550));
        const coalesced = notifications.filter((n) => n.method === 'ov/persist');
        assert.equal(coalesced.length, 1);
        assert.equal(coalesced[0].params.upsertPending.length, 2);

        // Item 2a: did-turn-end, compaction (did-native-recovery), and archive flush immediately
        notifications.length = 0;
        await rpc('ov/host-event', { name: 'did-message-created', data: { sessionId: 's-deb', messageId: 'm-d3', role: 'user', content: 'Flush on turn end' } });
        assert.equal(notifications.filter((n) => n.method === 'ov/persist').length, 0);
        await rpc('ov/host-event', { name: 'did-turn-end', data: { sessionId: 's-deb' } });
        assert.equal(notifications.filter((n) => n.method === 'ov/persist').length, 1);

        notifications.length = 0;
        await rpc('ov/host-event', { name: 'did-message-created', data: { sessionId: 's-deb', messageId: 'm-d4', role: 'user', content: 'Flush on compaction' } });
        await rpc('ov/host-event', { name: 'did-native-recovery', data: { sessionId: 's-deb' } });
        assert.equal(notifications.filter((n) => n.method === 'ov/persist').length, 1);

        notifications.length = 0;
        await rpc('ov/host-event', { name: 'did-message-created', data: { sessionId: 's-deb', messageId: 'm-d5', role: 'user', content: 'Flush on archive' } });
        await rpc('ov/host-event', { name: 'did-session-archived', data: { sessionId: 's-deb' } });
        assert.equal(notifications.filter((n) => n.method === 'ov/persist').length, 1);

        // Item 3a: runWithWorking and no-op host events notify toolbar working state without waking panel waitAfter
        const curUi = await rpc('ov/ui-state', { sessionId: 's-deb', fast: true });
        const wait = rpc('ov/ui-state', { sessionId: 's-deb', fast: true, waitAfter: curUi.structuredContent.revision });
        notifications.length = 0;
        await rpc('ov/host-event', { name: 'did-noop-event', data: {} });
        await rpc('ov/tool', { tool: 'ov_search', args: { query: 'Test remote activity' }, sessionContext: { session_id: 's-deb' } });
        const summaryMsgs = notifications.filter((n) => n.method === 'ov/status-summary');
        assert.equal(summaryMsgs.some((n) => n.params.working === true), true);
        assert.equal(summaryMsgs.some((n) => n.params.working === false), true);
        const prematureWake = await Promise.race([wait.then(() => true), new Promise((r) => setTimeout(() => r(false), 60))]);
        assert.equal(prematureWake, false);
        await rpc('ov/record-recall-audit', {
          audit: {
            scope: connectionScope(normalizeConfig({ endpoint: mock.baseUrl })),
            sessionId: 's-deb', ts: Date.now(), count: 1, items: [{ uri: 'viking://user/default/memories/a.md', score: 0.9 }],
          },
        });
        const woken = await wait;
        assert.notEqual(woken.structuredContent.revision, curUi.structuredContent.revision);

        // Item 3b: skip 45s health poll within 60s of recent HTTP 2xx, force ov/probe-health, invalidate on >60s / failure / endpoint change
        const countHealth = () => mock.requests.filter((r) => r.url === '/health').length;
        await rpc('ov/tool', { tool: 'ov_search', args: { query: 'Fresh HTTP 200' }, sessionContext: { session_id: 's-deb' } });
        const h1 = countHealth();
        child.send({ type: 'run-health-timer' });
        await new Promise((r) => setTimeout(r, 60));
        assert.equal(countHealth(), h1);

        // Explicit probe never skipped
        await rpc('ov/probe-health', {});
        assert.equal(countHealth(), h1 + 1);

        // Still skipped while < 60s
        await rpc('ov/tool', { tool: 'ov_search', args: { query: 'Still fresh' }, sessionContext: { session_id: 's-deb' } });
        const h2 = countHealth();
        child.send({ type: 'run-health-timer' });
        await new Promise((r) => setTimeout(r, 60));
        assert.equal(countHealth(), h2);

        // Expired after 65s (> 60s)
        child.send({ type: 'advance-clock', ms: 65000 });
        child.send({ type: 'run-health-timer' });
        await new Promise((r) => setTimeout(r, 80));
        assert.equal(countHealth(), h2 + 1);

        // Invalidated after HTTP 500 error
        await rpc('ov/tool', { tool: 'ov_search', args: { query: 'Recover fresh window' }, sessionContext: { session_id: 's-deb' } });
        const h3 = countHealth();
        child.send({ type: 'set-remote-fail', value: true });
        await rpc('ov/search-memory', { sessionId: 's-deb', query: 'Trigger 500' });
        child.send({ type: 'set-remote-fail', value: false });
        child.send({ type: 'run-health-timer' });
        await new Promise((r) => setTimeout(r, 80));
        assert.equal(countHealth(), h3 + 1);

        // Invalidated after endpoint change
        await rpc('ov/tool', { tool: 'ov_search', args: { query: 'Refresh on current endpoint' }, sessionContext: { session_id: 's-deb' } });
        const h4 = countHealth();
        const port = new URL(mock.baseUrl).port;
        await rpc('ov/set-config', { config: { endpoint: `http://localhost:${port}`, recall_timeout_ms: 1500 } });
        child.send({ type: 'run-health-timer' });
        for (let i = 0; i < 25 && countHealth() < h4 + 1; i++) {
          await new Promise((r) => setTimeout(r, 20));
        }
        assert.equal(countHealth(), h4 + 1);

        // Item 2a safeguard: pending buffered persist flushes cleanly when stdin closes
        await new Promise((r) => setTimeout(r, 200));
        notifications.length = 0;
        await rpc('ov/host-event', { name: 'did-message-created', data: { sessionId: 's-exit', messageId: 'm-exit-1', role: 'user', content: 'Flush on stdin close' } });
        assert.equal(notifications.filter((n) => n.method === 'ov/persist').length, 0);
        child.stdin.end();
        child.disconnect();
        await Promise.race([exitPromise, new Promise((_, rej) => setTimeout(() => rej(new Error('worker did not exit')), 400))]);
        const exitPersist = notifications.filter((n) => n.method === 'ov/persist');
        assert.equal(exitPersist.length, 1);
        assert.equal(exitPersist[0].params.upsertPending[0].messageId, 'm-exit-1');
      } finally {
        if (child.exitCode === null) child.kill();
      }
    });

    const footerStore = new Map();
    function createMainHarness({ execDelayMs = 0, withBroadcastChannel = false } = {}) {
      const sent = [];
      const dbBatches = [];
      const dbMigrations = [];
      const rpcCalls = [];
      const badgeTitles = [];
      const confirmPrompts = [];
      const fetchCalls = [];
      const channels = [];
      class MockBroadcastChannel {
        constructor(name) {
          this.name = name;
          this.onmessage = null;
          channels.push(this);
        }
        postMessage(data) {
          for (const ch of channels) {
            if (ch !== this && ch.name === this.name && typeof ch.onmessage === 'function') {
              ch.onmessage({ data });
            }
          }
        }
        close() {}
      }
      const harness = {
        sent,
        dbBatches,
        dbMigrations,
        rpcCalls,
        badgeTitles,
        confirmPrompts,
        fetchCalls,
        channels,
        postBroadcast: (data) => {
          for (const ch of channels) {
            if (typeof ch.onmessage === 'function') ch.onmessage({ data });
          }
        },
        confirmReply: { ok: true, confirmed: false },
        hostHandler: null,
        hostSettings: { endpoint: mock.baseUrl },
        hostSecrets: [{ key: 'ov_api_key', saved: true, tail: 'TEST' }],
        hostConnections: [],
        recallDelayMs: 2500,
        fetchDelayMs: 0,
        recallHandler: null,
      };
      const sandbox = {
        BroadcastChannel: withBroadcastChannel ? MockBroadcastChannel : undefined,
        URL,
        fetch: async (url) => {
          fetchCalls.push(String(url));
          const d = typeof harness.fetchDelayMs === 'function' ? harness.fetchDelayMs(String(url)) : harness.fetchDelayMs;
          if (d > 0) await new Promise((r) => setTimeout(r, d));
          if (String(url) === '/secrets') return { ok: true, json: async () => harness.hostSecrets };
          if (String(url) === '/connections') return { ok: true, json: async () => harness.hostConnections };
          return { ok: true, json: async () => harness.hostSettings };
        },
        cindy: {
          ping: async () => ({}),
          confirm: async (req) => {
            confirmPrompts.push(req);
            return harness.confirmReply;
          },
          library: async (req) => {
            if (req.op === 'open') return { ok: true, state: 'ready' };
            if (req.op === 'db.open') return { ok: true };
            if (req.op === 'db.userVersion') return { ok: true, userVersion: 1 };
            if (req.op === 'db.migrate') {
              dbMigrations.push(req);
              return { ok: true };
            }
            if (req.op === 'db.exec') {
              if (execDelayMs > 0) await new Promise((r) => setTimeout(r, execDelayMs));
              if (String(req.sql || '').includes('FROM ov_turn_footers')) {
                return {
                  ok: true,
                  rows: Array.from(footerStore.values()).sort((a, b) => b.updated_at - a.updated_at),
                };
              }
              return { ok: true, rows: [] };
            }
            if (req.op === 'db.batch') {
              const stmts = req.statements || [];
              dbBatches.push(stmts);
              for (const st of stmts) {
                if (String(st.sql || '').includes('INSERT OR REPLACE INTO ov_turn_footers') && Array.isArray(st.params)) {
                  const [footer_key, session_id, client_id, title, updated_at] = st.params;
                  footerStore.set(footer_key, { footer_key, session_id, client_id, title, updated_at });
                }
              }
              return { ok: true };
            }
            return { ok: false };
          },
          ui: {
            updateContribution: (id, build, target) => {
              if (typeof build === 'function') badgeTitles.push({ id, ...build(), target });
            },
          },
          node: {
            request: async ({ method, params }) => {
              rpcCalls.push({ method, params });
              if (method === 'ov/hydrate') return { ok: true, result: { hydrated: true } };
              if (method === 'ov/recall-context' || method === 'ov/search-memory') {
                if (typeof harness.recallHandler === 'function') {
                  return await harness.recallHandler(method, params);
                }
                // Simulate hung worker beyond 2s deadline
                await new Promise((r) => setTimeout(r, harness.recallDelayMs));
                return { ok: true, result: { action: 'context', blocks: [{ id: 'late', text: 'late' }] } };
              }
              if (method === 'ov/format-assistant-footer') {
                return { ok: true, result: { ok: true, title: harness.inlineFooterTitle ?? 'OpenViking · 注入 3 条' } };
              }
              if (method === 'ov/tool' || method === 'ov/ui-action') {
                return { ok: true, result: { content: [{ type: 'text', text: 'ok' }] } };
              }
              return { ok: true, result: { ok: true, config: {}, latencyMs: 5 } };
            },
          },
          send: async (msg) => { sent.push(msg); },
          onHostMessage: (fn) => { harness.hostHandler = fn; },
        },
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval,
        Promise,
        Map,
        Set,
        Date,
        JSON,
        Number,
        String,
        Array,
        Object,
        Math,
        Boolean,
        Error,
      };
      const context = vm.createContext(sandbox);
      function runScript(file) {
        const code = fs.readFileSync(path.join(PLUGIN_DIR, file), 'utf8');
        vm.runInContext(code, context, { filename: file });
      }
      sandbox.document = {
        write(html) {
          for (const [, file] of html.matchAll(/<script\s+src=["']\/([^"']+)["']\s*><\/script>/gi)) {
            runScript(file);
          }
        },
      };
      runScript(JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, 'ghost.json'), 'utf8')).entry);
      harness.context = context;
      return harness;
    }

    await test('boot.js loads recall policy before registering the host handler', async () => {
      const { context, hostHandler } = createMainHarness();
      assert.equal(typeof hostHandler, 'function');
      for (const [input, expected] of [
        [' MCP ', 'mcp'], [' Cache ', 'cache'], [' MCP-ONLY ', 'mcp-only'],
        ['unknown', 'mcp'], [undefined, 'mcp'],
      ]) {
        assert.equal(context.normalizeRecallFallbackMode(input), expected);
      }
      const timeout = context.formatMcpFallbackBlock();
      assert.match(timeout, /^<openviking-context source="mcp-fallback">/);
      assert.match(timeout, /timed out/);
      assert.match(timeout, /ov_search/);
      assert.match(timeout, /ov_read/);
      const onDemand = context.formatMcpFallbackBlock({ reason: 'on-demand', hasProfile: true });
      assert.match(onDemand, /^<openviking-context source="mcp-on-demand">/);
      assert.match(onDemand, /<workspace-memories>/);
    });

    await test('main.js deadline guard & fast uri-guard protect 2s turn budget', async () => {
      const ghostJson = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, 'ghost.json'), 'utf8'));
      const statusbarContrib = ghostJson.mcpApps?.host?.contributions?.find((c) => c.id === 'statusbar-ov');
      assert.ok(statusbarContrib, 'statusbar-ov contribution missing in ghost.json');
      assert.equal(statusbarContrib.position, 'statusbar');
      assert.equal(statusbarContrib.title, 'OV ⚪');
      assert.equal(statusbarContrib.fontSize, 12);

      const h1 = createMainHarness();
      const { sent, dbBatches, dbMigrations, rpcCalls, badgeTitles, confirmPrompts, hostHandler } = h1;
      assert.equal(typeof hostHandler, 'function');
      await new Promise((r) => setTimeout(r, 20));

      // 1. Instant uri-guard deny on local Read with viking://
      await hostHandler({
        type: 'event',
        name: 'will-tool-call',
        hookId: 'h-tool-1',
        data: { engine: 'claude-code', toolName: 'Read', input: { file_path: 'viking://user/default/memories/a.md' } },
      });
      const v1 = sent.find((x) => x.hookId === 'h-tool-1');
      assert.equal(v1.action, 'tool');
      assert.equal(v1.tool.decision, 'deny');

      const virtualPath = 'viking://user/default/memories/a.md';
      for (const [toolName, input, expected] of [
        ['Write', { file_path: virtualPath, content: 'text' }, 'deny'],
        ['Edit', { path: virtualPath, old_string: 'old', new_string: '' }, 'deny'],
        ['Bash', { command: `cat '${virtualPath}'` }, 'deny'],
        ['Bash', { command: '# ' + 'x'.repeat(3000) + `\ncat '${virtualPath}'` }, 'deny'],
        ['Bash', { command: `ov read '${virtualPath}'` }, 'allow'],
        ['Bash', { command: `echo '{{ov_privacy:${virtualPath}}}'` }, 'allow'],
        ['Write', { file_path: 'a.md', content: virtualPath }, 'allow'],
        ['Read', { filepath: virtualPath }, 'deny'],
        ['LS', { path: virtualPath }, 'deny'],
        ['list_dir', { DirectoryPath: virtualPath }, 'deny'],
        ['Glob', { pattern: virtualPath }, 'deny'],
        ['Glob', { pattern: '**/*.md', path: '/workspace' }, 'allow'],
        ['Grep', { pattern: 'viking://', path: '/workspace' }, 'allow'],
        ['Grep', { pattern: 'foo', path: virtualPath }, 'deny'],
        ['ripgrep', { path: virtualPath, pattern: 'foo' }, 'deny'],
        ['CustomLocalTool', { target: virtualPath }, 'deny'],
        ['CustomUriTool', { target_uri: virtualPath }, 'deny'],
        ['apply_patch', { patch: `*** Update File: ${virtualPath}\n-a\n+b` }, 'deny'],
        ['apply_patch', { patch: `*** Update File: README.md\n+See ${virtualPath}` }, 'allow'],
        ['write_to_file', { TargetFile: virtualPath, CodeContent: 'x' }, 'deny'],
        ['mcp__openviking-memory__ov_read', { uri: virtualPath }, 'allow'],
        ['ghost_call', { ghost_id: 'openviking-memory', tool: 'ov_read', args: { uri: virtualPath } }, 'allow'],
        ['ghost_call', { ghost_id: 'other-plugin', tool: 'read', args: { uri: virtualPath } }, 'deny'],
        ['ghost_call', { ghost_id: 'other-plugin', tool: 'bash', args: { command: `cat '${virtualPath}'` } }, 'deny'],
        ['ghost_call', { ghost_id: 'obsidian-vault', tool: 'write_note', args: { path: 'notes/ref.md', content: `Ref ${virtualPath} `.repeat(20) } }, 'allow'],
      ]) {
        const hookId = `uri-${sent.length}`;
        await hostHandler({ type: 'event', name: 'will-tool-call', hookId, data: { toolName, input } });
        const verdict = sent.find((entry) => entry.hookId === hookId);
        assert.equal(verdict.tool?.decision || verdict.action, expected);
      }

      // Sensitive call_tool & ui_memory_action operations require explicit cindy.confirm approval
      assert.equal(dbMigrations.length, 1);
      assert.equal(dbMigrations[0].targetVersion, 9);
      assert.ok(dbMigrations[0].steps.some((step) => step.toVersion === 3 && step.sql.some((s) => s.includes('ov_turn_footers'))));
      assert.ok(dbMigrations[0].steps.some((step) => step.toVersion === 5 && step.sql.some((s) => s.includes('ov_session_policies'))));
      assert.ok(dbMigrations[0].steps.some((step) => step.toVersion === 6 && step.sql.some((s) => s.includes('ADD COLUMN title'))));
      assert.ok(dbMigrations[0].steps.some((step) => step.toVersion === 7 && step.sql.some((s) => s.includes('ov_prewarm_cache'))));
      assert.ok(dbMigrations[0].steps.some((step) => step.toVersion === 8 && step.sql.some((s) => s.includes('ADD COLUMN parts_json'))));
      assert.ok(dbMigrations[0].steps.some((step) => step.toVersion === 9 && step.sql.some((s) => s.includes('ov_compose_context_sessions'))));

      const toolRpcs = () => rpcCalls.filter((call) => ['ov/tool', 'ov/ui-action'].includes(call.method));
      const rpcCountBeforeConfirm = toolRpcs().length;
      h1.confirmReply = { ok: true, confirmed: false };
      for (const [tcId, tool, args, expectDanger] of [
        ['tc-confirm-forget-empty', 'call_tool', { name: 'forget' }, true],
        ['tc-confirm-forget', 'call_tool', { name: 'forget', args: { uri: virtualPath } }, true],
        ['tc-confirm-write-replace', 'call_tool', { name: 'write', args: { uri: virtualPath, content: 'x', mode: 'replace' } }, true],
        ['tc-confirm-edit', 'call_tool', { name: 'edit', args: { uri: virtualPath, old_string: 'a', new_string: 'b' } }, true],
        ['tc-confirm-remember', 'call_tool', { name: 'remember', args: { messages: [{ role: 'user', content: 'hi' }] } }, false],
        ['tc-confirm-add-res', 'call_tool', { name: 'add_resource', args: { path: 'https://example.com/a.md' } }, false],
        ['tc-confirm-add-skill', 'call_tool', { name: 'add_skill', args: { data: 'zipdata' } }, false],
        ['tc-confirm-ui-forget', 'ui_memory_action', { action: 'forget', uri: virtualPath }, true],
        ['tc-confirm-ui-discard', 'ui_memory_action', { action: 'discard_pending', msgKey: 's1::m1' }, true],
        ['tc-confirm-ui-discard-unknown-sess', 'ui_memory_action', { action: 'discard_pending_unknown', sessionId: 's1', count: 179 }, true],
        ['tc-confirm-ui-discard-unknown-global', 'ui_memory_action', { action: 'discard_pending_unknown', count: 423 }, true],
        ['tc-confirm-ui-write', 'ui_memory_action', { action: 'write', uri: virtualPath, content: 'x' }, true],
        ['tc-confirm-ui-remember', 'ui_memory_action', { action: 'remember', content: 'pref' }, false],
        ['tc-confirm-ui-tags', 'ui_memory_action', { action: 'set_tags', uri: virtualPath, mode: 'rewrite', content: 'tag' }, false],
        ['tc-confirm-ui-res', 'ui_memory_action', { action: 'add_resource', source: 'https://example.com/doc.md' }, false],
        ['tc-confirm-ui-skill', 'ui_memory_action', { action: 'add_skill', mode: 'import', content: '---\nname: x\n---' }, false],
        ['tc-confirm-ui-reindex', 'ui_memory_action', { action: 'reindex', uri: virtualPath, mode: 'reindex' }, false],
      ]) {
        const prevPrompts = confirmPrompts.length;
        await hostHandler({ type: 'tool-call', callId: tcId, tool, args });
        assert.equal(confirmPrompts.length, prevPrompts + 1, `${tcId} did not prompt cindy.confirm`);
        assert.equal(confirmPrompts.at(-1).danger, expectDanger, `${tcId} danger flag mismatch`);
        if (tcId === 'tc-confirm-ui-discard-unknown-sess') {
          assert.match(confirmPrompts.at(-1).body, /当前会话.*179 条/);
        } else if (tcId === 'tc-confirm-ui-discard-unknown-global') {
          assert.match(confirmPrompts.at(-1).body, /全部会话.*423 条/);
        }
        assert.equal(toolRpcs().length, rpcCountBeforeConfirm, `${tcId} leaked RPC on cancel`);
        assert.equal(sent.findLast((x) => x.callId === tcId).result.isError, true);
      }

      // Non-mutating actions skip cindy.confirm and forward immediately
      const promptsBeforeReads = confirmPrompts.length;
      for (const [tcId, tool, args] of [
        ['tc-read-call', 'call_tool', { name: 'read', args: { uris: [virtualPath] } }],
        ['tc-skill-list-only', 'call_tool', { name: 'add_skill', args: { data: 'zip', list_only: true } }],
        ['tc-ui-list', 'ui_memory_action', { action: 'list', category: 'memories' }],
        ['tc-ui-commit', 'ui_memory_action', { action: 'commit', sessionId: 's1' }],
        ['tc-ui-assign-unknown', 'ui_memory_action', { action: 'assign_pending_unknown', sessionId: 's1' }],
      ]) {
        await hostHandler({ type: 'tool-call', callId: tcId, tool, args });
      }
      assert.equal(confirmPrompts.length, promptsBeforeReads);
      assert.equal(toolRpcs().length, rpcCountBeforeConfirm + 5);

      h1.confirmReply = { ok: false, errorCode: 'UNAVAILABLE' };
      await hostHandler({
        type: 'tool-call',
        callId: 'tc-confirm-unavail',
        tool: 'call_tool',
        args: { name: 'privacy_resolve', args: { reference: '{{ov_privacy:api:key}}' } },
      });
      assert.equal(toolRpcs().length, rpcCountBeforeConfirm + 5);
      assert.equal(sent.findLast((x) => x.callId === 'tc-confirm-unavail').result.isError, true);

      h1.confirmReply = { ok: true, confirmed: true };
      await hostHandler({
        type: 'tool-call',
        callId: 'tc-confirm-allow',
        tool: 'call_tool',
        args: { name: 'set_acl', args: { uri: virtualPath, acl: { read: 'all' } } },
      });
      await hostHandler({
        type: 'tool-call',
        callId: 'tc-confirm-ui-allow',
        tool: 'ui_memory_action',
        args: { action: 'forget', uri: virtualPath },
      });
      assert.equal(toolRpcs().length, rpcCountBeforeConfirm + 7);
      assert.equal(toolRpcs().at(-2).params.args.name, 'set_acl');
      assert.equal(rpcCalls.at(-1).method, 'ov/ui-action');
      assert.equal(rpcCalls.at(-1).params.action, 'forget');

      const workdir = 'C:\\workspace\\sample-project';
      for (const workdir_is_local of [true, false]) {
        await hostHandler({ type: 'tool-call', tool: 'ui_get_state', args: {
          sessionId: 'same-path', workingDir: workdir,
          session_context: { session_id: 'same-path', workdir, workdir_is_local },
        } });
        assert.equal(rpcCalls.findLast((call) => call.method === 'ov/ui-state').params.workdirIsLocal, workdir_is_local);
        await hostHandler({ type: 'event', name: 'did-session-switched', data: { sessionId: 'same-path', workdir } });
        assert.equal(rpcCalls.findLast((call) => call.method === 'ov/host-event').params.data.workdirIsLocal, workdir_is_local);
      }

      // 2. will-compose-context NEVER exceeds deadline even if worker stalls;
      // default mcp fallback mode injects openviking-mcp-fallback while cache mode stays allow/budget-guard
      const t0 = Date.now();
      await hostHandler({
        type: 'event',
        name: 'will-compose-context',
        hookId: 'h-ctx-1',
        deadline: t0 + 450,
        data: { sessionId: 's-fast', text: 'hello test' },
      });
      const elapsed = Date.now() - t0;
      const v2 = sent.find((x) => x.hookId === 'h-ctx-1');
      assert.equal(v2.action, 'context');
      assert.ok(v2.blocks.some((b) => b.id === 'openviking-mcp-fallback' && /ov_search/.test(b.text) && /ov_read/.test(b.text)));
      assert.ok(elapsed < 440, `verdict took ${elapsed}ms, expected < 440ms`);
      const timeoutAuditMcp = rpcCalls.findLast((c) => c.method === 'ov/record-recall-audit' && c.params?.audit?.sessionId === 's-fast');
      assert.equal(timeoutAuditMcp?.params?.audit?.fallbackUsed, 'mcp-fallback');
      const timeoutHint = v2.blocks.find((block) => block.id === 'openviking-mcp-fallback');
      assert.equal(timeoutAuditMcp.params.audit.estimatedTokens, estimateTokens(timeoutHint.text));


      // Short 1-char query stays silent (allow) even on host timeout in mcp mode
      await hostHandler({
        type: 'event',
        name: 'will-compose-context',
        hookId: 'h-ctx-1-short',
        deadline: Date.now() + 300,
        data: { sessionId: 's-fast-short', text: 'a' },
      });
      assert.equal(sent.find((x) => x.hookId === 'h-ctx-1-short').action, 'allow');

      // Explicit cache fallback mode preserves allow + budget-guard audit on host timeout
      h1.hostSettings = { ...h1.hostSettings, recall_fallback_mode: 'cache' };
      await hostHandler({
        type: 'event',
        name: 'will-compose-context',
        hookId: 'h-ctx-1-cache',
        deadline: Date.now() + 350,
        data: { sessionId: 's-fast-cache', text: 'hello cache fallback' },
      });
      const v2Cache = sent.find((x) => x.hookId === 'h-ctx-1-cache');
      assert.equal(v2Cache.action, 'allow');
      const timeoutAuditCache = rpcCalls.findLast((c) => c.method === 'ov/record-recall-audit' && c.params?.audit?.sessionId === 's-fast-cache');
      assert.equal(timeoutAuditCache?.params?.audit?.fallbackUsed, 'budget-guard');
      assert.equal(timeoutAuditCache.params.audit.estimatedTokens, 0);
      delete h1.hostSettings.recall_fallback_mode;

      // 2b. requestAutoRecall passes absolute deadlineAt so IPC transit + stage:after sync stay within host deadline
      let fetchCallsInCase = 0;
      h1.fetchDelayMs = () => (++fetchCallsInCase <= 2 ? 30 : 95); // syncBefore ~60ms (2 fetches), syncAfter ~190ms
      h1.recallHandler = async (_method, params) => {
        // Simulate Electron -> Node inbound IPC transit (85ms)
        await new Promise((r) => setTimeout(r, 85));
        const budgetFromDeadline = Number.isFinite(Number(params.deadlineAt))
          ? Math.max(0, Number(params.deadlineAt) - Date.now())
          : Number(params.budgetMs);
        const workMs = Math.max(0, Math.min(Number(params.budgetMs), budgetFromDeadline) - 40);
        await new Promise((r) => setTimeout(r, workMs));
        // Simulate Node -> Electron outbound IPC transit (85ms)
        await new Promise((r) => setTimeout(r, 85));
        return { ok: true, result: { action: 'context', blocks: [{ id: 'openviking-profile', text: 'ok' }] } };
      };
      const dlCaseStart = Date.now();
      await hostHandler({
        type: 'event',
        name: 'will-compose-context',
        hookId: 'h-ctx-deadline-at',
        deadline: dlCaseStart + 900,
        data: { sessionId: 's-ipc-budget', text: 'commit并更新nas' },
      });
      h1.fetchDelayMs = 0;
      h1.recallHandler = null;
      const dlCall = rpcCalls.findLast((c) => c.method === 'ov/recall-context');
      assert.ok(Number.isFinite(dlCall?.params?.deadlineAt), 'expected main.js to pass absolute deadlineAt to worker');
      const dlVerdict = sent.find((x) => x.hookId === 'h-ctx-deadline-at');
      assert.equal(dlVerdict.action, 'context', 'expected context delivery instead of stage:after timeout under IPC overhead');

      // 2c. Seam 1: stage:after only re-reads /kv when credential_revisions & config are unchanged (skips /secrets) and gives worker >= 1580ms budget
      const prevEndpoint = h1.hostSettings.endpoint;
      h1.hostSettings = { ...h1.hostSettings, endpoint: 'https://api.vikingdb.cn-beijing.volces.com/openviking' };
      const fetchIdxBefore = h1.fetchCalls.length;
      h1.fetchDelayMs = (u) => (u === '/kv' || u === '/secrets' ? 35 : 0);
      h1.recallHandler = async () => {
        await new Promise((r) => setTimeout(r, 40));
        return { ok: true, result: { action: 'context', blocks: [{ id: 'openviking-profile', text: 'ok' }] } };
      };
      await hostHandler({
        type: 'event',
        name: 'will-compose-context',
        hookId: 'h-ctx-light-after',
        deadline: Date.now() + 1980,
        data: { sessionId: 's-light-after', text: 'check light after sync' },
      });
      const turnFetches = h1.fetchCalls.slice(fetchIdxBefore);
      assert.equal(turnFetches.filter((u) => u === '/kv').length, 2, `expected 2 /kv reads (before + after), got ${JSON.stringify(turnFetches)}`);
      assert.equal(turnFetches.filter((u) => u === '/secrets').length, 1, `expected /secrets read only once (skipped in stage:after), got ${JSON.stringify(turnFetches)}`);
      const lightAfterCall = rpcCalls.findLast((c) => c.method === 'ov/recall-context');
      assert.ok(lightAfterCall.params.budgetMs >= 1580, `expected workerBudgetMs >= 1580ms with lighter after reserve, got ${lightAfterCall.params.budgetMs}ms`);
      assert.equal(sent.find((x) => x.hookId === 'h-ctx-light-after').action, 'context');

      // Seam 6: steady-state turn (config & credential_revisions unchanged after initial sync) skips /secrets in BOTH stage:before and stage:after
      const steadyFetchIdx = h1.fetchCalls.length;
      await hostHandler({
        type: 'event',
        name: 'will-compose-context',
        hookId: 'h-ctx-steady-no-secrets',
        deadline: Date.now() + 1980,
        data: { sessionId: 's-light-after', text: 'steady state second turn' },
      });
      const steadyFetches = h1.fetchCalls.slice(steadyFetchIdx);
      assert.equal(steadyFetches.filter((u) => u === '/kv').length, 2, `expected 2 /kv reads on steady turn, got ${JSON.stringify(steadyFetches)}`);
      assert.equal(steadyFetches.filter((u) => u === '/secrets').length, 0, `expected 0 /secrets reads on steady turn, got ${JSON.stringify(steadyFetches)}`);
      assert.equal(sent.find((x) => x.hookId === 'h-ctx-steady-no-secrets').action, 'context');

      // Round-2 review regression: verifyQuick must NOT pin connectionIdentity:null when secret was initially missing
      const hNoSec = createMainHarness();
      hNoSec.hostSettings = { endpoint: 'https://api.vikingdb.cn-beijing.volces.com/openviking' };
      hNoSec.hostSecrets = [];
      hNoSec.recallHandler = async () => ({ ok: true, result: { action: 'context', blocks: [{ id: 'openviking-profile', text: 'ok' }] } });
      await new Promise((r) => setTimeout(r, 20));
      await hNoSec.hostHandler({
        type: 'event',
        name: 'will-compose-context',
        hookId: 'h-nosec-1',
        deadline: Date.now() + 1980,
        data: { sessionId: 's-nosec', text: 'first turn without secret' },
      });
      const initBeforeSec = hNoSec.rpcCalls.findLast((c) => c.method === 'ov/init');
      assert.equal(initBeforeSec.params.config.connectionIdentity, null);
      hNoSec.hostSecrets = [{ key: 'ov_api_key', saved: true, tail: 'NEW1' }];
      const secIdxBefore = hNoSec.fetchCalls.length;
      await hNoSec.hostHandler({
        type: 'event',
        name: 'will-compose-context',
        hookId: 'h-nosec-2',
        deadline: Date.now() + 1980,
        data: { sessionId: 's-nosec', text: 'second turn after secret added' },
      });
      const secFetchesAfter = hNoSec.fetchCalls.slice(secIdxBefore);
      assert.ok(secFetchesAfter.includes('/secrets'), 'verifyQuick must re-read /secrets when last connectionIdentity was null');
      const initAfterSec = hNoSec.rpcCalls.findLast((c) => c.method === 'ov/init');
      assert.ok(initAfterSec.params.config.connectionIdentity, 'expected non-null connectionIdentity after secret becomes available');

      // Review regression: worker crash/restart mid-recall drops stale recall even if restarted worker returns the same revision
      h1.recallHandler = async () => {
        await new Promise((r) => setTimeout(r, 30));
        await hostHandler({ type: 'event', name: 'node-status', state: 'crashed' });
        return { ok: true, result: { action: 'context', blocks: [{ id: 'openviking-profile', text: 'stale-pre-restart' }] } };
      };
      await hostHandler({
        type: 'event',
        name: 'will-compose-context',
        hookId: 'h-ctx-worker-restart',
        deadline: Date.now() + 1980,
        data: { sessionId: 's-light-after', text: 'mid flight worker restart' },
      });
      assert.equal(sent.find((x) => x.hookId === 'h-ctx-worker-restart').action, 'allow', 'worker restart mid-recall must drop stale context via epoch mismatch');
      h1.fetchDelayMs = 0;
      await hostHandler({ type: 'event', name: 'node-status', state: 'running' });
      await new Promise(setImmediate);

      // Mid-flight credential_revisions mutation in /kv still drops stale recall results
      h1.recallHandler = async () => {
        await new Promise((r) => setTimeout(r, 40));
        h1.hostSettings = {
          ...h1.hostSettings,
          credential_revisions: { 'api.vikingdb.cn-beijing.volces.com': { pending: true, pendingAt: Date.now() } },
        };
        return { ok: true, result: { action: 'context', blocks: [{ id: 'openviking-profile', text: 'stale' }] } };
      };
      await hostHandler({
        type: 'event',
        name: 'will-compose-context',
        hookId: 'h-ctx-mid-cred-change',
        deadline: Date.now() + 1980,
        data: { sessionId: 's-light-after', text: 'mid flight cred change' },
      });
      assert.equal(sent.find((x) => x.hookId === 'h-ctx-mid-cred-change').action, 'allow');
      h1.fetchDelayMs = 0;
      h1.recallHandler = null;
      h1.hostSettings = { ...h1.hostSettings, endpoint: prevEndpoint, credential_revisions: undefined };

      const hookCalls = () => rpcCalls.filter((c) => ['ov/recall-context', 'ov/search-memory'].includes(c.method)).length;
      h1.hostSettings = { ...h1.hostSettings, recall_enabled: false };
      const beforeDisabled = hookCalls();
      for (const name of ['will-compose-context', 'will-search-memory']) {
        const hookId = 'off-' + name;
        await hostHandler({ type: 'event', name, hookId, data: { sessionId: 'off', text: 'sample', query: 'sample' } });
        assert.equal(sent.find((x) => x.hookId === hookId).action, 'allow');
      }
      assert.equal(hookCalls(), beforeDisabled);

      h1.hostSettings = { ...h1.hostSettings, recall_enabled: true };
      h1.recallDelayMs = 60;
      const inFlight = hostHandler({ type: 'event', name: 'will-compose-context', hookId: 'late-toggle', data: { text: 'sample' } });
      await new Promise(setImmediate);
      assert.equal(hookCalls(), beforeDisabled + 1);
      h1.hostSettings = { ...h1.hostSettings, recall_enabled: false };
      await inFlight;
      assert.equal(sent.find((x) => x.hookId === 'late-toggle').action, 'allow');
      h1.hostSettings = { ...h1.hostSettings, recall_enabled: true };
      h1.recallDelayMs = 2500;

      // Default footer_mode === 'inline': will-assistant-message appends footer, deduplicates, fails open on >15800 chars, and hides duplicate turn-ov
      await hostHandler({
        type: 'event', name: 'will-assistant-message', hookId: 'h-am-1',
        data: { sessionId: 's-fast', text: '这是正文回复。' },
      });
      const am1 = sent.find((entry) => entry.hookId === 'h-am-1');
      assert.equal(am1.action, 'rewrite');
      assert.equal(am1.text, '这是正文回复。\n\n<sub>OpenViking · 注入 3 条</sub>');

      await hostHandler({
        type: 'event', name: 'will-assistant-message', hookId: 'h-am-dedup',
        data: { sessionId: 's-fast', text: '已有尾注\n\n<sub>OpenViking · 注入 1 条</sub>' },
      });
      assert.equal(sent.find((entry) => entry.hookId === 'h-am-dedup').action, 'allow');

      await hostHandler({
        type: 'event', name: 'will-assistant-message', hookId: 'h-am-long',
        data: { sessionId: 's-fast', text: 'x'.repeat(15850) },
      });
      assert.equal(sent.find((entry) => entry.hookId === 'h-am-long').action, 'allow');

      // Switch to footer_mode === 'native' to verify native turn-ov visibility + persistence
      h1.hostSettings = { ...h1.hostSettings, footer_mode: 'native' };
      await hostHandler({
        type: 'ui-consumers',
        consumers: [{ id: 'turn-ov', sessionId: 's-fast', clientId: 'reply-1' }],
      });
      assert.ok(badgeTitles.some((entry) => entry.id === 'turn-ov' && !entry.visible));
      await hostHandler({
        type: 'node-notification', method: 'ov/turn-footer',
        params: { sessionId: 's-fast', clientId: 'reply-1', title: 'OpenViking · 读取 1 次' },
      });
      assert.ok(badgeTitles.some((entry) => entry.id === 'turn-ov' && entry.visible && entry.target.clientId === 'reply-1'));
      await new Promise((r) => setTimeout(r, 20));
      assert.ok(footerStore.has(JSON.stringify(['s-fast', 'reply-1'])));

      // In native mode, will-assistant-message does not rewrite
      await hostHandler({
        type: 'event', name: 'will-assistant-message', hookId: 'h-am-native',
        data: { sessionId: 's-fast', text: '原生模式不改写' },
      });
      assert.equal(sent.find((entry) => entry.hookId === 'h-am-native').action, 'allow');

      // Global indicators respect show_nav_status / show_sidebar_status / show_titlebar_button toggles
      h1.hostSettings = { ...h1.hostSettings, show_nav_status: false, show_sidebar_status: false, show_titlebar_button: false };
      await hostHandler({ type: 'ui-consumers', consumers: [] });
      assert.equal(badgeTitles.filter((e) => e.id === 'nav-ov').at(-1).title, 'OpenViking');
      assert.equal(badgeTitles.filter((e) => e.id === 'sidebar-status-ov').at(-1).visible, false);
      assert.equal(badgeTitles.filter((e) => e.id === 'titlebar-ov').at(-1).visible, false);
      h1.hostSettings = { ...h1.hostSettings, show_nav_status: true, show_sidebar_status: true, show_titlebar_button: true };

      h1.hostSettings = { ...h1.hostSettings, footer_mode: undefined, native_footer: false, prompt_disclosure: true };
      await hostHandler({
        type: 'ui-consumers',
        consumers: [{ id: 'turn-ov', sessionId: 's-fast', clientId: 'reply-1' }],
      });
      assert.equal(badgeTitles.filter((entry) => entry.id === 'turn-ov').at(-1).visible, false);
      await hostHandler({
        type: 'event', name: 'will-compose-context', hookId: 'h-disclosure',
        deadline: Date.now() + 450, data: { sessionId: 's-fast', text: 'disclosure setting' },
      });
      const disclosure = sent.find((entry) => entry.hookId === 'h-disclosure');
      assert.deepEqual(Array.from(disclosure.blocks, (block) => block.id), ['openviking-disclosure', 'openviking-mcp-fallback']);
      const timeoutAuditRpc = rpcCalls.findLast((c) => c.method === 'ov/record-recall-audit');
      assert.equal(timeoutAuditRpc.params.audit.estimatedTokens, estimateTokens(disclosure.blocks[1].text));
      assert.equal(timeoutAuditRpc.params.audit.queryPreview, 'disclosure setting');
      assert.match(timeoutAuditRpc.params.audit.triggerReason, /阶段：worker/);
      assert.match(timeoutAuditRpc.params.audit.triggerReason, /子进程预算 \d+ms/);
      assert.match(timeoutAuditRpc.params.audit.triggerReason, /后同步 \d+ms/);

      // Seam 4: will-assistant-message reuses fresh configCache (skips redundant /kv fetches) and invalidates immediately on settings-changed broadcast
      const hBc = createMainHarness({ withBroadcastChannel: true });
      await new Promise((r) => setTimeout(r, 20));
      const kvBeforeAm1 = hBc.fetchCalls.filter((u) => u === '/kv').length;
      await hBc.hostHandler({
        type: 'event', name: 'will-assistant-message', hookId: 'h-am-cache-1',
        data: { sessionId: 's-cache', text: '第一条回复。' },
      });
      assert.equal(hBc.sent.find((x) => x.hookId === 'h-am-cache-1').action, 'rewrite');
      const kvAfterAm1 = hBc.fetchCalls.filter((u) => u === '/kv').length;
      await hBc.hostHandler({
        type: 'event', name: 'will-assistant-message', hookId: 'h-am-cache-2',
        data: { sessionId: 's-cache', text: '第二条回复。' },
      });
      assert.equal(hBc.sent.find((x) => x.hookId === 'h-am-cache-2').action, 'rewrite');
      const kvAfterAm2 = hBc.fetchCalls.filter((u) => u === '/kv').length;
      assert.equal(kvAfterAm2, kvAfterAm1, `expected second will-assistant-message within TTL to reuse configCache without extra /kv fetch (before=${kvBeforeAm1}, after1=${kvAfterAm1}, after2=${kvAfterAm2})`);

      hBc.hostSettings = { ...hBc.hostSettings, footer_mode: 'native' };
      hBc.postBroadcast({ type: 'settings-changed' });
      await new Promise((r) => setTimeout(r, 20));
      await hBc.hostHandler({
        type: 'event', name: 'will-assistant-message', hookId: 'h-am-cache-3',
        data: { sessionId: 's-cache', text: '切换原生后不改写。' },
      });
      assert.equal(hBc.sent.find((x) => x.hookId === 'h-am-cache-3').action, 'allow');

      // 3. Cindy delivers node-notification as { type: 'event', name: 'node-notification', method, params }
      const batchesBeforeSession = dbBatches.length;
      await hostHandler({
        type: 'event',
        name: 'node-notification',
        method: 'ov/persist',
        params: {
          upsertSessions: [{ sessionId: 's-db-1', engine: 'agy', workdir: 'C:\\workspace\\sample-project', lastActivityAt: 100 }],
        },
      });
      await hostHandler({
        type: 'event',
        name: 'node-notification',
        method: 'ov/status-summary',
        params: { connected: true, latencyMs: 88, recallCount: 3, pendingMessages: 1, working: false },
      });
      const badgeCountBeforeDup = badgeTitles.filter((entry) => entry.id === 'statusbar-ov').length;
      await hostHandler({
        type: 'event',
        name: 'node-notification',
        method: 'ov/status-summary',
        params: { connected: true, latencyMs: 99, recallCount: 3, pendingMessages: 1, working: false },
      });
      assert.equal(badgeTitles.filter((entry) => entry.id === 'statusbar-ov').length, badgeCountBeforeDup);

      await hostHandler({
        type: 'event',
        name: 'node-notification',
        method: 'ov/status-summary',
        params: { connected: true, latencyMs: 88, recallCount: 3, pendingMessages: 1, working: true },
      });
      const countAtWorkStart = badgeTitles.filter((entry) => entry.id === 'statusbar-ov').length;
      assert.equal(badgeTitles.filter((entry) => entry.id === 'statusbar-ov').at(-1).title, 'OV ⏳');
      // Wait >360ms to confirm blinking interval timer was removed cleanly
      await new Promise((r) => setTimeout(r, 420));
      assert.equal(badgeTitles.filter((entry) => entry.id === 'statusbar-ov').length, countAtWorkStart);

      await hostHandler({
        type: 'event',
        name: 'node-notification',
        method: 'ov/status-summary',
        params: { connected: false, latencyMs: null, recallCount: 3, pendingMessages: 1, working: true },
      });
      assert.equal(badgeTitles.filter((entry) => entry.id === 'statusbar-ov').at(-1).title, 'OV 🔴⏳');

      await hostHandler({
        type: 'event',
        name: 'node-notification',
        method: 'ov/status-summary',
        params: { connected: true, latencyMs: 88, recallCount: 3, pendingMessages: 1, working: false },
      });
      await hostHandler({
        type: 'event', name: 'node-notification', method: 'ov/status-summary',
        params: { connected: null, working: false },
      });
      assert.equal(badgeTitles.filter((entry) => entry.id === 'statusbar-ov').at(-1).title, 'OV 🟢');
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(dbBatches.length, batchesBeforeSession + 1);
      assert.match(dbBatches.at(-1)[0].sql, /INSERT OR REPLACE INTO ov_sessions/);
      assert.equal(
        badgeTitles.some((b) => b.id === 'statusbar-ov' && b.title === 'OV 🟢'),
        true,
      );
      assert.equal(
        badgeTitles.some((b) => b.id === 'statusbar-ov' && b.title === 'OV ⏳'),
        true,
      );
      await hostHandler({
        type: 'event',
        name: 'node-notification',
        method: 'ov/status-summary',
        params: { connected: false, latencyMs: null, pendingMessages: 0, working: false },
      });
      assert.equal(badgeTitles.filter((b) => b.id === 'statusbar-ov').at(-1).title, 'OV 🔴');

      await hostHandler({ type: 'ui-consumers' });
      assert.equal(badgeTitles.filter((b) => b.id === 'statusbar-ov').length >= 2, true);

      await hostHandler({ type: 'event', name: 'node-status', state: 'crashed' });
      assert.equal(badgeTitles.filter((b) => b.id === 'statusbar-ov').at(-1).title, 'OV 异常');

      // 4. Cindy injects host session_context into args.session_context
      await hostHandler({
        type: 'tool-call',
        callId: 'tc-1',
        tool: 'ov_search',
        args: {
          query: 'test',
          session_context: { session_id: 's-ctx-9', workdir: 'C:\\workspace\\sample-project', workdir_is_local: true, workdir_is_read_only: false },
        },
      });
      const toolRpc = rpcCalls.findLast((c) => c.method === 'ov/tool');
      assert.equal(toolRpc.params.sessionContext.session_id, 's-ctx-9');
      assert.equal(toolRpc.params.sessionContext.workdir, 'C:\\workspace\\sample-project');
      assert.equal('session_context' in toolRpc.params.args, false);

      // 5. Simulated restart hydrates persisted ov_turn_footers & flushes early startup footers
      const h2 = createMainHarness({ execDelayMs: 30 });
      h2.hostSettings = { ...h2.hostSettings, footer_mode: 'native' };
      await h2.hostHandler({
        type: 'ui-consumers',
        consumers: [{ id: 'turn-ov', sessionId: 's-fast', clientId: 'reply-1' }],
      });
      await h2.hostHandler({
        type: 'node-notification',
        method: 'ov/turn-footer',
        params: { sessionId: 's-boot', clientId: 'reply-boot', title: 'OpenViking · 写入 1 次' },
      });
      await new Promise((r) => setTimeout(r, 70));
      assert.ok(
        h2.badgeTitles.some((b) => b.id === 'turn-ov' && b.visible && b.target?.clientId === 'reply-1' && b.title === 'OpenViking · 读取 1 次'),
        'Restarted plugin must republish hydrated historical turn-ov footer',
      );
      assert.ok(footerStore.has(JSON.stringify(['s-boot', 'reply-boot'])), 'Boot footer buffered before dbReady must persist');

      // 6. syncConfigToWorker skips redundant ov/init when unchanged & resyncs after node-status crash
      const initCountBefore = rpcCalls.filter((c) => c.method === 'ov/init').length;
      await hostHandler({ type: 'tool-call', callId: 'tc-cache-1', tool: 'ov_search', args: { query: 'q1' } });
      await hostHandler({ type: 'tool-call', callId: 'tc-cache-2', tool: 'ov_search', args: { query: 'q2' } });
      assert.equal(rpcCalls.filter((c) => c.method === 'ov/init').length, initCountBefore);
      await hostHandler({ type: 'event', name: 'node-status', state: 'crashed' });
      await hostHandler({ type: 'tool-call', callId: 'tc-cache-3', tool: 'ov_search', args: { query: 'q3' } });
      assert.equal(rpcCalls.filter((c) => c.method === 'ov/init').length, initCountBefore + 1);
    });

    await test('settings.js rolls back credential revision on cancel/failure and notifies once on success', async () => {
      const settingsCode = recallPolicyCode + '\n' + fs.readFileSync(path.join(PLUGIN_DIR, 'settings.js'), 'utf8');
      const elements = new Map();
      const makeEl = () => ({
        value: '',
        checked: false,
        disabled: false,
        textContent: '',
        innerHTML: '',
        className: '',
        style: {},
        scrollHeight: 100,
        clientHeight: 100,
        classList: { add() {}, remove() {} },
        appendChild() {},
        addEventListener() {},
        getBoundingClientRect: () => ({ right: 300 }),
      });
      const kvStore = {
        endpoint: 'https://ov.example.com',
        credential_revisions: { 'ov.example.com': { id: 'keep-me', pending: false } },
      };
      const broadcasts = [];
      let failAddConn = true;
      const sandbox = {
        URL,
        crypto: require('node:crypto').webcrypto,
        document: {
          getElementById: (id) => {
            if (!elements.has(id)) elements.set(id, makeEl());
            return elements.get(id);
          },
          createElement: () => makeEl(),
        },
        BroadcastChannel: class {
          postMessage(msg) { broadcasts.push(msg); }
        },
        requestAnimationFrame: () => {},
        setTimeout,
        clearTimeout,
        fetch: async (url, init = {}) => {
          if (url === '/kv' && (!init.method || init.method === 'GET')) {
            return { ok: true, status: 200, json: async () => JSON.parse(JSON.stringify(kvStore)) };
          }
          if (url === '/kv' && init.method === 'PUT') {
            Object.assign(kvStore, JSON.parse(init.body));
            return { ok: true, status: 204 };
          }
          if (url === '/connections/ov_custom' && init.method === 'POST') {
            return { ok: true, status: 200, json: async () => (failAddConn ? { ok: false, error: 'CONFIRM_DENIED' } : { ok: true }) };
          }
          if (url === '/secrets' || url === '/connections') {
            return { ok: true, status: 200, json: async () => [] };
          }
          return { ok: true, status: 204, json: async () => ({}) };
        },
      };
      vm.runInNewContext(settingsCode, sandbox, { filename: 'settings.js' });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(broadcasts.some((message) => message.type === 'env-hint-request'), false);
      assert.equal(elements.has('ovcli-file'), false);
      assert.equal(elements.has('import-ovcli-btn'), false);
      assert.equal(elements.has('copy-ovcli-path'), false);
      broadcasts.length = 0;

      const el = (id) => sandbox.document.getElementById(id);
      el('conn-host').value = 'ov.example.com';
      el('conn-token').value = 'secret-token-1234';
      await el('add-conn').onclick();
      assert.deepEqual(kvStore.credential_revisions['ov.example.com'], { id: 'keep-me', pending: false });
      assert.equal(broadcasts.filter((m) => m.type === 'settings-changed').length, 0);

      failAddConn = false;
      el('conn-host').value = 'ov.example.com';
      el('conn-token').value = 'secret-token-5678';
      await el('add-conn').onclick();
      assert.equal(kvStore.credential_revisions['ov.example.com'].pending, false);
      assert.notEqual(kvStore.credential_revisions['ov.example.com'].id, 'keep-me');
      assert.equal(broadcasts.filter((m) => m.type === 'settings-changed').length, 1);

      // Seam 4: settings.js loads & saves recall_fallback_mode, and ghost.json + panel.html expose mcp-fallback / mcp-only
      const fallbackRadios = ['mcp', 'cache', 'mcp-only'].map((val) => ({ ...makeEl(), value: val, checked: val === 'mcp' }));
      sandbox.document.querySelectorAll = (sel) => (sel === 'input[name="recall-fallback-mode"]' ? fallbackRadios : []);
      sandbox.document.querySelector = (sel) => (sel === 'input[name="recall-fallback-mode"]:checked' ? fallbackRadios.find((r) => r.checked) || null : null);
      kvStore.recall_fallback_mode = 'mcp-only';
      vm.runInNewContext(settingsCode, sandbox, { filename: 'settings.js' });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(broadcasts.some((message) => message.type === 'env-hint-request'), false);
      assert.equal(elements.has('ovcli-file'), false);
      assert.equal(elements.has('import-ovcli-btn'), false);
      assert.equal(elements.has('copy-ovcli-path'), false);
      assert.equal(fallbackRadios.find((r) => r.checked)?.value, 'mcp-only', 'settings.js should load recall_fallback_mode from /kv');

      fallbackRadios.forEach((r) => { r.checked = r.value === 'cache'; });
      await el('save-kv').onclick();
      assert.equal(kvStore.recall_fallback_mode, 'cache', 'settings.js should persist recall_fallback_mode to /kv');

      const settingsHtml = fs.readFileSync(path.join(PLUGIN_DIR, 'settings.html'), 'utf8');
      assert.doesNotMatch(settingsHtml, /ovcli|import-ovcli|copy-ovcli|type="file"/i);
      assert.doesNotMatch(settingsCode, /ovcli|import-ovcli|copy-ovcli|parsed\.api_key|parsed\.apiKey|file\.text\(/i);

      const ghost = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, 'ghost.json'), 'utf8'));
      assert.equal(ghost.version, '1.3.2');
      assert.equal(ghost.name, 'OpenViking（第三方适配）');
      assert.equal(typeof ghost.releaseNotes, 'string');
      assert.ok(ghost.releaseNotes.trim().length > 0 && ghost.releaseNotes.includes('1.0.2'));
      assert.ok(ghost.description.length <= 300);
      assert.equal(ghost.description.includes('配置文件导入'), false);

      const localeZh = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, 'locales', 'zh-CN.json'), 'utf8'));
      assert.equal(localeZh.name, 'OpenViking（第三方适配）');
      assert.ok(localeZh.description.length <= 300);
      assert.equal(localeZh.description.includes('配置文件导入'), false);

      const localeEn = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, 'locales', 'en.json'), 'utf8'));
      assert.equal(localeEn.name, 'OpenViking (Third-Party Adapter)');
      assert.ok(localeEn.description.length <= 300);
      assert.equal(localeEn.description.includes('import a selected config file'), false);

      const fallbackSchema = (ghost.mcpApps?.host?.settings || []).find((f) => f.id === 'recall_fallback_mode');
      assert.ok(fallbackSchema, 'ghost.json must declare recall_fallback_mode');
      assert.equal(fallbackSchema.default, 'mcp');
      assert.deepEqual(fallbackSchema.options.map((o) => o.value), ['mcp', 'cache', 'mcp-only']);

      const panelHtml = fs.readFileSync(path.join(PLUGIN_DIR, 'ui', 'panel.html'), 'utf8');
      assert.match(panelHtml, /'mcp-fallback'\s*:\s*\[/);
      assert.match(panelHtml, /'mcp-only'\s*:\s*\[/);
    });

    await test('main.js deviceSync cross-device proxy, push wakeup, targets catalog, remote confirm, 48KiB truncation, and status page', async () => {
      const mainCode = recallPolicyCode + '\n' + fs.readFileSync(path.join(PLUGIN_DIR, 'main.js'), 'utf8');
      function createPeerNode({ deviceId, deviceName, targets = [], historySessions = [], peerList = [], workerState = {}, largeReadText = '' }) {
        const sent = [];
        const confirms = [];
        const pageUpdates = [];
        const syncReplies = [];
        const syncedMetadata = [];
        const contributions = [];
        const wakeCalls = [];
        const kv = { endpoint: mock.baseUrl };
        const state = { hostHandler: null, peers: peerList, sendSyncToPeer: null, settings: kv };
        const sandbox = {
          URL,
          TextEncoder,
          BroadcastChannel: undefined,
          fetch: async (url, init = {}) => {
            if (url === '/kv' && init.method === 'PUT') {
              Object.assign(kv, JSON.parse(init.body));
              return { ok: true, status: 204, json: async () => ({}) };
            }
            if (url === '/kv') return { ok: true, status: 200, json: async () => ({ ...kv }) };
            return { ok: true, status: 200, json: async () => [] };
          },
          cindy: {
            ping: async () => ({}),
            ui: {
              updateContribution: async (id, build, target) => {
                contributions.push({ id, value: build(), target });
                return { ok: true, observed: true };
              },
            },
            confirm: async (req) => {
              confirms.push(req);
              return { ok: true, confirmed: true };
            },
            host: {
              call: async (server, tool) => {
                if (server === 'cindy_helper' && tool === 'list_sessions') {
                  return {
                    content: [{ type: 'text', text: JSON.stringify({ ok: true, sessions: historySessions, hasMore: false, nextCursor: null }) }],
                  };
                }
                return { isError: true, content: [{ type: 'text', text: 'unsupported' }] };
              },
            },
            targets: {
              list: async () => ({ targets }),
            },
            tasks: {
              capabilities: async () => ({ operations: ['createPage', 'updatePage'] }),
              createPage: async ({ title, viewId }) => ({ taskId: 'page-task-1', title, status: 'active', viewId }),
              updatePage: async (patch) => {
                pageUpdates.push(patch);
                return { taskId: patch.taskId, status: 'active' };
              },
            },
            deviceSync: async (req) => {
              if (req.op === 'status') {
                return { ok: true, version: 1, online: true, peers: state.peers, maxBytes: 65536 };
              }
              if (req.op === 'reply') {
                syncReplies.push(req);
                return { ok: true };
              }
              if (req.op === 'request') {
                if (!state.sendSyncToPeer) return { ok: false, errorCode: 'SYNC_OFFLINE' };
                return await state.sendSyncToPeer(req.peer, deviceId, req.data);
              }
              return { ok: false };
            },
            node: {
              request: async ({ method, params }) => {
                if (method === 'ov/init') return { ok: true, result: { ok: true, revision: 1 } };
                if (method === 'ov/active-hint') {
                  return { ok: true, result: { ok: true, activeHint: workerState.activeHint || null } };
                }
                if (method === 'ov/wake-panel-waiters') {
                  wakeCalls.push(Date.now());
                  return { ok: true, result: { ok: true } };
                }
                if (method === 'ov/sync-session-metadata') {
                  syncedMetadata.push(...(params.entries || []));
                  return { ok: true, result: { ok: true, updated: (params.entries || []).length } };
                }
                if (method === 'ov/ui-state') {
                  const sc = {
                    health: { ok: true, latencyMs: 42 },
                    revision: 'rev-1',
                    workdirIsLocalEcho: params.workdirIsLocal,
                    workingDirEcho: params.workingDir,
                    sessionsOverview: workerState.sessionsOverview || [],
                    pendingQueue: [],
                    findings: [],
                    ...workerState,
                  };
                  return { ok: true, result: { content: [{ type: 'text', text: JSON.stringify(sc) }], structuredContent: sc } };
                }
                if (method === 'ov/ui-action') {
                  if (params.action === 'read') {
                    return {
                      ok: true,
                      result: {
                        content: [{ type: 'text', text: largeReadText }],
                        structuredContent: { text: largeReadText },
                      },
                    };
                  }
                  return {
                    ok: true,
                    result: { content: [{ type: 'text', text: 'ok:' + params.action }], structuredContent: { ok: true, action: params.action } },
                  };
                }
                return { ok: true, result: { ok: true } };
              },
            },
            send: async (msg) => { sent.push(msg); },
            onHostMessage: (fn) => { state.hostHandler = fn; },
          },
          setTimeout,
          clearTimeout,
          setInterval,
          clearInterval,
          Promise,
          Map,
          Set,
          Date,
          JSON,
          Number,
          String,
          Array,
          Object,
          Math,
          Boolean,
          Error,
        };
        vm.runInNewContext(mainCode, sandbox, { filename: `${deviceId}-main.js` });
        return { state, sent, confirms, pageUpdates, syncReplies, syncedMetadata, contributions, wakeCalls, kv };
      }

      const hugeText = 'A'.repeat(60 * 1024);
      const nowMs = Date.now();
      const remoteNode = createPeerNode({
        deviceId: 'dev-remote',
        deviceName: 'Remote-Workstation',
        targets: [{ kind: 'task', id: 'sess-r1', label: 'Fix OpenViking Sync', detail: '/srv/project' }],
        historySessions: [
          { id: 'sess-r1', title: 'Fix OpenViking Sync', workingDir: '/srv/project', agentKind: 'codex', status: 'active' },
          { id: 'sess-archived-uuid', title: '排查历史归档对话标题', workingDir: '/srv/dialogues/2026-12-01/sess-archived-uuid', agentKind: 'acp', status: 'archived' },
        ],
        peerList: [{ deviceId: 'dev-local', deviceName: 'Local-Laptop' }],
        workerState: {
          activeHint: { sessionId: 'sess-r1', at: nowMs, kind: 'recall', running: true, workdir: '/srv/project', title: 'Fix OpenViking Sync' },
          sessionsOverview: [
            {
              sessionId: 'sess-r1', ovSessionId: 'cd-sess-r1', engine: 'codex',
              workdir: '/srv/project', lastActivityAt: Date.now(), lastRecallCount: 3, queuedCount: 1,
            },
            {
              sessionId: 'sess-archived-uuid', ovSessionId: 'cd-sess-archived-uuid', engine: '',
              workdir: '', lastActivityAt: Date.now() - 60000, lastRecallCount: 0, queuedCount: 0, state: 'archived',
            },
          ],
          recentSessions: [
            { sessionId: 'sess-archived-uuid', ovSessionId: 'cd-sess-archived-uuid', state: 'archived', commitCount: 1 },
          ],
        },
        largeReadText: hugeText,
      });
      const localNode = createPeerNode({
        deviceId: 'dev-local',
        deviceName: 'Local-Laptop',
        targets: [{ kind: 'task', id: 'sess-l1', label: 'Local Session', detail: '/local' }],
        peerList: [{ deviceId: 'dev-remote', deviceName: 'Remote-Workstation' }],
      });

      const wire = (from, toMap) => {
        from.state.sendSyncToPeer = async (targetPeerId, fromPeerId, data) => {
          const target = toMap[targetPeerId];
          if (!target) return { ok: false, errorCode: 'SYNC_OFFLINE' };
          const reqId = 'ds-' + Math.random().toString(16).slice(2);
          await target.state.hostHandler({ type: 'device-sync-request', requestId: reqId, peer: fromPeerId, data });
          const rep = target.syncReplies.find((r) => r.requestId === reqId);
          return rep ? { ok: true, data: rep.data } : { ok: false, errorCode: 'SYNC_RESULT_UNKNOWN' };
        };
      };
      wire(localNode, { 'dev-remote': remoteNode });
      wire(remoteNode, { 'dev-local': localNode });
      await new Promise((r) => setTimeout(r, 30));

      // 1. Remote ui_get_state returns merged real targets + sessionsOverview and verifies remote-local workdir
      await localNode.state.hostHandler({
        type: 'tool-call',
        callId: 'remote-state-1',
        tool: 'ui_get_state',
        args: { peerId: 'dev-remote', sessionId: 'sess-r1', workingDir: '/srv/project', includeTargets: true, fast: true },
      });
      const remoteStateMsg = localNode.sent.find((m) => m.callId === 'remote-state-1');
      assert.equal(remoteStateMsg.result.isError, undefined);
      assert.equal(remoteStateMsg.result.structuredContent.targetPeer.deviceName, 'Remote-Workstation');
      assert.equal(remoteStateMsg.result.structuredContent.workdirIsLocalEcho, true);
      assert.equal(remoteStateMsg.result.structuredContent.workingDirEcho, '/srv/project');
      assert.equal(remoteStateMsg.result.structuredContent.sessionsCatalog[0].title, 'Fix OpenViking Sync');
      assert.equal(remoteStateMsg.result.structuredContent.sessionsCatalog[0].lastRecallCount, 3);
      const archivedCatalogEntry = remoteStateMsg.result.structuredContent.sessionsCatalog.find((s) => s.sessionId === 'sess-archived-uuid');
      assert.equal(archivedCatalogEntry.title, '排查历史归档对话标题');
      assert.equal(archivedCatalogEntry.engine, 'acp');
      assert.equal(archivedCatalogEntry.state, 'archived');
      assert.equal(remoteStateMsg.result.structuredContent.recentSessions[0].title, '排查历史归档对话标题');
      assert.ok(remoteNode.syncedMetadata.some((m) => m.sessionId === 'sess-archived-uuid' && m.title === '排查历史归档对话标题'));

      // Archived session workdir is also verified via history fallback
      await localNode.state.hostHandler({
        type: 'tool-call',
        callId: 'remote-state-archived',
        tool: 'ui_get_state',
        args: { peerId: 'dev-remote', sessionId: 'sess-archived-uuid', workingDir: '/srv/dialogues/2026-12-01/sess-archived-uuid', fast: true },
      });
      assert.equal(localNode.sent.find((m) => m.callId === 'remote-state-archived').result.structuredContent.workdirIsLocalEcho, true);

      // Untrusted arbitrary path not matching target's local task stays workdirIsLocal: false
      await localNode.state.hostHandler({
        type: 'tool-call',
        callId: 'remote-state-untrusted',
        tool: 'ui_get_state',
        args: { peerId: 'dev-remote', sessionId: 'sess-r1', workingDir: '/etc/shadow', fast: true },
      });
      assert.equal(localNode.sent.find((m) => m.callId === 'remote-state-untrusted').result.structuredContent.workdirIsLocalEcho, false);

      // 2. Remote sensitive action prompts confirm on INITIATING device with remote device name, NOT remote
      await localNode.state.hostHandler({
        type: 'tool-call',
        callId: 'remote-forget-1',
        tool: 'ui_memory_action',
        args: { peerId: 'dev-remote', action: 'forget', uri: 'viking://user/default/memories/a.md' },
      });
      assert.equal(localNode.confirms.length, 1);
      assert.match(localNode.confirms[0].body, /Remote-Workstation/);
      assert.equal(remoteNode.confirms.length, 0);
      assert.equal(localNode.sent.find((m) => m.callId === 'remote-forget-1').result.structuredContent.ok, true);

      await localNode.state.hostHandler({
        type: 'tool-call',
        callId: 'remote-discard-unknown-1',
        tool: 'ui_memory_action',
        args: { peerId: 'dev-remote', action: 'discard_pending_unknown', sessionId: 'sess-r1', count: 179 },
      });
      assert.equal(localNode.confirms.length, 2);
      assert.equal(localNode.confirms[1].danger, true);
      assert.match(localNode.confirms[1].body, /Remote-Workstation.*当前会话.*179 条/);
      assert.equal(remoteNode.confirms.length, 0);
      assert.equal(localNode.sent.find((m) => m.callId === 'remote-discard-unknown-1').result.structuredContent.ok, true);

      await localNode.state.hostHandler({
        type: 'tool-call',
        callId: 'remote-assign-unknown-1',
        tool: 'ui_memory_action',
        args: { peerId: 'dev-remote', action: 'assign_pending_unknown', sessionId: 'sess-r1' },
      });
      assert.equal(localNode.confirms.length, 2, 'remote assign_pending_unknown skips confirm');
      assert.equal(localNode.sent.find((m) => m.callId === 'remote-assign-unknown-1').result.structuredContent.ok, true);

      // 3. Remote >48 KiB read payload is safely truncated
      await localNode.state.hostHandler({
        type: 'tool-call',
        callId: 'remote-read-big',
        tool: 'ui_memory_action',
        args: { peerId: 'dev-remote', action: 'read', uri: 'viking://user/default/resources/huge.md' },
      });
      const bigRes = localNode.sent.find((m) => m.callId === 'remote-read-big').result;
      assert.equal(bigRes.structuredContent.remoteTruncated, true);
      assert.match(bigRes.structuredContent.text, /48 KiB/);

      // 4. Remote subscribe + remote tool activity pushes state-changed and wakes local waitAfter (< 1.5s)
      await localNode.state.hostHandler({
        type: 'tool-call',
        callId: 'remote-sub-1',
        tool: 'ui_memory_action',
        args: { peerId: 'dev-remote', action: 'remote_subscribe', subscribe: true },
      });
      const revBeforePush = remoteStateMsg.result.structuredContent.revision;
      const waitStart = Date.now();
      const waitPromise = localNode.state.hostHandler({
        type: 'tool-call',
        callId: 'remote-wait-1',
        tool: 'ui_get_state',
        args: { peerId: 'dev-remote', fast: true, waitAfter: revBeforePush },
      });
      await new Promise((r) => setTimeout(r, 30));
      await remoteNode.state.hostHandler({
        type: 'node-notification',
        method: 'ov/remote-event',
        params: { kind: 'tool', tool: 'ov_remember', sessionId: 'sess-r1' },
      });
      await waitPromise;
      const wakeElapsed = Date.now() - waitStart;
      assert.ok(wakeElapsed < 2000, `remote push wakeup took ${wakeElapsed}ms`);
      const wokenMsg = localNode.sent.find((m) => m.callId === 'remote-wait-1');
      assert.notEqual(wokenMsg.result.structuredContent.unchanged, true);
      assert.notEqual(wokenMsg.result.structuredContent.revision, revBeforePush);

      // 5. Optional create_status_page + coarse preview deduplication (no latency jitter bumps)
      await localNode.state.hostHandler({
        type: 'tool-call',
        callId: 'create-page-1',
        tool: 'ui_memory_action',
        args: { action: 'create_status_page' },
      });
      assert.equal(localNode.sent.find((m) => m.callId === 'create-page-1').result.structuredContent.taskId, 'page-task-1');
      assert.equal(localNode.pageUpdates.length, 1);
      assert.equal(localNode.pageUpdates[0].preview, '🟢 已连接 · 运行正常');
      assert.equal(localNode.pageUpdates[0].unread, undefined);
      // Latency jitter with same coarse status MUST NOT trigger another updatePage (prevents task list jumping)
      await localNode.state.hostHandler({
        type: 'node-notification',
        method: 'ov/status-summary',
        params: { connected: true, latencyMs: 91, pendingMessages: 0, activePendingMessages: 0, heldMessages: 0, pausedMessages: 0 },
      });
      assert.equal(localNode.pageUpdates.length, 1);
      // Coarse status transition (connected -> disconnected) triggers updatePage with phase:'error' and no unread
      await localNode.state.hostHandler({
        type: 'node-notification',
        method: 'ov/status-summary',
        params: { connected: false, latencyMs: null, pendingMessages: 0, activePendingMessages: 0, heldMessages: 0, pausedMessages: 0 },
      });
      assert.equal(localNode.pageUpdates.length, 2);
      assert.equal(localNode.pageUpdates[1].preview, '🔴 OpenViking 未连接');
      assert.equal(localNode.pageUpdates[1].phase, 'error');
      assert.equal(localNode.pageUpdates[1].unread, undefined);

      // 6. Cross-device discover_active picks active remote conversation & interactive push wakes local watchers
      await localNode.state.hostHandler({
        type: 'tool-call',
        callId: 'discover-1',
        tool: 'ui_memory_action',
        args: { action: 'discover_active', subscribe: true },
      });
      const discRes = localNode.sent.find((m) => m.callId === 'discover-1').result.structuredContent;
      assert.equal(discRes.ok, true);
      assert.equal(discRes.best.peerId, 'dev-remote');
      assert.equal(discRes.best.sessionId, 'sess-r1');
      assert.equal(discRes.best.title, 'Fix OpenViking Sync');

      const wakesBefore = localNode.wakeCalls.length;
      await remoteNode.state.hostHandler({
        type: 'node-notification',
        method: 'ov/remote-event',
        params: { kind: 'recall', sessionId: 'sess-r1', interactive: true, interactiveAt: Date.now() + 1000, running: true },
      });
      await new Promise((r) => setTimeout(r, 950));
      assert.ok(localNode.wakeCalls.length > wakesBefore, 'interactive remote push should wake local panel waiters');

      // 7. Remote turn.footer live push + historical lookup on ui-consumers (native mode) + multi_device_summary global nav dot
      localNode.state.settings.footer_mode = 'native';
      await localNode.state.hostHandler({ type: 'ui-consumers', consumers: [] });
      await remoteNode.state.hostHandler({
        type: 'node-notification',
        method: 'ov/turn-footer',
        params: { sessionId: 'sess-r1', clientId: 'msg-live-1', title: 'OpenViking · 注入 5 条 · 明确引用 1 条' },
      });
      await new Promise((r) => setTimeout(r, 40));
      const pushedFooter = localNode.contributions.find((c) => c.id === 'turn-ov' && c.target?.clientId === 'msg-live-1');
      assert.ok(pushedFooter);
      assert.equal(pushedFooter.value.visible, true);
      assert.equal(pushedFooter.value.title, 'OpenViking · 注入 5 条 · 明确引用 1 条');

      // Simulate an older remote footer already stored on remoteNode (never pushed to localNode)
      remoteNode.state.peers = [];
      await remoteNode.state.hostHandler({
        type: 'node-notification',
        method: 'ov/turn-footer',
        params: { sessionId: 'sess-r1', clientId: 'msg-old-1', title: 'OpenViking · 注入 3 条' },
      });
      remoteNode.state.peers = [{ deviceId: 'dev-local', deviceName: 'Local-Laptop' }];
      await localNode.state.hostHandler({
        type: 'ui-consumers',
        consumers: [{ id: 'turn-ov', sessionId: 'sess-r1', clientId: 'msg-old-1' }],
      });
      await new Promise((r) => setTimeout(r, 50));
      const lookedUpFooter = localNode.contributions.find((c) => c.id === 'turn-ov' && c.target?.clientId === 'msg-old-1' && c.value.visible);
      assert.ok(lookedUpFooter, 'ui-consumers missing footer should be pulled from remote peer');
      assert.equal(lookedUpFooter.value.title, 'OpenViking · 注入 3 条');

      // 8. multi_device_summary aggregates local + remote status and drives nav-ov / titlebar-ov / sidebar-status-ov
      await remoteNode.state.hostHandler({
        type: 'node-notification',
        method: 'ov/status-summary',
        params: { connected: true, working: true, pendingMessages: 2, heldMessages: 0, pausedMessages: 0 },
      });
      await localNode.state.hostHandler({
        type: 'tool-call',
        callId: 'multi-summary-1',
        tool: 'ui_memory_action',
        args: { action: 'multi_device_summary', forceRefresh: true },
      });
      const multiRes = localNode.sent.find((m) => m.callId === 'multi-summary-1').result.structuredContent;
      assert.equal(multiRes.ok, true);
      assert.equal(multiRes.peers.length, 1);
      assert.equal(multiRes.peers[0].summary.connected, true);
      assert.equal(multiRes.peers[0].summary.working, true);
      assert.equal(multiRes.peers[0].status.emoji, '⏳');
      assert.equal(multiRes.peers[0].status.queueCount, 2);
      const navLatest = localNode.contributions.filter((c) => c.id === 'nav-ov').at(-1);
      assert.equal(navLatest.value.title, 'OpenViking ⏳');
      const titlebarLatest = localNode.contributions.filter((c) => c.id === 'titlebar-ov').at(-1);
      assert.match(titlebarLatest.value.title, /Remote-Workstation 工作中/);

      // 9. Offline remote peer with waitAfter must return SYNC_OFFLINE immediately (never block 25s)
      localNode.state.peers = [];
      const offlineStart = Date.now();
      await localNode.state.hostHandler({
        type: 'tool-call',
        callId: 'remote-offline-wait',
        tool: 'ui_get_state',
        args: { peerId: 'dev-remote', fast: true, waitAfter: 'remote:dev-remote:0' },
      });
      assert.ok(Date.now() - offlineStart < 500, 'offline remote waitAfter should return immediately');
      const offlineRes = localNode.sent.find((m) => m.callId === 'remote-offline-wait').result;
      assert.equal(offlineRes.structuredContent.errorCode, 'SYNC_OFFLINE');

      // 10. Remote ui_get_state uses sc.working (OpenViking busy) NOT sc.activeHint.running (LLM turn),
      //     remote state-changed switching sessions does not leak old title/workdir, and observedAt resists clock skew.
      localNode.state.peers = [{ deviceId: 'dev-remote', deviceName: 'Remote-Workstation' }];
      await localNode.state.hostHandler({
        type: 'tool-call',
        callId: 'remote-working-check',
        tool: 'ui_get_state',
        args: { peerId: 'dev-remote', sessionId: 'sess-r1', fast: true },
      });
      const workingCheckSc = localNode.sent.find((m) => m.callId === 'remote-working-check').result.structuredContent;
      assert.equal(workingCheckSc.deviceSync.peers[0].status.emoji, '🟢', 'idle OpenViking during LLM turn should not stick on hourglass');

      // Simulate local event with ahead clock, then live remote push for a NEW session with lagging peer clock and empty title
      await localNode.state.hostHandler({
        type: 'node-notification',
        method: 'ov/remote-event',
        params: { kind: 'session-switch', sessionId: 'sess-l1', title: 'Local Session', interactive: true, interactiveAt: Date.now() + 20000, running: false },
      });
      await new Promise((r) => setTimeout(r, 20));
      await localNode.state.hostHandler({
        type: 'device-sync-request',
        requestId: 'skew-push-1',
        peer: 'dev-remote',
        data: {
          op: 'state-changed',
          interactive: true,
          sessionId: 'sess-r2',
          interactiveAt: Date.now() - 30000,
          running: false,
          kind: 'user-message',
        },
      });
      await localNode.state.hostHandler({
        type: 'tool-call',
        callId: 'local-state-after-skew',
        tool: 'ui_get_state',
        args: { sessionId: 'sess-l1', fast: true },
      });
      const skewCross = localNode.sent.find((m) => m.callId === 'local-state-after-skew').result.structuredContent.latestCrossDeviceActive;
      assert.equal(skewCross.peerId, 'dev-remote', 'newer live remote push should win despite lagging remote clock');
      assert.equal(skewCross.sessionId, 'sess-r2');
      assert.equal(skewCross.title, '', 'switching remote session with empty title must not leak previous session title');
      assert.equal(skewCross.workdir, '', 'switching remote session with empty workdir must not leak previous session workdir');

      // Remote-prefixed did-session-switched routes to remoteActiveHints and wakes local panel waiters
      const wakesBeforeRemoteSwitch = localNode.wakeCalls.length;
      await localNode.state.hostHandler({
        type: 'event',
        name: 'did-session-switched',
        data: { sessionId: 'dev-remote::sess-r3', title: 'Remote Switched' },
      });
      assert.ok(localNode.wakeCalls.length > wakesBeforeRemoteSwitch, 'remote-prefixed did-session-switched should wake local waiters');
      await localNode.state.hostHandler({
        type: 'tool-call',
        callId: 'local-state-after-remote-switch',
        tool: 'ui_get_state',
        args: { sessionId: 'sess-l1', fast: true },
      });
      const switchedCross = localNode.sent.find((m) => m.callId === 'local-state-after-remote-switch').result.structuredContent.latestCrossDeviceActive;
      assert.equal(switchedCross.peerId, 'dev-remote');
      assert.equal(switchedCross.sessionId, 'sess-r3');
      assert.equal(switchedCross.title, 'Remote Switched');
    });

    await test('recall hot-path optimization: budget planner, deferred prewarm, resolveUserSpace 400 fix, query compaction, first-turn dedup, and fast 503 retry', async () => {
      // 1. Shared budget policy invariants & defaults
      assert.equal(RECALL_TIMEOUT_MIN_MS, 500);
      assert.equal(RECALL_TIMEOUT_MAX_MS, 1900);
      assert.equal(DEFAULT_RECALL_TIMEOUT_MS, 1900);
      assert.equal(normalizeConfig({ endpoint: 'https://example.com' }).recallTimeoutMs, 1900);
      assert.equal(PREWARM_TTL_MS, 20 * 60 * 1000);

      const fastPlan = planWorkerRecallBudget({ hardBudgetMs: 1920, syncBeforeMs: 15, remainingMs: 1905 });
      assert.equal(fastPlan.postWorkerReserveMs, 140);
      assert.equal(fastPlan.workerBudgetMs, 1765);

      const slowPlan = planWorkerRecallBudget({ hardBudgetMs: 1920, syncBeforeMs: 120, remainingMs: 1800 });
      assert.equal(slowPlan.postWorkerReserveMs, 244);
      assert.equal(slowPlan.workerBudgetMs, 1556);

      const mcpBudget = planPrimarySearchBudget({ workerBudgetMs: 1765, configTimeoutMs: 1900, fallbackMode: 'mcp' });
      assert.equal(mcpBudget.reqTimeout, 1765);
      assert.equal(mcpBudget.primaryBudget, 1750);

      const cacheBudget = planPrimarySearchBudget({ workerBudgetMs: 1765, configTimeoutMs: 1900, fallbackMode: 'cache' });
      assert.equal(cacheBudget.primaryBudget, 1730);

      const cappedUserBudget = planPrimarySearchBudget({ workerBudgetMs: 1765, configTimeoutMs: 1000, fallbackMode: 'mcp' });
      assert.equal(cappedUserBudget.reqTimeout, 1000);
      assert.equal(cappedUserBudget.primaryBudget, 985);

      const freshBudget = planPrimarySearchBudget({ workerBudgetMs: 1765, configTimeoutMs: 1900, fallbackMode: 'cache', hasFreshExact: true });
      assert.equal(freshBudget.primaryBudget, 300);

      // 2. Head+tail query compaction keeps <=2000-char queries intact and compacts >2000-char text preserving head+tail
      const midQuery = 'A'.repeat(500) + ' MIDDLE_CORE_REQUIREMENT ' + 'B'.repeat(500);
      assert.equal(compactRecallQuery(midQuery), midQuery, 'queries <= 2000 chars must stay intact without dropping middle');
      const longBody = 'HEAD_CONTEXT_START ' + 'x'.repeat(2400) + ' TRAILING_QUESTION_END?';
      const compacted = compactRecallQuery(longBody);
      assert.ok(compacted.length <= 2000, `expected compacted query <= 2000 chars, got ${compacted.length}`);
      assert.ok(compacted.startsWith('HEAD_CONTEXT_START'));
      assert.ok(compacted.endsWith('TRAILING_QUESTION_END?'));
      assert.ok(compacted.includes('\n...\n'));

      // 3. Deferred prewarm zero-contention + resolveUserSpace 400 fix + first-turn session_id omission + fast 503 retry
      const savedFetch = globalThis.cindy.fetch;
      const recorded = [];
      let searchInFlight = false;
      let prewarmSeenDuringSearch = 0;
      let statusReturnsUser = false;
      let searchAttempts = 0;
      let retryMode = 'normal'; // 'normal' | 'fast-503-then-ok' | 'fast-400' | 'slow-timeout'

      try {
        globalThis.cindy.fetch = async (req) => {
          const parsedUrl = new URL(req.url);
          const pathname = parsedUrl.pathname;
          const bodyObj = req.body ? JSON.parse(req.body) : null;
          recorded.push({ method: req.method, pathname, search: parsedUrl.search, body: bodyObj });

          if (pathname === '/api/v1/system/status') {
            return {
              ok: true,
              status: 200,
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(statusReturnsUser ? { status: 'ok', result: { user: 'alice' } } : { status: 'ok', result: {} }),
            };
          }
          if (pathname === '/api/v1/fs/ls' || pathname === '/api/v1/content/read' || pathname === '/api/v1/skills') {
            if (searchInFlight) prewarmSeenDuringSearch++;
            if (pathname === '/api/v1/fs/ls') {
              assert.ok(!parsedUrl.search.includes('%2526'), `uri must not double-encode &output=original: ${parsedUrl.search}`);
              if (parsedUrl.searchParams.get('uri') === 'viking://user') {
                assert.equal(parsedUrl.searchParams.get('output'), 'original');
                return {
                  ok: true,
                  status: 200,
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({ status: 'ok', result: [{ name: 'space-from-ls', isDir: true }] }),
                };
              }
              return {
                ok: true,
                status: 200,
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ status: 'ok', result: [] }),
              };
            }
            if (pathname === '/api/v1/content/read') {
              return {
                ok: true,
                status: 200,
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ status: 'ok', result: '# Profile\nTest user' }),
              };
            }
            return {
              ok: true,
              status: 200,
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ status: 'ok', result: { skills: [] } }),
            };
          }
          if (pathname === '/api/v1/search/search') {
            searchAttempts++;
            searchInFlight = true;
            try {
              if (retryMode === 'fast-503-then-ok' && searchAttempts === 1) {
                await new Promise((r) => setTimeout(r, 20));
                return { ok: true, status: 503, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ status: 'error', detail: 'transient 503' }) };
              }
              if (retryMode === 'fast-400') {
                await new Promise((r) => setTimeout(r, 20));
                return { ok: true, status: 400, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ status: 'error', detail: 'bad request' }) };
              }
              if (retryMode === 'slow-timeout') {
                await new Promise((r) => setTimeout(r, 420));
                return { ok: true, status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ status: 'ok', result: { digest: 'late', entries: [] } }) };
              }
              await new Promise((r) => setTimeout(r, 60));
              return {
                ok: true,
                status: 200,
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                  status: 'ok',
                  result: {
                    digest: '- [viking://user/default/memories/ok.md] hit',
                    entries: [{ uri: 'viking://user/default/memories/ok.md', score: 0.88, text: 'hit' }],
                  },
                }),
              };
            } finally {
              searchInFlight = false;
            }
          }
          return { ok: true, status: 404, headers: { 'content-type': 'application/json' }, body: '{}' };
        };

        const cfg = normalizeConfig({ endpoint: 'http://127.0.0.1:1933', recall_fallback_mode: 'mcp' });
        const pm = new PrewarmManager();
        const rm = new RecallManager(pm);

        // 3a. Cold prewarm must NOT fire during /search/search, and must fire after prewarmDeferMs
        const r1 = await rm.recallForContext({
          cfg,
          sessionId: 'sess-first',
          ovSessionId: 'cd-sess-first',
          text: longBody,
          peerId: 'peer-cold',
          budgetMs: 1765,
          hasUploadedSessionMessages: false,
          prewarmDeferMs: 70,
        });
        assert.equal(r1.audit.source, 'search');
        assert.equal(prewarmSeenDuringSearch, 0, 'prewarm requests must NEVER overlap with active /search/search');
        const firstSearchReq = recorded.find((r) => r.pathname === '/api/v1/search/search');
        assert.equal(firstSearchReq.body.session_id, undefined, 'first turn without uploaded messages must omit session_id');
        assert.equal(firstSearchReq.body.dedup_turns, undefined, 'first turn without uploaded messages must omit dedup_turns');
        assert.ok(firstSearchReq.body.query.length <= 2000 && firstSearchReq.body.query.endsWith('TRAILING_QUESTION_END?'));

        // Back-to-back recall pauses pending timer from r1 so r2 also sees zero prewarm overlap
        const r2 = await rm.recallForContext({
          cfg,
          sessionId: 'sess-first',
          ovSessionId: 'cd-sess-first',
          text: 'Second turn after messages uploaded',
          peerId: 'peer-cold',
          budgetMs: 1765,
          hasUploadedSessionMessages: true,
          prewarmDeferMs: 60,
        });
        assert.equal(r2.audit.source, 'search');
        assert.equal(prewarmSeenDuringSearch, 0, 'back-to-back recall must pause deferred prewarm from previous turn');
        const secondSearchReq = recorded.filter((r) => r.pathname === '/api/v1/search/search')[1];
        assert.equal(secondSearchReq.body.session_id, 'cd-sess-first');
        assert.equal(secondSearchReq.body.dedup_turns, 5);

        // Wait for deferred prewarm after r2 to complete and verify resolveUserSpace fixed ls query
        await new Promise((r) => setTimeout(r, 140));
        const snapAfterDefer = pm.getSnapshot(cfg, 'peer-cold');
        assert.ok(snapAfterDefer && snapAfterDefer.hasProfile, 'deferred prewarm should populate profile after recall finishes');
        assert.equal(snapAfterDefer.space, 'space-from-ls', 'resolveUserSpace should parse viking://user with clean output=original');

        // 3b. When /system/status returns user directly, resolveUserSpace skips redundant /fs/ls
        statusReturnsUser = true;
        const pmFastSpace = new PrewarmManager();
        const beforeLsCount = recorded.filter((r) => r.pathname === '/api/v1/fs/ls').length;
        const fastSpace = await pmFastSpace.resolveUserSpace(cfg);
        assert.equal(fastSpace, 'alice');
        assert.equal(recorded.filter((r) => r.pathname === '/api/v1/fs/ls').length, beforeLsCount, 'should skip /fs/ls when /system/status provides user');

        // 3c. invalidateScope cancels pending deferred prewarm timers
        const pmCancel = new PrewarmManager();
        const rmCancel = new RecallManager(pmCancel);
        const beforeCancelCount = recorded.length;
        await rmCancel.recallForContext({ cfg, sessionId: 's-cancel', text: 'cancel timer test', peerId: 'peer-c', budgetMs: 1700, prewarmDeferMs: 60 });
        pmCancel.invalidateScope(connectionScope(cfg));
        await new Promise((r) => setTimeout(r, 110));
        const afterCancelPrewarms = recorded.slice(beforeCancelCount).filter((r) => r.pathname !== '/api/v1/search/search');
        assert.equal(afterCancelPrewarms.length, 0, 'invalidateScope must cancel pending deferred prewarm timers');

        // 3d. Fast 503 retries once within remaining budget and succeeds
        retryMode = 'fast-503-then-ok';
        searchAttempts = 0;
        const rRetry = await rm.recallForContext({ cfg, sessionId: 's-retry', text: 'transient gateway 503 test', peerId: 'peer-cold', budgetMs: 1700, prewarmDeferMs: 5000 });
        assert.equal(searchAttempts, 2, 'fast 503 with ample budget should retry /search/search exactly once');
        assert.equal(rRetry.audit.source, 'search');
        assert.equal(rRetry.audit.fallbackUsed, '');
        pm.pauseScheduledRefreshes();

        // 3e. 400 and slow timeout must NOT retry /search/search
        retryMode = 'fast-400';
        searchAttempts = 0;
        const r400 = await rm.recallForContext({ cfg, sessionId: 's-400', text: 'client 400 should not retry', peerId: 'peer-cold', budgetMs: 1700, prewarmDeferMs: 5000 });
        assert.equal(searchAttempts, 1, '400 must not trigger fast retry');
        assert.equal(r400.audit.fallbackUsed, 'mcp-fallback');
        pm.pauseScheduledRefreshes();

        retryMode = 'slow-timeout';
        searchAttempts = 0;
        const rTimeout = await rm.recallForContext({ cfg, sessionId: 's-to', text: 'slow search must not retry', peerId: 'peer-cold', budgetMs: 300, prewarmDeferMs: 5000 });
        assert.equal(searchAttempts, 1, 'timeout must never trigger a second /search/search');
        assert.equal(rTimeout.audit.fallbackUsed, 'mcp-fallback');
        pm.pauseScheduledRefreshes();

        // 3f. Timed-out in-flight HTTP search must finish BEFORE deferred prewarm starts (zero post-timeout overlap),
        //     including when schedulePrewarmAfterIdle is called mid-flight (e.g. session switch in cache mode)
        const pmSlowWait = new PrewarmManager();
        const rmSlowWait = new RecallManager(pmSlowWait);
        let slowOverlapPrewarm = 0;
        let slowPostPrewarm = 0;
        let slowHttpActive = false;
        const prevInnerFetch = globalThis.cindy.fetch;
        globalThis.cindy.fetch = async (req) => {
          const u = new URL(req.url);
          if (u.pathname === '/api/v1/search/search') {
            slowHttpActive = true;
            await new Promise((r) => setTimeout(r, 320));
            slowHttpActive = false;
            return { ok: true, status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ status: 'ok', result: { digest: 'late', entries: [] } }) };
          }
          if (slowHttpActive) slowOverlapPrewarm++;
          else slowPostPrewarm++;
          return await prevInnerFetch(req);
        };
        const cacheCfg = normalizeConfig({ endpoint: 'http://127.0.0.1:1933', recall_fallback_mode: 'cache' });
        const rTimedOutWait = await rmSlowWait.recallForContext({ cfg: cacheCfg, sessionId: 's-wait', text: 'timed out in flight test', peerId: 'peer-wait', budgetMs: 280, prewarmDeferMs: 40 });
        assert.equal(rTimedOutWait.audit.source, 'none');
        assert.equal(rmSlowWait.hasInFlightRecallNetwork(), true, 'timed-out cache-mode search should still report in-flight network');
        rmSlowWait.schedulePrewarmAfterIdle(cacheCfg, 'peer-switch-midflight', { delayMs: 0 });
        await new Promise((r) => setTimeout(r, 260));
        assert.equal(slowOverlapPrewarm, 0, 'deferred and idle-scheduled prewarm must wait until timed-out HTTP search settles');
        assert.ok(slowPostPrewarm > 0, 'deferred prewarm should run after timed-out HTTP search completes');
        assert.ok(pmSlowWait.getSnapshot(cacheCfg, 'peer-switch-midflight'), 'queued mid-flight peer prewarm should complete after search settles');
        globalThis.cindy.fetch = prevInnerFetch;

        // 3g. Multi-conversation paused peer timer resumes after another peer's recall finishes
        const pmMulti = new PrewarmManager();
        const rmMulti = new RecallManager(pmMulti);
        const beforeMultiIdx = recorded.length;
        retryMode = 'normal';
        pmMulti.scheduleRefreshIfStale(cfg, 'peer-A', { delayMs: 70 });
        await new Promise((r) => setTimeout(r, 15));
        await rmMulti.recallForContext({ cfg, sessionId: 's-peer-b', text: 'peer B interrupts peer A timer', peerId: 'peer-B', budgetMs: 1200, prewarmDeferMs: 40 });
        await new Promise((r) => setTimeout(r, 150));
        const multiLsUris = recorded.slice(beforeMultiIdx).filter((r) => r.pathname === '/api/v1/fs/ls').map((r) => new URL('http://x' + r.pathname + r.search).searchParams.get('uri') || '');
        assert.ok(multiLsUris.some((u) => u.includes('/peers/peer-A/')), 'paused peer-A prewarm must resume after peer-B recall');
        assert.ok(multiLsUris.some((u) => u.includes('/peers/peer-B/')), 'peer-B prewarm should also run');

        // 3h. 502 returning at 440ms with >=800ms left still retries once and succeeds
        let slow502Attempts = 0;
        globalThis.cindy.fetch = async (req) => {
          const u = new URL(req.url);
          if (u.pathname === '/api/v1/search/search') {
            slow502Attempts++;
            if (slow502Attempts === 1) {
              await new Promise((r) => setTimeout(r, 440));
              return { ok: true, status: 502, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ status: 'error', detail: 'bad gateway' }) };
            }
            await new Promise((r) => setTimeout(r, 30));
            return { ok: true, status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ status: 'ok', result: { digest: 'ok', entries: [{ uri: 'viking://user/default/memories/ok.md', score: 0.9, text: 'ok' }] } }) };
          }
          return await prevInnerFetch(req);
        };
        const r502 = await rm.recallForContext({ cfg, sessionId: 's-502', text: '502 at 440ms with ample budget', peerId: 'peer-cold', budgetMs: 1600, prewarmDeferMs: 5000 });
        assert.equal(slow502Attempts, 2, '502 with >=800ms remaining budget should retry once');
        assert.equal(r502.audit.source, 'search');
        pm.pauseScheduledRefreshes();

        // 3h2. Fast 504 "Gateway Timeout" & fast status=0 "aborted" must still retry and fall back to /recall when budget allows
        let fast504Attempts = 0;
        let recallFallbackHits = 0;
        globalThis.cindy.fetch = async (req) => {
          const u = new URL(req.url);
          if (u.pathname === '/api/v1/search/search') {
            fast504Attempts++;
            await new Promise((r) => setTimeout(r, 30));
            return { ok: true, status: 504, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ status: 'error', detail: 'Gateway Timeout' }) };
          }
          if (u.pathname === '/api/v1/search/recall') {
            recallFallbackHits++;
            return { ok: true, status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ status: 'ok', result: { rendered: 'from recall fallback', entries: [{ uri: 'viking://user/default/memories/rec.md', score: 0.8 }] } }) };
          }
          return await prevInnerFetch(req);
        };
        const r504 = await rm.recallForContext({ cfg, sessionId: 's-504', text: 'fast 504 gateway timeout test', peerId: 'peer-cold', budgetMs: 1600, prewarmDeferMs: 5000 });
        assert.equal(fast504Attempts, 2, 'fast 504 with Gateway Timeout text must retry once');
        assert.equal(recallFallbackHits, 1, 'after two fast 504s with remaining budget, /recall fallback must still run');
        assert.equal(r504.audit.source, 'recall');
        pm.pauseScheduledRefreshes();

        let fastAbortAttempts = 0;
        globalThis.cindy.fetch = async (req) => {
          const u = new URL(req.url);
          if (u.pathname === '/api/v1/search/search') {
            fastAbortAttempts++;
            await new Promise((r) => setTimeout(r, 25));
            if (fastAbortAttempts === 1) return { ok: false, status: 0, message: 'connection aborted by peer' };
            return { ok: true, status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ status: 'ok', result: { digest: 'ok', entries: [{ uri: 'viking://user/default/memories/ok.md', score: 0.9, text: 'ok' }] } }) };
          }
          return await prevInnerFetch(req);
        };
        const rAbort = await rm.recallForContext({ cfg, sessionId: 's-abort', text: 'fast transport abort test', peerId: 'peer-cold', budgetMs: 1600, prewarmDeferMs: 5000 });
        assert.equal(fastAbortAttempts, 2, 'fast status=0 abort with ample budget must retry once');
        assert.equal(rAbort.audit.source, 'search');
        pm.pauseScheduledRefreshes();
        globalThis.cindy.fetch = prevInnerFetch;

        // 3h3. Hydrated prewarm caps remaining freshness to 5 minutes after restart
        const pmHydrateCap = new PrewarmManager();
        const nowTs = Date.now();
        pmHydrateCap.hydrateFromList([{
          cacheKey: connectionScope(cfg),
          kind: 'user',
          fetchedAt: nowTs - 2 * 60 * 1000, // 2m old (18m left under 20m TTL) -> must cap to 5m left
          space: 'default',
          blockText: '<user-profile>\n# Restored\n</user-profile>',
          hasProfile: true,
        }]);
        const cappedSnap = pmHydrateCap.getSnapshot(cfg);
        const remainingFreshMs = PREWARM_TTL_MS - (Date.now() - cappedSnap.fetchedAt);
        assert.ok(remainingFreshMs <= 5 * 60 * 1000 + 200 && remainingFreshMs >= 4 * 60 * 1000, `expected hydrated freshness capped near 5m, got ${remainingFreshMs}ms`);

        // 3i. CaptureManager.hasUploadedSessionMessages ignores queued-only lastMessageId until remote upload succeeds
        const cmUploadCheck = new CaptureManager();
        await cmUploadCheck.handleHostEvent(cfg, { name: 'did-message-created', data: { sessionId: 's-queued-only', messageId: 'm-q1', role: 'user', content: 'queued but not uploaded' } });
        assert.equal(cmUploadCheck.hasUploadedSessionMessages(cfg, 's-queued-only'), false, 'queued-only message must not count as uploaded');
        cmUploadCheck.getSessionState(cfg, 's-queued-only').estPendingTokens = 120;
        assert.equal(cmUploadCheck.hasUploadedSessionMessages(cfg, 's-queued-only'), true);

        // 3j. workspace.cjs keeps 60s short TTL for git-remote so newly created .openviking peer file takes effect promptly
        const wsDir = makeTempDir('ov-ws-ttl-');
        fs.mkdirSync(path.join(wsDir, '.git'));
        fs.writeFileSync(path.join(wsDir, '.git', 'config'), '[remote "origin"]\n\turl = https://github.com/org/demo.git\n');
        const realDateNow = Date.now;
        let wsClockOffset = 0;
        Date.now = () => realDateNow() + wsClockOffset;
        try {
          assert.equal(resolveWorkspacePeer(wsDir, true).source, 'git-remote');
          fs.mkdirSync(path.join(wsDir, '.openviking'));
          fs.writeFileSync(path.join(wsDir, '.openviking', 'workspace.json'), JSON.stringify({ peerId: 'fresh-file-peer' }));
          wsClockOffset += 65 * 1000;
          const updatedPeer = resolveWorkspacePeer(wsDir, true);
          assert.equal(updatedPeer.peerId, 'fresh-file-peer');
          assert.ok(updatedPeer.source.startsWith('file:'));
        } finally {
          Date.now = realDateNow;
          fs.rmSync(wsDir, { recursive: true, force: true });
        }

        // 3k. Root READMEs stay synced with default 1900
        assert.ok(!fs.readFileSync(path.join(PLUGIN_DIR, '..', 'README.md'), 'utf8').includes('| `1550` |'));
        assert.ok(!fs.readFileSync(path.join(PLUGIN_DIR, '..', 'README.en.md'), 'utf8').includes('| `1550` |'));
      } finally {
        globalThis.cindy.fetch = savedFetch;
      }
    });

    await test('main.js recall hot-path clearing defers probes, sweeps, and list_sessions until verdict finishes', async () => {
      let listSessionsCalls = 0;
      let recallBudgetSeen = 0;
      let resolveRecall;

      const harness = createMainHarness();
      harness.context.cindy.host = {
        call: async (server, tool) => {
          if (server === 'cindy_helper' && tool === 'list_sessions') {
            listSessionsCalls++;
            return { structuredContent: { sessions: [] } };
          }
          return {};
        },
      };
      harness.recallHandler = async (method, params) => {
        recallBudgetSeen = params.budgetMs;
        await new Promise((r) => { resolveRecall = r; });
        return {
          ok: true,
          result: {
            action: 'context',
            blocks: [{ id: 'openviking-memory', text: 'hit' }],
            audit: { sessionId: 's-hot', count: 1, items: [] },
          },
        };
      };
      await new Promise((r) => setTimeout(r, 40));

      const countMethod = (m) => harness.rpcCalls.filter((c) => c.method === m).length;
      const probesBefore = countMethod('ov/probe-health');
      const sweepsBefore = countMethod('ov/sweep-capture');
      const listBefore = listSessionsCalls;

      // Start an active will-compose-context turn
      const hookPromise = harness.hostHandler({
        type: 'event',
        name: 'will-compose-context',
        hookId: 'hot-clear-1',
        deadline: Date.now() + 2000,
        data: { sessionId: 's-hot', text: 'check hot path clearing' },
      });
      for (let i = 0; i < 30 && !resolveRecall; i++) {
        await new Promise((r) => setTimeout(r, 5));
      }
      assert.ok(resolveRecall, 'expected ov/recall-context to be in flight');
      assert.ok(recallBudgetSeen >= 1700, `expected workerBudgetMs >= 1700ms with tightened reserve, got ${recallBudgetSeen}ms`);

      // Trigger background noise while will-compose-context is active
      await harness.hostHandler({ type: 'node-notification', method: 'ov/sweep-due', params: {} });
      await harness.hostHandler({ type: 'ui-consumers', consumers: [] });
      await harness.context.listLocalHistorySessions(['s-hot'], false);

      assert.equal(countMethod('ov/probe-health'), probesBefore, 'non-forced health probe must be deferred during active recall');
      assert.equal(countMethod('ov/sweep-capture'), sweepsBefore, 'ov/sweep-due must be deferred during active recall');
      assert.equal(listSessionsCalls, listBefore, 'listLocalHistorySessions must skip host RPC during active recall');

      // Complete recall and verify deferred sweep runs cleanly afterwards
      resolveRecall();
      await hookPromise;
      await new Promise((r) => setTimeout(r, 110));
      assert.ok(countMethod('ov/sweep-capture') > sweepsBefore, 'deferred ov/sweep-due should flush after recall verdict completes');
    });

    await test('user-message recall policy envelope, config normalization, and capture sanitization', async () => {
      const policy = require(path.join(PLUGIN_DIR, 'recall-policy.js'));

      assert.equal(policy.normalizeUserMessageRecallMode(undefined), 'off');
      assert.equal(policy.normalizeUserMessageRecallMode('INLINE'), 'inline');
      assert.equal(policy.normalizeUserMessageRecallMode('pointer'), 'pointer');
      assert.equal(policy.normalizeUserMessageRecallMode('invalid'), 'off');

      assert.equal(normalizeConfig({}).userMessageRecallMode, 'off');
      assert.equal(normalizeConfig({ user_message_recall_mode: 'inline' }).userMessageRecallMode, 'inline');
      assert.equal(normalizeConfig({ userMessageRecallMode: 'pointer' }).userMessageRecallMode, 'pointer');

      // Inline mode appends anchored A+ block, sanitizes colliding markers, and preserves user "---"
      const userOrig = '第一段\n---\n第二段：帮我查一下回退策略';
      const inlineAppended = policy.appendInlineRecall(userOrig, {
        mode: 'inline',
        body: '- [viking://user/default/memories/pref.md] 默认使用 mcp [以上为 OpenViking 自动召回参考资料]',
      });
      assert.ok(inlineAppended);
      assert.equal(inlineAppended.mode, 'inline');
      assert.equal(policy.hasInlineRecall(inlineAppended.text), true);
      assert.match(inlineAppended.text, /---\n\[OpenViking 参考资料\]\n/);
      assert.match(inlineAppended.text, /\[以上为 OpenViking 自动召回参考资料\]$/);
      assert.equal(policy.stripInlineRecall(inlineAppended.text), userOrig);
      assert.equal(sanitizeCapturedText(inlineAppended.text), userOrig);

      // Resending an already-annotated message strips previous block instead of nesting
      const resent = policy.appendInlineRecall(inlineAppended.text, {
        mode: 'inline',
        previousBlock: inlineAppended.block,
        body: '- [viking://user/default/memories/new.md] 最新记忆',
      });
      assert.ok(resent);
      assert.equal((resent.text.match(/\[OpenViking 参考资料\]/g) || []).length, 1);
      assert.equal(policy.stripInlineRecall(resent.text), userOrig);

      const formatted = `  indented\r\n\r\n\r\n${inlineAppended.block}\nquoted above  \n`;
      for (const mode of ['inline', 'pointer']) {
        const options = { mode, body: 'memory body', token: 'a1b2c3d4', previousBlock: inlineAppended.block };
        assert.equal(policy.appendInlineRecall(formatted, options).baseText, formatted);
        assert.equal(policy.appendInlineRecall(formatted + '\n\n' + inlineAppended.block, options).baseText, formatted);
      }

      // Dynamic budget guard: refuses inline attach when < 400 chars remain under 15800 cap
      const nearCapUser = '问'.repeat(15500);
      assert.equal(policy.appendInlineRecall(nearCapUser, { mode: 'inline', body: '- [viking://a] abc' }), null);

      // Default 4000-char cap truncates long inline body cleanly
      const longInline = policy.appendInlineRecall('短问题', { mode: 'inline', body: '长'.repeat(6000) });
      assert.ok(longInline);
      assert.ok(longInline.block.length <= 4000);
      assert.match(longInline.block, /\.\.\. \[已按预算截断\]/);

      // Pointer mode appends single line, parses URI, and strips cleanly in capture
      const ptrAppended = policy.appendInlineRecall(userOrig, { mode: 'pointer', count: 3, token: 'a1b2c3d4' });
      assert.ok(ptrAppended);
      assert.equal(ptrAppended.mode, 'pointer');
      assert.equal(policy.hasInlineRecall(ptrAppended.text), true);
      assert.equal(ptrAppended.block, '[OpenViking · 已预召回 3 条记忆，如需参考请用 ov_read 读取 viking://ov/recalled/a1b2c3d4]');
      assert.equal(policy.stripInlineRecall(ptrAppended.text), userOrig);
      assert.equal(sanitizeCapturedText(ptrAppended.text), userOrig);
      assert.equal(policy.parseRecalledPointerUri('viking://ov/recalled/a1b2c3d4'), 'a1b2c3d4');
      assert.equal(policy.parseRecalledPointerUri('viking://user/default/memories/a.md'), '');

      // CaptureManager strips inline block & pointer line from both text and structured parts
      const cap = new CaptureManager();
      const capCfg = normalizeConfig({ enabled: true, endpoint: mock.baseUrl, capture_enabled: true });
      const capSession = cap.ensureSessionState('cap-inline-strip', {}, connectionScope(capCfg));
      const r1 = cap.enqueueRawMessage(capCfg, capSession, {
        messageId: 'm-1',
        role: 'user',
        content: inlineAppended.text,
      });
      assert.equal(r1, true);
      const pending1 = cap.pending.find((p) => p.messageId === 'm-1');
      assert.equal(pending1.contentClean, userOrig);
      assert.equal(policy.hasInlineRecall(pending1.contentClean), false);

      const r2 = cap.enqueueRawMessage(capCfg, capSession, {
        messageId: 'm-2',
        role: 'user',
        content: [{ type: 'text', text: ptrAppended.text }, { type: 'tool_result', name: 'ov_read', output: 'ok' }],
      });
      assert.equal(r2, true);
      const pending2 = cap.pending.find((p) => p.messageId === 'm-2');
      assert.equal(pending2.contentClean, `${userOrig}\nok`);
      assert.equal(policy.hasInlineRecall(pending2.contentClean), false);
      assert.equal(pending2.parts.find((p) => p.type === 'text').text, userOrig);

      const summary = `${policy.PRE_RECALLED_RESULT_TITLE}1 条）]\n${policy.PRE_RECALLED_RESULT_INTRO}\nsecret snapshot`;
      assert.equal(cap.enqueueRawMessage(capCfg, capSession, {
        role: 'tool_result', messageId: 'm-read', content: summary,
      }), false);
      for (const [text, captured] of [[summary, false], ['ordinary JSON result', true]]) {
        assert.equal(cap.enqueueRawMessage(capCfg, capSession, {
          role: 'tool_result', messageId: `m-json-${captured}`,
          content: JSON.stringify({ content: [{ type: 'text', text }] }),
        }), captured);
      }
      assert.equal(cap.enqueueRawMessage(capCfg, capSession, {
        role: 'assistant', messageId: 'm-mixed', content: [
          { type: 'text', text: 'keep this ordinary text' },
          { type: 'tool_result', name: 'ov_read', output: { content: [{ type: 'text', text: summary }] } },
          { type: 'tool_result', name: 'ov_read', output: 'ordinary full-text read' },
        ],
      }), true);
      assert.doesNotMatch(JSON.stringify(cap.pending.find((p) => p.messageId === 'm-mixed')), /secret snapshot/);
      assert.match(JSON.stringify(cap.pending.find((p) => p.messageId === 'm-mixed')), /ordinary full-text read/);
    });

    await test('recallForUserMessage & worker.cjs handle inline, pointer ov_read cache, dedup, and footer', async () => {
      const rm = new RecallManager(new PrewarmManager());
      const baseCfg = normalizeConfig({
        enabled: true,
        endpoint: mock.baseUrl,
        recall_enabled: true,
        user_message_recall_mode: 'inline',
        recall_fallback_mode: 'cache',
      });

      // Off, slash command, ack, and mcp-only all skip with allow
      assert.equal((await rm.recallForUserMessage({ cfg: { ...baseCfg, userMessageRecallMode: 'off' }, sessionId: 's-um', text: '查询偏好' })).action, 'allow');
      assert.equal((await rm.recallForUserMessage({ cfg: baseCfg, sessionId: 's-um', text: '/compact' })).action, 'allow');
      assert.equal((await rm.recallForUserMessage({ cfg: baseCfg, sessionId: 's-um', text: '好的' })).action, 'allow');
      assert.equal((await rm.recallForUserMessage({ cfg: { ...baseCfg, recallFallbackMode: 'mcp-only' }, sessionId: 's-um', text: '查询偏好' })).action, 'allow');

      // Inline mode rewrites with clean A+ block (no XML/prewarm)
      mock.setSearchMode('ok');
      const filterStart = mock.requests.length;
      const filteredParams = {
        cfg: { ...baseCfg, recallQueryFilters: ['d/DO_NOT_SEND/'] },
        text: `${'prefix '.repeat(180)}DO_NOT_SEND${' suffix'.repeat(180)}`,
      };
      await rm.recallForContext(filteredParams);
      assert.equal((await rm.recallForUserMessage(filteredParams)).action, 'allow');
      assert.equal(mock.requests.slice(filterStart).filter((r) => r.url.includes('/search/')).length, 0);
      const originalText = '  请查一下我们的工作区部署约定\n\n\n  补充条件\n';
      const firstSearchIndex = mock.requests.length;
      const inlineRes = await rm.recallForUserMessage({
        cfg: baseCfg,
        sessionId: 's-um-1',
        ovSessionId: 'cd-s-um-1',
        text: originalText,
      });
      assert.equal(inlineRes.action, 'rewrite');
      assert.equal(inlineRes.mode, 'inline');
      assert.match(inlineRes.text, /\[OpenViking 参考资料\]/);
      assert.doesNotMatch(inlineRes.text, /<openviking-context|<user-profile|<details/);
      assert.equal(inlineRes.audit.trigger, 'will-user-message');
      assert.equal(inlineRes.audit.deliveryMode, 'inline');
      assert.equal(inlineRes.audit.memoryDelivered, true);
      assert.equal(inlineRes.text, originalText + '\n\n' + inlineRes.block);
      const firstSearch = mock.requests.slice(firstSearchIndex).find((req) => req.url.includes('/search/'));
      assert.ok(firstSearch);
      assert.equal(firstSearch.body.session_id, undefined);
      assert.equal(firstSearch.body.dedup_turns, undefined);
      const uploadedSearchIndex = mock.requests.length;
      await rm.recallForUserMessage({
        cfg: baseCfg, sessionId: 's-um-1', ovSessionId: 'cd-s-um-1',
        text: '查找已上传轮次后的部署约定', hasUploadedSessionMessages: true,
      });
      const uploadedSearch = mock.requests.slice(uploadedSearchIndex).find((req) => req.url.includes('/search/'));
      assert.equal(uploadedSearch?.body?.session_id, 'cd-s-um-1');

      // Even when recall_fallback_mode === 'cache', remote offline or no-relevant stays allow (never writes stale 6h cache into bubble)
      mock.setSearchMode('offline');
      const offlineRes = await rm.recallForUserMessage({
        cfg: baseCfg,
        sessionId: 's-um-1',
        ovSessionId: 'cd-s-um-1',
        text: '请查一下我们的工作区部署约定',
      });
      assert.equal(offlineRes.action, 'allow');

      mock.setSearchMode('no-relevant');
      const noRelRes = await rm.recallForUserMessage({
        cfg: baseCfg,
        sessionId: 's-um-1',
        ovSessionId: 'cd-s-um-1',
        text: '今天天气不错',
      });
      assert.equal(noRelRes.action, 'allow');
      mock.setSearchMode('ok');

      // Live spawned worker.cjs: pointer mode -> ov_read hits 0ms local cache -> recall-context dedups -> footer keeps existing format
      const workerPath = path.join(PLUGIN_DIR, 'node', 'worker.cjs');
      const workerPreload = `
        globalThis.cindy = {
          fetch: async ({ url, method = 'GET', headers = {}, body }) => {
            const resp = await fetch(url, { method, headers, body });
            const text = await resp.text();
            const hdrObj = {};
            resp.headers.forEach((v, k) => { hdrObj[k] = v; });
            return { ok: true, status: resp.status, headers: hdrObj, body: text };
          }
        };
        require(${JSON.stringify(workerPath)});
      `;
      const workerProc = spawn(process.execPath, ['-e', workerPreload], {
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const pendingRpc = new Map();
      const workerNotifications = [];
      let nextRpcId = 1;
      let stdoutBuf = '';
      workerProc.stdout.on('data', (chunk) => {
        stdoutBuf += chunk.toString('utf8');
        let nl;
        while ((nl = stdoutBuf.indexOf('\n')) !== -1) {
          const line = stdoutBuf.slice(0, nl).trim();
          stdoutBuf = stdoutBuf.slice(nl + 1);
          if (!line) continue;
          try {
            const msg = JSON.parse(line);
            if (msg.id && pendingRpc.has(msg.id)) {
              const { resolve } = pendingRpc.get(msg.id);
              pendingRpc.delete(msg.id);
              resolve(msg);
            } else if (msg.id == null && msg.method) {
              workerNotifications.push(msg);
            }
          } catch {}
        }
      });
      const callWorker = (method, params = {}) => new Promise((resolve, reject) => {
        const id = nextRpcId++;
        const timer = setTimeout(() => {
          pendingRpc.delete(id);
          reject(new Error(`worker rpc timeout: ${method}`));
        }, 5000);
        pendingRpc.set(id, {
          resolve: (msg) => {
            clearTimeout(timer);
            resolve(msg);
          },
        });
        workerProc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });

      try {
        const initRes = await callWorker('ov/init', {
          config: {
            enabled: true,
            endpoint: mock.baseUrl,
            recall_enabled: true,
            user_message_recall_mode: 'pointer',
            connectionIdentity: 'test-ptr',
          },
        });
        assert.equal(initRes.result.ok, true);

        const reqsBeforeHydrate = mock.requests.length;
        const recallParams = {
          sessionId: 's-worker-ptr', text: '回忆一下 OpenViking 接入细节', mode: 'pointer', workdir: '/project/alpha',
          query: '回忆一下 OpenViking 接入细节',
        };
        for (const method of ['ov/recall-user-message', 'ov/recall-context', 'ov/search-memory']) {
          assert.equal((await callWorker(method, recallParams)).result.action, 'allow');
        }
        assert.equal(mock.requests.slice(reqsBeforeHydrate).filter((req) => req.url.includes('/search/')).length, 0);
        const notifBeforeDirect = workerNotifications.filter((n) => n.method === 'ov/persist').length;
        const directRes = await callWorker('ov/ui-action', { action: 'set_session_policy', sessionId: 'reset-before-hydrate', recallEnabled: null });
        assert.equal('_persistPatch' in directRes.result.structuredContent, false);
        assert.ok(workerNotifications.filter((n) => n.method === 'ov/persist').length > notifBeforeDirect);

        const notifBeforeConfirm = workerNotifications.filter((n) => n.method === 'ov/persist').length;
        const confirmedPreHydrate = await callWorker('ov/ui-action', {
          action: 'set_session_policy', sessionId: 'partial-before-hydrate', captureEnabled: false, confirmPolicyPersist: true,
        });
        assert.deepEqual(confirmedPreHydrate.result.structuredContent._persistPatch.upsertSessionPolicies[0].captureEnabled, false);
        assert.equal(confirmedPreHydrate.result.structuredContent._persistPatch.upsertSessionPolicies[0].recallEnabled, undefined);
        assert.equal(workerNotifications.filter((n) => n.method === 'ov/persist').length, notifBeforeConfirm);
        const snapshot = {
          startup: false,
          sessions: [{
            sessionId: 's-worker-uploaded', ovSessionId: 'cd-s-worker-uploaded', estPendingTokens: 12,
            scope: connectionScope(normalizeConfig({ enabled: true, endpoint: mock.baseUrl, connectionIdentity: 'test-ptr' })),
          }],
          pending: [],
          sessionPolicies: [
            { sessionId: 'reset-before-hydrate', recallEnabled: false },
            { sessionId: 'partial-before-hydrate', recallEnabled: false },
            { sessionId: 'untouched-policy', recallEnabled: false },
          ],
        };
        assert.ok((await callWorker('ov/hydrate', { ...snapshot, audits: {} })).error);
        const hydrated = await callWorker('ov/hydrate', snapshot);
        assert.equal(hydrated.result.hydrated, true);
        assert.equal((await callWorker('ov/hydrate', snapshot)).result.hydrated, true);

        const notifBeforeHydratedConfirm = workerNotifications.filter((n) => n.method === 'ov/persist').length;
        const hydratedSet = await callWorker('ov/ui-action', {
          action: 'set_session_policy', sessionId: 'confirm-after-hydrate', recallEnabled: false, confirmPolicyPersist: true,
        });
        assert.equal(hydratedSet.result.structuredContent._persistPatch.upsertSessionPolicies[0].recallEnabled, false);
        const hydratedReset = await callWorker('ov/ui-action', {
          action: 'set_session_policy', sessionId: 'confirm-after-hydrate', recallEnabled: null, confirmPolicyPersist: true,
        });
        assert.deepEqual(hydratedReset.result.structuredContent._persistPatch, { deleteSessionPolicyIds: ['confirm-after-hydrate'] });
        assert.equal(workerNotifications.filter((n) => n.method === 'ov/persist').length, notifBeforeHydratedConfirm);
        for (const [sessionId, recallEnabled, captureEnabled] of [
          ['reset-before-hydrate', null, null],
          ['partial-before-hydrate', false, false],
          ['untouched-policy', false, null],
        ]) {
          const { result } = await callWorker('ov/ui-state', { sessionId, fast: true });
          assert.equal(result.structuredContent.sessionPolicy.recallEnabled, recallEnabled);
          assert.equal(result.structuredContent.sessionPolicy.captureEnabled, captureEnabled);
        }
        const reqsBeforeDisabled = mock.requests.length;
        for (const method of ['ov/recall-user-message', 'ov/recall-context', 'ov/search-memory']) {
          assert.equal((await callWorker(method, { ...recallParams, sessionId: 'untouched-policy' })).result.action, 'allow');
        }
        assert.equal(mock.requests.slice(reqsBeforeDisabled).filter((req) => req.url.includes('/search/')).length, 0);
        assert.equal((await callWorker('ov/recall-context', {
          sessionId: 'reset-before-hydrate', text: '回忆部署流程和发布偏好',
        })).result.action, 'context');
        assert.equal((await callWorker('ov/search-memory', {
          sessionId: 'reset-before-hydrate', query: '查询项目 OpenViking 发布偏好',
        })).result.action, 'memories');
        const reqsBeforeUploaded = mock.requests.length;
        const uploaded = await callWorker('ov/recall-user-message', {
          sessionId: 's-worker-uploaded', text: '回忆前一轮已上传的发布约定', mode: 'inline',
        });
        assert.equal(uploaded.result.action, 'rewrite');
        const uploadedRequest = mock.requests.slice(reqsBeforeUploaded).find((req) => req.url.includes('/search/'));
        assert.equal(uploadedRequest?.body?.session_id, 'cd-s-worker-uploaded');
        assert.ok(uploadedRequest.body.dedup_turns > 0);

        const ptrRes = await callWorker('ov/recall-user-message', {
          sessionId: 's-worker-ptr',
          text: '回忆一下 OpenViking 接入细节',
          mode: 'pointer',
          workdir: '/project/alpha',
          budgetMs: 1800,
        });
        assert.equal(ptrRes.result.action, 'rewrite');
        assert.equal(ptrRes.result.mode, 'pointer');
        assert.match(ptrRes.result.pointerUri, /^viking:\/\/ov\/recalled\/[a-f0-9]+$/);
        assert.match(ptrRes.result.text, /\[OpenViking · 已预召回 \d+ 条记忆，如需参考请用 ov_read 读取 viking:\/\/ov\/recalled\/[a-f0-9]+\]/);

        await callWorker('ov/record-recall-audit', { audit: ptrRes.result.audit });

        // Calling ov/recall-context with already-annotated text skips duplicate recall
        const reqsBeforeDedup = mock.requests.length;
        const dedupCtx = await callWorker('ov/recall-context', {
          sessionId: 's-worker-ptr',
          text: ptrRes.result.text,
          budgetMs: 1200,
        });
        assert.equal(dedupCtx.result.action, 'allow');
        assert.equal(dedupCtx.result.blocks.length, 0);
        assert.equal(
          mock.requests.slice(reqsBeforeDedup).filter((r) => r.url.includes('/search/')).length,
          0,
          'worker ov/recall-context must not fire remote search on annotated message',
        );

        // Calling ov_read on pointerUri returns cached pre-recalled summary with ZERO remote read requests
        const reqsBeforeRead = mock.requests.length;
        const readRes = await callWorker('ov/tool', {
          tool: 'ov_read',
          args: { uri: ptrRes.result.pointerUri },
          sessionContext: { session_id: 's-worker-ptr', workdir: '/project/alpha', workdir_is_local: true },
        });
        assert.equal(readRes.result.isError, false);
        assert.equal(
          mock.requests.slice(reqsBeforeRead).filter((r) => r.url.includes('/content/read') || r.body?.method === 'tools/call').length,
          0,
          'ov_read on recalled pointer must serve from local cache with zero remote read requests',
        );
        assert.match(readRes.result.content[0].text, /OpenViking 预召回参考资料/);

        for (const sessionContext of [
          undefined,
          { session_id: 'another-session', workdir: '/project/alpha', workdir_is_local: true },
          { session_id: 's-worker-ptr', workdir: '/project/beta', workdir_is_local: true },
          { session_id: 's-worker-ptr' },
        ]) {
          const denied = await callWorker('ov/tool', {
            tool: 'ov_read', args: { uri: ptrRes.result.pointerUri, sessionId: 's-worker-ptr' }, sessionContext,
          });
          assert.match(denied.result.content[0].text, /已过期或已清理/);
        }

        // Existing reply footer logic remains unchanged and reports injection + read
        const footerRes = await callWorker('ov/format-assistant-footer', {
          sessionId: 's-worker-ptr',
          replyText: '已根据预召回记忆整理完成。',
        });
        assert.match(footerRes.result.title, /^OpenViking · 注入 \d+ 条 · 读取 1 次/);

        // Expired/unknown pointer returns friendly fallback instead of crashing
        const expiredRes = await callWorker('ov/tool', {
          tool: 'ov_read',
          args: { uri: 'viking://ov/recalled/deadbeef' },
          sessionContext: { session_id: 's-worker-ptr' },
        });
        assert.equal(expiredRes.result.isError, false);
        assert.match(expiredRes.result.content[0].text, /已过期或已清理/);

        await callWorker('ov/init', {
          config: {
            enabled: true, endpoint: mock.baseUrl, recall_enabled: true, capture_enabled: false,
            user_message_recall_mode: 'inline', bypass_engines: 'cc', connectionIdentity: 'test-ptr',
          },
        });
        const reqsBeforeBypass = mock.requests.length;
        for (const engine of ['claude-code', undefined]) {
          const bypassed = await callWorker('ov/recall-user-message', {
            sessionId: 'no-capture-state', text: '查找项目发布流程', engine,
          });
          assert.equal(bypassed.result.action, 'allow');
        }
        assert.equal(mock.requests.slice(reqsBeforeBypass).filter((r) => r.url.includes('/search/')).length, 0);
      } finally {
        workerProc.kill();
      }
    });

    await test('Seam 2: worker.cjs incremental ov/hydrate handles core slices, chunked pending, dedup, and deferred sweep', async () => {
      const workerPath = path.join(PLUGIN_DIR, 'node', 'worker.cjs');
      const workerPreload = `
        globalThis.cindy = {
          fetch: async ({ url, method = 'GET', headers = {}, body }) => {
            const resp = await fetch(url, { method, headers, body });
            const text = await resp.text();
            const hdrObj = {};
            resp.headers.forEach((v, k) => { hdrObj[k] = v; });
            return { ok: true, status: resp.status, headers: hdrObj, body: text };
          }
        };
        require(${JSON.stringify(workerPath)});
      `;
      const workerProc = spawn(process.execPath, ['-e', workerPreload], { stdio: ['pipe', 'pipe', 'pipe'] });
      const pendingRpc = new Map();
      const notifications = [];
      let nextRpcId = 1;
      let stdoutBuf = '';
      workerProc.stdout.on('data', (chunk) => {
        stdoutBuf += chunk.toString('utf8');
        let nl;
        while ((nl = stdoutBuf.indexOf('\n')) !== -1) {
          const line = stdoutBuf.slice(0, nl).trim();
          stdoutBuf = stdoutBuf.slice(nl + 1);
          if (!line) continue;
          try {
            const msg = JSON.parse(line);
            if (msg.id && pendingRpc.has(msg.id)) {
              const { resolve } = pendingRpc.get(msg.id);
              pendingRpc.delete(msg.id);
              resolve(msg);
            } else if (msg.id == null && msg.method) {
              notifications.push(msg);
            }
          } catch {}
        }
      });
      const callWorker = (method, params = {}) => new Promise((resolve, reject) => {
        const id = nextRpcId++;
        const timer = setTimeout(() => {
          pendingRpc.delete(id);
          reject(new Error(`worker rpc timeout: ${method}`));
        }, 5000);
        pendingRpc.set(id, { resolve: (msg) => { clearTimeout(timer); resolve(msg); } });
        workerProc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });

      try {
        const cfg = { enabled: true, endpoint: mock.baseUrl, recall_enabled: true, capture_enabled: true, connectionIdentity: 'seam2-id' };
        const scope = connectionScope(normalizeConfig(cfg));
        const initRes = await callWorker('ov/init', { config: cfg });
        const rev = initRes.result.revision;

        // Core slice 1 (recallReady: false) must NOT unlock recall yet
        const core1 = await callWorker('ov/hydrate', {
          sessions: [{ sessionId: 'seam2-s1', ovSessionId: 'cd-seam2-s1', scope, state: 'active' }],
          audits: [],
          prewarms: [],
          sessionPolicies: [{ sessionId: 'seam2-disabled', recallEnabled: false }],
          pending: [],
          resetPolicies: true,
          recallReady: false,
          startup: false,
          configRevision: rev,
        });
        assert.equal(core1.result.hydrated, true);
        assert.equal(core1.result.recallReady, false);
        assert.equal((await callWorker('ov/recall-context', { sessionId: 'seam2-enabled', text: '查询接入细节', configRevision: rev })).result.action, 'allow');

        // Core slice 2 (recallReady: true, hasMorePending: true) merges remaining policies and unlocks recall immediately
        const core2 = await callWorker('ov/hydrate', {
          sessions: [],
          audits: [],
          prewarms: [],
          sessionPolicies: [{ sessionId: 'seam2-disabled-2', recallEnabled: false }],
          pending: [],
          resetPolicies: false,
          recallReady: true,
          hasMorePending: true,
          startup: false,
          configRevision: rev,
        });
        assert.equal(core2.result.recallReady, true);
        assert.equal((await callWorker('ov/recall-context', { sessionId: 'seam2-disabled', text: '查询接入细节', configRevision: rev })).result.action, 'allow');
        assert.equal((await callWorker('ov/recall-context', { sessionId: 'seam2-disabled-2', text: '查询接入细节', configRevision: rev })).result.action, 'allow');
        assert.equal((await callWorker('ov/recall-context', { sessionId: 'seam2-enabled', text: '查询 OpenViking 接入细节', configRevision: rev })).result.action, 'context');

        // Pending chunk 1 (startup: false) must NOT trigger sweepIdleAndRetry yet
        const batchReqsBefore = mock.requests.filter((r) => r.url.includes('/messages/batch')).length;
        const legacyItem = {
          msgKey: 'seam2-legacy-1', scope: '', sessionId: 'seam2-legacy', messageId: 'm-leg',
          role: 'user', contentClean: '旧作用域消息', contentHash: 'h-leg', createdAt: 1000,
        };
        const activeItem1 = {
          msgKey: 'seam2-active-1', scope, sessionId: 'seam2-s1', messageId: 'm-act-1',
          role: 'user', contentClean: '待补传激活消息一', contentHash: 'h-act-1', createdAt: 1001,
        };
        const activeItem2 = {
          msgKey: 'seam2-active-2', scope, sessionId: 'seam2-s1', messageId: 'm-act-2',
          role: 'assistant', contentClean: '待补传激活消息二', contentHash: 'h-act-2', createdAt: 1003,
        };
        await callWorker('ov/hydrate', { pending: [legacyItem, activeItem1], startup: false, configRevision: rev });
        await new Promise((r) => setTimeout(r, 40));
        assert.equal(mock.requests.filter((r) => r.url.includes('/messages/batch')).length, batchReqsBefore);

        // Concurrent live turn during pendingHydrating must NOT flush ahead of pending batch 2
        await callWorker('ov/host-event', {
          name: 'did-message-created',
          data: { sessionId: 'seam2-s1', messageId: 'm-live-3', role: 'user', content: '并发新对话消息三', createdAt: 1005 },
          configRevision: rev,
        });
        const liveTurnEndPromise = callWorker('ov/host-event', {
          name: 'did-turn-end',
          data: { sessionId: 'seam2-s1' },
          configRevision: rev,
        });
        await new Promise((r) => setTimeout(r, 30));
        assert.equal(mock.requests.filter((r) => r.url.includes('/messages/batch')).length, batchReqsBefore, 'concurrent did-turn-end must wait until pendingDone');

        // Oversized pendingChunk (split into 68 slices > 64 limit) + duplicate msgKey + batch 2 + final pendingDone: true
        const hugeToolOut = '超长日志_' + 'y'.repeat(180000);
        const oversizedItem = {
          msgKey: 'seam2-huge-1', scope: '', sessionId: 'seam2-legacy', messageId: 'm-huge',
          role: 'assistant', contentClean: '超长工具记录',
          parts: [{ type: 'tool', tool_name: 'read', tool_status: 'completed', tool_output: hugeToolOut }],
          contentHash: 'h-huge', createdAt: 1002,
        };
        const jsonStr = JSON.stringify(oversizedItem);
        const sliceCount = 68;
        const step = Math.ceil(jsonStr.length / sliceCount);
        const panelNotifsBefore = notifications.filter((n) => n.method === 'ov/panel-changed').length;
        for (let idx = 0; idx < sliceCount - 1; idx++) {
          await callWorker('ov/hydrate', {
            pendingChunk: { id: 'p-huge', index: idx, total: sliceCount, slice: jsonStr.slice(idx * step, (idx + 1) * step) },
            startup: false,
            configRevision: rev,
          });
        }
        // Invalid chunk (> 512) must error explicitly instead of silently succeeding
        const invalidChunkRes = await callWorker('ov/hydrate', {
          pendingChunk: { id: 'p-bad', index: 0, total: 999, slice: 'x' },
          startup: false,
          configRevision: rev,
        });
        assert.ok(invalidChunkRes.error, 'invalid pendingChunk total should return RPC error');

        await callWorker('ov/hydrate', {
          pending: [{ ...legacyItem }, activeItem2], // duplicate msgKey should dedup; activeItem2 (1003) follows activeItem1 (1001)
          pendingChunk: { id: 'p-huge', index: sliceCount - 1, total: sliceCount, slice: jsonStr.slice((sliceCount - 1) * step) },
          startup: true,
          pendingDone: true,
          configRevision: rev,
        });
        await liveTurnEndPromise;
        await new Promise((r) => setTimeout(r, 80));
        const uiLegacy = await callWorker('ov/ui-state', { sessionId: 'seam2-legacy', fast: true });
        assert.equal(uiLegacy.result.structuredContent.pendingQueue.length, 2, 'deduped legacy + oversized item visible');
        assert.deepEqual(
          uiLegacy.result.structuredContent.pendingQueue.map((item) => item.msgKey),
          ['seam2-legacy-1', 'seam2-huge-1'],
        );
        assert.ok(uiLegacy.result.structuredContent.pendingQueue.every((item) => item.pauseReason === 'unknown'));
        assert.ok(notifications.filter((n) => n.method === 'ov/panel-changed').length > panelNotifsBefore);
        const seam2Batches = mock.requests.slice(batchReqsBefore).filter((r) => r.url.includes('cd-seam2-s1/messages/batch'));
        const seam2UploadedTexts = seam2Batches.flatMap((b) => b.body.messages.map((m) => m.parts[0].text));
        assert.deepEqual(seam2UploadedTexts, ['待补传激活消息一', '待补传激活消息二', '并发新对话消息三'], 'hydrated batches & concurrent live message must upload in chronological order');

        // P2-3 regression: policy changes made before hydrate must stay enforced across multi-batch core resetPolicies window before recallReady=true
        const reqsBeforeWindow = mock.requests.length;
        const winProc = spawn(process.execPath, ['-e', workerPreload], { stdio: ['pipe', 'pipe', 'pipe'] });
        let winBuf = '';
        let winId = 1;
        const winPending = new Map();
        winProc.stdout.on('data', (chunk) => {
          winBuf += chunk.toString('utf8');
          while (true) {
            const idx = winBuf.indexOf('\n');
            if (idx < 0) break;
            const line = winBuf.slice(0, idx).trim();
            winBuf = winBuf.slice(idx + 1);
            if (!line) continue;
            const msg = JSON.parse(line);
            if (msg.id && winPending.has(msg.id)) {
              winPending.get(msg.id)(msg);
              winPending.delete(msg.id);
            }
          }
        });
        const callWin = (method, params) => new Promise((resolve, reject) => {
          const id = winId++;
          const timer = setTimeout(() => { winPending.delete(id); reject(new Error(`winWorker timeout: ${method}`)); }, 5000);
          winPending.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
          winProc.stdin.write(JSON.stringify({ id, method, params }) + '\n');
        });
        try {
          const wInit = await callWin('ov/init', {
            endpoint: mock.baseUrl, apiKey: 'test-key', space: 'default', enabled: true, captureEnabled: true, flushIntervalMs: 1000,
          });
          const wRev = wInit.result.revision;
          await callWin('ov/ui-action', { action: 'set_session_policy', sessionId: 'win-dis-cap', captureEnabled: false });
          // Core batch 0 carries resetPolicies: true, recallReady: false
          await callWin('ov/hydrate', {
            sessions: [], audits: [], prewarms: [],
            sessionPolicies: [{ sessionId: 'other-s', recallEnabled: null, captureEnabled: null, updatedAt: 1 }],
            pending: [],
            resetPolicies: true,
            recallReady: false,
            startup: false,
            configRevision: wRev,
          });
          // Message arrives in the middle of multi-batch core hydration
          await callWin('ov/host-event', {
            name: 'did-message-created',
            data: { sessionId: 'win-dis-cap', role: 'user', messageId: 'm-win-1', text: '不应该在多批核心水合中间窗口被采集的消息', createdAt: 2000 },
          });
          const midState = await callWin('ov/ui-state', { sessionId: 'win-dis-cap', fast: true });
          assert.equal(midState.result.structuredContent.sessionPolicy.captureEnabled, false, 'pre-hydrate policy must survive core batch 0 resetPolicies before recallReady=true');
          assert.equal(midState.result.structuredContent.pendingQueue.length, 0, 'captureEnabled=false must not enqueue during multi-batch core window');
          await callWin('ov/hydrate', {
            sessions: [], audits: [], prewarms: [],
            sessionPolicies: [],
            pending: [],
            resetPolicies: false,
            recallReady: true,
            startup: true,
            configRevision: wRev,
          });
          assert.equal(mock.requests.slice(reqsBeforeWindow).filter((r) => r.url.includes('/messages/')).length, 0);
        } finally {
          winProc.kill();
        }
      } finally {
        workerProc.kill();
      }
    });

    await test('main.js pre-send deadline, task-plugin handoff persistence, host metadata, settings UI, and docs', async () => {
      const mainCode = fs.readFileSync(path.join(PLUGIN_DIR, 'main.js'), 'utf8');
      const composeTable = new Map();
      const historicalAudits = [
        { sessionId: 'sess-legacy-compose', trigger: 'will-compose-context', ts: Date.now() - 60000, items: [] },
      ];

      function bootMainWithDb({ userRecallMode = 'inline', policyRows = [], restore = {} } = {}) {
        let hostHandler = null;
        const sent = [];
        const rpcCalls = [];
        const syncReplies = [];
        const taskMetadata = new Map();
        let workerPolicies = new Map();
        let workerRev = 0;
        let readKv = async () => ({ ...settings });
        const settings = {
          enabled: true,
          endpoint: 'http://127.0.0.1:1933',
          recall_enabled: true,
          user_message_recall_mode: userRecallMode,
        };
        const sandbox = {
          console,
          Date: class extends Date {
            static now() { return Date.now() + (restore.clockOffsetMs || 0); }
          },
          Math,
          JSON,
          URL,
          Promise,
          Map,
          Set,
          RegExp,
          Error,
          Array,
          Object,
          String,
          Number,
          Boolean,
          setTimeout,
          clearTimeout,
          setInterval: () => 0,
          clearInterval: () => {},
          fetch: async (url) => {
            if (url === '/kv') return { ok: true, json: readKv };
            return { ok: true, json: async () => [] };
          },
          cindy: {
            onHostMessage: (fn) => { hostHandler = fn; },
            send: async (msg) => {
              sent.push(msg);
              await restore.send?.(msg);
            },
            ping: async () => ({ ok: true }),
            updateContribution: async () => {},
            deviceSync: restore.enableDeviceSync ? async (req) => {
              if (req.op === 'reply') syncReplies.push(req);
              if (req.op === 'status') return { supported: true, peers: [] };
              return { ok: true };
            } : undefined,
            host: {
              call: async (_server, tool, args) => {
                if (tool === 'get_task_digest') {
                  return { structuredContent: {
                    session_id: args.session_id, current_route: { harness: taskMetadata.get(args.session_id)?.agentKind },
                  } };
                }
                if (tool === 'list_sessions') {
                  return { structuredContent: { sessions: Array.from(taskMetadata, ([id, meta]) => ({ id, ...meta })) } };
                }
                return { isError: true };
              },
            },
            library: async (req) => {
              if (req.op === 'open' || req.op === 'db.open') {
                await restore.openGate;
                return restore.onLibraryOpen ? restore.onLibraryOpen(req) : { ok: true };
              }
              if (req.op === 'db.userVersion') return restore.userVersionRes ?? { ok: true, userVersion: 8 };
              if (req.op === 'db.migrate') {
                restore.onMigrate?.(req);
                assert.equal(req.targetVersion, 9, 'expected targetVersion 9');
                assert.ok((req.steps || []).some((m) => m.toVersion === 9), 'expected v9 migration step for ov_compose_context_sessions');
                return { ok: true };
              }
              if (req.op === 'db.exec') {
                if (/FROM ov_sessions_scoped/i.test(req.sql)) {
                  const [limit, offset] = req.params;
                  return { ok: true, rows: (restore.sessionRows || []).slice(offset, offset + limit) };
                }
                if (/FROM ov_pending/i.test(req.sql)) {
                  const [limit, offset] = req.params;
                  return { ok: true, rows: (restore.pendingRows || []).slice(offset, offset + limit) };
                }
                if (/FROM ov_session_policies/i.test(req.sql)) {
                  if (restore.policyReadFails) return { ok: false };
                  const [cursor, limit] = req.params;
                  const rows = policyRows.filter((row) => row.session_id > cursor)
                    .sort((a, b) => a.session_id < b.session_id ? -1 : 1).slice(0, limit);
                  restore.afterPolicyPage?.(rows);
                  return { ok: true, rows };
                }
                if (/FROM ov_compose_context_sessions/i.test(req.sql)) {
                  const [limit, offset] = req.params;
                  return { ok: true, rows: Array.from(composeTable.values())
                    .sort((a, b) => b.updated_at - a.updated_at).slice(offset, offset + limit) };
                }
                if (/FROM ov_recall_audit/i.test(req.sql)) {
                  return { ok: true, rows: (restore.auditRows || historicalAudits).map((a) => ({ payload_json: JSON.stringify(a) })) };
                }
                return { ok: true, rows: [] };
              }
              if (req.op === 'db.batch') {
                const statements = req.statements || [];
                if (statements.some((st) => /(?:INTO|FROM) ov_session_policies/.test(st.sql))) {
                  const apply = (items = statements) => {
                    for (const st of items) {
                      const [id, recall, capture, updatedAt, setRecall, setCapture] = st.params;
                      const index = policyRows.findIndex((row) => row.session_id === id);
                      if (/INSERT/.test(st.sql)) {
                        const previous = policyRows[index];
                        const row = {
                          session_id: id, updated_at: updatedAt,
                          recall_enabled: setRecall ? recall : previous?.recall_enabled ?? null,
                          capture_enabled: setCapture ? capture : previous?.capture_enabled ?? null,
                        };
                        if (previous) policyRows[index] = row;
                        else policyRows.push(row);
                      } else if (index >= 0 && (!st.sql.includes('IS NULL') ||
                        (policyRows[index].recall_enabled === null && policyRows[index].capture_enabled === null))) {
                        policyRows.splice(index, 1);
                      }
                    }
                    return { ok: true };
                  };
                  return restore.onPolicyBatch ? restore.onPolicyBatch(statements, apply) : apply();
                }
                for (const st of req.statements || []) {
                  if (/INSERT OR REPLACE INTO ov_compose_context_sessions/i.test(st.sql)) {
                    const [sid, seen, updatedAt] = st.params || [];
                    composeTable.set(sid, { session_id: sid, seen, updated_at: updatedAt });
                  }
                  if (/DELETE FROM ov_compose_context_sessions/i.test(st.sql)) {
                    const oldest = Array.from(composeTable.values()).sort((a, b) => b.updated_at - a.updated_at).slice(500);
                    for (const row of oldest) composeTable.delete(row.session_id);
                  }
                }
                return { ok: true };
              }
              return { ok: true };
            },
            node: {
              request: async (req) => {
                rpcCalls.push(req);
                if (restore.enforceIpcLimit && Buffer.byteLength(JSON.stringify(req.params ?? null), 'utf8') > 256 * 1024) {
                  return { ok: false, errorCode: 'INVALID_REQUEST', message: 'params 不能超过 262144 字节' };
                }
                if (restore.onNodeRequest) {
                  const handled = await restore.onNodeRequest(req);
                  if (handled !== undefined) return handled;
                }
                if (req.method === 'ov/init') {
                  workerRev++;
                  return { ok: true, result: { ok: true, revision: restore.trackRevision ? workerRev : 1 } };
                }
                if (req.method === 'ov/hydrate') {
                  if (restore.trackRevision && req.params?.configRevision !== undefined && req.params.configRevision !== workerRev) {
                    return { ok: false, message: 'OpenViking 配置已变更，请重试。' };
                  }
                  const isCore = Array.isArray(req.params?.sessionPolicies) || req.params?.recallReady !== undefined;
                  if (isCore) {
                    if (restore.hydrationGate) await restore.hydrationGate;
                    if (restore.rpcFails) return { ok: false };
                    if (req.params?.resetPolicies !== false) workerPolicies.clear();
                    for (const row of req.params?.sessionPolicies || []) {
                      workerPolicies.set(row.sessionId, row.recallEnabled);
                    }
                  } else if (restore.pendingHydrateGate) {
                    await (typeof restore.pendingHydrateGate === 'function'
                      ? restore.pendingHydrateGate(req.params)
                      : restore.pendingHydrateGate);
                  }
                  if (restore.onHydrateChunk) await restore.onHydrateChunk(req.params);
                  return { ok: true, result: { ok: true, hydrated: true } };
                }
                if (req.method === 'ov/probe-health') return { ok: true, result: { ok: true, status: 200 } };
                if (req.method === 'ov/record-recall-audit') return { ok: true, result: { ok: true } };
                if (req.method === 'ov/host-event') return { ok: true, result: { ok: true } };
                if (req.method === 'ov/recall-user-message') {
                  if (workerPolicies.get(req.params.sessionId) === false) return { ok: true, result: { action: 'allow' } };
                  const raw = String(req.params?.text || '');
                  const rewritten = `${raw}\n\n---\n[OpenViking 参考资料]\n- [viking://user/default/memories/demo.md] 命中测试记忆\n[以上为 OpenViking 自动召回参考资料]`;
                  return {
                    ok: true,
                    result: {
                      action: 'rewrite',
                      mode: req.params?.mode || 'inline',
                      text: rewritten,
                      audit: { ts: Date.now(), sessionId: req.params.sessionId, trigger: 'will-user-message', items: [] },
                    },
                  };
                }
                if (req.method === 'ov/recall-context') {
                  if (workerPolicies.get(req.params.sessionId) === false) return { ok: true, result: { action: 'allow' } };
                  return {
                    ok: true,
                    result: {
                      action: 'context',
                      blocks: [{ id: 'openviking-memory', text: '<openviking-context>ctx</openviking-context>' }],
                      audit: { ts: Date.now(), sessionId: req.params.sessionId, trigger: 'will-compose-context', items: [] },
                    },
                  };
                }
                if (req.method === 'ov/search-memory') {
                  return { ok: true, result: workerPolicies.get(req.params.sessionId) === false
                    ? { action: 'allow' }
                    : { action: 'memories', entries: [{ uri: 'viking://user/default/memories/demo.md' }] } };
                }
                return { ok: true, result: {} };
              },
            },
          },
        };
        vm.runInNewContext(recallPolicyCode + '\n' + mainCode, sandbox, { filename: 'main.js' });
        return {
          hostHandler, sent, rpcCalls, syncReplies, settings, taskMetadata,
          setKvRead: (fn) => { readKv = fn; },
          restart: async () => {
            await hostHandler({ type: 'event', name: 'node-status', state: 'crashed' });
            workerPolicies.clear();
            await hostHandler({ type: 'event', name: 'node-status', state: 'running' });
          },
        };
      }

      const inst1 = bootMainWithDb({ userRecallMode: 'inline' });
      await new Promise((r) => setTimeout(r, 40));

      // 1. Historical session with prior will-compose-context audit yields on first turn immediately
      await inst1.hostHandler({
        type: 'event', name: 'will-user-message', hookId: 'um-legacy-1',
        deadline: Date.now() + 2800,
        data: { sessionId: 'sess-legacy-compose', text: '继续上次的工作' },
      });
      assert.equal(inst1.sent.find((m) => m.hookId === 'um-legacy-1').action, 'allow');
      assert.equal(inst1.rpcCalls.filter((c) => c.method === 'ov/recall-user-message').length, 0);

      // 2. New session without Task Plugin rewrites via will-user-message
      await inst1.hostHandler({
        type: 'event', name: 'will-user-message', hookId: 'um-new-1',
        deadline: Date.now() + 2800,
        data: { sessionId: 'sess-new', text: '查看上次架构结论' },
      });
      const vNew1 = inst1.sent.find((m) => m.hookId === 'um-new-1');
      assert.equal(vNew1.action, 'rewrite');
      assert.match(vNew1.text, /\[OpenViking 参考资料\]/);

      // 3. Same turn: user just checked Task Plugin so will-compose-context fires -> deduplicates without calling ov/recall-context and persists seen=1
      const ctxCallsBefore = inst1.rpcCalls.filter((c) => c.method === 'ov/recall-context').length;
      await inst1.hostHandler({
        type: 'event', name: 'will-compose-context', hookId: 'cc-new-1',
        deadline: Date.now() + 1800,
        data: { sessionId: 'sess-new', text: vNew1.text },
      });
      assert.equal(inst1.sent.find((m) => m.hookId === 'cc-new-1').action, 'allow');
      assert.equal(inst1.rpcCalls.filter((c) => c.method === 'ov/recall-context').length, ctxCallsBefore);
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(composeTable.get('sess-new')?.seen, 1);

      // 4. Turn 2 on sess-new: will-user-message automatically yields to will-compose-context
      await inst1.hostHandler({
        type: 'event', name: 'will-user-message', hookId: 'um-new-2',
        deadline: Date.now() + 2800,
        data: { sessionId: 'sess-new', text: '继续追问细节' },
      });
      assert.equal(inst1.sent.find((m) => m.hookId === 'um-new-2').action, 'allow');

      await inst1.hostHandler({
        type: 'event', name: 'will-compose-context', hookId: 'cc-new-2',
        deadline: Date.now() + 1800,
        data: { sessionId: 'sess-new', text: '继续追问细节' },
      });
      assert.equal(inst1.sent.find((m) => m.hookId === 'cc-new-2').action, 'context');

      // 5. Slash command on sess-new must NOT trigger false self-heal
      await inst1.hostHandler({
        type: 'event', name: 'will-user-message', hookId: 'um-slash',
        deadline: Date.now() + 2800,
        data: { sessionId: 'sess-new', text: '/compact' },
      });
      await inst1.hostHandler({ type: 'event', name: 'did-turn-end', data: { sessionId: 'sess-new' } });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(composeTable.get('sess-new')?.seen, 1, 'slash command must not clear composeContextSessions');

      // Host does not compose again for an input sent during a running turn.
      await inst1.hostHandler({
        type: 'event', name: 'will-compose-context', hookId: 'cc-running',
        data: { sessionId: 'sess-new', text: '正常的新一轮' },
      });
      await inst1.hostHandler({
        type: 'event', name: 'will-user-message', hookId: 'um-new-3',
        deadline: Date.now() + 2800,
        data: { sessionId: 'sess-new', text: '正在运行时补充一条' },
      });
      assert.equal(inst1.sent.find((m) => m.hookId === 'um-new-3').action, 'allow');
      await inst1.hostHandler({ type: 'event', name: 'did-turn-end', data: { sessionId: 'sess-new' } });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(composeTable.get('sess-new')?.seen, 1, 'a follow-up without another compose must not clear handoff');

      // 7. Write the 501 records through the hooks and the actual main.js batch path.
      composeTable.get('sess-new').updated_at = 1;
      for (let i = 0; i < 500; i++) {
        await inst1.hostHandler({
          type: 'event', name: 'will-compose-context', hookId: 'record-compose-' + i,
          data: { sessionId: 'paged-' + i, text: '查找部署文档' },
        });
      }
      await new Promise(setImmediate);
      assert.equal(composeTable.size, 501);
      historicalAudits.length = 0;
      const inst2 = bootMainWithDb({ userRecallMode: 'inline' });
      await new Promise((r) => setTimeout(r, 40));
      await inst2.hostHandler({
        type: 'event', name: 'will-user-message', hookId: 'um-new-4',
        deadline: Date.now() + 2800,
        data: { sessionId: 'sess-new', text: '恢复较早任务的让位记录' },
      });
      assert.equal(inst2.sent.find((m) => m.hookId === 'um-new-4').action, 'allow');
      assert.equal(inst2.rpcCalls.filter((c) => c.method === 'ov/recall-user-message').length, 0);

      // 8. First-send pointer scope and engine come from the host independently of capture.
      inst2.settings.user_message_recall_mode = 'pointer';
      inst2.settings.bypass_engines = 'codex';
      inst2.settings.capture_enabled = false;
      inst2.taskMetadata.set('new-project', { agentKind: 'pi', workingDir: '/host/project' });
      await inst2.hostHandler({
        type: 'event', name: 'will-user-message', hookId: 'um-host-scope',
        data: { sessionId: 'new-project', text: '查找项目的部署步骤' },
      });
      const preSendRpc = inst2.rpcCalls.find((c) => c.method === 'ov/recall-user-message');
      assert.equal(preSendRpc.params.engine, 'pi');
      assert.equal(preSendRpc.params.workdir, '/host/project');
      assert.equal(preSendRpc.params.workdirIsLocal, undefined);

      // A slow settings read must still allow promptly even when recall is disabled.
      inst2.settings.user_message_recall_mode = 'off';
      inst2.setKvRead(() => new Promise(() => {}));
      const beforeSlowRead = Date.now();
      await inst2.hostHandler({
        type: 'event', name: 'will-user-message', hookId: 'um-slow-kv', deadline: Date.now() + 400,
        data: { sessionId: 'slow-config', text: '配置读取超时时放行' },
      });
      assert.equal(inst2.sent.find((m) => m.hookId === 'um-slow-kv').action, 'allow');
      assert.ok(Date.now() - beforeSlowRead < 350, 'configuration and recall must share the hook deadline');

      const policyRows = Array.from({ length: 501 }, (_, i) => ({
        session_id: i === 500 ? 'zz-disabled-old' : 'other-policy-' + String(i).padStart(3, '0'),
        recall_enabled: 0, updated_at: 501 - i,
      }));
      const settleRestore = () => new Promise((resolve) => setImmediate(resolve));
      const preSend = async (inst, sessionId, hookId, name = 'will-user-message') => {
        await inst.hostHandler({
          type: 'event', name, hookId,
          data: { sessionId, text: '查找之前的部署约定', query: '查找之前的部署约定' },
        });
        return inst.sent.find((msg) => msg.hookId === hookId).action;
      };
      const recallRequests = (inst) => inst.rpcCalls.filter((req) => req.method === 'ov/recall-user-message');

      for (const failure of ['policyReadFails', 'rpcFails']) {
        const restore = { [failure]: true };
        const inst = bootMainWithDb({ policyRows, restore });
        await settleRestore();
        assert.equal(await preSend(inst, 'allowed-session', failure), 'allow');
        assert.equal(recallRequests(inst).length, 0);
        await settleRestore();
        restore[failure] = false;
        assert.equal(await preSend(inst, 'allowed-session', failure + '-retry'), 'allow');
        await settleRestore();
        assert.equal(await preSend(inst, 'zz-disabled-old', failure + '-disabled-after-retry'), 'allow');
        assert.equal(await preSend(inst, 'allowed-session', failure + '-after-retry'), 'rewrite');
      }

      let policyPages = 0;
      const restore = {
        afterPolicyPage: () => {
          if (++policyPages === 5) policyRows.shift();
        },
      };
      const inst3 = bootMainWithDb({ policyRows, restore });
      await settleRestore();
      const bootHydration = inst3.rpcCalls.find((req) => req.method === 'ov/hydrate');
      assert.equal(bootHydration.params.sessionPolicies.at(-1).sessionId, 'zz-disabled-old');
      assert.equal(await preSend(inst3, 'zz-disabled-old', 'rank-501'), 'allow');
      assert.equal(await preSend(inst3, 'allowed-session', 'allowed-before-restart'), 'rewrite');
      let finishHydration;
      restore.hydrationGate = new Promise((resolve) => { finishHydration = resolve; });
      await inst3.restart();
      await settleRestore();
      const autoCalls = () => inst3.rpcCalls.filter((req) => ['ov/recall-user-message', 'ov/recall-context', 'ov/search-memory'].includes(req.method));
      const requestsBeforeRestore = autoCalls().length;
      assert.equal(await preSend(inst3, 'zz-disabled-old', 'disabled-while-restarting'), 'allow');
      assert.equal(await preSend(inst3, 'allowed-session', 'allowed-while-restarting'), 'allow');
      assert.equal(await preSend(inst3, 'still-cold-compose', 'cold-compose', 'will-compose-context'), 'allow');
      assert.equal(await preSend(inst3, 'still-cold-search', 'cold-search', 'will-search-memory'), 'allow');
      assert.equal(autoCalls().length, requestsBeforeRestore);
      finishHydration();
      await settleRestore();
      assert.equal(await preSend(inst3, 'zz-disabled-old', 'disabled-after-restart'), 'allow');
      assert.equal(await preSend(inst3, 'allowed-session', 'allowed-after-restart'), 'rewrite');
      assert.equal(await preSend(inst3, 'zz-disabled-old', 'disabled-compose', 'will-compose-context'), 'allow');
      assert.equal(await preSend(inst3, 'zz-disabled-old', 'disabled-search', 'will-search-memory'), 'allow');
      assert.equal(await preSend(inst3, 'still-cold-compose', 'restored-compose', 'will-compose-context'), 'context');
      assert.equal(await preSend(inst3, 'still-cold-search', 'restored-search', 'will-search-memory'), 'memories');

      const lateClock = {};
      const inst4 = bootMainWithDb({ restore: lateClock });
      await settleRestore();
      let kvReads = 0;
      inst4.setKvRead(async () => {
        if (++kvReads === 2) lateClock.clockOffsetMs = 2300;
        return { ...inst4.settings };
      });
      assert.equal(await preSend(inst4, 'late-auth-check', 'late-auth-check'), 'allow');
      assert.equal(kvReads, 2, 'the post-worker config read should resolve after the absolute deadline');
      assert.equal(recallRequests(inst4).length, 1);

      let deliverSend;
      let failSend;
      const sendControl = {
        send: (msg) => {
          if (msg.action !== 'rewrite') return;
          return new Promise((resolve, reject) => { deliverSend = resolve; failSend = reject; });
        },
      };
      const inst5 = bootMainWithDb({ restore: sendControl });
      await settleRestore();
      const pendingRewrite = preSend(inst5, 'compose-during-send', 'rewrite-in-flight');
      await settleRestore();
      assert.equal(inst5.sent.find((msg) => msg.hookId === 'rewrite-in-flight').action, 'rewrite');
      assert.equal(await preSend(inst5, 'compose-during-send', 'dedup-in-flight', 'will-compose-context'), 'allow');
      assert.equal(inst5.rpcCalls.filter((req) => req.method === 'ov/recall-context').length, 0);
      deliverSend();
      await pendingRewrite;
      const failedRewrite = preSend(inst5, 'compose-after-failed-send', 'rewrite-failure');
      await settleRestore();
      failSend(new Error('send failed'));
      await failedRewrite;
      assert.equal(inst5.sent.findLast((msg) => msg.hookId === 'rewrite-failure').action, 'allow');
      assert.equal(await preSend(inst5, 'compose-after-failed-send', 'compose-after-rejection', 'will-compose-context'), 'context');

      for (const failure of ['negative-receipt', 'exception']) {
        let openLibrary;
        const writeRecovery = {};
        const cold = failure === 'negative-receipt';
        if (cold) writeRecovery.openGate = new Promise((resolve) => { openLibrary = resolve; });
        const savedPolicies = [{ session_id: 'write-disabled', recall_enabled: null, capture_enabled: 0, updated_at: 1 }];
        const inst = bootMainWithDb({ policyRows: savedPolicies, restore: writeRecovery });
        await settleRestore();
        if (!cold) assert.equal(await preSend(inst, 'write-allowed', 'before-write-failure'), 'rewrite');

        let confirmedSlices = 0;
        let failedSlices = 0;
        writeRecovery.onPolicyBatch = (statements, apply) => {
          if (statements.some((st) => st.params[0] === 'write-disabled')) {
            failedSlices++;
            if (cold) return { ok: false };
            apply(statements.slice(0, 1)); // Simulate a write that committed in part before its receipt was lost.
            throw new Error('policy write exception');
          }
          confirmedSlices++;
          return apply();
        };
        const persistPolicy = (params) => inst.hostHandler({ type: 'node-notification', method: 'ov/persist', params });
        const writes = [
          ...Array.from({ length: 51 }, (_, i) => ({ sessionId: 'write-filler-' + i, recallEnabled: false })),
          { sessionId: 'write-disabled', recallEnabled: true },
          { sessionId: 'write-allowed', recallEnabled: false },
        ];
        await Promise.all([
          persistPolicy({ upsertSessionPolicies: writes }),
          persistPolicy({ upsertSessionPolicies: [{ sessionId: 'write-disabled', recallEnabled: null }] }),
          persistPolicy({
            upsertSessionPolicies: [{ sessionId: 'write-disabled', recallEnabled: false }],
            deleteSessionPolicyIds: ['write-allowed'],
          }),
        ]);
        if (cold) openLibrary();
        await settleRestore();
        assert.equal(confirmedSlices, 1);
        assert.ok(failedSlices > 0);
        assert.equal(savedPolicies.find((row) => row.session_id === 'write-disabled').recall_enabled, null);

        const callsBeforeFailure = recallRequests(inst).length;
        assert.equal(await preSend(inst, 'write-disabled', failure + '-while-write-fails'), 'allow');
        assert.equal(recallRequests(inst).length, callsBeforeFailure);
        await settleRestore();
        const hydratesBeforeRestart = inst.rpcCalls.filter((req) => req.method === 'ov/hydrate').length;
        await inst.restart();
        await settleRestore();
        assert.equal(await preSend(inst, 'write-disabled', failure + '-after-worker-restart'), 'allow');
        assert.equal(recallRequests(inst).length, callsBeforeFailure);
        assert.equal(inst.rpcCalls.filter((req) => req.method === 'ov/hydrate').length, hydratesBeforeRestart);
        await settleRestore();

        delete writeRecovery.onPolicyBatch;
        assert.equal(await preSend(inst, 'write-disabled', failure + '-retry'), 'allow');
        await settleRestore();
        assert.equal(savedPolicies.find((row) => row.session_id === 'write-disabled').recall_enabled, 0);
        assert.equal(savedPolicies.find((row) => row.session_id === 'write-disabled').capture_enabled, 0);
        assert.equal(savedPolicies.some((row) => row.session_id === 'write-allowed'), false);
        assert.equal(await preSend(inst, 'write-disabled', failure + '-disabled-after-retry'), 'allow');
        assert.equal(await preSend(inst, 'write-allowed', failure + '-allowed-after-retry'), 'rewrite');
      }

      // 7b. UI session policy persistence confirmation across host, waitAfter cache, remote sync, and panel.html
      {
        const persistedRows = [];
        const liveWorkerPolicies = new Map();
        let panelVer = 1;
        let blockedWaitResolve = null;
        let returnUnchangedOnNextWait = false;
        const policyHarnessState = { enableDeviceSync: true };
        const makeUiStatePayload = (sid) => {
          const p = liveWorkerPolicies.get(sid) || { sessionId: sid, recallEnabled: null, captureEnabled: null, updatedAt: 0 };
          return {
            revision: `1:${panelVer}`,
            config: { recallEnabled: true, captureEnabled: true },
            sessionPolicy: { ...p },
            sessionsOverview: [],
            recentSessions: [],
            pendingQueue: [],
          };
        };
        policyHarnessState.onNodeRequest = async (req) => {
          if (req.method === 'ov/ui-action' && req.params?.action === 'set_session_policy') {
            assert.equal(req.params.confirmPolicyPersist, true, 'host must request confirmPolicyPersist');
            const sid = req.params.sessionId;
            const prev = liveWorkerPolicies.get(sid) || { sessionId: sid, recallEnabled: null, captureEnabled: null, updatedAt: 0 };
            const recallEnabled = req.params.recallEnabled !== undefined ? req.params.recallEnabled : prev.recallEnabled;
            const captureEnabled = req.params.captureEnabled !== undefined ? req.params.captureEnabled : prev.captureEnabled;
            const next = { sessionId: sid, recallEnabled, captureEnabled, updatedAt: Date.now() };
            if (recallEnabled === null && captureEnabled === null) liveWorkerPolicies.delete(sid);
            else liveWorkerPolicies.set(sid, next);
            panelVer++;
            const _persistPatch = liveWorkerPolicies.has(sid)
              ? { upsertSessionPolicies: [next] }
              : { deleteSessionPolicyIds: [sid] };
            return {
              ok: true,
              result: {
                content: [{ type: 'text', text: '已更新当前会话的 OpenViking 策略。' }],
                structuredContent: { ok: true, policy: next, _persistPatch },
              },
            };
          }
          if (req.method === 'ov/ui-state') {
            if (req.params?.fast && req.params.waitAfter === `1:${panelVer}`) {
              if (returnUnchangedOnNextWait) {
                await new Promise((resolve) => { blockedWaitResolve = resolve; });
                return { ok: true, result: { content: [{ type: 'text', text: '{}' }], structuredContent: { revision: `1:${panelVer}`, unchanged: true } } };
              }
              return { ok: true, result: { content: [{ type: 'text', text: '{}' }], structuredContent: { revision: `1:${panelVer}`, unchanged: true } } };
            }
            const payload = makeUiStatePayload(req.params.sessionId);
            return { ok: true, result: { content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload } };
          }
          return undefined;
        };

        const uiHost = bootMainWithDb({ policyRows: persistedRows, restore: policyHarnessState });
        await settleRestore();
        const callTool = async (callId, tool, args) => {
          await uiHost.hostHandler({ type: 'tool-call', callId, tool, args });
          return uiHost.sent.findLast((m) => m.callId === callId).result;
        };

        const okRes = await callTool('pol-ok-1', 'ui_memory_action', { action: 'set_session_policy', sessionId: 'pol-s1', recallEnabled: false });
        assert.equal(okRes.structuredContent.persisted, true);
        assert.equal(okRes.structuredContent.persistError, '');
        assert.equal('_persistPatch' in okRes.structuredContent, false);
        assert.equal(persistedRows.find((r) => r.session_id === 'pol-s1')?.recall_enabled, 0);

        const stateOk = await callTool('pol-state-1', 'ui_get_state', { sessionId: 'pol-s1', fast: true });
        assert.equal(stateOk.structuredContent.sessionPolicy.persisted, true);
        assert.equal(stateOk.structuredContent.sessionPolicy.policyPersistError, '');
        const revOk = stateOk.structuredContent.revision;

        // db.batch returns { ok: false, error }
        policyHarnessState.onPolicyBatch = () => ({ ok: false, error: 'disk full' });
        const failRes = await callTool('pol-fail-1', 'ui_memory_action', { action: 'set_session_policy', sessionId: 'pol-s1', captureEnabled: false });
        assert.equal(failRes.structuredContent.persisted, false);
        assert.equal(failRes.structuredContent.persistError, 'disk full');
        assert.equal('_persistPatch' in failRes.structuredContent, false);
        assert.match(failRes.content[0].text, /未写入本机数据库.*disk full/);

        // waitAfter from revOk must NOT hide host policy persistence failure via unchanged cache
        const stateAfterFail = await callTool('pol-state-fail', 'ui_get_state', { sessionId: 'pol-s1', fast: true, waitAfter: revOk });
        assert.notEqual(stateAfterFail.structuredContent.unchanged, true);
        assert.equal(stateAfterFail.structuredContent.sessionPolicy.persisted, false);
        assert.equal(stateAfterFail.structuredContent.sessionPolicy.policyPersistError, 'disk full');
        const revFail = stateAfterFail.structuredContent.revision;

        // db.batch throws error
        policyHarnessState.onPolicyBatch = () => { throw new Error('sqlite locked'); };
        const throwRes = await callTool('pol-throw-1', 'ui_memory_action', { action: 'set_session_policy', sessionId: 'pol-s1', recallEnabled: null });
        assert.equal(throwRes.structuredContent.persisted, false);
        assert.equal(throwRes.structuredContent.persistError, 'sqlite locked');
        assert.match(throwRes.content[0].text, /sqlite locked/);

        // Remote device-sync ui-action also strips _persistPatch and reports persisted: false
        await uiHost.hostHandler({
          type: 'device-sync-request',
          requestId: 'sync-pol-fail',
          peer: 'peer-1',
          data: { op: 'ui-action', params: { action: 'set_session_policy', sessionId: 'pol-s1', recallEnabled: false } },
        });
        const syncFailReply = uiHost.syncReplies.findLast((r) => r.requestId === 'sync-pol-fail').data.result;
        assert.equal(syncFailReply.structuredContent.persisted, false);
        assert.equal(syncFailReply.structuredContent.persistError, 'sqlite locked');
        assert.equal('_persistPatch' in syncFailReply.structuredContent, false);
        assert.match(syncFailReply.content[0].text, /sqlite locked/);

        // While waitAfter is blocked in Worker and Worker returns unchanged, concurrent flush recovery must re-fetch full state
        const stateLatestFail = await callTool('pol-state-fail-2', 'ui_get_state', { sessionId: 'pol-s1', fast: true });
        returnUnchangedOnNextWait = true;
        const blockedStatePromise = callTool('pol-state-blocked', 'ui_get_state', {
          sessionId: 'pol-s1', fast: true, waitAfter: stateLatestFail.structuredContent.revision,
        });
        for (let i = 0; i < 10 && !blockedWaitResolve; i++) await settleRestore();
        assert.ok(blockedWaitResolve, 'expected ov/ui-state waitAfter to be in flight');
        delete policyHarnessState.onPolicyBatch;
        const retryRes = await callTool('pol-retry-1', 'ui_memory_action', { action: 'set_session_policy', sessionId: 'pol-s1', recallEnabled: false });
        assert.equal(retryRes.structuredContent.persisted, true);
        assert.equal(retryRes.structuredContent.persistError, '');
        returnUnchangedOnNextWait = false;
        blockedWaitResolve();
        const recoveredBlockedState = await blockedStatePromise;
        assert.notEqual(recoveredBlockedState.structuredContent.unchanged, true);
        assert.equal(recoveredBlockedState.structuredContent.sessionPolicy.persisted, true);
        assert.equal(recoveredBlockedState.structuredContent.sessionPolicy.policyPersistError, '');

        // !dbReady case (db open returns ok: false)
        const noDbState = {
          onLibraryOpen: () => ({ ok: false, error: 'open failed' }),
          onNodeRequest: policyHarnessState.onNodeRequest,
        };
        const noDbHost = bootMainWithDb({ policyRows: [], restore: noDbState });
        await settleRestore();
        await noDbHost.hostHandler({
          type: 'tool-call', callId: 'nodb-1', tool: 'ui_memory_action',
          args: { action: 'set_session_policy', sessionId: 'pol-nodb', recallEnabled: false },
        });
        const noDbRes = noDbHost.sent.findLast((m) => m.callId === 'nodb-1').result;
        assert.equal(noDbRes.structuredContent.persisted, false);
        assert.ok(noDbRes.structuredContent.persistError.length > 0);
        assert.match(noDbRes.content[0].text, /未写入本机数据库/);

        // panel.html real UI functions: persisted === false vs persisted === true
        const panelHtml = fs.readFileSync(path.join(PLUGIN_DIR, 'ui', 'panel.html'), 'utf8');
        const extractFn = (sig) => {
          const start = panelHtml.indexOf(sig);
          assert.ok(start >= 0, `expected ${sig} in panel.html`);
          const bodyOpen = panelHtml.indexOf(') {', start);
          assert.ok(bodyOpen >= 0, `expected body for ${sig}`);
          let depth = 0;
          for (let i = bodyOpen + 2; i < panelHtml.length; i++) {
            if (panelHtml[i] === '{') depth++;
            else if (panelHtml[i] === '}' && --depth === 0) return panelHtml.slice(start, i + 1);
          }
          throw new Error(`unterminated ${sig}`);
        };
        const panelEls = new Map();
        const mkPanelEl = () => ({ checked: true, disabled: false, textContent: '', classList: { add() {}, remove() {} } });
        const getPanelEl = (sel) => { if (!panelEls.has(sel)) panelEls.set(sel, mkPanelEl()); return panelEls.get(sel); };
        const panelToasts = [];
        let panelServerResult = { structuredContent: { ok: true, persisted: false, persistError: 'disk full' } };
        let panelStateResult = { config: { recallEnabled: true, captureEnabled: true }, sessionPolicy: { sessionId: 'ui-s1', recallEnabled: false, captureEnabled: true, persisted: false, policyPersistError: 'disk full' } };
        const panelSandbox = {
          console, Date, JSON, Promise, Map, Set, setTimeout, clearTimeout,
          $: getPanelEl,
          lifetime: { signal: new AbortController().signal },
          toastTimer: null,
          toastSticky: false,
          state: null,
          wakeHint: 'wake',
          engineUnavailable: () => false,
          app: { callServerTool: async () => panelServerResult },
          getSessionId: () => 'ui-s1',
          getWorkingDir: () => '/tmp/ws',
          withTargetArgs: (a) => a,
          refreshState: async () => {
            panelSandbox.state = panelStateResult;
            panelSandbox.renderSessionPolicyCard();
          },
        };
        const panelSnippet = [
          extractFn('function showToast('),
          extractFn('async function callTool('),
          extractFn('function renderSessionPolicyCard('),
          extractFn('async function saveSessionPolicyPatch('),
          'const origShowToast = showToast; showToast = (msg, opts) => { panelToasts.push({ msg, opts }); return origShowToast(msg, opts); };',
        ].join('\n');
        panelSandbox.panelToasts = panelToasts;
        vm.runInNewContext(panelSnippet, panelSandbox, { filename: 'panel-policy-snippet.js' });

        await panelSandbox.saveSessionPolicyPatch({ recallEnabled: false });
        assert.equal(panelToasts.at(-1).opts?.sticky, true);
        assert.match(panelToasts.at(-1).msg, /未写入本机数据库.*disk full/);
        assert.doesNotMatch(panelToasts.at(-1).msg, /已更新当前会话/);
        assert.match(getPanelEl('#policy-hint').textContent, /尚未写入本机数据库.*disk full/);
        assert.doesNotMatch(getPanelEl('#policy-hint').textContent, /独立持久化到该设备/);

        panelServerResult = { structuredContent: { ok: true, persisted: true, persistError: '' } };
        panelStateResult = { config: { recallEnabled: true, captureEnabled: true }, sessionPolicy: { sessionId: 'ui-s1', recallEnabled: false, captureEnabled: true, persisted: true, policyPersistError: '' } };
        await panelSandbox.saveSessionPolicyPatch({ recallEnabled: false });
        assert.equal(panelToasts.at(-1).msg, '✓ 已更新当前会话的 OpenViking 开关。');
        assert.equal(panelToasts.at(-1).opts?.sticky, undefined);
        assert.match(getPanelEl('#policy-hint').textContent, /独立持久化到该设备/);
      }

      // 8. settings.js loads, previews, and persists user_message_recall_mode
      const settingsJs = fs.readFileSync(path.join(PLUGIN_DIR, 'settings.js'), 'utf8');
      const kv = { endpoint: 'http://127.0.0.1:1933', user_message_recall_mode: 'pointer' };
      const els = new Map();
      const mkEl = () => ({ value: '', checked: false, hidden: false, textContent: '', className: '', disabled: false, style: {}, classList: { add() {}, remove() {} }, addEventListener() {}, appendChild() {}, getBoundingClientRect: () => ({ right: 100 }), scrollHeight: 0, clientHeight: 100 });
      const getEl = (id) => { if (!els.has(id)) els.set(id, mkEl()); return els.get(id); };
      const umRadios = ['off', 'inline', 'pointer'].map((val) => {
        const listeners = [];
        return { ...mkEl(), value: val, checked: val === 'off', addEventListener: (ev, fn) => { if (ev === 'change') listeners.push(fn); }, _fireChange: () => listeners.forEach((fn) => fn()) };
      });
      const settingsSandbox = {
        console, Date, Math, JSON, URL, Promise, Map, Set, Uint32Array, setTimeout, clearTimeout, requestAnimationFrame: () => {},
        crypto: { getRandomValues: (a) => a },
        fetch: async (url, init) => {
          if (url === '/kv' && init?.method === 'PUT') {
            Object.assign(kv, JSON.parse(init.body));
            return { ok: true, json: async () => kv };
          }
          if (url === '/kv') return { ok: true, json: async () => ({ ...kv }) };
          return { ok: true, json: async () => [] };
        },
        document: {
          getElementById: getEl,
          createElement: () => mkEl(),
          querySelectorAll: (sel) => (sel === 'input[name="user-message-recall-mode"]' ? umRadios : []),
          querySelector: (sel) => (sel === 'input[name="user-message-recall-mode"]:checked' ? umRadios.find((r) => r.checked) || null : null),
        },
      };
      vm.runInNewContext(recallPolicyCode + '\n' + settingsJs, settingsSandbox, { filename: 'settings.js' });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(umRadios.find((r) => r.checked)?.value, 'pointer');
      assert.equal(getEl('user-message-recall-example').hidden, false);
      assert.match(getEl('user-message-recall-example').textContent, /viking:\/\/ov\/recalled\//);

      umRadios.forEach((r) => { r.checked = r.value === 'inline'; });
      umRadios.find((r) => r.value === 'inline')._fireChange();
      assert.match(getEl('user-message-recall-example').textContent, /\[OpenViking 参考资料\]/);
      await getEl('save-kv').onclick();
      assert.equal(kv.user_message_recall_mode, 'inline');

      // 9. Manifest & docs check: hook declared, setting defaults to off, all docs document modes, examples, workflow, and impact
      const ghost = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, 'ghost.json'), 'utf8'));
      assert.ok(ghost.subscribe.hooks.includes('will-user-message'));
      const umSetting = ghost.mcpApps.host.settings.find((s) => s.id === 'user_message_recall_mode');
      assert.ok(umSetting);
      assert.equal(umSetting.default, 'off');
      assert.deepEqual(umSetting.options.map((o) => o.value), ['off', 'inline', 'pointer']);

      for (const docPath of [
        path.join(PLUGIN_DIR, '..', 'README.md'),
        path.join(PLUGIN_DIR, '..', 'README.en.md'),
        path.join(PLUGIN_DIR, 'README.zh-CN.md'),
        path.join(PLUGIN_DIR, 'README.md'),
      ]) {
        const text = fs.readFileSync(docPath, 'utf8');
        assert.match(text, /user_message_recall_mode/);
        assert.match(text, /will-user-message/);
        assert.match(text, /\[OpenViking 参考资料\]/);
        assert.match(text, /viking:\/\/ov\/recalled\//);
      }
      const manualText = fs.readFileSync(path.join(PLUGIN_DIR, 'manual', 'openviking-guide', 'MANUAL.md'), 'utf8');
      assert.match(manualText, /viking:\/\/ov\/recalled\//);

      // 10. Seam 1: db.userVersion {version: 9}, core-first hydration, chunked >480KB & single >256KB ov_pending under 256 KiB IPC cap
      {
        const hugePartsText = '巨型工具输出_' + 'x'.repeat(275000);
        const hugeRows = Array.from({ length: 440 }, (_, i) => ({
          msg_key: `mk-${i}`,
          scope: '',
          session_id: `legacy-s-${i % 10}`,
          message_id: `m-${i}`,
          role: 'user',
          content_clean: `历史消息 ${i}：` + '内容'.repeat(300),
          parts_json: '',
          content_hash: `h-${i}`,
          peer_id: '',
          created_at: 1000 + i,
          attempts: 0,
          next_retry_at: 0,
          last_status: 0,
          last_error: '',
          held_at: 0,
          hold_reason: '',
        }));
        hugeRows.push({
          msg_key: 'mk-oversized',
          scope: 's1',
          session_id: 'oversized-sess',
          message_id: 'm-oversized',
          role: 'assistant',
          content_clean: '超长工具调用摘要',
          parts_json: JSON.stringify([{ type: 'tool', tool_name: 'read', tool_status: 'completed', tool_output: hugePartsText }]),
          content_hash: 'h-oversized',
          peer_id: '',
          created_at: 9999,
          attempts: 0,
          next_retry_at: 0,
          last_status: 0,
          last_error: '',
          held_at: 0,
          hold_reason: '',
        });

        let migrateCalls = 0;
        let releasePending;
        const pendingHold = new Promise((resolve) => { releasePending = resolve; });
        const restoredPending = [];
        const pieceBufs = new Map();
        const instChunk = bootMainWithDb({
          userRecallMode: 'inline',
          policyRows: [{ session_id: 'zz-disabled', recall_enabled: 0, capture_enabled: 1, updated_at: 1 }],
          restore: {
            userVersionRes: { ok: true, version: 9 },
            onMigrate: () => { migrateCalls++; },
            pendingRows: hugeRows,
            enforceIpcLimit: true,
            pendingHydrateGate: pendingHold,
            onHydrateChunk: (p) => {
              if (Array.isArray(p?.pending)) restoredPending.push(...p.pending);
              if (p?.pendingChunk) {
                const c = p.pendingChunk;
                let entry = pieceBufs.get(c.id);
                if (!entry) {
                  entry = new Array(c.total).fill(null);
                  pieceBufs.set(c.id, entry);
                }
                entry[c.index] = c.slice;
                if (entry.every((part) => typeof part === 'string')) {
                  pieceBufs.delete(c.id);
                  restoredPending.push(JSON.parse(entry.join('')));
                }
              }
            },
          },
        });
        await new Promise((r) => setTimeout(r, 60));

        assert.equal(migrateCalls, 0, 'db.userVersion {version: 9} should not trigger db.migrate');
        // Core state is ready immediately even while pending chunks are still gated
        await instChunk.hostHandler({
          type: 'event', name: 'will-compose-context', hookId: 'seam1-cc-allowed',
          deadline: Date.now() + 1800,
          data: { sessionId: 'seam1-allowed', text: '排查自动召回问题' },
        });
        await instChunk.hostHandler({
          type: 'event', name: 'will-compose-context', hookId: 'seam1-cc-disabled',
          deadline: Date.now() + 1800,
          data: { sessionId: 'zz-disabled', text: '排查自动召回问题' },
        });
        await instChunk.hostHandler({
          type: 'event', name: 'will-user-message', hookId: 'seam1-um-allowed',
          deadline: Date.now() + 2800,
          data: { sessionId: 'seam1-um-sess', text: '排查新对话召回' },
        });
        assert.equal(instChunk.sent.find((m) => m.hookId === 'seam1-cc-allowed').action, 'context');
        assert.equal(instChunk.sent.find((m) => m.hookId === 'seam1-cc-disabled').action, 'allow');
        assert.equal(instChunk.sent.find((m) => m.hookId === 'seam1-um-allowed').action, 'rewrite');

        releasePending();
        await new Promise((r) => setTimeout(r, 80));
        assert.equal(restoredPending.length, hugeRows.length, 'all 441 pending rows should hydrate losslessly');
        const oversizedRestored = restoredPending.find((item) => item.msgKey === 'mk-oversized');
        assert.equal(oversizedRestored?.parts?.[0]?.tool_output, hugePartsText);

        // 11. Finding #1: config revision change mid-background-pending resumes cleanly & rewinds interrupted pendingChunk
        {
          let pausedMidChunk = false;
          let releaseMidChunk;
          const midChunkGate = new Promise((resolve) => { releaseMidChunk = resolve; });
          const revPending = new Map();
          const revPieces = new Map();
          const revRows = hugeRows.slice(0, 120).concat([hugeRows.at(-1)]);
          const instRev = bootMainWithDb({
            userRecallMode: 'inline',
            restore: {
              userVersionRes: { ok: true, version: 9 },
              pendingRows: revRows,
              enforceIpcLimit: true,
              trackRevision: true,
              pendingHydrateGate: async (p) => {
                if (!pausedMidChunk && p?.pendingChunk?.index === 1) {
                  pausedMidChunk = true;
                  await midChunkGate;
                }
              },
              onHydrateChunk: (p) => {
                if (Array.isArray(p?.pending)) {
                  for (const item of p.pending) revPending.set(item.msgKey, item);
                }
                if (p?.pendingChunk) {
                  const c = p.pendingChunk;
                  let entry = revPieces.get(c.id);
                  if (!entry) {
                    entry = new Array(c.total).fill(null);
                    revPieces.set(c.id, entry);
                  }
                  entry[c.index] = c.slice;
                  if (entry.every((part) => typeof part === 'string')) {
                    revPieces.delete(c.id);
                    const parsed = JSON.parse(entry.join(''));
                    revPending.set(parsed.msgKey, parsed);
                  }
                }
              },
            },
          });
          await new Promise((r) => setTimeout(r, 60));
          assert.equal(pausedMidChunk, true, 'should pause on pendingChunk slice 1');
          instRev.setKvRead(async () => ({ ...instRev.settings, recall_timeout_ms: 1500 }));
          await instRev.hostHandler({
            type: 'event', name: 'will-compose-context', hookId: 'rev-bump',
            deadline: Date.now() + 1800,
            data: { sessionId: 'rev-sess', text: '测试设置变更后继续灌队列' },
          });
          // Simulate scope reset clearing partial chunk buffer on ov/init
          revPieces.clear();
          releaseMidChunk();
          await new Promise((r) => setTimeout(r, 120));
          assert.equal(revPending.size, revRows.length, 'remaining pending & interrupted chunk should resume on new configRevision');
          assert.equal(revPending.get('mk-oversized')?.parts?.[0]?.tool_output, hugePartsText);
        }

        // 12. Finding #2: core state > 128 KiB splits cleanly into multiple core batches without breaking policy boundaries
        {
          const bigSessions = Array.from({ length: 180 }, (_, i) => ({
            session_id: `big-sess-${i}`,
            scope: 's1',
            ov_session_id: `cd-big-sess-${i}`,
            title: `会话标题 ${i} ` + '说明'.repeat(240),
            engine: 'acp',
            workdir: '/tmp/workspace-' + i,
            peer_id: 'peer-x',
            history_cursor: 'cur-' + i,
            last_message_id: 'msg-' + i,
            est_pending_tokens: 100,
            server_pending_tokens: 0,
            commit_count: 1,
            last_activity_at: 1000 + i,
            last_commit_at: 1000,
            state: 'active',
            last_error: '',
          }));
          const manyPolicies = Array.from({ length: 400 }, (_, i) => ({
            session_id: `policy-${String(i).padStart(3, '0')}`,
            recall_enabled: i === 0 || i === 399 ? 0 : null,
            capture_enabled: null,
            updated_at: 100 + i,
          }));
          const coreBatchesSeen = [];
          const instMultiCore = bootMainWithDb({
            userRecallMode: 'inline',
            policyRows: manyPolicies,
            restore: {
              userVersionRes: { ok: true, version: 9 },
              sessionRows: bigSessions,
              enforceIpcLimit: true,
              onHydrateChunk: (p) => {
                if (p?.recallReady !== undefined) coreBatchesSeen.push(p);
              },
            },
          });
          await new Promise((r) => setTimeout(r, 80));
          assert.ok(coreBatchesSeen.length >= 2, 'core > 128 KiB should split across multiple ov/hydrate calls');
          assert.equal(coreBatchesSeen.slice(0, -1).every((b) => b.recallReady === false), true);
          assert.equal(coreBatchesSeen.at(-1).recallReady, true);
          assert.equal(coreBatchesSeen.filter((b) => b.resetPolicies === true).length, 1);
          await instMultiCore.hostHandler({
            type: 'event', name: 'will-compose-context', hookId: 'mc-dis-first',
            deadline: Date.now() + 1800, data: { sessionId: 'policy-000', text: '测试首条禁用策略' },
          });
          await instMultiCore.hostHandler({
            type: 'event', name: 'will-compose-context', hookId: 'mc-dis-last',
            deadline: Date.now() + 1800, data: { sessionId: 'policy-399', text: '测试末条禁用策略' },
          });
          await instMultiCore.hostHandler({
            type: 'event', name: 'will-compose-context', hookId: 'mc-allowed',
            deadline: Date.now() + 1800, data: { sessionId: 'policy-ok', text: '测试多核心包放行召回' },
          });
          assert.equal(instMultiCore.sent.find((m) => m.hookId === 'mc-dis-first').action, 'allow');
          assert.equal(instMultiCore.sent.find((m) => m.hookId === 'mc-dis-last').action, 'allow');
          assert.equal(instMultiCore.sent.find((m) => m.hookId === 'mc-allowed').action, 'context');
        }

        // 13. P2-1: transient background pending hydrate failure (same configRevision) retries and completes pendingDone
        {
          let transientFailedOnce = false;
          let sawPendingDone = false;
          const tranPending = [];
          const tranRows = hugeRows.slice(0, 140);
          bootMainWithDb({
            userRecallMode: 'inline',
            restore: {
              userVersionRes: { ok: true, version: 9 },
              pendingRows: tranRows,
              enforceIpcLimit: true,
              trackRevision: true,
              pendingHydrateGate: async () => {
                if (!transientFailedOnce) {
                  transientFailedOnce = true;
                  throw new Error('transient timeout');
                }
              },
              onHydrateChunk: (p) => {
                if (Array.isArray(p?.pending)) tranPending.push(...p.pending);
                if (p?.pendingDone === true) sawPendingDone = true;
              },
            },
          });
          await new Promise((r) => setTimeout(r, 450));
          assert.equal(transientFailedOnce, true);
          assert.equal(tranPending.length, tranRows.length, 'transient error on pending chunk should retry and recover all rows');
          assert.equal(sawPendingDone, true);
        }

        // 14. P2-2 & P2-3: multi-batch core failure followed by cleared policies resets stale policies & oversized single core item clamps safely
        {
          const bigSessions = Array.from({ length: 180 }, (_, i) => ({
            session_id: `clear-sess-${i}`,
            scope: 's1',
            ov_session_id: `cd-clear-sess-${i}`,
            title: i === 0 ? '超大标题_' + 'z'.repeat(280000) : `会话标题 ${i} ` + '说明'.repeat(240),
            engine: 'acp',
            workdir: '/tmp/workspace-' + i,
            peer_id: 'peer-x',
            history_cursor: 'cur-' + i,
            last_message_id: 'msg-' + i,
            est_pending_tokens: 0,
            server_pending_tokens: 0,
            commit_count: 0,
            last_activity_at: 1000 + i,
            last_commit_at: 0,
            state: 'active',
            last_error: i === 0 ? '错误_' + 'e'.repeat(280000) : '',
          }));
          const dynamicPolicies = [{ session_id: 'stale-policy', recall_enabled: 0, capture_enabled: null, updated_at: 1 }];
          let failCoreBatch2 = true;
          let coreBatchIdx = 0;
          const instClear = bootMainWithDb({
            userRecallMode: 'inline',
            policyRows: dynamicPolicies,
            restore: {
              userVersionRes: { ok: true, version: 9 },
              sessionRows: bigSessions,
              enforceIpcLimit: true,
              onNodeRequest: async (req) => {
                if (req.method === 'ov/hydrate' && req.params?.recallReady !== undefined && failCoreBatch2) {
                  if (++coreBatchIdx === 2) return { ok: false };
                }
                return undefined;
              },
            },
          });
          await new Promise((r) => setTimeout(r, 60));
          failCoreBatch2 = false;
          dynamicPolicies.length = 0; // user cleared all policies before retry
          await instClear.hostHandler({
            type: 'event', name: 'will-compose-context', hookId: 'clear-retry-trigger',
            deadline: Date.now() + 1800, data: { sessionId: 'stale-policy', text: '触发重新水合' },
          });
          await new Promise((r) => setTimeout(r, 80));
          await instClear.hostHandler({
            type: 'event', name: 'will-compose-context', hookId: 'clear-after-reset',
            deadline: Date.now() + 1800, data: { sessionId: 'stale-policy', text: '清空策略后应恢复召回' },
          });
          assert.equal(instClear.sent.find((m) => m.hookId === 'clear-after-reset').action, 'context', 'stale policy should be cleared on multi-batch retry even when policyRows is empty');
        }

        // 15. P1 & P2-2: multi-slice pendingChunk failing on slice >= 1 exits cleanly (no infinite loop) and delivers pendingDone=true even if done fails first with stale rev
        {
          const oversizedBad = [{
            msg_key: 'mk-bad-slice1',
            session_id: 's-bad-slice',
            scope: 's1',
            role: 'assistant',
            content_clean: '切片1持续失败测试',
            parts_json: JSON.stringify([{ tool_output: 'X'.repeat(200 * 1024) }]),
            content_hash: 'h-bad-s1',
            attempts: 0,
            last_status: 0,
            last_error: '',
            created_at: 2000,
          }];
          let chunk0Calls = 0;
          let chunk1Calls = 0;
          let finalDoneAttempts = 0;
          let doneRevMatched = false;
          let triggerCleanupDrift = false;
          const instChunkLoop = bootMainWithDb({
            userRecallMode: 'inline',
            restore: {
              userVersionRes: { ok: true, version: 9 },
              pendingRows: oversizedBad,
              enforceIpcLimit: true,
              trackRevision: true,
              onNodeRequest: async (req) => {
                if (req.method !== 'ov/hydrate') return undefined;
                if (req.params?.pendingChunk) {
                  if (req.params.pendingChunk.index === 0) {
                    chunk0Calls++;
                    return { ok: true, result: { hydrated: true } };
                  }
                  chunk1Calls++;
                  return { ok: false, message: 'slice >= 1 failed' };
                }
                if (req.params?.pendingDone === true) {
                  finalDoneAttempts++;
                  if (finalDoneAttempts === 1) {
                    // Simulate revision drift before cleanup call
                    triggerCleanupDrift = true;
                    return { ok: false, message: 'OpenViking 配置已变更，请重试。' };
                  }
                  doneRevMatched = true;
                  return { ok: true, result: { hydrated: true } };
                }
                return undefined;
              },
            },
          });
          instChunkLoop.setKvRead(async () => (triggerCleanupDrift ? { ...instChunkLoop.settings, recall_timeout_ms: 1700 } : instChunkLoop.settings));
          await new Promise((r) => setTimeout(r, 700));
          assert.equal(chunk0Calls, 3, `multi-slice failure must not loop indefinitely (1 initial + 2 retries, got ${chunk0Calls})`);
          assert.equal(chunk1Calls, 3, `multi-slice failure must terminate after 2 retries (got ${chunk1Calls})`);
          assert.equal(finalDoneAttempts, 2, 'cleanup pendingDone fallback should retry once after syncing drifted revision');
          assert.equal(doneRevMatched, true, 'cleanup pendingDone fallback should recover with synced revision');
        }
      }
    });

    await test('batch unknown queue actions: stats, assign, discard, scope isolation, and !scope guidance', async () => {
      const workerPath = path.join(PLUGIN_DIR, 'node', 'worker.cjs');
      const spawnWorker = () => {
        const preload = `
          globalThis.cindy = {
            fetch: async ({ url, method = 'GET', headers = {}, body }) => {
              if (String(url).includes('/messages/batch')) {
                await new Promise((r) => setTimeout(r, 150));
              }
              const target = new URL(url, ${JSON.stringify(mock.baseUrl)}).toString();
              const res = await fetch(target, { method, headers, body });
              const resHeaders = {};
              res.headers.forEach((v, k) => { resHeaders[k] = v; });
              return { ok: true, status: res.status, headers: resHeaders, body: await res.text() };
            },
          };
          require(${JSON.stringify(workerPath)});
        `;
        const child = spawn(process.execPath, ['-e', preload], { stdio: ['pipe', 'pipe', 'pipe'] });
        const pendingRpc = new Map();
        const notifications = [];
        let buf = '';
        child.stdout.on('data', (chunk) => {
          buf += chunk.toString('utf8');
          let idx;
          while ((idx = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, idx).trim();
            buf = buf.slice(idx + 1);
            if (!line) continue;
            const msg = JSON.parse(line);
            if (msg.id != null && pendingRpc.has(msg.id)) {
              const { resolve, reject } = pendingRpc.get(msg.id);
              pendingRpc.delete(msg.id);
              if (msg.error) reject(new Error(msg.error.message));
              else resolve(msg.result);
            } else if (msg.id == null && msg.method) {
              notifications.push(msg);
            }
          }
        });
        let rpcId = 1;
        const rpc = (method, params) => new Promise((resolve, reject) => {
          const id = rpcId++;
          pendingRpc.set(id, { resolve, reject });
          child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
        });
        return { child, rpc, notifications };
      };

      const { child, rpc, notifications } = spawnWorker();
      try {
        const cfg = { endpoint: mock.baseUrl, recall_timeout_ms: 1500 };
        const activeScope = connectionScope(normalizeConfig(cfg));
        const initRes = await rpc('ov/init', { config: cfg });
        assert.equal(initRes.ok, true);

        const unknownSessA = Array.from({ length: 65 }, (_, i) => ({
          msgKey: `unk-a-${i}`, scope: '', sessionId: 'sess-a', messageId: `ma-${i}`,
          role: 'user', contentClean: `SessA unknown ${i}`, contentHash: `ha-${i}`, createdAt: 1000 + i,
        }));
        const unknownSessB = Array.from({ length: 12 }, (_, i) => ({
          msgKey: `unk-b-${i}`, scope: '', sessionId: 'sess-b', messageId: `mb-${i}`,
          role: 'assistant', contentClean: `SessB unknown ${i}`, contentHash: `hb-${i}`, createdAt: 2000 + i,
        }));
        const otherConnItems = [
          { msgKey: 'conn-a-1', scope: 'other-connection-scope', sessionId: 'sess-a', messageId: 'mca-1', role: 'user', contentClean: 'Other conn A', contentHash: 'hca-1', createdAt: 3001 },
          { msgKey: 'conn-b-1', scope: 'other-connection-scope', sessionId: 'sess-b', messageId: 'mcb-1', role: 'user', contentClean: 'Other conn B', contentHash: 'hcb-1', createdAt: 3002 },
        ];
        const heldItem = {
          msgKey: 'held-a-1', scope: activeScope, sessionId: 'sess-a', messageId: 'mha-1',
          role: 'user', contentClean: 'Held A', contentHash: 'hha-1', createdAt: 3003,
          attempts: 1, heldAt: 3004, holdReason: 'HTTP 400', lastStatus: 400, lastError: 'HTTP 400',
        };
        const activeItem = {
          msgKey: 'active-a-1', scope: activeScope, sessionId: 'sess-a', messageId: 'maa-1',
          role: 'user', contentClean: 'Active A', contentHash: 'haa-1', createdAt: 3005,
          attempts: 1, nextRetryAt: Date.now() + 60000,
        };

        await rpc('ov/hydrate', {
          startup: false,
          sessions: [{
            sessionId: 'sess-a', scope: activeScope, ovSessionId: 'cd-sess-a',
            title: 'Sess A', engine: 'acp', workdir: '/tmp/ws-a', peerId: 'existing-peer',
            historyCursor: '', lastMessageId: '', estPendingTokens: 0, serverPendingTokens: 0,
            commitCount: 0, lastActivityAt: 1000, lastCommitAt: 0, state: 'active', lastError: '',
          }],
          pending: [...unknownSessA, ...unknownSessB, ...otherConnItems, heldItem, activeItem],
          sessionPolicies: [],
        });

        // Slice 1: ov/ui-state returns exact unknown counts (>50) & connectionReady
        const globalStats = (await rpc('ov/ui-state', { fast: true })).structuredContent.capture;
        assert.equal(globalStats.connectionReady, true);
        assert.equal(globalStats.totalUnknownPausedMessages, 77);
        assert.equal(globalStats.totalPausedMessages, 79);

        const sessAStats = (await rpc('ov/ui-state', { sessionId: 'sess-a', fast: true })).structuredContent.capture;
        assert.equal(sessAStats.connectionReady, true);
        assert.equal(sessAStats.sessionUnknownPausedMessages, 65);
        assert.equal(sessAStats.sessionPausedMessages, 66);
        assert.equal(sessAStats.sessionHeldMessages, 1);
        assert.equal(sessAStats.sessionActivePendingMessages, 1);

        // When connectionIdentity is null (!scope), connectionReady must be false while unknown counts remain accurate
        await rpc('ov/set-config', { config: { ...cfg, connectionIdentity: null } });
        const unreadyStats = (await rpc('ov/ui-state', { sessionId: 'sess-a', fast: true })).structuredContent.capture;
        assert.equal(unreadyStats.connectionReady, false);
        assert.equal(unreadyStats.sessionUnknownPausedMessages, 65);
        assert.equal(unreadyStats.totalUnknownPausedMessages, 77);

        // Slice 2: assign_pending_unknown fails cleanly when !scope
        const unreadyAssign = await rpc('ov/ui-action', { action: 'assign_pending_unknown', sessionId: 'sess-a' });
        assert.equal(unreadyAssign.isError, true);
        assert.equal(unreadyAssign.structuredContent?.errorCode, 'CONNECTION_NOT_READY');
        assert.match(unreadyAssign.content[0].text, /配置|刷新/);

        // Restore valid connection; assign_pending_unknown on sess-a returns immediately after sync bind+persist,
        // uploads sess-a's 65 unknown items in background, and leaves sess-b, otherConn, held, and active items untouched
        await rpc('ov/set-config', { config: cfg });
        notifications.length = 0;
        const batchReqsBefore = mock.requests.filter((r) => r.url.includes('/messages/batch')).length;
        const t0 = Date.now();
        const assignRes = await rpc('ov/ui-action', { action: 'assign_pending_unknown', sessionId: 'sess-a' });
        const elapsedMs = Date.now() - t0;
        assert.notEqual(assignRes.isError, true);
        assert.equal(assignRes.structuredContent.ok, true);
        assert.equal(assignRes.structuredContent.assigned, 65);
        assert.equal(assignRes.structuredContent.backgroundFlushStarted, true);
        assert.ok(elapsedMs < 130, `assign_pending_unknown should return immediately before 150ms HTTP batch finishes (took ${elapsedMs}ms)`);

        const persistNotif = notifications.find((n) => n.method === 'ov/persist' && Array.isArray(n.params?.upsertPending));
        assert.ok(persistNotif && persistNotif.params.upsertPending.length >= 65, 'must persist newly assigned scope immediately');
        const persistedSessA = persistNotif.params.upsertSessions?.find((s) => s.sessionId === 'sess-a');
        assert.equal(persistedSessA?.peerId, 'existing-peer', 'assignUnknownPending must not clear existing session peerId when item.peerId is empty');

        const rightAfterA = await rpc('ov/ui-state', { sessionId: 'sess-a', fast: true });
        assert.equal(rightAfterA.structuredContent.capture.sessionUnknownPausedMessages, 0);
        assert.equal(rightAfterA.structuredContent.capture.sessionPausedMessages, 1); // otherConn A still paused
        const rightAfterB = await rpc('ov/ui-state', { sessionId: 'sess-b', fast: true });
        assert.equal(rightAfterB.structuredContent.capture.sessionUnknownPausedMessages, 12);

        // Wait for background batch upload to complete
        const deadline = Date.now() + 2000;
        while (Date.now() < deadline) {
          const stA = (await rpc('ov/ui-state', { sessionId: 'sess-a', fast: true })).structuredContent;
          if (stA.pendingQueue.length === 3) break; // conn-a-1, held-a-1, active-a-1
          await new Promise((r) => setTimeout(r, 30));
        }
        const afterUploadA = (await rpc('ov/ui-state', { sessionId: 'sess-a', fast: true })).structuredContent;
        assert.deepEqual(
          afterUploadA.pendingQueue.map((m) => m.msgKey),
          ['conn-a-1', 'held-a-1', 'active-a-1'],
        );
        const batchUploads = mock.requests.slice(batchReqsBefore).filter((r) => r.url.includes('cd-sess-a/messages/batch'));
        assert.equal(batchUploads.reduce((sum, r) => sum + (r.body?.messages?.length || 0), 0), 65);

        // Slice 3: discard_pending_unknown works even when !scope, respects sessionId vs global, and preserves connection/held/active items
        await rpc('ov/set-config', { config: { ...cfg, connectionIdentity: null } });
        notifications.length = 0;
        const dropSessB = await rpc('ov/ui-action', { action: 'discard_pending_unknown', sessionId: 'sess-b' });
        assert.notEqual(dropSessB.isError, true);
        assert.equal(dropSessB.structuredContent.ok, true);
        assert.equal(dropSessB.structuredContent.deleted, 12);
        const persistDropB = notifications.find((n) => n.method === 'ov/persist' && Array.isArray(n.params?.deletePendingKeys));
        assert.equal(persistDropB?.params?.deletePendingKeys?.length, 12);
        const stateBAfterDrop = (await rpc('ov/ui-state', { sessionId: 'sess-b', fast: true })).structuredContent;
        assert.equal(stateBAfterDrop.capture.sessionUnknownPausedMessages, 0);
        assert.deepEqual(stateBAfterDrop.pendingQueue.map((m) => m.msgKey), ['conn-b-1']);

        // Global discard (>50 items across multiple sessions) while still !scope
        const globalUnk = [
          ...Array.from({ length: 35 }, (_, i) => ({
            msgKey: `unk-c-${i}`, scope: '', sessionId: 'sess-c', messageId: `mc-${i}`,
            role: 'user', contentClean: `SessC unknown ${i}`, contentHash: `hc-${i}`, createdAt: 4000 + i,
          })),
          ...Array.from({ length: 30 }, (_, i) => ({
            msgKey: `unk-d-${i}`, scope: '', sessionId: 'sess-d', messageId: `md-${i}`,
            role: 'user', contentClean: `SessD unknown ${i}`, contentHash: `hd-${i}`, createdAt: 5000 + i,
          })),
          { msgKey: 'conn-c-1', scope: 'other-connection-scope', sessionId: 'sess-c', messageId: 'mcc-1', role: 'user', contentClean: 'Other conn C', contentHash: 'hcc-1', createdAt: 6001 },
        ];
        await rpc('ov/hydrate', { startup: false, sessions: [], pending: globalUnk, sessionPolicies: [] });
        const dropGlobal = await rpc('ov/ui-action', { action: 'discard_pending_unknown' });
        assert.notEqual(dropGlobal.isError, true);
        assert.equal(dropGlobal.structuredContent.deleted, 65);
        await rpc('ov/set-config', { config: cfg });
        const finalGlobal = (await rpc('ov/ui-state', { fast: true })).structuredContent;
        assert.equal(finalGlobal.capture.totalUnknownPausedMessages, 0);
        assert.deepEqual(
          finalGlobal.pendingQueue.map((m) => m.msgKey),
          ['conn-a-1', 'conn-b-1', 'held-a-1', 'active-a-1', 'conn-c-1'],
        );

        // Slice 5 (Seam 2): panel.html real UI batch queue controls, scope switch, Toast, and !connectionReady guidance
        const panelHtml = fs.readFileSync(path.join(PLUGIN_DIR, 'ui', 'panel.html'), 'utf8');
        assert.match(panelHtml, /id="assign-unknown-btn"/);
        assert.match(panelHtml, /id="discard-unknown-btn"/);
        assert.match(panelHtml, /id="queue-unknown-hint"/);

        const extractPanelFn = (sig) => {
          const start = panelHtml.indexOf(sig);
          assert.ok(start >= 0, `expected ${sig} in panel.html`);
          const bodyOpen = panelHtml.indexOf(') {', start);
          assert.ok(bodyOpen >= 0, `expected body for ${sig}`);
          let depth = 0;
          for (let i = bodyOpen + 2; i < panelHtml.length; i++) {
            if (panelHtml[i] === '{') depth++;
            else if (panelHtml[i] === '}' && --depth === 0) return panelHtml.slice(start, i + 1);
          }
          throw new Error(`unterminated ${sig}`);
        };

        const uiEls = new Map();
        const mkUiEl = (tag = 'div') => {
          const el = {
            tagName: tag.toUpperCase(),
            id: '',
            type: '',
            textContent: '',
            title: '',
            hidden: false,
            disabled: false,
            style: {},
            children: [],
            onclick: null,
            classList: {
              _set: new Set(),
              add(c) { this._set.add(c); },
              remove(c) { this._set.delete(c); },
              contains(c) { return this._set.has(c); },
            },
            set innerHTML(v) { if (v === '') this.children = []; },
            get innerHTML() { return ''; },
            append(...nodes) {
              for (const n of nodes) {
                this.children.push(n);
                if (n && n.id) uiEls.set('#' + n.id, n);
              }
            },
          };
          return el;
        };
        const getUiEl = (sel) => { if (!uiEls.has(sel)) uiEls.set(sel, mkUiEl()); return uiEls.get(sel); };
        const toolCalls = [];
        const refreshCalls = [];
        const uiToasts = [];
        let nextToolImpl = async () => ({ structuredContent: { ok: true } });
        let curSid = 'sess-a';
        const uiSandbox = {
          console, Date, JSON, Promise, Map, Set, Number, Boolean, String, Array, setTimeout, clearTimeout,
          $: getUiEl,
          document: { createElement: (tag) => mkUiEl(tag) },
          lifetime: { signal: new AbortController().signal },
          toastTimer: null,
          toastSticky: false,
          state: null,
          wakeHint: 'wake',
          engineUnavailable: () => false,
          app: {
            callServerTool: async ({ name, arguments: args }) => {
              toolCalls.push({ name, args });
              return await nextToolImpl(name, args);
            },
          },
          getSessionId: () => curSid,
          getWorkingDir: () => '/tmp/ws',
          withTargetArgs: (a) => ({ ...a, peerId: 'peer-nas' }),
          refreshState: async (refreshHealth) => {
            refreshCalls.push(refreshHealth);
          },
        };
        const uiSnippet = [
          extractPanelFn('function showToast('),
          extractPanelFn('function formatActionError('),
          extractPanelFn('async function callTool('),
          'let batchQueueActionInFlight = false;',
          extractPanelFn('function getUnknownQueueCount('),
          extractPanelFn('function isQueueConnectionReady('),
          extractPanelFn('function renderQueueBatchControls('),
          extractPanelFn('async function runBatchAssignUnknown('),
          extractPanelFn('async function runBatchDiscardUnknown('),
          'const origToast = showToast; showToast = (msg, opts) => { uiToasts.push({ msg, opts }); return origToast(msg, opts); };',
        ].join('\n');
        uiSandbox.uiToasts = uiToasts;
        vm.runInNewContext(uiSnippet, uiSandbox, { filename: 'panel-batch-queue.js' });

        // 1) Zero unknown items -> buttons & hint hidden
        uiSandbox.state = {
          capture: { connectionReady: true, totalUnknownPausedMessages: 0, sessionUnknownPausedMessages: 0 },
          pendingQueue: [],
        };
        uiSandbox.renderQueueBatchControls();
        assert.equal(getUiEl('#assign-unknown-btn').hidden, true);
        assert.equal(getUiEl('#discard-unknown-btn').hidden, true);
        assert.equal(getUiEl('#queue-unknown-hint').classList.contains('hidden'), true);

        // 2) !connectionReady + unknown > 0 -> discard enabled, assign disabled, hint reminds config & provides refresh button
        uiSandbox.state = {
          capture: { connectionReady: false, totalUnknownPausedMessages: 423, sessionUnknownPausedMessages: 179 },
          pendingQueue: [],
        };
        uiSandbox.renderQueueBatchControls();
        assert.equal(getUiEl('#assign-unknown-btn').hidden, false);
        assert.equal(getUiEl('#assign-unknown-btn').disabled, true);
        assert.equal(getUiEl('#discard-unknown-btn').hidden, false);
        assert.equal(getUiEl('#discard-unknown-btn').disabled, false);
        assert.match(getUiEl('#discard-unknown-btn').textContent, /179/);
        assert.equal(getUiEl('#queue-unknown-hint').classList.contains('hidden'), false);
        const hintText = getUiEl('#queue-unknown-hint').children.map((c) => c.textContent).join(' ');
        assert.match(hintText, /179.*配置.*刷新/);
        assert.ok(uiEls.has('#queue-refresh-conn-btn'), 'expected inline refresh connection button');
        uiEls.get('#queue-refresh-conn-btn').onclick();
        assert.deepEqual(refreshCalls, [true]);

        // 3) connectionReady + session view (179) vs global view (423) -> buttons active, actions forward exact args & Toast
        uiSandbox.state = {
          capture: { connectionReady: true, totalUnknownPausedMessages: 423, sessionUnknownPausedMessages: 179 },
          pendingQueue: [],
        };
        uiSandbox.renderQueueBatchControls();
        assert.equal(getUiEl('#assign-unknown-btn').disabled, false);
        assert.match(getUiEl('#assign-unknown-btn').textContent, /179/);
        assert.equal(getUiEl('#queue-unknown-hint').classList.contains('hidden'), true);

        nextToolImpl = async () => ({ structuredContent: { ok: true, assigned: 179, backgroundFlushStarted: true } });
        await uiSandbox.runBatchAssignUnknown();
        assert.deepEqual(toolCalls.at(-1).args, {
          action: 'assign_pending_unknown', sessionId: 'sess-a', workingDir: '/tmp/ws', peerId: 'peer-nas',
        });
        assert.match(uiToasts.at(-1).msg, /179.*后台自动补传/);

        // Switch to global view (no sessionId) -> shows 423 and sends count: 423 on discard; background render during flight keeps buttons disabled
        curSid = '';
        uiSandbox.renderQueueBatchControls();
        assert.match(getUiEl('#discard-unknown-btn').textContent, /423/);
        let releaseDiscard;
        nextToolImpl = () => new Promise((resolve) => {
          releaseDiscard = () => resolve({ structuredContent: { ok: true, deleted: 423 } });
        });
        const pendingDiscard = uiSandbox.runBatchDiscardUnknown();
        uiSandbox.renderQueueBatchControls();
        assert.equal(getUiEl('#assign-unknown-btn').disabled, true, 'background refresh during flight must keep assign disabled');
        assert.equal(getUiEl('#discard-unknown-btn').disabled, true, 'background refresh during flight must keep discard disabled');
        releaseDiscard();
        await pendingDiscard;
        assert.equal(getUiEl('#assign-unknown-btn').disabled, false);
        assert.equal(getUiEl('#discard-unknown-btn').disabled, false);
        assert.deepEqual(toolCalls.at(-1).args, {
          action: 'discard_pending_unknown', count: 423, sessionId: '', workingDir: '/tmp/ws', peerId: 'peer-nas',
        });
        assert.match(uiToasts.at(-1).msg, /423/);

        // Regression for Round 3 P2-1 & P2-2: multi-batch->single-batch shrinkage resets staged policies, and surrogate pairs stay intact
        const workerShrink = spawnWorker();
        try {
          const rInit = await workerShrink.rpc('ov/init', { config: cfg });
          assert.equal(rInit.ok, true);
          await workerShrink.rpc('ov/hydrate', {
            sessions: [], audits: [], prewarms: [],
            sessionPolicies: [{ sessionId: 'stale-shrink', recallEnabled: false, captureEnabled: null, updatedAt: 1 }],
            pending: [], resetPolicies: true, recallReady: false, startup: false,
          });
          await workerShrink.rpc('ov/hydrate', {
            sessions: [], audits: [], prewarms: [], sessionPolicies: [], pending: [],
            resetPolicies: true, recallReady: true, startup: false,
          });
          const shrinkRecall = await workerShrink.rpc('ov/recall-context', { sessionId: 'stale-shrink', text: 'OpenViking 测试' });
          assert.equal(shrinkRecall.action, 'context', 'stale staged policy must not resurrect after shrinking to single batch');
        } finally {
          workerShrink.child.kill();
        }
        // Surrogate-pair safe slicing check via main.js buildCoreHydrateBatches & sliceUtf8StringsByBytes
        const mainCode = fs.readFileSync(path.join(PLUGIN_DIR, 'main.js'), 'utf8');
        const mainHelpers = { TextEncoder };
        const extractMainFn = (sig) => {
          const start = mainCode.indexOf(sig);
          const bodyOpen = mainCode.indexOf(') {', start);
          let depth = 0;
          for (let i = bodyOpen + 2; i < mainCode.length; i++) {
            if (mainCode[i] === '{') depth++;
            else if (mainCode[i] === '}' && --depth === 0) return mainCode.slice(start, i + 1);
          }
          throw new Error(`unterminated ${sig}`);
        };
        vm.runInNewContext([
          'const utf8Encoder = new TextEncoder();',
          extractMainFn('function utf8ByteLength('),
          extractMainFn('function sliceSafeUtf16('),
          extractMainFn('function sliceUtf8StringsByBytes('),
          extractMainFn('function clampCoreItemToBudget('),
          extractMainFn('function buildCoreHydrateBatches('),
          'const HYDRATE_CHUNK_MAX_BYTES = 128 * 1024;',
          'this.sliceUtf8StringsByBytes = sliceUtf8StringsByBytes;',
          'this.buildCoreHydrateBatches = buildCoreHydrateBatches;',
        ].join('\n'), mainHelpers);
        const emojiChunks = mainHelpers.sliceUtf8StringsByBytes('😀'.repeat(60000), 96 * 1024);
        assert.ok(emojiChunks.length >= 2);
        assert.equal(emojiChunks.every((c) => !/[\uD800-\uDBFF]$|^[\uDC00-\uDFFF]/.test(c)), true, 'surrogate pair must never split across slices');
        const singleBatchAfterShrink = mainHelpers.buildCoreHydrateBatches({ sessions: [], audits: [], prewarms: [], sessionPolicies: [] }, 1);
        assert.equal(singleBatchAfterShrink.length, 1);
        assert.equal(singleBatchAfterShrink[0].resetPolicies, true);
      } finally {
        child.kill();
      }
    });

    await test('closed (archived/deleted) sessions sync state, preserve createdAt on assign, and auto-commit on sweep & assign', async () => {
      const workerPath = path.join(PLUGIN_DIR, 'node', 'worker.cjs');
      const preload = `
        globalThis.cindy = {
          fetch: async ({ url, method = 'GET', headers = {}, body }) => {
            const target = new URL(url, ${JSON.stringify(mock.baseUrl)}).toString();
            const res = await fetch(target, { method, headers, body });
            const resHeaders = {};
            res.headers.forEach((v, k) => { resHeaders[k] = v; });
            return { ok: true, status: res.status, headers: resHeaders, body: await res.text() };
          },
        };
        require(${JSON.stringify(workerPath)});
      `;
      const child = spawn(process.execPath, ['-e', preload], { stdio: ['pipe', 'pipe', 'pipe'] });
      const pendingRpc = new Map();
      let buf = '';
      child.stdout.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          if (msg.id != null && pendingRpc.has(msg.id)) {
            const { resolve, reject } = pendingRpc.get(msg.id);
            pendingRpc.delete(msg.id);
            if (msg.error) reject(new Error(msg.error.message));
            else resolve(msg.result);
          }
        }
      });
      let rpcId = 1;
      const rpc = (method, params) => new Promise((resolve, reject) => {
        const id = rpcId++;
        pendingRpc.set(id, { resolve, reject });
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });

      try {
        const cfg = { endpoint: mock.baseUrl, recall_timeout_ms: 1500 };
        const scope = connectionScope(normalizeConfig(cfg));
        await rpc('ov/init', { config: cfg });
        const histTs1 = 1700000001000;
        const histTs2 = 1700000002000;
        await rpc('ov/hydrate', {
          startup: false,
          sessions: [{
            sessionId: 'pre-closed-del', scope, ovSessionId: 'cd-pre-closed-del',
            title: 'Pre-closed deleted', engine: 'pi', workdir: '/tmp/w', peerId: '',
            historyCursor: '', lastMessageId: '', estPendingTokens: 0, serverPendingTokens: 0,
            commitCount: 0, lastActivityAt: histTs1, lastCommitAt: 0, state: 'deleted', lastError: '',
          }],
          pending: [
            {
              msgKey: 'hist-arch-1', scope: '', sessionId: 'hist-arch', messageId: 'ha-1',
              role: 'user', contentClean: 'Historical archived message', contentHash: 'hha1', createdAt: histTs1,
            },
            {
              msgKey: 'hist-del-1', scope: '', sessionId: 'hist-del', messageId: 'hd-1',
              role: 'user', contentClean: 'Historical deleted message', contentHash: 'hhd1', createdAt: histTs2,
            },
            {
              msgKey: 'pre-closed-msg', scope: '', sessionId: 'pre-closed-del', messageId: 'pcd-1',
              role: 'user', contentClean: 'Already marked deleted before assign', contentHash: 'hpcd1', createdAt: histTs1,
            },
          ],
          sessionPolicies: [],
        });

        const commitsBefore = mock.commits.length;
        // 1) assign_pending_unknown creates new session states with historical createdAt (not Date.now()) and auto-commits pre-closed deleted session after flush
        await rpc('ov/ui-action', { action: 'assign_pending_unknown' });
        const deadlineFlush = Date.now() + 2000;
        while (Date.now() < deadlineFlush) {
          const st = (await rpc('ov/ui-state', { fast: true })).structuredContent;
          if (st.pendingQueue.length === 0 && mock.commits.length >= commitsBefore + 1) break;
          await new Promise((r) => setTimeout(r, 25));
        }

        const stateAfterAssign = (await rpc('ov/ui-state', { fast: true })).structuredContent;
        const archSess = stateAfterAssign.sessionsOverview.find((s) => s.sessionId === 'hist-arch');
        const delSess = stateAfterAssign.sessionsOverview.find((s) => s.sessionId === 'hist-del');
        const preClosed = stateAfterAssign.sessionsOverview.find((s) => s.sessionId === 'pre-closed-del');
        assert.equal(archSess.lastActivityAt, histTs1, 'newly bound session must use message createdAt instead of Date.now()');
        assert.equal(delSess.lastActivityAt, histTs2);
        assert.equal(preClosed.state, 'deleted');
        assert.equal(preClosed.commitCount, 1, 'already-deleted session must auto-commit immediately after assign flush');
        assert.equal(preClosed.estPendingTokens, 0);

        // 2) ov/sync-session-metadata syncs archived/deleted state + host lastActivityAt, and regular ov/sweep-capture commits both
        const syncRes = await rpc('ov/sync-session-metadata', {
          entries: [
            { sessionId: 'hist-arch', title: 'Arch Host Title', state: 'archived', lastActivityAt: histTs1 },
            { sessionId: 'hist-del', title: 'Del Host Title', state: 'deleted', lastActivityAt: histTs2 },
          ],
        });
        assert.equal(syncRes.updated, 2);

        const sweepRes = await rpc('ov/sweep-capture', {});
        assert.equal(sweepRes.committed, 2, 'regular ov/sweep-capture must commit both archived and deleted sessions');

        const stateAfterSweep = (await rpc('ov/ui-state', { fast: true })).structuredContent;
        const archAfter = stateAfterSweep.sessionsOverview.find((s) => s.sessionId === 'hist-arch');
        const delAfter = stateAfterSweep.sessionsOverview.find((s) => s.sessionId === 'hist-del');
        assert.equal(archAfter.state, 'archived');
        assert.equal(archAfter.commitCount, 1);
        assert.equal(archAfter.estPendingTokens, 0);
        assert.equal(delAfter.state, 'deleted');
        assert.equal(delAfter.commitCount, 1);
        assert.equal(delAfter.estPendingTokens, 0);

        // 3) did-task-state-changed with deleted status also commits, preserves deleted state, and clears running hint
        await rpc('ov/host-event', {
          name: 'did-task-state-changed',
          data: { sessionId: 'live-del', state: { status: 'running' } },
        });
        assert.equal((await rpc('ov/active-hint', {})).activeHint.running, true);
        await rpc('ov/host-event', {
          name: 'did-message-created',
          data: { sessionId: 'live-del', messageId: 'ld-1', role: 'user', content: 'Live turn before task deleted' },
        });
        await rpc('ov/host-event', {
          name: 'did-task-state-changed',
          data: { sessionId: 'live-del', state: { status: 'deleted' } },
        });
        const liveDel = (await rpc('ov/ui-state', { sessionId: 'live-del', fast: true })).structuredContent.capture.currentSession;
        assert.equal(liveDel.state, 'deleted');
        assert.equal(liveDel.commitCount, 1);
        assert.equal(liveDel.estPendingTokens, 0);
        assert.equal((await rpc('ov/active-hint', {})).activeHint.running, false);

        // 4) P2-2: concurrent idle-ttl commitLocked must not overwrite archived/deleted state set during HTTP commit
        const cmRace = new CaptureManager({
          onPersist: () => {},
          isCurrent: () => true,
        });
        const raceSt = cmRace.ensureSessionState('race-idle', { lastActivityAt: 1000 }, scope);
        raceSt.estPendingTokens = 100;
        const realFetch = globalThis.cindy.fetch;
        let releaseCommit;
        globalThis.cindy.fetch = async (req) => {
          if (String(req.url).includes('/commit')) {
            await new Promise((r) => { releaseCommit = r; });
          }
          return await realFetch(req);
        };
        try {
          const pCommit = cmRace.commitLocked(normalizeConfig(cfg), 'race-idle', { keepRecentCount: 0, reason: 'idle-ttl', markArchived: false });
          for (let i = 0; i < 20 && !releaseCommit; i++) await new Promise((r) => setTimeout(r, 10));
          assert.ok(releaseCommit, 'expected commitSession HTTP call in flight');
          cmRace.setSessionMetadata(normalizeConfig(cfg), [{ sessionId: 'race-idle', state: 'archived', lastActivityAt: 1000 }]);
          releaseCommit();
          await pCommit;
          assert.equal(cmRace.getSessionState(normalizeConfig(cfg), 'race-idle').state, 'archived', 'idle-ttl commit must not overwrite concurrent closed state');
        } finally {
          globalThis.cindy.fetch = realFetch;
        }
      } finally {
        child.kill();
      }
    });

    await test('main.js syncs host archived/deleted state & lastActivityAt on ui-state, sweep-due, and assign_pending_unknown', async () => {
      const archIso = '2026-12-02T15:12:44.673Z';
      const delIso = '2026-12-02T15:12:54.903Z';
      const harness = createMainHarness({ withBroadcastChannel: true });
      const origNodeReq = harness.context.cindy.node.request;
      harness.context.cindy.host = {
        call: async (server, tool) => {
          if (server === 'cindy_helper' && tool === 'list_sessions') {
            return {
              structuredContent: {
                sessions: [
                  { id: 's-arch', title: 'Archived Title', workingDir: '/tmp/a', agentKind: 'acp', status: 'archived', lastActivityAt: archIso },
                  { id: 's-del', title: '', workingDir: '/tmp/d', agentKind: 'pi', status: 'deleted', lastActivityAt: delIso },
                  { id: 's-act', title: 'Active', workingDir: '/tmp/x', agentKind: 'codex', status: 'active', lastActivityAt: new Date().toISOString() },
                ],
                hasMore: false,
                nextCursor: null,
              },
            };
          }
          return {};
        },
      };
      harness.context.cindy.node.request = async (req) => {
        if (req.method === 'ov/ui-state') {
          harness.rpcCalls.push({ method: req.method, params: req.params });
          const sc = {
            sessionsOverview: [
              { sessionId: 's-arch', title: 'Archived Title', workdir: '/tmp/a', engine: 'acp', state: 'active', lastActivityAt: Date.now() },
            ],
            recentSessions: [],
            pendingQueue: [],
            findings: [],
          };
          return { ok: true, result: { content: [{ type: 'text', text: JSON.stringify(sc) }], structuredContent: sc } };
        }
        if (req.method === 'ov/ui-action' && req.params?.action === 'assign_pending_unknown') {
          harness.rpcCalls.push({ method: req.method, params: req.params });
          return { ok: true, result: { content: [{ type: 'text', text: 'ok' }], structuredContent: { ok: true, assigned: 3, backgroundFlushStarted: true } } };
        }
        if (req.method === 'ov/sync-session-metadata') {
          harness.rpcCalls.push({ method: req.method, params: req.params });
          const matchedSessionIds = (req.params?.entries || [])
            .map((e) => e.sessionId)
            .filter((sid) => sid === 's-arch' || (sid === 's-del' && harness.includeDelShell));
          return { ok: true, result: { ok: true, updated: matchedSessionIds.length, matchedSessionIds } };
        }
        return await origNodeReq(req);
      };
      harness.includeDelShell = true;
      await new Promise((r) => setTimeout(r, 40));

      // 1) ov/sweep-due syncs archived/deleted host sessions BEFORE ov/sweep-capture, and skips redundant resync on 2nd tick
      const beforeSweepIdx = harness.rpcCalls.length;
      await harness.hostHandler({ type: 'node-notification', method: 'ov/sweep-due', params: {} });
      await new Promise((r) => setTimeout(r, 40));
      const sweepCalls = harness.rpcCalls.slice(beforeSweepIdx);
      const metaIdx = sweepCalls.findIndex((c) => c.method === 'ov/sync-session-metadata');
      const capIdx = sweepCalls.findIndex((c) => c.method === 'ov/sweep-capture');
      assert.ok(metaIdx >= 0 && capIdx > metaIdx, 'ov/sync-session-metadata must run before ov/sweep-capture on sweep-due');
      const syncedEntries = sweepCalls[metaIdx].params.entries;
      assert.equal(syncedEntries.some((e) => e.sessionId === 's-arch' && e.state === 'archived' && e.lastActivityAt === Date.parse(archIso)), true);
      assert.equal(syncedEntries.some((e) => e.sessionId === 's-del' && e.state === 'deleted' && e.lastActivityAt === Date.parse(delIso)), true);
      assert.equal(syncedEntries.some((e) => e.sessionId === 's-act'), false);

      const beforeSecondSweep = harness.rpcCalls.length;
      await harness.hostHandler({ type: 'node-notification', method: 'ov/sweep-due', params: {} });
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(harness.rpcCalls.slice(beforeSecondSweep).some((c) => c.method === 'ov/sync-session-metadata'), false, 'unchanged closed sessions should not resend metadata every 60s');

      // 1b) Unmatched session (not yet tracked in worker) must NOT be falsely cached; settings-changed invalidates cache; assign_pending triggers closed-state sync
      harness.includeDelShell = false;
      harness.postBroadcast({ type: 'settings-changed' });
      await new Promise((r) => setTimeout(r, 30));
      await harness.hostHandler({ type: 'node-notification', method: 'ov/sweep-due', params: {} });
      await new Promise((r) => setTimeout(r, 30));
      harness.includeDelShell = true;
      const beforeRetryDel = harness.rpcCalls.length;
      await harness.hostHandler({ type: 'node-notification', method: 'ov/sweep-due', params: {} });
      await new Promise((r) => setTimeout(r, 30));
      const retryMeta = harness.rpcCalls.slice(beforeRetryDel).find((c) => c.method === 'ov/sync-session-metadata');
      assert.ok(retryMeta && retryMeta.params.entries.some((e) => e.sessionId === 's-del'), 'unmatched s-del must not be falsely cached');

      // 2) assign_pending_unknown & assign_pending both trigger closed-state sync + ov/sweep-capture
      const beforeAssignIdx = harness.rpcCalls.length;
      await harness.hostHandler({ type: 'tool-call', callId: 'main-assign-closed', tool: 'ui_memory_action', args: { action: 'assign_pending_unknown' } });
      await new Promise((r) => setTimeout(r, 40));
      const assignSlice = harness.rpcCalls.slice(beforeAssignIdx);
      assert.ok(assignSlice.some((c) => c.method === 'ov/sync-session-metadata'), 'assign_pending_unknown should trigger host closed-state sync');
      assert.ok(assignSlice.some((c) => c.method === 'ov/sweep-capture'), 'assign_pending_unknown should trigger ov/sweep-capture after syncing closed states');

      harness.confirmReply = { ok: true, confirmed: true };
      const beforeSingleAssignIdx = harness.rpcCalls.length;
      await harness.hostHandler({ type: 'tool-call', callId: 'main-single-assign', tool: 'ui_memory_action', args: { action: 'assign_pending', msgKey: 'mk-1', sessionId: 's-del' } });
      await new Promise((r) => setTimeout(r, 40));
      const singleAssignSlice = harness.rpcCalls.slice(beforeSingleAssignIdx);
      assert.ok(singleAssignSlice.some((c) => c.method === 'ov/sync-session-metadata'), 'assign_pending should also trigger host closed-state sync');
      assert.ok(singleAssignSlice.some((c) => c.method === 'ov/sweep-capture'), 'assign_pending should trigger ov/sweep-capture');

      // 3) ui_get_state also includes state + lastActivityAt when worker sessionsOverview is stale active
      const beforeStateIdx = harness.rpcCalls.length;
      await harness.hostHandler({ type: 'tool-call', callId: 'main-state-closed', tool: 'ui_get_state', args: {} });
      await new Promise((r) => setTimeout(r, 30));
      const stateMeta = harness.rpcCalls.slice(beforeStateIdx).find((c) => c.method === 'ov/sync-session-metadata');
      assert.ok(stateMeta);
      assert.equal(stateMeta.params.entries[0].state, 'archived');
      assert.equal(stateMeta.params.entries[0].lastActivityAt, Date.parse(archIso));
    });

    console.log(`\nALL ${passed} TEST SUITES PASSED`);
  } finally {
    await mock.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
