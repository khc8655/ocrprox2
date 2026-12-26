// nodes.js — 节点页（Hub 落地页）：节点列表（listRow）+ 节点详情 / 添加节点弹框 +
// 一次性安装命令弹框 + 节点轮询。原「行内展开编辑器」迁移为弹框（v2 §4.2）：
// 列表行只由 listRow() 生成、没有展开态；一次性材料（安装命令 / 轮换后的
// Token / 后台密码）只在独立弹框里显示一次。签发表单的 scope 勾选组支撑函数
// （mountIssueScopeLists 一族）按工作包要求原样保留。

  // —— 权限范围选项 ——
  // 签发表单的「权限范围勾选组」支撑函数（renderScopeCheckboxGroup 一族）随行内
  // 展开编辑器一并退役：v2 里节点表单迁入弹框，范围用芯片（buildChip）呈现，
  // 草稿持久化改由 nodeCreateDraft + mountNodeScopeChips 承担。
  function templateScopeOptions() {
    return {
      providers: Object.keys(state.config?.providers || {}).sort(),
      models: Object.keys(state.config?.agent_models || {}).sort(),
    };
  }

  // --- 会话内存 ---
  // In-memory only (never sessionStorage/localStorage): the plaintext NODE_TOKEN
  // of the most recent issuance/rotation, so the install view can be re-opened
  // within the same session without forcing another rotation. A page refresh
  // forgets it, and re-opening the install view then falls back to rotate-and-show.
  const nodeTokenMem = new Map();
  const nodeRotationPending = new Set();
  // Full-node ADMIN_PASSWORDs now live in the Hub KV and ride back on the node
  // list payload (node.admin_password), so the install view reads the stored
  // value. This session map is only the legacy fallback for a hub old enough to
  // not store passwords: it keeps a generated value stable within the session so
  // re-opening the install view does not silently mint a different password.
  const nodeAdminPassMem = new Map();
  // 「添加节点」弹框草稿：关闭（取消 / Esc / 遮罩）不清草稿，重开时带回 ——
  // 操作者刚敲的字不因为误关而丢（保存成功后才清空）。
  const nodeCreateDraft = { name: '', role: 'full', leaseHours: '', graceHours: '', providers: ['*'], models: ['*'] };
  // 节点弹框状态：create（添加节点）与 edit（节点详情）共用同一个 .dialog。
  // suspended = 安装命令弹框临时盖在详情弹框上（hide 不重建，关闭后原样恢复）。
  const nodeDialogState = { open: false, mode: '', nodeId: '', snapshot: '', suspended: false };
  // 弹框内的范围芯片草稿：全部（*）或具体清单；保存时写回 scope。
  const nodeScopeDraft = { role: 'full', provAll: true, provs: [], modelAll: true, models: [] };
  let nodeInstallReturnEl = null;
  let nodeIssueRequest = null;

  window.addEventListener('llmproxy:session-change', () => {
    nodeTokenMem.clear();
    nodeAdminPassMem.clear();
    nodeRotationPending.clear();
    nodeIssueRequest = null;
    state.nodeSecrets = {};
    state.creatingNode = false;
    Object.assign(nodeDialogState, { open: false, mode: '', nodeId: '', snapshot: '', suspended: false });
    nodeInstallReturnEl = null;
    for (const id of ['nodeEditDialog', 'nodeInstallOverlay']) closeDialog(id);
    for (const id of ['nodeEditBody', 'nodeInstallOnceMaterial', 'nodeInstallPanel']) $(id)?.replaceChildren();
  });

  function getStableNodeAdminPass(nodeId, role) {
    if (role !== 'full') return '';
    let pass = nodeAdminPassMem.get(nodeId);
    if (!pass) {
      pass = generateRandomAlphaNum(20);
      nodeAdminPassMem.set(nodeId, pass);
    }
    return pass;
  }

  // --- 一次性安装命令弹框 ---
  // The install command carries the node token, so it is shown in a .dialog —
  // component 6 explicitly allows it for "只显示一次" material.
  function openNodeInstallOverlay(nodeId, material, opts = {}) {
    const overlay = $('nodeInstallOverlay');
    if (!overlay) return;
    const node = (state.nodes || []).find((n) => n.id === nodeId);
    const role = (material.node && material.node.role) || (node && node.role) || 'lite';
    const titleEl = $('nodeInstallTitle');
    const subEl = $('nodeInstallSub');
    const rotNotice = $('nodeInstallRotateNotice');
    const staleHint = $('nodeInstallStaleHint');
    if (titleEl) titleEl.textContent = `一次性安装命令 — ${node?.name || nodeId}`;
    if (subEl) subEl.textContent = '在目标服务器上以 root 执行以下命令。Hub 会在收到配置访问或日报后更新记录。';
    if (rotNotice) rotNotice.hidden = !opts.rotated;
    // A cache-hit open (same tab, no rotation) may still hold a token another
    // tab has rotated away since; tell the operator what to do when the
    // command never brings the node online.
    if (staleHint) staleHint.hidden = !!opts.rotated || !opts.fromCache;
    // 签发 / 轮换响应里的一次性材料（新 Token、环境变量）放在命令面板上方。
    mountNodeOnceMaterial($('nodeInstallOnceMaterial'), material);
    mountNodeCommandPanel($('nodeInstallPanel'), {
      role,
      hubUrl: window.location.origin,
      nodeToken: material.node_token,
      clientKey: material.client_key,
      bootstrapEnv: material.bootstrap_env,
      // Password priority: the KV-stored value on the node list record, then the
      // issuance/rotation payload, then the session-stable legacy fallback (see
      // nodeAdminPassMem above) for hubs that do not store passwords yet.
      adminPass:
        node?.admin_password || material.admin_password || material.node?.admin_password || getStableNodeAdminPass(nodeId, role),
    });
    // 节点详情弹框还开着时先挂起（hidden，不重建内容）：弹框不嵌套，安装命令
    // 弹框关掉后原样恢复，未保存的修改也不丢。
    if (nodeDialogState.open && !nodeDialogState.suspended) {
      nodeDialogState.suspended = true;
      const editDlg = $('nodeEditDialog');
      if (editDlg) closeDialog(editDlg);
    }
    // Move focus into the overlay so Esc / the close button are reachable
    // without tabbing through the page behind it, and remember where to
    // return focus on close.
    nodeInstallReturnEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    openDialog(overlay, { focus: 'btnCloseNodeInstall' });
  }

  function closeNodeInstallOverlay() {
    const overlay = $('nodeInstallOverlay');
    if (!overlay) return;
    closeDialog(overlay);
    const back = nodeInstallReturnEl;
    nodeInstallReturnEl = null;
    if (back && document.contains(back)) back.focus();
    // 恢复被挂起的节点详情弹框（内容与未保存修改都还在 DOM 上）。
    if (nodeDialogState.suspended) {
      nodeDialogState.suspended = false;
      const editDlg = $('nodeEditDialog');
      if (editDlg) openDialog(editDlg);
    }
  }

  // 签发 / 轮换响应里的一次性材料：新 NODE_TOKEN 与启动环境变量（各自可复制）。
  function mountNodeOnceMaterial(host, material) {
    if (!host) return;
    const token = String(material?.node_token || '');
    const env = String(material?.bootstrap_env || '');
    if (!token && !env) {
      host.hidden = true;
      host.innerHTML = '';
      return;
    }
    host.hidden = false;
    host.innerHTML = `<details class="headers-details"><summary class="form-label">单独的节点 Token 与环境变量（手动部署用）</summary><div class="form-2col mt-2">${[
      token ? `<label>新 NODE_TOKEN</label><div class="input-row"><input class="input input--code" readonly value="${eh(token)}"><button class="btn btn--sm" type="button" data-once-copy="token">复制</button></div>` : '',
      env ? `<label>启动环境变量</label><div class="input-row"><input class="input input--code" readonly value="${eh(env)}"><button class="btn btn--sm" type="button" data-once-copy="env">复制</button></div>` : '',
    ].filter(Boolean).join('')}</div></details>`;
    host.querySelectorAll('[data-once-copy]').forEach((btn) => {
      clk(btn, () => copyToClipboard(btn.getAttribute('data-once-copy') === 'token' ? token : env, '已复制'));
    });
  }

  // --- Node credentials (read-only GET: viewing must never rotate the token) ---
  const NODE_DETAIL_SECRET_LABELS = { node_token: '节点 Token', client_key: '客户端密钥', admin_password: '后台登录密码' };

  async function fetchNodeCredentials(nodeId, revision) {
    const res = await window.HOST.request(`/api/admin/nodes/${encodeURIComponent(nodeId)}/credentials`);
    const data = await res.json();
    if (revision !== window.HOST.sessionRevision) return null;
    if (!(res.ok && data && data.ok)) {
      toast((data && data.error) || '获取节点凭据失败', 'err');
      return null;
    }
    return data;
  }

  // 节点详情里的凭据：读一次 credentials 接口，缓存到 state（明文只留内存）。
  async function loadNodeSecrets(nodeId) {
    const revision = window.HOST.sessionRevision;
    const materialAtStart = nodeTokenMem.get(nodeId);
    const data = await fetchNodeCredentials(nodeId, revision);
    if (!data || revision !== window.HOST.sessionRevision) return;
    // A read that started before this tab rotated must not undo the rotation.
    const material = nodeTokenMem.get(nodeId);
    const rotated = material && material !== materialAtStart;
    state.nodeSecrets[nodeId] = {
      node_token: rotated ? material.node_token : String(data.node_token || ''),
      client_key: String(data.client_key || ''),
      admin_password: data.role === 'full' ? String(data.admin_password || '') : '',
      notes: {
        node_token: data.node_token_note || '',
        client_key: data.client_key_note || '',
        admin_password: data.admin_password_note || '',
      },
    };
    return state.nodeSecrets[nodeId];
  }

  // --- 节点列表 ---
  function nodeStatusWord(node) {
    if (!node || node.enabled === false) return { word: '已吊销', dot: 'err' };
    if (node.usage?.date) return { word: '已上报', dot: 'ok' };
    if (node.last_config_at) return { word: '已访问配置', dot: 'ok' };
    if (node.last_seen) return { word: '曾联系', dot: 'off' };
    return { word: '暂无记录', dot: 'off' };
  }

  // 行次要信息：角色、最近 IP 和最近的日报或访问记录。
  function nodeSubText(node) {
    const parts = [node.role === 'lite' ? 'Lite' : 'Full'];
    if (node.enabled === false) return parts.join(' · ');
    if (node.last_ip) parts.push(node.last_ip);
    if (node.usage?.date) parts.push(`日报 ${node.usage.date}`);
    else if (node.last_config_at) parts.push(`${fmtTime(node.last_config_at)}访问配置`);
    else if (node.last_seen) parts.push(`${fmtTime(node.last_seen)}联系`);
    return parts.join(' · ');
  }

  function renderNodesList() {
    const container = $('nodesList');
    if (!container) return;
    const focusedId = container.contains(document.activeElement) ? document.activeElement?.dataset?.nodeId : '';
    container.innerHTML = '';
    const load = state.hubNodesLoad?.revision === window.HOST.sessionRevision ? state.hubNodesLoad : null;
    const nodes = load?.hasData ? state.nodes || [] : [];
    const status = load?.status || 'loading';

    // 历史联系包括配置访问、日报和兼容旧节点的联系时间。
    let contactedCount = 0;
    for (const n of nodes) {
      if (n.enabled !== false && (n.last_seen || n.usage?.date)) contactedCount++;
    }
    const countEl = $('nodesCount');
    if (countEl) countEl.textContent = nodes.length ? `${nodes.length} 个 · ${contactedCount} 已联系` : '';

    if (status === 'error' || (!nodes.length && status !== 'ready')) {
      const box = ce('div');
      box.className = 'card-pad';
      const note = ce('span');
      note.className = 'text-muted';
      note.setAttribute('role', 'status');
      note.textContent = status !== 'error' ? '正在加载节点…' : load?.hasData
        ? (nodes.length ? '未能刷新节点，以下是上次加载的列表。' : '未能刷新节点，上次加载时没有节点。')
        : '节点加载失败。';
      box.appendChild(note);
      if (status === 'error') {
        const retry = ce('button');
        retry.type = 'button';
        retry.className = 'btn btn--sm btn--ghost';
        retry.textContent = '重试';
        clk(retry, () => loadNodesData({ force: true }));
        box.appendChild(retry);
      }
      container.appendChild(box);
    }
    if (nodes.length === 0 && load?.hasData && status === 'ready') {
      // 空状态 = 一句话 + 一个主按钮（v2 §4.4）。
      const empty = ce('div');
      empty.className = 'card-pad';
      const msg = ce('p');
      msg.className = 'text-muted';
      msg.textContent = '还没有节点。添加节点后可下发配置并接收用量日报。';
      empty.appendChild(msg);
      if (!state.creatingNode) {
        const btn = ce('button');
        btn.type = 'button';
        // 页头已有唯一的「添加节点」主按钮；空状态这里用普通按钮（v2 §4.3）。
        btn.className = 'btn mt-3';
        btn.textContent = '添加节点';
        clk(btn, () => {
          state.creatingNode = true;
          renderNodesList();
        });
        empty.appendChild(btn);
      }
      container.appendChild(empty);
    } else {
      for (const node of nodes) {
        const st = nodeStatusWord(node);
        const syncCount = Number(node.sync_count || 0);
        const row = listRow({
          tag: 'button',
          title: eh(node.name || node.id),
          sub: eh(nodeSubText(node)),
          status: { dot: st.dot, label: st.word },
          count: syncCount > 0 ? `${syncCount} 次访问` : '—',
          onOpen: () => openNodeDetail(node.id),
        });
        row.dataset.nodeId = node.id;
        container.appendChild(row);
        if (focusedId === node.id) row.focus({ preventScroll: true });
      }
    }

    // 页头「添加节点」（overview.js 全局接线：翻转 state.creatingNode 后重绘列表）
    // 与创建弹框互相同步：flag 开 → 弹框开；flag 关 → 弹框关（有改动先确认）。
    syncNodeCreateDialog();
  }

  // Passive refresh reads node records without loading the separate reports.
  function startNodesPolling() {
    if (state.nodesTimer) clearInterval(state.nodesTimer);
    if (!window.HOST.capabilities.nodeManager) return;
    state.nodesTimer = setInterval(async () => {
      if (document.visibilityState === 'hidden' || !window.HOST.getToken()) return;
      if (state.activeTab !== 'nodes' && state.activeTab !== 'activity') return;
      // Skip while the install dialog is open: re-rendering under it is fine,
      // but a failed refresh behind the modal silently resets the editor state.
      if (!$('nodeInstallOverlay')?.hidden) return;
      // 节点弹框（详情 / 添加）开着时不动列表：改到一半的数据不能被轮询冲掉。
      if (nodeDialogState.open) return;
      loadNodesData({ usage: false });
    }, 15000);
  }

  // Commands also pass through the installer and systemd environment files.
  // Accept a single portable alphabet end-to-end; never silently rewrite secrets.
  function nodeInstallCredentialError({role, nodeToken, clientKey, adminPass}) {
    if (!nodeToken) return '缺少节点 Token，无法生成安装命令。请从节点详情重新读取安装材料。';
    const credentials = [['节点 Token', nodeToken], ['客户端 API Key', clientKey]];
    if (role === 'full') credentials.push(['后台登录密码', adminPass]);
    for (const [name, value] of credentials) {
      if (value && /[^A-Za-z0-9._@:+/=\-]/u.test(value)) {
        return name + ' 含有自动安装不支持的字符。请手动配置原值，或改用字母、数字及 . _ @ : + / = - 后重新生成命令。';
      }
    }
    return '';
  }

  function buildNodeShellCommands(opts) {
    const cleanHub = String(opts.hubUrl || window.location.origin).replace(/\/+$/, '');
    const role = opts.role === 'full' ? 'full' : 'lite';
    const port = Math.max(1, Math.min(65535, Number(opts.port) || 8787));
    const problem = nodeInstallCredentialError(opts);
    if (problem) throw new Error(problem);
    const token = String(opts.nodeToken || '');
    const clientKey = String(opts.clientKey || '');
    const adminPass = String(opts.adminPass || '');

    if (opts.mode === 'docker') {
      // Verified against a real container run: the data dir must be an absolute path
      // created before the run (Docker would otherwise create it as root), and the
      // image needs no --user for that to work.
      const vol = `-v "$(pwd)/llmproxy-data:/data"`;
      const common = `-p ${port}:8787`;
      const hubEnv = `-e LLMPROXY_HUB_URL="${cleanHub}" -e LLMPROXY_NODE_TOKEN="${token}"${clientKey ? ` -e LLMPROXY_CLIENT_KEY="${clientKey}"` : ''}`;
      if (role === 'full') {
        return `mkdir -p "$(pwd)/llmproxy-data" && docker run -d --name llmproxy-full --restart unless-stopped ${common} ${vol} -e LLMPROXY_ROLE=full -e CONFIG_DIR=/data -e LLMPROXY_ADDR=[::]:8787 -e ADMIN_PASSWORD="${adminPass}"${opts.allowPrivate ? ' -e ALLOW_PRIVATE_IPS=true' : ''} ${hubEnv} ghcr.io/khc8655/ocrprox2:latest`;
      }
      // The image listens on LLMPROXY_ADDR: without it the process binds
      // 127.0.0.1 inside the container and `-p port:8787` publishes nothing that
      // answers. Both roles therefore set the wildcard address explicitly.
      const addrEnv = '-e LLMPROXY_ADDR=[::]:8787';
      const privEnv = opts.allowPrivate ? ' -e ALLOW_PRIVATE_IPS=true' : '';
      // Lite is zero-disk by design: no volume needed at all.
      return `docker run -d --name llmproxy-lite --restart unless-stopped ${common} -e LLMPROXY_ROLE=lite ${addrEnv}${privEnv} ${hubEnv} ghcr.io/khc8655/ocrprox2:latest`;
    }

    if (opts.mode === 'binary') {
      // One-liner that actually works from a bare shell: detect arch, download the
      // matching release asset, verify nothing is required beyond the binary, run it.
      // Previously this assumed the binary was already in the current directory.
      const archDetect = `ARCH=$(uname -m | sed 's/x86_64/amd64/;s/aarch64/arm64/')`;
      const fetch = `mkdir -p ./llmproxy-data && cd ./llmproxy-data && curl -fL --retry 2 -o llmproxy "${opts.mirror === 'ghfast' ? 'https://hk.gh-proxy.org/' : ''}https://github.com/khc8655/ocrprox2/releases/latest/download/llmproxy-linux-\${ARCH}" && chmod +x ./llmproxy`;
      if (role === 'full') {
        const fullAddr = opts.bind === 'public' ? `[::]:${port}` : `127.0.0.1:${port}`;
        return `${archDetect} && ${fetch} && ADMIN_PASSWORD="${adminPass}" CONFIG_DIR="$(pwd)/cfg" LLMPROXY_ROLE=full LLMPROXY_HUB_URL="${cleanHub}" LLMPROXY_NODE_TOKEN="${token}"${clientKey ? ` LLMPROXY_CLIENT_KEY="${clientKey}"` : ''}${opts.allowPrivate ? ' ALLOW_PRIVATE_IPS=true' : ''} ./llmproxy --addr="${fullAddr}"`;
      }
      const binAddr = opts.bind === 'public' ? `[::]:${port}` : `127.0.0.1:${port}`;
      const privEnv = opts.allowPrivate ? ' ALLOW_PRIVATE_IPS=true' : '';
      return `${archDetect} && ${fetch} && LLMPROXY_ROLE=lite LLMPROXY_HUB_URL="${cleanHub}" LLMPROXY_NODE_TOKEN="${token}"${clientKey ? ` LLMPROXY_CLIENT_KEY="${clientKey}"` : ''}${privEnv} ./llmproxy --addr="${binAddr}"`;
    }

    // `--bind` and `--allow-private` are what decide whether the pasted command
    // actually connects: the installer defaults to a loopback bind, and lite
    // refuses LAN upstreams unless told otherwise.
    const bindFlag = opts.bind === 'public' ? '--bind=public' : '--bind=local';
    const privateFlag = opts.allowPrivate ? '--allow-private' : '';

    let scriptUrl = `${cleanHub}/install.sh`;
    if (opts.scriptSource === 'ghraw') {
      scriptUrl = 'https://raw.githubusercontent.com/khc8655/ocrprox2/main/install.sh';
    } else if (opts.scriptSource === 'ghfast') {
      scriptUrl = 'https://hk.gh-proxy.org/https://raw.githubusercontent.com/khc8655/ocrprox2/main/install.sh';
    }

    const flags = [
      `--role=${role}`,
      `--hub-url="${cleanHub}"`,
      `--node-token="${token}"`,
    ];
    if (role === 'full' && adminPass) flags.push(`--admin-password="${adminPass}"`);
    if (clientKey) flags.push(`--client-key="${clientKey}"`);
    flags.push(`-p ${port}`);
    flags.push(bindFlag);
    if (privateFlag) flags.push(privateFlag);
    if (opts.mirror === 'ghfast') flags.push('--mirror="https://hk.gh-proxy.org"');
    if (opts.autoYes) flags.push('-y');
    return `curl -fsSL ${scriptUrl} | sudo bash -s -- ${flags.join(' ')}`;
  }

  // 安装命令面板：一条推荐命令 + 复制按钮；Docker / 单行直跑收进「其它安装方式」；
  // 端口、脚本源、下载源、监听范围、内网上游收进「安装选项」。
  function mountNodeCommandPanel(container, payload) {
    if (!container) return;
    const role = payload.role === 'full' ? 'full' : 'lite';
    const clientKey = payload.clientKey || (state.config?.settings?.client_key || state.config?.settings?.proxy_api_key || '');
    const hubUrl = payload.hubUrl || window.location.origin;
    // Full-node admin password: callers pass the KV-stored value (node payload or
    // rotation response). The random fallback only fires when the hub did not
    // supply one (legacy hub that does not store passwords).
    const adminPass = role === 'full' ? (String(payload.adminPass || '') || generateRandomAlphaNum(20)) : '';
    const problem = nodeInstallCredentialError({role, nodeToken: payload.nodeToken, clientKey, adminPass});
    if (problem) {
      // Manual configuration still needs the exact materials, not a rewritten
      // or visible secret. The separate one-time material sheet already owns the Token.
      container.innerHTML = `<p class="notice-strip notice-strip--warn" role="alert">${eh(problem)}</p>
        <div class="fields">
          ${adminPass ? '<button class="btn btn--sm" data-copy-admin-pass type="button">复制密码</button>' : ''}
          ${clientKey ? '<button class="btn btn--sm" data-copy-client-key type="button">复制 API Key</button>' : ''}
        </div>`;
      if (adminPass) clk(container.querySelector('[data-copy-admin-pass]'), () => copyToClipboard(adminPass, '后台登录密码已复制'));
      if (clientKey) clk(container.querySelector('[data-copy-client-key]'), () => copyToClipboard(clientKey, '客户端 API Key 已复制'));
      return;
    }
    const panelState = {
      mode: 'install',
      port: 8787,
      scriptSource: 'hub',
      mirror: '',
      autoYes: true,
      adminPass,
      // Listen scope and private-upstream access are the two settings that
      // decide whether the pasted command actually works: the installer defaults
      // to 127.0.0.1 (so `<VM_IP>:port` never answered) and lite blocks LAN
      // upstreams without an explicit opt-in.
      bind: 'local',
      allowPrivate: false,
    };

    container.innerHTML = `<div class="snippet-box">
      <div class="snippet-header">
        <span class="form-label">一键安装命令 · 复制到目标服务器执行</span>
        <div class="fields">
          <button class="btn btn--sm btn--primary" data-cmd-copy type="button">复制命令</button>
        </div>
      </div>
      <textarea class="textarea input--code" data-cmd-output readonly rows="7"></textarea>
      <label class="form-label form-label--check mt-2" data-cmd-mirror-wrap>
        <input type="checkbox" data-cmd-mirror>
        <span>GitHub 加速（国内服务器建议打开，以后升级同样生效）</span>
      </label>
      <div class="form-2col mt-2">
        ${role === 'full' ? `<label>后台登录密码</label><div class="input-row"><input class="input input--code" readonly value="${eh(adminPass)}"><button class="btn btn--sm" data-copy-admin-pass type="button">复制</button></div>` : ''}
        <label>API Key</label><div class="input-row"><input class="input input--code" readonly value="${eh(clientKey || '请以节点安装时使用的密钥为准')}">${clientKey ? '<button class="btn btn--sm" data-copy-client-key type="button">复制</button>' : ''}</div>
        <label>API Base URL</label><div class="input-row"><span class="tabular" data-client-base-hint></span></div>
      </div>
      ${role === 'full' ? '' : '<p class="dialog-sub mt-2">Lite 从 Hub 拉取已授权的模型和运行设置。安装后可用 <code>/v1/models</code> 查看同步的模型，用 <code>/healthz</code> 检查状态。</p>'}
      <details class="headers-details mt-2">
        <summary class="form-label">其它安装方式</summary>
        <div class="mt-2">
        <div class="segp" data-cmd-seg>
          <button class="segp-btn on" data-cmd-mode="install" type="button">一键安装 (systemd)</button>
          <button class="segp-btn" data-cmd-mode="docker" type="button">Docker 部署</button>
          <button class="segp-btn" data-cmd-mode="binary" type="button">单行直跑 (免安装)</button>
        </div>
        <textarea class="textarea input--code mt-2" data-cmd-alt readonly rows="2" hidden></textarea>
      </div>
    </details>
    <details class="headers-details mt-2">
      <summary class="form-label">安装选项</summary>
      <div class="form-grid mt-2" data-cmd-opts>
        <div class="form-group">
          <label class="form-label">监听端口</label>
          <input class="input tabular" data-cmd-port type="number" min="1" max="65535" value="8787">
        </div>
        <div class="form-group" data-cmd-source-wrap>
          <label class="form-label">安装脚本源</label>
          <div data-cmd-source-slot></div>
        </div>
        <div class="form-group" data-cmd-yes-wrap>
          <label class="form-label">交互方式</label>
          <label class="form-label form-label--check">
            <input type="checkbox" data-cmd-yes checked>
            <span>无人值守 (-y)，取消可交互确认</span>
          </label>
        </div>
        <div class="form-group" data-cmd-bind-wrap>
          <label class="form-label">监听范围</label>
          <div data-cmd-bind-slot></div>
        </div>
        <div class="form-group" data-cmd-private-wrap>
          <label class="form-label">内网上游</label>
          <label class="form-label form-label--check">
            <input type="checkbox" data-cmd-private>
            <span>允许内网 / 本机上上游地址</span>
          </label>
        </div>
      </div>
    </details>
    </div>`;

    const q = (sel) => container.querySelector(sel);
    const outEl = q('[data-cmd-output]');
    const altEl = q('[data-cmd-alt]');
    const portEl = q('[data-cmd-port]');
    const srcWrap = q('[data-cmd-source-wrap]');
    const mirrorWrap = q('[data-cmd-mirror-wrap]');
    const yesWrap = q('[data-cmd-yes-wrap]');
    const baseHintEl = q('[data-client-base-hint]');
    const yesEl = q('[data-cmd-yes]');
    const privEl = q('[data-cmd-private]');

    const build = (mode) => buildNodeShellCommands({
      ...panelState,
      mode,
      role,
      hubUrl,
      nodeToken: payload.nodeToken,
      clientKey,
      bootstrapEnv: payload.bootstrapEnv,
    });

    const refresh = () => {
      const isInstall = panelState.mode === 'install';
      if (srcWrap) srcWrap.hidden = !isInstall;
      if (mirrorWrap) mirrorWrap.hidden = panelState.mode === 'docker';
      if (yesWrap) yesWrap.hidden = !isInstall;
      const port = Math.max(1, Math.min(65535, Number(panelState.port) || 8787));
      if (baseHintEl) {
        // Match what the command actually installs. A local bind is reachable
        // only from the VM itself, so advertising `<VM_IP>:port` sent operators
        // chasing a connection that could never work.
        baseHintEl.textContent = panelState.bind === 'public'
          ? `http://<VM_IP>:${port}/v1`
          : `http://127.0.0.1:${port}/v1（仅本机可达，需 ssh -L 或反代）`;
      }
      if (outEl) outEl.value = build('install');
      if (altEl) {
        // 「其它安装方式」里选中的方式；选了 systemd 就回到推荐命令本身。
        altEl.value = build(panelState.mode);
        altEl.hidden = panelState.mode === 'install';
      }
    };

    const mountCmdPill = (slotSel, options, cur, onChange) => {
      const slot = q(slotSel);
      if (!slot) return;
      const ps = makePillSelect({ full: true, options, value: cur, onChange });
      slot.appendChild(ps.el);
    };
    mountCmdPill('[data-cmd-source-slot]', [
      { value: 'hub', label: 'Hub 同域 /install.sh (推荐)' },
      { value: 'ghfast', label: 'hk.gh-proxy.org 加速' },
      { value: 'ghraw', label: 'GitHub Raw 直连' },
    ], panelState.scriptSource, (v) => { panelState.scriptSource = v; refresh(); });
    mountCmdPill('[data-cmd-bind-slot]', [
      { value: 'local', label: '仅本机 127.0.0.1（需 ssh -L / 反代）' },
      { value: 'public', label: '对外 0.0.0.0（需自行做鉴权与防火墙）' },
    ], panelState.bind, (v) => { panelState.bind = v === 'public' ? 'public' : 'local'; refresh(); });

    container.querySelectorAll('[data-cmd-mode]').forEach((btn) => {
      clk(btn, () => {
        panelState.mode = btn.getAttribute('data-cmd-mode') || 'install';
        container.querySelectorAll('[data-cmd-mode]').forEach((b) => {
          b.classList.toggle('on', b === btn);
        });
        refresh();
      });
    });
    if (portEl) portEl.addEventListener('input', () => { panelState.port = portEl.value; refresh(); });
    const mirrorEl = q('[data-cmd-mirror]');
    if (mirrorEl) mirrorEl.addEventListener('change', () => { panelState.mirror = mirrorEl.checked ? 'ghfast' : ''; refresh(); });
    if (yesEl) yesEl.addEventListener('change', () => { panelState.autoYes = yesEl.checked; refresh(); });
    if (privEl) privEl.addEventListener('change', () => { panelState.allowPrivate = privEl.checked; refresh(); });
    const copyBtn = q('[data-cmd-copy]');
    if (copyBtn) clk(copyBtn, () => copyToClipboard(outEl?.value, '部署命令已复制'));
    const copyPassBtn = q('[data-copy-admin-pass]');
    if (copyPassBtn) clk(copyPassBtn, () => copyToClipboard(adminPass, '后台登录密码已复制'));
    const copyCkBtn = q('[data-copy-client-key]');
    if (copyCkBtn) clk(copyCkBtn, () => copyToClipboard(clientKey, '客户端 API Key 已复制'));
    refresh();
  }

  // --- 节点详情 / 添加节点弹框（组件 6 · .dialog） ---
  // 租约以小时呈现（效果图口径），下发到节点的配置仍以秒存储。
  function nodeHoursFromSeconds(sec, allowZero = false) {
    if (allowZero && sec === 0) return '0';
    const s = Number(sec) || 0;
    if (!s) return '';
    return String(Math.round((s / 3600) * 10) / 10);
  }

  function nodeHoursToSeconds(val, defHours, allowZero = false) {
    const raw = String(val ?? '').trim();
    if (allowZero && raw === '0') return 0;
    const n = Number(raw);
    const h = n > 0 ? n : defHours;
    return Math.max(1, Math.round(h * 3600));
  }

  function scopeToDraft(list) {
    const arr = Array.isArray(list) ? list.filter(Boolean) : ['*'];
    if (arr.includes('*')) return { all: true, items: [] };
    return { all: false, items: arr.slice() };
  }

  function initNodeScopeDraft(node, mode) {
    const d = mode === 'create'
      ? { prov: scopeToDraft(nodeCreateDraft.providers), model: scopeToDraft(nodeCreateDraft.models), role: nodeCreateDraft.role || 'full' }
      : { prov: scopeToDraft(node?.scope?.providers), model: scopeToDraft(node?.scope?.models), role: node?.role === 'lite' ? 'lite' : 'full' };
    nodeScopeDraft.role = d.role;
    nodeScopeDraft.provAll = d.prov.all;
    nodeScopeDraft.provs = d.prov.items;
    nodeScopeDraft.modelAll = d.model.all;
    nodeScopeDraft.models = d.model.items;
  }

  function collectNodeScope(kind) {
    const isProv = kind === 'providers';
    const allOn = isProv ? nodeScopeDraft.provAll : nodeScopeDraft.modelAll;
    if (allOn) return ['*'];
    return (isProv ? nodeScopeDraft.provs : nodeScopeDraft.models).slice();
  }

  // 范围芯片（组件 · 芯片）：「全部」= * 全量；点具体项即从「全部」切到指定清单。
  function mountNodeScopeChips(hostId, kind, focus) {
    const host = $(hostId);
    if (!host) return;
    const isProv = kind === 'providers';
    const allOn = isProv ? nodeScopeDraft.provAll : nodeScopeDraft.modelAll;
    const items = isProv ? nodeScopeDraft.provs : nodeScopeDraft.models;
    host.innerHTML = '';
    const all = buildChip({
      label: '全部',
      on: allOn,
      title: `允许全部${isProv ? '供应商' : '模型'}（* 全量下发）`,
      onClick: () => {
        if (isProv) nodeScopeDraft.provAll = true;
        else nodeScopeDraft.modelAll = true;
        mountNodeScopeChips(hostId, kind, '*');
      },
    });
    host.appendChild(all);
    if (focus === '*') all.focus({ preventScroll: true });
    const options = isProv ? templateScopeOptions().providers : templateScopeOptions().models;
    for (const opt of options) {
      const chip = buildChip({
        label: opt,
        on: !allOn && items.includes(opt),
        onClick: (next) => {
          if (next && allOn) {
            // 「全部」亮着时点具体项 = 切到指定范围，点中的这一项作为起点。
            if (isProv) {
              nodeScopeDraft.provAll = false;
              nodeScopeDraft.provs = [opt];
            } else {
              nodeScopeDraft.modelAll = false;
              nodeScopeDraft.models = [opt];
            }
          } else if (isProv) {
            nodeScopeDraft.provs = next
              ? [...new Set([...nodeScopeDraft.provs, opt])]
              : nodeScopeDraft.provs.filter((v) => v !== opt);
          } else {
            nodeScopeDraft.models = next
              ? [...new Set([...nodeScopeDraft.models, opt])]
              : nodeScopeDraft.models.filter((v) => v !== opt);
          }
          mountNodeScopeChips(hostId, kind, opt);
        },
      });
      host.appendChild(chip);
      if (focus === opt) chip.focus({ preventScroll: true });
    }
    const count = ce('span');
    count.className = 'text-xs text-muted';
    count.setAttribute('role', 'status');
    count.textContent = allOn ? '已选全部' : `已选 ${items.length} 项`;
    host.appendChild(count);
  }

  // 节点最近生效的配置版本 vs 中枢当前版本（都是后端已有字段）。
  function nodeConfigVersionText(node) {
    const v = Number(node?.last_config_version ?? node?.config_version) || 0;
    if (!v) return '—';
    const hubV = Number(state.config?._version) || 0;
    return hubV && v >= hubV ? `v${v}（最新）` : `v${v}（中枢 v${hubV}）`;
  }

  function readNodeLeaseFields() {
    return {
      lease_ttl: nodeHoursToSeconds($('nodeEditLease')?.value, 24),
      grace_ttl: nodeHoursToSeconds($('nodeEditGrace')?.value, 1, true),
    };
  }

  function nodeDialogSnapshot() {
    return JSON.stringify({
      name: $('nodeEditName')?.value.trim(),
      role: nodeScopeDraft.role,
      ...(nodeScopeDraft.role === 'lite' && {
        ...readNodeLeaseFields(),
        providers: collectNodeScope('providers').sort(),
        models: collectNodeScope('models').sort(),
      }),
    });
  }

  function currentNodeFromDialog() {
    return (state.nodes || []).find((n) => n.id === nodeDialogState.nodeId) || null;
  }

  function syncNodeSubmitControls(mode) {
    const busy = mode === 'create' && !!nodeIssueRequest;
    const save = $('btnNodeEditSave');
    if (save) {
      save.disabled = busy;
      save.textContent = busy ? '添加中…' : mode === 'create' ? '添加节点' : '保存';
    }
    for (const id of ['btnCloseNodeEdit', 'btnNodeEditCancel']) {
      const button = $(id);
      if (button) button.disabled = busy;
    }
    const body = $('nodeEditBody');
    if (body) body.inert = busy;
  }

  // 弹框主体：create = 表单字段；edit = 表单字段 + 运行状态只读区。
  function buildNodeDialogBody(node, mode) {
    const body = $('nodeEditBody');
    if (!body) return;
    const isCreate = mode === 'create';
    const id = node?.id || '';
    const role = nodeScopeDraft.role;

    const titleEl = $('nodeEditTitle');
    const statusEl = $('nodeEditStatus');
    if (titleEl) titleEl.title = titleEl.textContent = isCreate ? '添加节点' : (node.name || node.id);
    if (statusEl) {
      if (isCreate) {
        statusEl.hidden = true;
        statusEl.innerHTML = '';
      } else {
        const st = nodeStatusWord(node);
        statusEl.hidden = false;
        statusEl.innerHTML = `<span class="dot dot--${st.dot}" aria-hidden="true"></span><span>${eh(st.word)}</span>`;
      }
    }
    syncNodeSubmitControls(mode);
    const installBtn = $('btnNodeInstallCmd');
    const rotateBtn = $('btnNodeRotateTok');
    if (installBtn) installBtn.hidden = isCreate;
    if (rotateBtn) rotateBtn.hidden = isCreate;

    const leaseHours = isCreate ? (nodeCreateDraft.leaseHours || '24') : (nodeHoursFromSeconds(node.lease_ttl) || '24');
    const graceHours = isCreate ? (nodeCreateDraft.graceHours || '1') : (nodeHoursFromSeconds(node.grace_ttl, true) || '1');
    const nameVal = isCreate ? (nodeCreateDraft.name || '') : (node.name || '');

    const rows = [
      `<label>名称</label><div><input class="input" id="nodeEditName" value="${eh(nameVal)}" placeholder="例如 hk-edge-01"></div>`,
      `<label>角色</label><div class="segp" data-node-role-seg>${[
        ['lite', 'Lite · 纯内存代理'],
        ['full', 'Full · 带控制台'],
      ].map(([v, lbl]) => `<button class="segp-btn${role === v ? ' on' : ''}" data-node-role="${v}" type="button">${lbl}</button>`).join('')}</div>`,
      `<label data-lite-scope>租约${fieldHint('节点配置在租约到期前无需重新拉取；单位小时（24 小时 = 86400 秒）', '租约')}</label><div data-lite-scope id="nodeEditLeaseSlot"></div>`,
      `<label data-lite-scope>宽限${fieldHint('中枢暂不可达时，节点凭缓存配置继续服务的最大时长；选「无」表示租约到期即停服', '宽限')}</label><div data-lite-scope id="nodeEditGraceSlot"></div>`,
      `<label data-lite-scope>供应商范围</label><div class="fields node-scope" data-lite-scope id="nodeEditProvChips"></div>`,
      `<label data-lite-scope>模型范围</label><div class="fields node-scope" data-lite-scope id="nodeEditModelChips"></div>`,
    ];

    if (isCreate) {
      body.innerHTML = rows.join('');
    } else {
      // 凭据行：掩码默认，显示 / 复制走只读凭据接口的内存缓存。
      const secretRow = (key, label, emptyNote) => `<label>${label}</label><div class="fields secret-line"><span class="text-sm tabular clip-text" data-detail-secret="${key}" data-detail-empty="${eh(emptyNote)}">读取中…</span><button class="btn btn--sm btn--ghost" type="button" hidden data-detail-eye="${key}" aria-pressed="false">显示</button><button class="btn btn--sm btn--ghost" type="button" hidden data-detail-copy="${key}">复制</button></div>`;
      const accessed = node.last_config_at ? fmtTime(node.last_config_at) : '暂无记录';
      rows.push(
        `<div class="dlg-secline">节点记录</div>`,
        `<label>节点 ID</label><div class="text-sm tabular">${lineText(node.id)}</div>`,
        `<label>配置访问</label><div class="text-sm tabular">${lineText(`${accessed} · ${Number(node.sync_count) || 0} 次 · ${nodeConfigVersionText(node)}`)}</div>`,
        `<label>日报 / 版本</label><div class="text-sm tabular">${lineText([node.usage?.date || '暂无日报', node.last_binary_version].filter(Boolean).join(' · '))}</div>`,
        secretRow('node_token', '节点 Token', '未保存明文（旧版本节点，轮换后可回看）'),
        secretRow('client_key', '客户端密钥', '请以节点安装时使用的密钥为准'),
      );
      if (node.role === 'full') {
        const accessURL = node.usage?.access_url;
        rows.push(`<label>请求 URL</label><div class="fields secret-line">${lineText(accessURL || '尚未上报')}${accessURL ? '<button class="btn btn--sm btn--ghost" id="btnCopyNodeAccessURL" type="button">复制</button>' : ''}</div>`);
        rows.push(secretRow('admin_password', '后台密码', '该节点未存有后台密码'));
      }
      rows.push(`<label>常用模型</label><div class="text-sm tabular" id="node_model_usage_${eh(id)}"></div>`);
      body.innerHTML = rows.join('');
    }

    const leaseSlot = $('nodeEditLeaseSlot');
    if (leaseSlot) {
      leaseSlot.appendChild(makeSegPicker({
        id: 'nodeEditLease',
        presets: [
          { value: '1', label: '1 小时' },
          { value: '6', label: '6 小时' },
          { value: '24', label: '24 小时' },
        ],
        value: leaseHours,
        customUnit: '小时',
        min: 0.5,
        step: 'any',
      }).el);
    }

    const graceSlot = $('nodeEditGraceSlot');
    if (graceSlot) {
      graceSlot.appendChild(makeSegPicker({
        id: 'nodeEditGrace',
        presets: [
          { value: '0', label: '无' },
          { value: '1', label: '1 小时' },
          { value: '6', label: '6 小时' },
        ],
        value: graceHours,
        customUnit: '小时',
        min: 0,
        step: 'any',
      }).el);
    }

    mountNodeScopeChips('nodeEditProvChips', 'providers');
    mountNodeScopeChips('nodeEditModelChips', 'models');

    const syncScopeVisibility = () => {
      body.querySelectorAll('[data-lite-scope]').forEach((el) => { el.hidden = nodeScopeDraft.role !== 'lite'; });
    };
    syncScopeVisibility();
    body.querySelectorAll('[data-node-role]').forEach((btn) => {
      clk(btn, () => {
        nodeScopeDraft.role = btn.getAttribute('data-node-role') || 'full';
        syncScopeVisibility();
        body.querySelectorAll('[data-node-role]').forEach((b) => b.classList.toggle('on', b === btn));
      });
    });

    // 底部左侧的危险动作（仅编辑态）：吊销 / 恢复 + 删除（09-node-dialog.png）。
    const footLeft = $('nodeEditFootLeft');
    if (footLeft) {
      footLeft.innerHTML = '';
      if (!isCreate) {
        const revoked = node.enabled === false;
        const toggleBtn = ce('button');
        toggleBtn.type = 'button';
        toggleBtn.className = revoked ? 'btn btn--ghost' : 'btn btn--ghost btn--danger';
        toggleBtn.textContent = revoked ? '恢复' : '吊销';
        clk(toggleBtn, () => toggleNodeEnabled(node));
        footLeft.appendChild(toggleBtn);
        const delBtn = ce('button');
        delBtn.type = 'button';
        delBtn.className = 'btn btn--ghost btn--danger';
        delBtn.textContent = '删除';
        clk(delBtn, () => deleteNodeFromDialog(node));
        footLeft.appendChild(delBtn);
      }
    }

    if (!isCreate) {
      wireNodeDialogSecrets(node);
      clk($('btnCopyNodeAccessURL'), () => copyToClipboard(node.usage.access_url, '已复制请求 URL'));
      renderNodeModelUsage(node, $(`node_model_usage_${id}`));
    }
  }

  // During the first detail read, freshly issued material already suffices for
  // the Token row; never treat that partial view as a full credentials response.
  function currentNodeDialogSecrets(id) {
    const token = nodeTokenMem.get(id)?.node_token;
    return state.nodeSecrets[id] || (token ? { node_token: token } : null);
  }

  function paintNodeDialogSecrets(body, secrets, onlyKey) {
    const notes = (secrets && secrets.notes) || {};
    body.querySelectorAll('[data-detail-secret]').forEach((el) => {
      const key = el.getAttribute('data-detail-secret');
      if (onlyKey && onlyKey !== key) return;
      const val = secrets ? String(secrets[key] || '') : '';
      const eye = body.querySelector(`[data-detail-eye="${key}"]`);
      const copy = body.querySelector(`[data-detail-copy="${key}"]`);
      if (!val) {
        el.textContent = notes[key] || el.getAttribute('data-detail-empty') || '未保存';
        if (eye) eye.hidden = true;
        if (copy) copy.hidden = true;
        return;
      }
      if (eye) {
        eye.hidden = false;
        eye.setAttribute('aria-pressed', 'false');
        eye.textContent = '显示';
      }
      if (copy) copy.hidden = false;
      el.textContent = maskKeyForDisplay(val);
    });
  }

  // 弹框里的凭据行：凭据只在打开时读一次（只读接口，绝不轮换 Token），
  // 明文只留内存（state.nodeSecrets）；事件只在每次重建弹框主体时挂一次。
  function wireNodeDialogSecrets(node) {
    const id = node.id;
    const body = $('nodeEditBody');
    if (!body) return;
    body.querySelectorAll('[data-detail-eye]').forEach((btn) => {
      clk(btn, () => {
        const key = btn.getAttribute('data-detail-eye');
        const valEl = body.querySelector(`[data-detail-secret="${key}"]`);
        const revealed = btn.getAttribute('aria-pressed') === 'true';
        const secrets = currentNodeDialogSecrets(id);
        const val = secrets ? String(secrets[key] || '') : '';
        if (!val) return toast('该凭据暂不可回看', 'warn');
        if (valEl) valEl.textContent = revealed ? maskKeyForDisplay(val) : val;
        btn.setAttribute('aria-pressed', revealed ? 'false' : 'true');
        btn.textContent = revealed ? '显示' : '隐藏';
      });
    });
    body.querySelectorAll('[data-detail-copy]').forEach((btn) => {
      clk(btn, () => {
        const key = btn.getAttribute('data-detail-copy');
        const secrets = currentNodeDialogSecrets(id);
        const val = secrets ? String(secrets[key] || '') : '';
        if (!val) return toast('该凭据暂不可回看', 'warn');
        copyToClipboard(val, `${NODE_DETAIL_SECRET_LABELS[key] || '凭据'} 已复制`);
      });
    });
    const cached = state.nodeSecrets[id];
    if (cached) paintNodeDialogSecrets(body, cached);
    else {
      if (nodeTokenMem.has(id)) paintNodeDialogSecrets(body, currentNodeDialogSecrets(id), 'node_token');
      const current = body.querySelector('[data-detail-secret]');
      const revision = window.HOST.sessionRevision;
      const isCurrent = () => revision === window.HOST.sessionRevision && current?.isConnected && nodeDialogState.open && nodeDialogState.nodeId === id;
      const repaint = () => {
        if (isCurrent()) paintNodeDialogSecrets(body, currentNodeDialogSecrets(id));
      };
      loadNodeSecrets(id).then(repaint, repaint);
    }
  }

  function openNodeEditDialog(mode, node) {
    const dlg = $('nodeEditDialog');
    if (!dlg) return;
    nodeDialogState.open = true;
    nodeDialogState.mode = mode;
    nodeDialogState.nodeId = node?.id || '';
    nodeDialogState.suspended = false;
    initNodeScopeDraft(node, mode);
    buildNodeDialogBody(node, mode);
    nodeDialogState.snapshot = nodeDialogSnapshot();
    openDialog(dlg, { focus: 'nodeEditName' });
  }

  // 点列表行 → 详情弹框；同一时刻只允许一个节点弹框（创建开着就先关）。
  function openNodeDetail(nodeId) {
    const node = (state.nodes || []).find((n) => n.id === nodeId);
    if (!node) return;
    if (nodeDialogState.open) closeNodeEditDialog();
    state.creatingNode = false;
    openNodeEditDialog('edit', node);
  }

  async function requestCloseNodeEditDialog() {
    if (!nodeDialogState.open || nodeDialogState.suspended) return;
    if (nodeDialogState.mode === 'create' && nodeIssueRequest) { state.creatingNode = true; return; }
    if (nodeDialogSnapshot() !== nodeDialogState.snapshot) {
      const ok = await confirmDialog({
        title: '放弃未保存的更改？',
        message: '当前弹框里有尚未保存的修改，关闭后将丢弃。',
        confirmText: '放弃更改',
        cancelText: '继续编辑',
        danger: true,
      });
      if (!ok) {
        // 用户选择继续编辑：把页头按钮的创建状态拨回来，保持 flag 与弹框一致。
        if (nodeDialogState.mode === 'create') state.creatingNode = true;
        return;
      }
    }
    closeNodeEditDialog();
  }

  function closeNodeEditDialog() {
    const dlg = $('nodeEditDialog');
    nodeDialogState.open = false;
    nodeDialogState.suspended = false;
    if (nodeDialogState.mode === 'create') state.creatingNode = false;
    nodeDialogState.mode = '';
    nodeDialogState.nodeId = '';
    nodeDialogState.snapshot = '';
    if (dlg) closeDialog(dlg);
    renderNodesList();
  }

  // 「添加节点」弹框与 state.creatingNode 的同步（页头按钮 / 空状态按钮都汇到这里）。
  function syncNodeCreateDialog() {
    const wantOpen = Boolean(state.creatingNode);
    const isOpen = nodeDialogState.open && nodeDialogState.mode === 'create';
    if (wantOpen && !isOpen) openNodeEditDialog('create', null);
    else if (!wantOpen && isOpen) requestCloseNodeEditDialog();
  }

  async function saveNodeEditDialog() {
    if (!nodeDialogState.open || nodeDialogState.suspended) return;
    const isCreate = nodeDialogState.mode === 'create';
    if (isCreate && nodeIssueRequest) return;
    const nameEl = $('nodeEditName');
    const name = (nameEl?.value || '').trim();
    if (!name) {
      if (nameEl) nameEl.setAttribute('aria-invalid', 'true');
      return toast('请输入节点名称', 'warn');
    }
    if (nameEl) nameEl.removeAttribute('aria-invalid');

    const role = nodeScopeDraft.role;
    const payload = { name, role };
    if (role === 'lite') {
      const scope = { providers: collectNodeScope('providers'), models: collectNodeScope('models') };
      const node = currentNodeFromDialog();
      if (!isCreate && node?.role === 'lite') {
        const options = templateScopeOptions();
        for (const kind of ['providers', 'models']) {
          if (!scope[kind].includes('*')) {
            scope[kind] = [...new Set([...scope[kind], ...staleScopeEntries(node.scope?.[kind], options[kind])])];
          }
        }
      }
      if (!scope.providers.length || !scope.models.length) return toast('请为供应商和模型各选至少一项，或选择「全部」', 'warn');
      Object.assign(payload, readNodeLeaseFields(), { scope });
    }

    if (isCreate) {
      const revision = window.HOST.sessionRevision;
      const request = {};
      nodeIssueRequest = request;
      syncNodeSubmitControls('create');
      try {
        const res = await window.HOST.issueNode(payload);
        if (revision !== window.HOST.sessionRevision) return;
        if (!res || !res.ok) return toast((res && res.error) || '添加失败', 'err');
        toast('节点已添加，请在安装命令弹框里完成部署', 'ok');
        nodeCreateDraft.name = '';
        nodeCreateDraft.role = 'full';
        nodeCreateDraft.leaseHours = '';
        nodeCreateDraft.graceHours = '';
        nodeCreateDraft.providers = ['*'];
        nodeCreateDraft.models = ['*'];
        const newId = res.node?.id || '';
        if (newId && res.node_token) nodeTokenMem.set(newId, res);
        closeNodeEditDialog();
        await loadNodesData({ force: true, afterMutation: true });
        // 一次性材料（安装命令 / 新 Token / 后台密码）只此一次：独立弹框显示。
        if (newId && revision === window.HOST.sessionRevision) openNodeInstallOverlay(newId, res, {});
      } catch (e) {
        if (revision === window.HOST.sessionRevision) toast(scrubUiText(e.message), 'err');
      } finally {
        if (nodeIssueRequest === request) {
          nodeIssueRequest = null;
          syncNodeSubmitControls(nodeDialogState.mode);
        }
      }
      return;
    }

    const previousRole = currentNodeFromDialog()?.role;
    if (previousRole && previousRole !== role) {
      const full = role === 'full';
      const ok = await confirmDialog({
        title: `将节点切换为 ${full ? 'Full' : 'Lite'}？`,
        message: full
          ? '节点 Token 将能拉取 Hub 共享的供应商、Key 和路由模板。保存后请按新角色重新安装节点。'
          : '节点 Token 将失去 Full 的中枢拉取权限，并按所选范围获取配置。保存后请按新角色重新安装节点。',
        confirmText: '切换并保存',
        danger: true,
      });
      if (!ok) return;
    }
    const id = nodeDialogState.nodeId;
    try {
      const res = await window.HOST.patchNode(id, payload);
      if (res && res.ok) {
        toast('节点配置更新成功', 'ok');
        closeNodeEditDialog();
        await loadNodesData({ force: true, afterMutation: true });
      } else {
        toast((res && res.error) || '更新失败', 'err');
      }
    } catch (e) {
      toast(scrubUiText(e.message), 'err');
    }
  }

  // 吊销 / 恢复：确认后 patchNode，弹框就地在新状态上重绘。
  async function toggleNodeEnabled(node) {
    const enable = node.enabled === false;
    const ask = enable
      ? `恢复 ${node.name || node.id}？恢复后允许节点访问配置和提交日报。`
      : `吊销 ${node.name || node.id}？吊销后 Hub 拒绝该节点的配置访问和日报。Lite 在下次校验失败时停服。`;
    const ok = await confirmDialog({
      title: enable ? '恢复节点' : '吊销节点',
      message: ask,
      confirmText: enable ? '恢复' : '吊销',
    });
    if (!ok) return;
    try {
      const res = await window.HOST.patchNode(node.id, { enabled: enable });
      if (res && res.ok) {
        toast(enable ? '节点已恢复' : '节点已吊销', 'ok');
        await loadNodesData({ force: true, afterMutation: true });
        const fresh = (state.nodes || []).find((n) => n.id === node.id);
        if (fresh && nodeDialogState.open && nodeDialogState.nodeId === node.id && !nodeDialogState.suspended) {
          initNodeScopeDraft(fresh, 'edit');
          buildNodeDialogBody(fresh, 'edit');
          nodeDialogState.snapshot = nodeDialogSnapshot();
        }
      } else {
        toast((res && res.error) || (enable ? '恢复节点失败' : '吊销节点失败'), 'err');
      }
    } catch (e) {
      toast(e.message, 'err');
    }
  }

  async function deleteNodeFromDialog(node) {
    const ok = await confirmDialog({
      title: '删除节点',
      message: `确认永久删除节点 ${node.name || node.id} 吗？`,
      confirmText: '删除',
    });
    if (!ok) return;
    try {
      const res = await window.HOST.deleteNode(node.id);
      if (res && res.ok) {
        toast('节点已删除', 'ok');
        // 明文凭据不比节点活得久：内存里的 Token / 后台密码一并清掉。
        nodeTokenMem.delete(node.id);
        nodeAdminPassMem.delete(node.id);
        delete state.nodeSecrets[node.id];
        closeNodeEditDialog();
        await loadNodesData({ force: true, afterMutation: true });
      } else {
        toast((res && res.error) || '删除失败', 'err');
      }
    } catch (e) {
      toast(e.message, 'err');
    }
  }

  // 安装命令：本页签缓存里还有 Token 就直接展示（不轮换）；没有则确认后轮换获取。
  async function reinstallNodeFromDialog(node) {
    const id = node.id;
    const cached = nodeTokenMem.get(id);
    if (cached && cached.node_token) {
      openNodeInstallOverlay(id, cached, { rotated: false, fromCache: true });
      return;
    }
    return rotateNodeFromDialog(node, true);
  }

  // Both actions rotate on the server. Commit validated material to the install
  // and detail views together, and allow only one in-flight rotation per node.
  async function rotateNodeFromDialog(node, forInstall = false) {
    const id = node.id;
    const revision = window.HOST.sessionRevision;
    if (nodeRotationPending.has(id)) return;
    nodeRotationPending.add(id);
    try {
      const ok = await confirmDialog(forInstall ? {
        title: '重新获取安装命令',
        message: `安装命令包含节点 Token，出于安全仅在签发时显示一次。\n现在重新获取将轮换 ${node.name || id} 的 Token（旧 Token 立即失效），继续吗？`,
        confirmText: '重新获取',
      } : {
        title: '轮换节点 Token',
        message: `轮换 ${node.name || id} 的 Token？\n旧 Token 立即失效，节点在更新 NODE_TOKEN 并重新同步前会一直鉴权失败。`,
        confirmText: '轮换',
      });
      if (!ok || revision !== window.HOST.sessionRevision) return;
      const res = forInstall ? await window.HOST.getNodeInstallCommand(id) : await window.HOST.rotateNode(id);
      if (revision !== window.HOST.sessionRevision) return;
      if (res?.ok !== true || typeof res.node_token !== 'string' || !res.node_token.trim()) {
        toast(res?.error || (forInstall ? '获取安装命令失败' : '轮换 Token 失败'), 'err');
        return;
      }
      nodeTokenMem.set(id, res);
      if (state.nodeSecrets[id]) state.nodeSecrets[id].node_token = res.node_token;
      const body = $('nodeEditBody');
      if (body && nodeDialogState.open && nodeDialogState.nodeId === id) {
        paintNodeDialogSecrets(body, currentNodeDialogSecrets(id), 'node_token');
      }
      openNodeInstallOverlay(id, res, { rotated: true });
      await loadNodesData({ force: true, afterMutation: true });
      if (!forInstall && revision === window.HOST.sessionRevision) toast('Token 已轮换', 'ok');
    } catch (e) {
      if (revision === window.HOST.sessionRevision) toast(e.message, 'err');
    } finally {
      if (revision === window.HOST.sessionRevision) nodeRotationPending.delete(id);
    }
  }

  // Scope entries that no longer match the current template options (providers/models
  // deleted on the hub since the node was scoped) have no chip to render. Preserve
  // them on save: dropping them silently would narrow the node's scope without the
  // operator seeing or choosing it.
  function staleScopeEntries(scopeArr, options) {
    return [...new Set((Array.isArray(scopeArr) ? scopeArr : []).filter((v) => v !== '*' && !options.includes(v)))];
  }

  // 节点上报的模型使用（按节点显示）。数据来自 node.usage.model_stats / node.usage.models。
  function renderNodeModelUsage(node, container) {
    if (!container) return;
    const u = node.usage && typeof node.usage === 'object' ? node.usage : null;
    const statsMap = u && u.model_stats && typeof u.model_stats === 'object' ? u.model_stats : null;
    const modelsMap = u && u.models && typeof u.models === 'object' ? u.models : null;
    const rows = [];
    if (statsMap) {
      for (const [model, st] of Object.entries(statsMap)) {
        if (!st || typeof st !== 'object') continue;
        const calls = Number(st.calls ?? st.requests) || 0;
        if (calls <= 0) continue;
        rows.push({
          model,
          calls,
          success: Number(st.successes ?? st.success) || 0,
          failed: Number(st.failed) || 0,
          inTok: Number(st.in_tokens ?? st.input_tokens) || 0,
          outTok: Number(st.out_tokens ?? st.output_tokens) || 0,
        });
      }
    } else if (modelsMap) {
      for (const [model, count] of Object.entries(modelsMap)) {
        const c = Number(count) || 0;
        if (c <= 0) continue;
        rows.push({ model, calls: c, success: 0, failed: 0, inTok: 0, outTok: 0 });
      }
    }
    if (rows.length === 0) {
      container.textContent = u?.date ? '本期无模型明细' : '暂无日报';
      return;
    }
    rows.sort((a, b) => b.calls - a.calls);
    const top = rows.slice(0, 4).map((r) => `${eh(r.model)} ${r.calls} 次`).join(' · ');
    const fullTitle = rows.map((r) => `${r.model}: ${r.calls} 次${statsMap ? ` (成功 ${r.success} / 失败 ${r.failed})` : ''}`).join('\n');
    container.innerHTML = `<span class="clip-text" title="${eh(fullTitle)}">${top}${rows.length > 4 ? ` 等 ${rows.length} 个` : ''}</span>`;
  }

  // --- 弹框接线（静态按钮一次接好；主体每次打开重建） ---
  function setupNodeDialogs() {
    clk($('btnCloseNodeEdit'), () => requestCloseNodeEditDialog());
    clk($('btnNodeEditCancel'), () => requestCloseNodeEditDialog());
    clk($('btnNodeEditSave'), () => saveNodeEditDialog());
    clk($('btnNodeInstallCmd'), () => {
      const node = currentNodeFromDialog();
      if (node) reinstallNodeFromDialog(node);
    });
    clk($('btnNodeRotateTok'), () => {
      const node = currentNodeFromDialog();
      if (node) rotateNodeFromDialog(node);
    });
    clk($('btnCloseNodeInstallFoot'), () => closeNodeInstallOverlay());
    // Esc 和遮罩点击都走注册的关闭动作。
    registerDialog('nodeEditDialog', () => requestCloseNodeEditDialog());
  }

  window.addEventListener('DOMContentLoaded', setupNodeDialogs);
