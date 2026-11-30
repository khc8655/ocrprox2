import { loadConfig, resolveKvBinding } from '../../lib/config.js';
import { findNodeByToken } from '../../lib/nodes.js';
import { reportDateValid, saveNodeUsage } from '../../lib/node-usage.js';

async function parseReport(request) {
  const maxBytes = 64 * 1024;
  const reader = request.body?.getReader();
  if (!reader) return null;
  const decoder = new TextDecoder();
  let body = '';
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        return null;
      }
      body += decoder.decode(value, { stream: true });
    }
    return JSON.parse(body + decoder.decode());
  } catch (_) {
    return null;
  } finally {
    reader.releaseLock();
  }
}

export async function handleUsageRequest(request, kv) {
  if (request.method !== 'POST') return new Response(null, { status: 405 });
  const token = request.headers.get('authorization')?.match(/^Bearer (stk_node_[a-f0-9]+)$/i);
  const node = token && await findNodeByToken(token[1], kv);
  if (!node || node.enabled === false) return new Response(null, { status: 401 });

  const report = await parseReport(request);
  if (!reportDateValid(report?.date) || !Number.isSafeInteger(report?.requests) || report.requests < 0) {
    return new Response(null, { status: 400 });
  }
  await saveNodeUsage(node, await loadConfig(kv), kv, report);
  return new Response(null, { status: 204 });
}

export async function onRequest(context) {
  return handleUsageRequest(context.request, resolveKvBinding(context));
}
