// An uncaught throw reaches the client as a bare 545, indistinguishable from a
// platform failure. Answer 503 with the error class instead; the message stays
// out because a parse error can quote stored keys.
export function guard(handle) {
  return async (context) => {
    try {
      return await handle(context);
    } catch (err) {
      console.error('[hub]', err?.name);
      return new Response(JSON.stringify({ ok: false, error: 'hub_internal_error', kind: err?.name || 'Error' }), {
        status: 503,
        headers: { 'content-type': 'application/json' },
      });
    }
  };
}
