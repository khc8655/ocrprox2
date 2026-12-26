import { checkAdminAuth, loadConfig, resolveKvBinding, resolveEnv } from '../../lib/config.js';
import {
  listNodes,
  loadNodes,
  issueNode,
  patchNode,
  rotateNodeToken,
  reissueNodeToken,
  deleteNode,
} from '../../lib/nodes.js';
import { deleteNodeUsage, loadNodeUsage, openKeyFailures } from '../../lib/node-usage.js';

export async function handleNodesRequest(request, env, kv, params) {
  const authErr = checkAdminAuth(request, env);
  if (authErr) return authErr;

  const url = new URL(request.url);
  const method = request.method.toUpperCase();
  const pathParts = url.pathname.split('/').filter(Boolean);
  // Expected path variants:
  // /api/admin/nodes
  // /api/admin/nodes/:id
  // /api/admin/nodes/:id/rotate

  const nodesIdx = pathParts.indexOf('nodes');
  const pathTargetId = nodesIdx >= 0 && pathParts.length > nodesIdx + 1 ? pathParts[nodesIdx + 1] : null;
  const targetId = (params && params.id) || pathTargetId;
  const isRotate =
    (nodesIdx >= 0 && pathParts.length > nodesIdx + 2 && pathParts[nodesIdx + 2] === 'rotate') ||
    (params && params.action === 'rotate') ||
    url.pathname.endsWith('/rotate');
  // GET /api/admin/nodes/:id/install-command — re-obtain the one-click install
  // command for an existing node. Rotates the token under the hood (KV only
  // stores the SHA-256 digest), which is the spec-compliant way to re-issue.
  // Path match is exact (segments after the id, nothing after): an endsWith
  // fallback would let malformed paths like /:id/rotate/install-command hit
  // this branch and silently invalidate a running node's credential.
  const isInstallCommand =
    method === 'GET' &&
    ((nodesIdx >= 0 && pathParts.length === nodesIdx + 3 && pathParts[nodesIdx + 2] === 'install-command') ||
      (params && params.action === 'install-command'));
  // GET /api/admin/nodes/:id/credentials — re-view the node's stored credentials:
  // the node token (plaintext, KV-stored by explicit operator choice), the admin
  // console password (Full nodes; same plaintext tradeoff) and the client key when
  // it is recoverable from the global config. Read-only: viewing a credential must
  // never rotate the node token.
  const isCredentials =
    method === 'GET' &&
    ((nodesIdx >= 0 && pathParts.length === nodesIdx + 3 && pathParts[nodesIdx + 2] === 'credentials') ||
      (params && params.action === 'credentials'));

  const hubUrl = `${url.protocol}//${url.host}`;

  // 1. GET /api/admin/nodes
  if (method === 'GET' && !targetId) {
    const nodes = await listNodes(kv);
    if (url.searchParams.get('usage') === '1') {
      const config = await loadConfig(kv);
      await Promise.all(nodes.map(async (node) => {
        const daily = await loadNodeUsage(kv, node.id);
        if (!daily?.usage) return;
        node.usage = daily.usage;
        if (node.role !== 'full') delete node.usage.access_url;
        node.provider_use = Object.assign(Object.create(null), node.provider_use);
        for (const [id, date] of Object.entries(daily.provider_use || {})) {
          if (!Object.hasOwn(node.provider_use, id) || date > node.provider_use[id]) node.provider_use[id] = date;
        }
        node.key_use = daily.key_use;
        node.key_failures = openKeyFailures(daily.key_failures, config);
        if (daily.version && (!node.last_seen || daily.usage.updated_at >= node.last_seen)) node.last_binary_version = daily.version;
      }));
    }
    return new Response(
      JSON.stringify({ ok: true, nodes }),
      // no-store: since v3.4 the list payload carries each Full node's plaintext
      // admin_password (stored in KV by explicit operator choice); no intermediary
      // may retain it.
      { status: 200, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } }
    );
  }

  // 1a. GET /api/admin/nodes/:id/credentials (view admin password + client key)
  if (isCredentials && targetId) {
    const nodes = await loadNodes(kv);
    const node = nodes.find((n) => n.id === targetId);
    if (!node) {
      return new Response(
        JSON.stringify({ ok: false, error: 'node_not_found' }),
        { status: 404, headers: { 'content-type': 'application/json' } }
      );
    }
    // client_key is not stored per node: issuance embeds the global settings
    // client_key (same for every node). When that setting is empty the node got
    // a one-off random key that was never persisted — say so instead of guessing.
    // Return the RAW value: config sync projects settings.client_key verbatim and
    // the Full node authenticates against that raw value, so stripping shell
    // special characters here would show a key that no longer matches the node.
    const cfg = await loadConfig(kv);
    const clientKey = cfg?.settings?.client_key || cfg?.settings?.proxy_api_key || '';
    const adminPassword = node.role === 'full' ? String(node.admin_password || '') : '';
    // Plaintext node token: stored in KV since v3.10 (operator chose re-viewability
    // over digest-only). Both roles get it — a lite node authenticates with the
    // same NODE_TOKEN; only the admin console password is full-only.
    const nodeToken = String(node.node_token_plaintext || '');
    const payload = {
      ok: true,
      id: node.id,
      role: node.role,
      node_token: nodeToken || null,
      admin_password: adminPassword || null,
      client_key: clientKey || null,
    };
    if (!nodeToken) {
      // Node issued by a hub that only kept the SHA-256 digest: the old token
      // cannot be recovered, so point at the one action that mints a new one.
      payload.node_token_note =
        '该节点签发于未存储 Token 明文的旧版本；轮换 Token 后即可回看（旧 Token 会立即失效）';
    }
    if (node.role !== 'full') {
      payload.admin_password_note = 'lite 节点无后台密码（Lite 部署没有管理控制台）';
    } else if (!adminPassword) {
      payload.admin_password_note =
        '该节点签发于未存储后台密码的旧版本；重新获取安装命令（将轮换 Token）时会生成新密码并保存';
    }
    if (!clientKey) {
      payload.client_key_note =
        'Hub 未配置共享客户端密钥（settings.client_key）。签发时生成的密钥未保存在 Hub，请以节点安装时使用的密钥为准。';
    }
    return new Response(
      JSON.stringify(payload),
      // no-store: like install-command, the body carries a plaintext credential;
      // no intermediary may retain it.
      { status: 200, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } }
    );
  }

  // 1b. GET /api/admin/nodes/:id/install-command (token rotation + deploy material)
  if (isInstallCommand && targetId) {
    const cfg = await loadConfig(kv);
    const clientKey = cfg?.settings?.client_key || cfg?.settings?.proxy_api_key || '';
    const res = await reissueNodeToken(targetId, kv, hubUrl, clientKey);
    if (!res) {
      return new Response(
        JSON.stringify({ ok: false, error: 'node_not_found' }),
        { status: 404, headers: { 'content-type': 'application/json' } }
      );
    }
    return new Response(
      JSON.stringify({
        ok: true,
        node: res.node,
        node_token: res.node_token,
        client_key: res.client_key,
        admin_password: res.admin_password,
        bootstrap_env: res.bootstrap_env,
        install_command: res.install_command,
      }),
      // no-store: this is the only GET in the repo whose body carries a
      // plaintext node token; no intermediary may retain it.
      { status: 200, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } }
    );
  }

  // 2. POST /api/admin/nodes (Issue)
  if (method === 'POST' && !targetId) {
    let body = {};
    try {
      body = await request.json();
    } catch (_) {}

    try {
      const cfg = await loadConfig(kv);
      const clientKey = cfg?.settings?.client_key || cfg?.settings?.proxy_api_key || '';
      const res = await issueNode(body, kv, hubUrl, clientKey);
      return new Response(
        JSON.stringify({
          ok: true,
          node: res.node,
          node_token: res.node_token,
          client_key: res.client_key,
          admin_password: res.admin_password,
          bootstrap_env: res.bootstrap_env,
          install_command: res.install_command,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    } catch (err) {
      if (err?.status === 400) {
        return new Response(
          JSON.stringify({ ok: false, error: err.message }),
          { status: 400, headers: { 'content-type': 'application/json' } }
        );
      }
      throw err;
    }
  }

  // 3. POST /api/admin/nodes/:id/rotate
  if (method === 'POST' && targetId && isRotate) {
    const cfg = await loadConfig(kv);
    const clientKey = cfg?.settings?.client_key || cfg?.settings?.proxy_api_key || '';
    const res = await rotateNodeToken(targetId, kv, hubUrl, clientKey);
    if (!res) {
      return new Response(
        JSON.stringify({ ok: false, error: 'node_not_found' }),
        { status: 404, headers: { 'content-type': 'application/json' } }
      );
    }
    return new Response(
      JSON.stringify({
        ok: true,
        node_token: res.node_token,
        client_key: res.client_key,
        admin_password: res.admin_password,
        bootstrap_env: res.bootstrap_env,
        install_command: res.install_command,
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
  }

  // 5. PATCH /api/admin/nodes/:id (Update / Revoke / Restore)
  if (method === 'PATCH' && targetId) {
    let body = {};
    try {
      body = await request.json();
    } catch (_) {}

    try {
      const updated = await patchNode(targetId, body, kv);
      if (!updated) {
        return new Response(
          JSON.stringify({ ok: false, error: 'node_not_found' }),
          { status: 404, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({ ok: true, node: updated }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    } catch (err) {
      if (err?.status === 400) {
        return new Response(
          JSON.stringify({ ok: false, error: err.message }),
          { status: 400, headers: { 'content-type': 'application/json' } }
        );
      }
      throw err;
    }
  }

  // 5. DELETE /api/admin/nodes/:id
  if (method === 'DELETE' && targetId) {
    const ok = await deleteNode(targetId, kv);
    if (!ok) {
      return new Response(
        JSON.stringify({ ok: false, error: 'node_not_found' }),
        { status: 404, headers: { 'content-type': 'application/json' } }
      );
    }
    await deleteNodeUsage(kv, targetId).catch(() => {});
    return new Response(
      JSON.stringify({ ok: true }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
  }

  return new Response(
    JSON.stringify({ ok: false, error: 'not_found' }),
    { status: 404, headers: { 'content-type': 'application/json' } }
  );
}

// EdgeOne Pages standard entry points
export async function onRequest(context) {
  const kv = resolveKvBinding(context);
  const env = resolveEnv(context);
  return handleNodesRequest(context.request, env, kv, context.params);
}

export async function onRequestGet(context) {
  return onRequest(context);
}

export async function onRequestPost(context) {
  return onRequest(context);
}

export async function onRequestPut(context) {
  return onRequest(context);
}

export async function onRequestPatch(context) {
  return onRequest(context);
}

export async function onRequestDelete(context) {
  return onRequest(context);
}

// EdgeOne fetch entry point
export default {
  async fetch(request, env, context) {
    const kv = resolveKvBinding(context || env, env?.KV || env?.EDGE_KV);
    const resolvedEnv = resolveEnv(env || context);
    return handleNodesRequest(request, resolvedEnv, kv, context?.params);
  },
};
