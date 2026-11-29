'use strict';

const { createHash, randomUUID } = require('node:crypto');
const { ovFetchJson } = require('./ov-http.cjs');

const TEXT_LIMIT = 192 * 1024;
const TEXT_FILE = /\.(?:md|txt|csv|json|html?|xml|ya?ml)$/i;
const WRITABLE_FILE = /\.(?:md|txt|json|ya?ml|toml|py|js|ts)$/i;
const activeWrites = new Set();

function requireUri(value) {
  const uri = String(value || '').trim();
  if (!/^viking:\/\/[^?#\s][^?#\r\n]*$/.test(uri)) throw new Error('请输入有效的 viking:// 路径。');
  return uri;
}

function fingerprint(text) {
  return createHash('sha256').update(text).digest('hex');
}

async function repositoryAction(cfg, action, params, actorPeerId) {
  async function request(path, body, headers) {
    const res = await ovFetchJson(cfg, path, body === undefined ? {} : { method: 'POST', body, headers }, {
      actorPeerId, timeoutMs: 15000, requireJsonBody: true,
    });
    if (!res.ok) throw new Error(res.error?.message || `OpenViking HTTP ${res.status}`);
    return res.result;
  }

  async function readLevel(uri, level) {
    const result = await request(`/api/v1/content/${level}?uri=${encodeURIComponent(uri)}`);
    if (typeof result !== 'string') throw new Error('OpenViking 返回的内容格式无法识别。');
    return result;
  }

  const post = (path, body) => request(path, JSON.stringify(body));
  if (action === 'task_status') {
    const id = String(params.taskId || '');
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(id)) throw new Error('无效的 OpenViking 任务编号。');
    return await request(`/api/v1/tasks/${encodeURIComponent(id)}`);
  }

  if (action === 'add_resource') {
    const parent = params.uri ? requireUri(params.uri) : undefined;
    if (params.fileName) {
      const name = String(params.fileName);
      if (!TEXT_FILE.test(name) || /["\\/\x00-\x1f]/.test(name)) throw new Error('请选择支持的 UTF-8 文本文件。');
      const content = String(params.content || '');
      if (!content.trim() || content.includes('\0') || Buffer.byteLength(content, 'utf8') > TEXT_LIMIT) {
        throw new Error('请选择非空、192 KiB 以内的 UTF-8 文本文件。');
      }
      const boundary = `cindy-openviking-${randomUUID()}`;
      const multipart = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: text/plain; charset=UTF-8\r\n\r\n${content}\r\n--${boundary}--\r\n`;
      const upload = await request('/api/v1/resources/temp_upload', multipart, {
        'Content-Type': `multipart/form-data; boundary=${boundary}`,
      });
      if (!upload.temp_file_id) throw new Error('上传完成，但服务端未返回临时文件编号。');
      return await post('/api/v1/resources', { temp_file_id: upload.temp_file_id, parent, wait: false });
    }
    const path = String(params.source || '').trim();
    let url;
    try { url = new URL(path); } catch { throw new Error('请输入完整的 HTTP、HTTPS 或 Git URL。'); }
    if (!['http:', 'https:', 'git:'].includes(url.protocol) || !url.hostname || url.username || url.password) {
      throw new Error('请使用不带用户名和密码的 HTTP、HTTPS 或 Git URL。');
    }
    return await post('/api/v1/resources', { path, parent, wait: false });
  }

  if (action === 'add_skill') {
    const data = String(params.content || '');
    if (!data.trim() || Buffer.byteLength(data, 'utf8') > TEXT_LIMIT) throw new Error('请输入 192 KiB 以内的 SKILL.md 内容。');
    const target_uri = params.mode === 'shared' ? 'viking://agent/skills' : 'viking://~/skills';
    return await post('/api/v1/skills', { data, target_uri, wait: false });
  }

  const uri = requireUri(params.uri);
  if (action === 'abstract' || action === 'overview') return { text: await readLevel(uri, action) };
  if (action === 'get_tags') {
    const result = await request(`/api/v1/fs/attrs?uri=${encodeURIComponent(uri)}`);
    return { tags: Array.isArray(result?.attrs?.tags) ? result.attrs.tags : [] };
  }
  if (action === 'edit_read' || action === 'write') {
    if (!WRITABLE_FILE.test(uri)) throw new Error('当前文件类型不支持编辑正文。');
    if (action === 'edit_read') {
      const text = await readLevel(uri, 'read');
      if (Buffer.byteLength(JSON.stringify(text), 'utf8') > TEXT_LIMIT) throw new Error('正文过长，无法通过侧栏编辑。');
      return { text, revision: fingerprint(text) };
    }
    if (typeof params.content !== 'string' || !params.content.trim()) throw new Error('正文不能为空。');
    if (Buffer.byteLength(JSON.stringify(params.content), 'utf8') > TEXT_LIMIT) throw new Error('正文过长，无法通过侧栏保存。');
    const writeKey = `${cfg.endpoint}\n${uri}`;
    if (activeWrites.has(writeKey)) throw new Error('该文件正在保存，请稍后重试。');
    activeWrites.add(writeKey);
    try {
      const original = await readLevel(uri, 'read');
      if (fingerprint(original) !== params.revision) throw new Error('文件已更新。请复制你的修改，重新打开文件后再保存。');
      if (params.content === original) return { unchanged: true };
      return await post('/api/v1/content/write', { uri, content: params.content, mode: 'replace', wait: false });
    } finally {
      activeWrites.delete(writeKey);
    }
  }
  if (action === 'set_tags') {
    const mode = params.mode || 'append';
    if (!['append', 'replace', 'clear'].includes(mode)) throw new Error('无效的标签操作。');
    const tags = mode === 'clear' ? [] : String(params.content || '').split(/[\r\n]+/).map((tag) => tag.trim()).filter(Boolean);
    if (mode !== 'clear' && !tags.length) throw new Error('请输入标签，每行一项。');
    return await post('/api/v1/content/set_tags', { uri, tags, mode, recursive: false });
  }
  if (action === 'reindex') {
    const mode = params.mode || 'semantic_and_vectors';
    if (!['semantic_and_vectors', 'vectors_only'].includes(mode)) throw new Error('无效的索引类型。');
    return await post('/api/v1/content/reindex', { uri, mode, recursive: params.recursive === true, force: true, wait: false });
  }
  return null;
}

module.exports = { repositoryAction };
