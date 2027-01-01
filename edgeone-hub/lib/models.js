import { resolveEndpoint } from './endpoint.js';

export function joinUpstreamUrl(baseUrl, path) {
  const name = String(path || '').replace(/^\/*(?:api\/)?(?:v1\/)?/, '');
  return resolveEndpoint({ base_url: baseUrl }, name === 'chat/completions' ? 'chat' : name);
}

export function resolveModelsUrl(baseUrl, provider) {
  return resolveEndpoint({ ...provider, base_url: baseUrl }, 'models');
}

export function vertexMode(baseUrl) {
  let endpoint;
  try {
    endpoint = new URL(baseUrl);
  } catch (_) {
    return '';
  }
  const host = endpoint.hostname;
  if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.port || endpoint.search || endpoint.hash) return '';
  const path = endpoint.pathname.replace(/\/+$/, '');
  if (host === 'aiplatform.googleapis.com' && path === '/v1') return 'express';
  const projectHost = host === 'aiplatform.googleapis.com' || host.endsWith('-aiplatform.googleapis.com') ||
    host === 'aiplatform.us.rep.googleapis.com' || host === 'aiplatform.eu.rep.googleapis.com';
  return projectHost && /^\/v1(?:beta1)?\/projects\/[^/]+\/locations\/[^/]+(?:\/endpoints\/openapi)?$/.test(path) ? 'project' : '';
}

// The Gemini models each Vertex AI location serves, as magpie lists them
// (MIT, commit 0de610722). Google lists no models to an API key. The node
// keeps the same lists in internal/upstream/vertex_models.go.
const vertexGlobalModels = [
  'gemini-helium', 'gemini-4-neon', 'gemini-4-carbon', 'gemini-4-hydrogen', 'gemini-4-argon',
  'gemini-3.8-flash', 'gemini-3.7-flash', 'gemini-3.6-flash', 'gemini-3.5-flash', 'gemini-3.5-flash-lite',
  'gemini-3.1-pro-preview', 'gemini-3.1-pro-preview-customtools', 'gemini-3.1-flash-lite', 'gemini-3-flash-preview',
  'gemini-2.5-pro', 'gemini-2.5-flash', 'gemini-2.5-flash-lite',
];
const vertexMultiRegionModels = [
  'gemini-4-neon', 'gemini-4-carbon', 'gemini-4-hydrogen', 'gemini-4-argon',
  'gemini-3.8-flash', 'gemini-3.7-flash', 'gemini-3.6-flash', 'gemini-3.5-flash', 'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
];
const vertexRegionModels = ['gemini-2.5-pro', 'gemini-2.5-flash', 'gemini-2.5-flash-lite'];

// The address a key with its own project is asked at; as the node builds it.
export function vertexKeyBase(baseUrl, key) {
  const project = String(key?.project_id || '').trim();
  if (!project || !vertexMode(baseUrl)) return baseUrl;
  const given = String(key?.location || '').trim();
  const location = /^[a-z]+(-[a-z0-9]+)*$/.test(given) ? given : 'global';
  const host = location === 'global' ? 'aiplatform.googleapis.com'
    : location === 'us' || location === 'eu' ? `aiplatform.${location}.rep.googleapis.com` : `${location}-aiplatform.googleapis.com`;
  const openai = /\/endpoints\/openapi\/*$/.test(baseUrl) ? '/endpoints/openapi' : '';
  return `https://${host}/v1/projects/${encodeURIComponent(project)}/locations/${location}${openai}`;
}

export function vertexModels(location) {
  if (!location || location === 'global') return [...vertexGlobalModels];
  if (location === 'us') return ['gemini-helium', ...vertexMultiRegionModels];
  if (location === 'eu') return [...vertexMultiRegionModels];
  return [...vertexRegionModels];
}

// The model a credential is checked with: one the location serves.
export function vertexProbeModel(location) {
  return !location || ['global', 'us', 'eu'].includes(location) ? 'gemini-3.8-flash' : 'gemini-2.5-flash';
}

/**
 * Scrubs sensitive tokens (passed API keys, Bearer tokens, sk- keys) from error strings.
 */
export function scrubSecrets(text, extraSecrets = []) {
  if (!text || typeof text !== 'string') return text;
  let scrubbed = text;
  for (const secret of extraSecrets) {
    if (secret && typeof secret === 'string' && secret.length >= 6) {
      scrubbed = scrubbed.split(secret).join('[REDACTED]');
    }
  }
  scrubbed = scrubbed.replace(/(bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [REDACTED]');
  scrubbed = scrubbed.replace(/\b(stk_node_[a-f0-9]{16,})/gi, '[REDACTED]');
  scrubbed = scrubbed.replace(/\b(sk-(?:ant-|proj-)?[A-Za-z0-9_-]{8,})/gi, '[REDACTED]');
  scrubbed = scrubbed.replace(/\b((?:BSA|tvly-|fc-|jina_)[A-Za-z0-9_-]{8,})/gi, '[REDACTED]');
  scrubbed = scrubbed.replace(/\b(AIza[0-9A-Za-z_-]{16,})/gi, '[REDACTED]');
  scrubbed = scrubbed.replace(/([?&](?:api_)?key=)[^&\s]+/gi, '$1[REDACTED]');
  return scrubbed;
}

/**
 * Basic SSRF guard for Hub outbound admin key verification URLs.
 */
export function isSafePublicHttpUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  let u;
  try {
    u = new URL(rawUrl);
  } catch (_) {
    return false;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  if (u.username || u.password) return false;
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host || host === 'localhost' || host.endsWith('.local') || host === '::1' || host === '::' || host.startsWith('::ffff:')) return false;
  if (/^(127\.|10\.|0\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(host)) {
    return false;
  }
  if (/^(fc|fd|fe80)/i.test(host)) return false;
  return true;
}

/**
 * Parses upstream models response body and extracts a sorted list of unique model IDs.
 */
export function extractModelIds(data) {
  if (!data) return [];
  let rawList = [];
  if (Array.isArray(data.data)) {
    rawList = data.data;
  } else if (Array.isArray(data.models)) {
    rawList = data.models;
  } else if (Array.isArray(data)) {
    rawList = data;
  }

  const modelSet = new Set();
  for (const item of rawList) {
    let id = null;
    if (typeof item === 'string') {
      id = item;
    } else if (item && typeof item === 'object') {
      if (item.id) id = String(item.id).replace(/^models\//, '');
      else if (item.name) id = item.name.replace(/^models\//, '');
      else if (item.model) id = item.model;
    }
    if (id && typeof id === 'string' && id.trim()) {
      modelSet.add(id.trim());
    }
  }

  return Array.from(modelSet).sort();
}
