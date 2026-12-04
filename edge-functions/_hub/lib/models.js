export function joinUpstreamUrl(baseUrl, path) {
if (!baseUrl || typeof baseUrl !== 'string') return '';
const base = baseUrl.trim().replace(/\/+$/, '');
let cleanPath = String(path || '').trim().replace(/^\/+/, '');
cleanPath = cleanPath.replace(/^v1\//, '');
if (!cleanPath) return base;
if (base.endsWith('/' + cleanPath)) return base;
const hasVersion = /\/v\d+[^/]*\//.test(base) ||
/\/v\d+(\.[^/]+)?(\/.*)?$/.test(base) ||
base.endsWith('/v1') ||
base.includes('/v1/') ||
base.includes('/endpoints/openapi');
return hasVersion ? `${base}/${cleanPath}` : `${base}/v1/${cleanPath}`;
}
export function resolveModelsUrl(baseUrl) {
if (!baseUrl || typeof baseUrl !== 'string') return '';
const trimmed = baseUrl.trim().replace(/\/+$/, '');
if (trimmed.endsWith('/models')) {
return trimmed;
}
if (trimmed.endsWith('/v1') || trimmed.includes('/openai') || trimmed.includes('/v1beta')) {
return `${trimmed}/models`;
}
const modelsPath = ['/v1', 'models'].join('/');
return `${trimmed}${modelsPath}`;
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
export function vertexGeminiIds(publisherModels) {
const ids = publisherModels.flatMap((model) => {
const id = typeof model?.name === 'string' && /^publishers\/google\/models\/(gemini-[^/]+)$/.exec(model.name)?.[1];
return id ? [`google/${id}`] : [];
});
return [...new Set(ids)].sort();
}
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
if (item.id) id = item.id;
else if (item.name) id = item.name.replace(/^models\//, '');
else if (item.model) id = item.model;
}
if (id && typeof id === 'string' && id.trim()) {
modelSet.add(id.trim());
}
}
return Array.from(modelSet).sort();
}