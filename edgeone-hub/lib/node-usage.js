const PREFIX = 'relay_node_usage:';
const DAY_MS = 86400000;
const FORMAT = /^\d{4}-\d{2}-\d{2}$/;

export function reportDateValid(date, now = Date.now()) {
  if (typeof date !== 'string' || !FORMAT.test(date)) return false;
  const timestamp = Date.parse(date + 'T00:00:00Z');
  const today = Math.floor((now + 8 * 3600000) / DAY_MS) * DAY_MS;
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString().slice(0, 10) === date &&
    timestamp < today && timestamp >= today - 7 * DAY_MS;
}

export async function loadNodeUsage(kv, id) {
  const raw = await kv.get(PREFIX + id);
  if (!raw) return null;
  try {
    return typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch (_) {
    return null;
  }
}

export async function deleteNodeUsage(kv, id) {
  if (typeof kv.delete === 'function') await kv.delete(PREFIX + id);
}

function count(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : 0;
}

function stat(raw) {
  return {
    calls: count(raw?.calls),
    successes: count(raw?.successes),
    failed: count(raw?.failed),
    in_tokens: count(raw?.in_tokens),
    out_tokens: count(raw?.out_tokens),
  };
}

function attemptStat(value) {
  const failed = count(value?.failed);
  return {
    successes: count(value?.successes ?? value),
    failed,
    rate_limited: Math.min(failed, count(value?.rate_limited)),
  };
}

function safeName(value, limit) {
  return typeof value === 'string' && value.length > 0 && value.length <= limit &&
    !/[\x00-\x1f\x7f]/.test(value);
}

function normalizeAccessURL(raw) {
  if (!safeName(raw, 512) || !/^https?:\/\//i.test(raw) || /[\s?#\\%]/.test(raw)) return '';
  // Check the raw path too, since URL resolves away dot segments.
  const path = raw.slice(raw.indexOf('//') + 2).match(/\/.*$/)?.[0] || '';
  if (!['', '/', '/v1', '/v1/'].includes(path) || raw.includes('@')) return '';
  try {
    const url = new URL(raw);
    return url.hostname && url.port !== '0' ? url.origin + '/v1' : '';
  } catch (_) {
    return '';
  }
}

const findKey = (provider, label) => (provider?.api_keys || []).find((key) => (key?.label || key?.id) === label);

// Stored beside a failure so that replacing the secret clears it. Never sent out.
function keyMark(secret) {
  let hash = 2166136261;
  for (const char of String(secret)) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
  return hash >>> 0;
}

// The failures that still apply: the Key exists and holds the same secret.
export function openKeyFailures(failures, config) {
  const open = Object.create(null);
  for (const [id, labels] of Object.entries(failures || {})) {
    for (const [label, { mark, ...failure }] of Object.entries(labels)) {
      const key = findKey(config.providers?.[id], label);
      if (key && keyMark(key.key) === mark) (open[id] ||= Object.create(null))[label] = failure;
    }
  }
  return open;
}

// Each node writes its own KV entry. Reports cannot overwrite the node list,
// config edits, or another node's counters.
export async function saveNodeUsage(node, config, kv, report) {
  const old = await loadNodeUsage(kv, node.id);
  const date = report.date;
  const requests = count(report.requests);
  if (old?.usage?.date > date) return;
  const previousURL = node.role === 'full' ? old?.usage?.access_url : '';
  const accessURL = node.role === 'full' ? normalizeAccessURL(report.access_url) : '';
  if (old?.usage?.date === date && old.usage.requests >= requests) {
    if (accessURL && accessURL !== previousURL) {
      old.usage.access_url = accessURL;
      await kv.put(PREFIX + node.id, JSON.stringify(old));
    }
    return;
  }

  const providers = config.providers || {};
  const allowed = node.scope?.providers || ['*'];
  const getProvider = (id) => safeName(id, 64) && Object.hasOwn(providers, id) &&
    (node.role === 'full' || allowed.includes('*') || allowed.includes(id)) ? providers[id] : null;
  const modelStats = Object.create(null);
  for (const [model, raw] of Object.entries(report.model_stats || {}).slice(0, 50)) {
    if (!safeName(model, 96) || !count(raw?.calls)) continue;
    modelStats[model] = stat(raw);
  }

  const cutoff = new Date(Date.parse(date) - 30 * DAY_MS).toISOString().slice(0, 10);
  const providerUse = Object.assign(Object.create(null), Object.fromEntries(
    Object.entries(old?.provider_use || {}).filter(([id, last]) => last >= cutoff && getProvider(id))));
  const providerStats = Object.create(null);
  for (const [id, raw] of Object.entries(report.providers || {}).slice(0, 32)) {
    if (!getProvider(id)) continue;
    const stats = attemptStat(raw);
    if (stats.successes) providerUse[id] = date;
    if (stats.successes || stats.failed) providerStats[id] = stats;
  }

  const keyUse = Object.create(null);
  for (const [id, previous] of Object.entries(old?.key_use || {})) {
    const provider = getProvider(id);
    if (!provider) continue;
    const known = new Set((provider.api_keys || []).map((key) => key?.label || key?.id));
    const kept = Object.entries(previous).filter(([label, last]) => last >= cutoff && known.has(label));
    if (kept.length) keyUse[id] = Object.assign(Object.create(null), Object.fromEntries(kept));
  }
  // A failing Key stays listed across days until it works again.
  const keyFailures = Object.create(null);
  for (const [id, previous] of Object.entries(old?.key_failures || {})) {
    const kept = Object.entries(previous).filter(([label, failure]) => failure.date >= cutoff && findKey(getProvider(id), label));
    if (kept.length) keyFailures[id] = Object.assign(Object.create(null), Object.fromEntries(kept));
  }
  const keyStats = [];
  for (const entry of Array.isArray(report.keys) ? report.keys.slice(0, 128) : []) {
    const id = entry?.provider;
    const label = entry?.label;
    const stats = attemptStat(entry);
    const provider = getProvider(id);
    const key = findKey(provider, label);
    if (!key || (!stats.successes && !stats.failed) || !safeName(label, 96)) continue;
    if (stats.successes) {
      keyUse[id] ||= Object.create(null);
      keyUse[id][label] = date;
    }
    keyStats.push({ provider: id, label, ...stats });
    const reason = /^[a-z_]{1,32}$/.test(entry.reason) ? entry.reason : '';
    // Retries that later succeed are normal; a rejected or never working Key is not.
    if (stats.failed && (!stats.successes || reason === 'auth_invalid' || reason === 'quota_exhausted')) {
      keyFailures[id] ||= Object.create(null);
      keyFailures[id][label] = { reason, status: count(entry.status), failed: stats.failed,
        at: count(entry.failed_at), date, mark: keyMark(key.key) };
    } else if (stats.successes && keyFailures[id]) {
      delete keyFailures[id][label];
    }
  }
  const sources = (Array.isArray(report.sources) ? report.sources.slice(0, 3) : [])
    .filter((source) => getProvider(source?.provider) && safeName(source.model, 96) && count(source.calls))
    .map((source) => ({ provider: source.provider, model: source.model, calls: source.calls,
      failed: Math.min(count(source.failed), source.calls) }));

  const usage = {
    date, requests, successes: count(report.successes), failed: count(report.failed),
    in_tokens: count(report.in_tokens), out_tokens: count(report.out_tokens),
    model_stats: modelStats, providers: providerStats, keys: keyStats, sources, updated_at: new Date().toISOString(),
    ...(accessURL || previousURL ? { access_url: accessURL || previousURL } : {}),
  };
  const version = typeof report.version === 'string' && /^v[0-9][0-9A-Za-z.-]{0,30}$/.test(report.version)
    ? report.version : '';
  await kv.put(PREFIX + node.id,
    JSON.stringify({ usage, provider_use: providerUse, key_use: keyUse, key_failures: keyFailures, version }));
}
