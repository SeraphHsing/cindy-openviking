'use strict';

(function () {
  const DEFAULT_ENDPOINT = 'https://api.vikingdb.cn-beijing.volces.com/openviking';
  const CLOUD_HOST = new URL(DEFAULT_ENDPOINT).hostname;
  const CHANNEL_NAME = 'openviking-memory';
  const bc = typeof BroadcastChannel === 'function' ? new BroadcastChannel(CHANNEL_NAME) : null;
  const pendingProbes = new Map();
  const pendingPageCreates = new Map();

  const $ = (id) => document.getElementById(id);

  const USER_MESSAGE_RECALL_META = {
    off: {
      desc: '不改写用户消息气泡，只对在「任务插件」中勾选了 OpenViking 的会话无痕注入上下文。',
      example: '',
    },
    inline: {
      desc: '发消息前通过 will-user-message 自动检索，把命中摘要附在消息末尾（会进入气泡与聊天记录；超 14 行宿主自动折叠；勾选任务插件后自动让位给无痕注入；采集时自动剥离不回流）。',
      example: [
        '示例（用户气泡实际显示）：',
        '帮我看看上次我们定下来的 OpenViking 召回回退策略是什么？',
        '',
        '---',
        '[OpenViking 参考资料]',
        '- [viking://~/memories/preferences/recall-policy.md] 默认采用 mcp 档位，超时或失败时提示模型按需调用 ov_search / ov_read。',
        '[以上为 OpenViking 自动召回参考资料]',
      ].join('\n'),
    },
    pointer: {
      desc: '发消息前提前检索并将完整结果暂存插件内存（5 分钟有效），气泡只附一行指针不显示具体条目；模型需多 1 轮调用 ov_read 零延迟取回；勾选任务插件后自动让位给无痕注入；采集时自动剥离。',
      example: [
        '示例（用户气泡实际显示）：',
        '帮我看看上次我们定下来的 OpenViking 召回回退策略是什么？',
        '',
        '[OpenViking · 已预召回 2 条记忆，如需参考请用 ov_read 读取 viking://ov/recalled/a1b2c3d4]',
      ].join('\n'),
    },
  };

  function updateUserMessageRecallPreview(modeValue) {
    const mode = normalizeUserMessageRecallMode(modeValue);
    const meta = USER_MESSAGE_RECALL_META[mode] || USER_MESSAGE_RECALL_META.off;
    const descEl = $('user-message-recall-desc');
    const exEl = $('user-message-recall-example');
    if (descEl) descEl.textContent = meta.desc;
    if (exEl) {
      exEl.textContent = meta.example;
      exEl.hidden = !meta.example;
    }
  }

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
            try {
              const res = await fetch('/connections/ov_custom/default', {
                method: 'POST',
                body: JSON.stringify({ connectionId: conn.id }),
              });
              if (!res.ok) throw new Error('HTTP ' + res.status);
              await loadConnections();
              notifySettingsChanged();
              setStatus('✓ 已将 ' + conn.host + ' 设为默认连接。', 'ok');
            } catch (err) {
              setStatus('设为默认连接失败：' + err.message, 'err');
            }
          };
          actions.appendChild(defBtn);
        }

        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.textContent = '移除';
        delBtn.onclick = async () => {
            try {
              await changeCredential(conn.host, async () => {
                const res = await fetch('/connections/ov_custom/' + encodeURIComponent(conn.id), { method: 'DELETE' });
                if (!res.ok) throw new Error('HTTP ' + res.status);
              });
              await loadConnections();
            } catch (err) {
              setStatus('移除连接失败：' + err.message, 'err');
            }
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
      const fallbackMode = normalizeRecallFallbackMode(cfg.recall_fallback_mode ?? cfg.recallFallbackMode);
      if (typeof document.querySelectorAll === 'function') {
        for (const radio of document.querySelectorAll('input[name="recall-fallback-mode"]')) {
          radio.checked = radio.value === fallbackMode;
        }
      }
      const userMessageRecallMode = normalizeUserMessageRecallMode(
        cfg.user_message_recall_mode ?? cfg.userMessageRecallMode,
      );
      if (typeof document.querySelectorAll === 'function') {
        for (const radio of document.querySelectorAll('input[name="user-message-recall-mode"]')) {
          radio.checked = radio.value === userMessageRecallMode;
        }
      }
      updateUserMessageRecallPreview(userMessageRecallMode);
      const mode = typeof cfg.footer_mode === 'string' && ['inline', 'native', 'off'].includes(cfg.footer_mode)
        ? cfg.footer_mode
        : (cfg.native_footer === false ? 'off' : 'inline');
      if (typeof document.querySelectorAll === 'function') {
        for (const radio of document.querySelectorAll('input[name="footer-mode"]')) {
          radio.checked = radio.value === mode;
        }
      }
      if ($('show-nav-status')) $('show-nav-status').checked = cfg.show_nav_status !== false;
      if ($('show-sidebar-status')) $('show-sidebar-status').checked = cfg.show_sidebar_status !== false;
      if ($('show-titlebar-button')) $('show-titlebar-button').checked = cfg.show_titlebar_button !== false;
      $('prompt-disclosure').checked = cfg.prompt_disclosure === true;
      return cfg;
    } catch {
      $('endpoint').value = DEFAULT_ENDPOINT;
      return {};
    }
  }

  async function saveKvPatch(patch, { notify = true } = {}) {
    const read = await fetch('/kv');
    if (!read.ok) throw new Error('读取设置失败（HTTP ' + read.status + '）');
    const prev = await read.json();
    const next = Object.assign({}, prev && typeof prev === 'object' ? prev : {}, patch);
    const res = await fetch('/kv', {
      method: 'PUT',
      body: JSON.stringify(next),
    });
    if (!res.ok) throw new Error('保存设置失败（HTTP ' + res.status + '）');
    if (notify) notifySettingsChanged();
  }

  let credentialEditInFlight = false;
  async function changeCredential(host, writeCredential) {
    if (credentialEditInFlight) throw new Error('已有凭证变更正在进行，请稍后重试。');
    credentialEditInFlight = true;
    const normalizedHost = String(host || '').trim().toLowerCase();
    try {
      const initialRes = await fetch('/kv');
      if (!initialRes.ok) throw new Error('无法读取凭证版本。');
      const initialConfig = await initialRes.json();
      const prevEntry = initialConfig?.credential_revisions?.[normalizedHost];
      const nextId = Array.from(crypto.getRandomValues(new Uint32Array(4)), (value) => value.toString(16).padStart(8, '0')).join('');
      const writeRevision = async (entry, notify) => {
        const res = await fetch('/kv');
        if (!res.ok) throw new Error('无法读取凭证版本。');
        const config = await res.json();
        const revisions = { ...(config?.credential_revisions || {}) };
        if (entry) revisions[normalizedHost] = entry;
        else delete revisions[normalizedHost];
        await saveKvPatch({ credential_revisions: revisions }, { notify });
      };
      await writeRevision({ id: prevEntry?.id || '', pending: true, pendingAt: Date.now() }, false);
      try {
        await writeCredential();
      } catch (err) {
        const restored = prevEntry && typeof prevEntry === 'object'
          ? { id: prevEntry.id || '', pending: false }
          : null;
        await writeRevision(restored, false).catch(() => {});
        throw err;
      }
      await writeRevision({ id: nextId, pending: false }, true);
    } finally {
      credentialEditInFlight = false;
    }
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

  function requestStatusPageInfo() {
    if (!bc) return;
    bc.postMessage({ type: 'status-page-info-request', requestId: 'page-info-' + Date.now() });
  }

  async function requestCreateStatusPage() {
    if (!bc) {
      setStatus('当前页面环境不支持 BroadcastChannel 通信，请从左侧 OpenViking 面板的 Doctor 页创建。', 'err');
      return;
    }
    await ensureAwake();
    const requestId = 'page-' + Date.now() + '-' + Math.random().toString(16).slice(2);
    const btn = $('create-status-page');
    btn.disabled = true;
    setStatus('正在创建跨端 OpenViking 状态台任务…');
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pendingPageCreates.delete(requestId);
        btn.disabled = false;
        setStatus('创建状态台超时，请确认插件已启用后重试。', 'err');
        resolve();
      }, 8000);
      pendingPageCreates.set(requestId, (payload) => {
        clearTimeout(timer);
        btn.disabled = false;
        if (payload.ok) {
          btn.textContent = '更新手机/跨端状态台';
          setStatus('✓ 已创建/更新跨端状态台任务（手机与同账号设备均可打开）。', 'ok');
        } else {
          setStatus('创建状态台失败：' + (payload.error || '请检查插件权限'), 'err');
        }
        resolve();
      });
      bc.postMessage({ type: 'create-status-page-request', requestId });
    });
  }

  if (bc) {
    bc.onmessage = (event) => {
      const data = event && event.data;
      if (!data || typeof data !== 'object') return;
      if (data.type === 'probe-health-result' && pendingProbes.has(data.requestId)) {
        const done = pendingProbes.get(data.requestId);
        pendingProbes.delete(data.requestId);
        done(data);
      } else if (data.type === 'create-status-page-result' && pendingPageCreates.has(data.requestId)) {
        const done = pendingPageCreates.get(data.requestId);
        pendingPageCreates.delete(data.requestId);
        done(data);
      } else if (data.type === 'status-page-info-result') {
        const btn = $('create-status-page');
        if (btn) {
          btn.hidden = !data.supported;
          if (data.taskId) btn.textContent = '更新手机/跨端状态台';
        }
      }
    };
  }

  $('save-secret').onclick = async () => {
    const value = $('secret-input').value.trim();
    if (!value) {
      setStatus('请先输入 API Key。', 'err');
      return;
    }
    const btn = $('save-secret');
    btn.disabled = true;
    try {
      await changeCredential(CLOUD_HOST, async () => {
        const res = await fetch('/secrets/ov_api_key', {
          method: 'PUT',
          body: JSON.stringify({ value }),
        });
        if (!res.ok) throw new Error('HTTP ' + res.status);
      });
      $('secret-input').value = '';
      await loadSecrets();
      setStatus('✓ 默认 OpenViking API Key 已存入 Vault。', 'ok');
    } catch (err) {
      setStatus('保存失败：' + err.message, 'err');
    } finally {
      btn.disabled = false;
    }
  };

  $('clear-secret').onclick = async () => {
    try {
      await changeCredential(CLOUD_HOST, async () => {
        const res = await fetch('/secrets/ov_api_key', { method: 'DELETE' });
        if (!res.ok) throw new Error('HTTP ' + res.status);
      });
      $('secret-input').value = '';
      await loadSecrets();
      setStatus('已清除默认 Vault API Key。');
    } catch (err) {
      setStatus('清除失败：' + err.message, 'err');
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
      await changeCredential(host, async () => {
        const res = await fetch('/connections/ov_custom', {
          method: 'POST',
          body: JSON.stringify({ host, token, label }),
        });
        const json = await res.json();
        if (!json?.ok) throw new Error(json?.error || '添加连接被拒绝');
      });
      $('conn-host').value = '';
      $('conn-label').value = '';
      $('conn-token').value = '';
      await loadConnections();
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
      const checkedFooterRadio = typeof document.querySelector === 'function'
        ? document.querySelector('input[name="footer-mode"]:checked')
        : null;
      const footerMode = checkedFooterRadio?.value || 'inline';
      const checkedFallbackRadio = typeof document.querySelector === 'function'
        ? document.querySelector('input[name="recall-fallback-mode"]:checked')
        : null;
      const recallFallbackMode = normalizeRecallFallbackMode(checkedFallbackRadio?.value);
      const checkedUserMsgRecallRadio = typeof document.querySelector === 'function'
        ? document.querySelector('input[name="user-message-recall-mode"]:checked')
        : null;
      const userMessageRecallMode = normalizeUserMessageRecallMode(checkedUserMsgRecallRadio?.value);
      await saveKvPatch({
        endpoint: $('endpoint').value.trim() || DEFAULT_ENDPOINT,
        account: $('account').value.trim(),
        user: $('user').value.trim(),
        send_identity_headers: $('send-identity').checked,
        recall_rewrite: $('recall-rewrite').checked,
        recall_fallback_mode: recallFallbackMode,
        user_message_recall_mode: userMessageRecallMode,
        footer_mode: footerMode,
        native_footer: footerMode === 'native',
        show_nav_status: $('show-nav-status') ? $('show-nav-status').checked : true,
        show_sidebar_status: $('show-sidebar-status') ? $('show-sidebar-status').checked : true,
        show_titlebar_button: $('show-titlebar-button') ? $('show-titlebar-button').checked : true,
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
  if ($('create-status-page')) {
    $('create-status-page').onclick = () => {
      void requestCreateStatusPage();
    };
  }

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

  if (typeof document.querySelectorAll === 'function') {
    for (const radio of document.querySelectorAll('input[name="user-message-recall-mode"]')) {
      radio.addEventListener('change', () => {
        if (radio.checked) updateUserMessageRecallPreview(radio.value);
      });
    }
  }
  updateUserMessageRecallPreview('off');

  void ensureAwake().then(requestStatusPageInfo);
  void Promise.all([loadKv(), loadSecrets(), loadConnections()]);
})();
