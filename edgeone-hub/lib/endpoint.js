// Shared by the console preview and the Hub probe. Go parity: internal/upstream/url.go.
export function resolveEndpoint(provider, name) {
  const ant = name === 'messages' && provider.anthropic_base_url;
  const base = String(ant || provider.base_url || '').trim();
  const override = String(provider.endpoint_urls?.[name] || provider.adapter_rules?.endpoint_urls?.[name] || '').trim();
  if (!base) return '';
  try {
    const url = new URL(base);
    const valid = u => ['http:', 'https:'].includes(u.protocol) && !u.username && !u.password;
    if (!valid(url) || /[#\\]/.test(base + override)) return '';
    if (override) {
      if (/^\/(?!\/)/.test(override)) return url.origin + override;
      return /^https?:\/\//i.test(override) && valid(new URL(override)) ? override : '';
    }
    if ((provider.auto_complete ?? provider.adapter_rules?.auto_complete) === false) return base;
    if (name === 'messages' && !ant && provider.id?.toLowerCase() === 'minimax') {
      return 'https://api.minimax' + (base.toLowerCase().includes('minimax.io') ? '.io' : 'i.com') + '/anthropic/v1/messages';
    }
    const path = name === 'chat' ? 'chat/completions' : name;
    const split = base.indexOf('?');
    const query = split < 0 ? '' : base.slice(split);
    const root = (split < 0 ? base : base.slice(0, split)).replace(/\/+$/, '');
    const suffix = /\/(chat\/completions|responses|messages|embeddings|rerank|ocr|models)$/;
    const clean = url.pathname.replace(/\/+$/, '');
    if (suffix.test(clean)) return root.replace(suffix, '') + '/' + path + query;
    const versioned = /\/v\d+[^/]*\/|\/v\d+(\.[^/]+)?$|\/endpoints\/openapi/.test(clean);
    return root + (versioned ? '/' : '/v1/') + path + query;
  } catch {
    return '';
  }
}
