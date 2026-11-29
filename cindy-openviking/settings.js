'use strict';

(function () {
  const DEFAULT_ENDPOINT = 'https://api.vikingdb.cn-beijing.volces.com/openviking';
  const CHANNEL_NAME = 'cindy-openviking';
  const bc = typeof BroadcastChannel === 'function' ? new BroadcastChannel(CHANNEL_NAME) : null;
  const pendingProbes = new Map();

  const $ = (id) => document.getElementById(id);

  function setStatus(text, kind) {
    const el = $('status');
    el.textContent = text || '';
    el.className = 'status-bar' + (kind === 'ok' ? ' ok' : kind === 'err' ? ' err' : '');
  }

  function notifySettingsChanged() {
    if (bc) bc.postMessage({ type: 'settings-changed', ts: Date.now() });
  }

  async function ensureAwake() {
    try {
      await fetch('/wake', { method: 'POST' });
    } catch {
      // ignore if already awake or unsupported
    }
  }

  async function loadSecrets() {
    try {
      const res = await fetch('/secrets');
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const list = await res.json();
      const item = Array.isArray(list) ? list.find((s) => s.key === 'ov_api_key') : null;
      if (item && item.saved) {
        const tailInfo = item.tail ? `（尾号 ****${item.tail}）` : '（已保存）';
        $('secret-state').textContent = `状态：已保存到 Vault ${tailInfo}`;
      } else {
        $('secret-state').textContent = '状态：尚未设置默认云端 API Key';
      }
    } catch (err) {
      $('secret-state').textContent = '读取 Vault 状态失败：' + err.message;
    }
  }

  async function loadConnections() {
    const box = $('conn-list');
    box.innerHTML = '';
    try {
      const res = await fetch('/connections');
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const decls = await res.json();
      const decl = Array.isArray(decls) ? decls.find((c) => c.key === 'ov_custom') : null;
      const items = decl && Array.isArray(decl.connections) ? decl.connections : [];
      if (items.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'muted';
        empty.style.marginTop = '6px';
        empty.textContent = '暂无已添加的自定义 HTTPS 实例。';
        box.appendChild(empty);
        return;
      }
      for (const conn of items) {
        const row = document.createElement('div');
        row.className = 'conn-item';
        const info = document.createElement('div');
        const label = conn.label ? `${conn.label} · ` : '';
        const tail = conn.tail ? ` · ****${conn.tail}` : '';
        const def = conn.isDefault ? ' [默认]' : '';
        info.textContent = `${label}${conn.host}${tail}${def}`;

        const actions = document.createElement('div');
        actions.style.display = 'flex';
        actions.style.gap = '6px';

        if (!conn.isDefault) {
          const defBtn = document.createElement('button');
          defBtn.type = 'button';
          defBtn.textContent = '设为默认';
          defBtn.onclick = async () => {
            await fetch('/connections/ov_custom/default', {
              method: 'POST',
              body: JSON.stringify({ connectionId: conn.id }),
            });
            await loadConnections();
          };
          actions.appendChild(defBtn);
        }

        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.textContent = '移除';
        delBtn.onclick = async () => {
          await fetch('/connections/ov_custom/' + encodeURIComponent(conn.id), { method: 'DELETE' });
          await loadConnections();
        };
        actions.appendChild(delBtn);

        row.appendChild(info);
        row.appendChild(actions);
        box.appendChild(row);
      }
    } catch (err) {
      const p = document.createElement('div');
      p.className = 'muted';
      p.textContent = '读取连接列表失败：' + err.message;
      box.appendChild(p);
    }
  }

  async function loadKv() {
    try {
      const res = await fetch('/kv');
      const cfg = res.ok ? await res.json() : {};
      $('endpoint').value = typeof cfg.endpoint === 'string' && cfg.endpoint ? cfg.endpoint : DEFAULT_ENDPOINT;
      $('account').value = typeof cfg.account === 'string' ? cfg.account : '';
      $('user').value = typeof cfg.user === 'string' ? cfg.user : '';
      $('send-identity').checked = (cfg.send_identity_headers ?? cfg.sendIdentityHeaders) === true;
      $('recall-rewrite').checked = (cfg.recall_rewrite ?? cfg.recallRewrite) === true;
      $('native-footer').checked = cfg.native_footer !== false;
      $('prompt-disclosure').checked = cfg.prompt_disclosure === true;
      return cfg;
    } catch {
      $('endpoint').value = DEFAULT_ENDPOINT;
      return {};
    }
  }

  async function saveKvPatch(patch) {
    const prev = await fetch('/kv').then((r) => (r.ok ? r.json() : {})).catch(() => ({}));
    const next = Object.assign({}, prev && typeof prev === 'object' ? prev : {}, patch);
    const res = await fetch('/kv', {
      method: 'PUT',
      body: JSON.stringify(next),
    });
    if (!res.ok) throw new Error('保存设置失败（HTTP ' + res.status + '）');
    notifySettingsChanged();
  }

  async function requestHealthProbe() {
    if (!bc) {
      setStatus('当前页面环境不支持 BroadcastChannel 通信，请打开插件右侧面板查看体检结果。', 'err');
      return;
    }
    await ensureAwake();
    const requestId = 'probe-' + Date.now() + '-' + Math.random().toString(16).slice(2);
    setStatus('正在探测 /health 连通性…');
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pendingProbes.delete(requestId);
        setStatus('探测超时，请检查插件是否已启用并打开右侧面板查看详情。', 'err');
        resolve();
      }, 6000);
      pendingProbes.set(requestId, (payload) => {
        clearTimeout(timer);
        if (payload.ok) {
          setStatus(`✓ 连通正常：${payload.endpoint} (HTTP ${payload.status} · ${payload.latencyMs}ms)`, 'ok');
        } else {
          setStatus(`✗ 探测失败 (${payload.endpoint || ''})：${payload.error || '请检查地址或 API Key'}`, 'err');
        }
        resolve();
      });
      bc.postMessage({ type: 'probe-health-request', requestId });
    });
  }

  function requestEnvHint() {
    if (!bc) return;
    bc.postMessage({ type: 'env-hint-request', requestId: 'hint-' + Date.now() });
  }

  if (bc) {
    bc.onmessage = (event) => {
      const data = event && event.data;
      if (!data || typeof data !== 'object') return;
      if (data.type === 'probe-health-result' && pendingProbes.has(data.requestId)) {
        const done = pendingProbes.get(data.requestId);
        pendingProbes.delete(data.requestId);
        done(data);
      } else if (data.type === 'env-hint-result') {
        const hint = data.hint || {};
        $('ovcli-path').textContent = hint.path || '~/.openviking/ovcli.conf';
        if (hint.found) {
          const tail = hint.keyTail ? `，Key 尾号 ****${hint.keyTail}` : '';
          $('ovcli-hint').textContent = `已在本机检测到配置文件（地址：${hint.url || '未指定'}${tail}）。点击下方按钮选择该文件即可导入。`;
        } else {
          $('ovcli-hint').textContent = '默认路径暂未检测到 ovcli.conf，若存放在其它位置也可直接点击选择文件导入。';
        }
      }
    };
  }

  function execCommandCopy(text) {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.top = '-9999px';
      ta.style.left = '-9999px';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.focus({ preventScroll: true });
      ta.select();
      ta.setSelectionRange(0, text.length);
      const ok = document.execCommand('copy');
      ta.remove();
      return Boolean(ok);
    } catch {
      return false;
    }
  }

  async function copyText(text) {
    if (!text) return false;
    if (execCommandCopy(text)) return true;
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  let copyFeedbackTimer = null;
  $('copy-ovcli-path').onclick = async () => {
    const pathEl = $('ovcli-path');
    const btn = $('copy-ovcli-path');
    const feedbackEl = $('copy-ovcli-feedback');
    const pathText = (pathEl.textContent || '').trim();
    if (!pathText || pathText.includes('检测中')) {
      if (feedbackEl) {
        feedbackEl.className = 'muted';
        feedbackEl.textContent = '正在等待本机路径探测…';
      }
      requestEnvHint();
      return;
    }
    const ok = await copyText(pathText);
    if (copyFeedbackTimer) clearTimeout(copyFeedbackTimer);
    if (ok) {
      btn.textContent = '已复制 ✓';
      if (feedbackEl) {
        feedbackEl.className = 'ok';
        feedbackEl.textContent = '已复制';
      }
      setStatus('✓ 已复制配置文件路径：' + pathText, 'ok');
    } else {
      try {
        const range = document.createRange();
        range.selectNodeContents(pathEl);
        const sel = window.getSelection();
        if (sel) {
          sel.removeAllRanges();
          sel.addRange(range);
        }
      } catch {}
      btn.textContent = '已选中文本';
      if (feedbackEl) {
        feedbackEl.className = 'err';
        feedbackEl.textContent = '已为您选中路径，请按 Ctrl+C';
      }
      setStatus('请按 Ctrl+C 复制路径：' + pathText);
    }
    copyFeedbackTimer = setTimeout(() => {
      btn.textContent = '复制路径';
      if (feedbackEl) feedbackEl.textContent = '';
    }, 2200);
  };

  $('import-ovcli-btn').onclick = () => {
    $('ovcli-file').value = '';
    $('ovcli-file').click();
  };

  $('ovcli-file').onchange = async (event) => {
    const file = event.target.files && event.target.files[0];
    if (!file) return;
    try {
      const content = await file.text();
      const parsed = JSON.parse(content);
      if (!parsed || typeof parsed !== 'object') throw new Error('JSON 根结构无效');
      const rawUrl = String(parsed.url || parsed.endpoint || parsed.baseUrl || DEFAULT_ENDPOINT).trim().replace(/\/+$/, '');
      const rawKey = String(parsed.api_key || parsed.apiKey || '').trim();
      const urlObj = new URL(rawUrl);

      if (rawKey) {
        if (urlObj.hostname.toLowerCase() === 'api.vikingdb.cn-beijing.volces.com') {
          const secRes = await fetch('/secrets/ov_api_key', {
            method: 'PUT',
            body: JSON.stringify({ value: rawKey }),
          });
          if (!secRes.ok) throw new Error('写入默认 Vault 失败（HTTP ' + secRes.status + '）');
        } else if (urlObj.protocol === 'https:') {
          const connRes = await fetch('/connections/ov_custom', {
            method: 'POST',
            body: JSON.stringify({
              host: urlObj.hostname.toLowerCase(),
              token: rawKey,
              label: '导入自 ' + file.name,
            }),
          });
          const connJson = await connRes.json();
          if (!connJson || !connJson.ok) {
            throw new Error('添加自定义连接失败：' + (connJson && connJson.error ? connJson.error : '未知错误'));
          }
        }
      }

      const nextAccount = typeof parsed.account === 'string' ? parsed.account.trim() : $('account').value.trim();
      const nextUser = typeof parsed.user === 'string' ? parsed.user.trim() : $('user').value.trim();
      await saveKvPatch({
        endpoint: rawUrl,
        account: nextAccount,
        user: nextUser,
        send_identity_headers: Boolean(nextAccount || nextUser),
      });

      await loadKv();
      await loadSecrets();
      await loadConnections();
      setStatus(`✓ 已安全导入 ${file.name}（API Key 已入库 Vault，未写入普通参数）`, 'ok');
    } catch (err) {
      setStatus('导入失败：' + err.message, 'err');
    }
  };

  $('save-secret').onclick = async () => {
    const value = $('secret-input').value.trim();
    if (!value) {
      setStatus('请先输入 API Key。', 'err');
      return;
    }
    const btn = $('save-secret');
    btn.disabled = true;
    try {
      const res = await fetch('/secrets/ov_api_key', {
        method: 'PUT',
        body: JSON.stringify({ value }),
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      $('secret-input').value = '';
      await loadSecrets();
      notifySettingsChanged();
      setStatus('✓ 默认 OpenViking API Key 已存入 Vault。', 'ok');
    } catch (err) {
      setStatus('保存失败：' + err.message, 'err');
    } finally {
      btn.disabled = false;
    }
  };

  $('clear-secret').onclick = async () => {
    const res = await fetch('/secrets/ov_api_key', { method: 'DELETE' });
    if (res.ok || res.status === 204) {
      $('secret-input').value = '';
      await loadSecrets();
      notifySettingsChanged();
      setStatus('已清除默认 Vault API Key。');
    } else {
      setStatus('清除失败（HTTP ' + res.status + '）', 'err');
    }
  };

  $('add-conn').onclick = async () => {
    const host = $('conn-host').value.trim().toLowerCase();
    const label = $('conn-label').value.trim();
    const token = $('conn-token').value.trim();
    if (!host || !token) {
      setStatus('请填写完整的裸域（不含协议/路径）和 API Key。', 'err');
      return;
    }
    const btn = $('add-conn');
    btn.disabled = true;
    setStatus('正在提交连接并等待 Cindy 域名确认…');
    try {
      const res = await fetch('/connections/ov_custom', {
        method: 'POST',
        body: JSON.stringify({ host, token, label }),
      });
      const json = await res.json();
      if (!json || !json.ok) {
        throw new Error(json && json.error ? json.error : '添加连接被拒绝');
      }
      $('conn-host').value = '';
      $('conn-label').value = '';
      $('conn-token').value = '';
      await loadConnections();
      notifySettingsChanged();
      setStatus('✓ 已添加自定义 HTTPS 连接：' + host, 'ok');
    } catch (err) {
      setStatus('添加连接失败：' + err.message, 'err');
    } finally {
      btn.disabled = false;
    }
  };

  $('save-kv').onclick = async () => {
    const btn = $('save-kv');
    btn.disabled = true;
    try {
      await saveKvPatch({
        endpoint: $('endpoint').value.trim() || DEFAULT_ENDPOINT,
        account: $('account').value.trim(),
        user: $('user').value.trim(),
        send_identity_headers: $('send-identity').checked,
        recall_rewrite: $('recall-rewrite').checked,
        native_footer: $('native-footer').checked,
        prompt_disclosure: $('prompt-disclosure').checked,
      });
      setStatus('✓ 服务地址与配置参数已保存。', 'ok');
    } catch (err) {
      setStatus('保存配置失败：' + err.message, 'err');
    } finally {
      btn.disabled = false;
    }
  };

  $('test-health').onclick = () => {
    void requestHealthProbe();
  };

  const scrollArea = $('settings-content');
  let scrollHideTimer;
  const showScrollbar = () => {
    if (scrollArea.scrollHeight <= scrollArea.clientHeight) return;
    scrollArea.classList.add('is-scrolling');
    clearTimeout(scrollHideTimer);
    scrollHideTimer = setTimeout(() => {
      scrollArea.classList.remove('is-scrolling');
    }, 2000);
  };
  scrollArea.addEventListener('scroll', showScrollbar, { passive: true });
  scrollArea.addEventListener('mousemove', (event) => {
    const distanceFromEdge = scrollArea.getBoundingClientRect().right - event.clientX;
    if (distanceFromEdge >= 0 && distanceFromEdge <= 12) showScrollbar();
  }, { passive: true });
  requestAnimationFrame(showScrollbar);

  void ensureAwake().then(requestEnvHint);
  void Promise.all([loadKv(), loadSecrets(), loadConnections()]);
})();
