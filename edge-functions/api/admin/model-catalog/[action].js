import { handleRoute } from '../../../_hub/api/admin/model-catalog.js';
import { guard } from '../../../_hub/lib/guard.js';
const run = guard(handleRoute);
export async function onRequest(context) { return run(context); }
export async function onRequestGet(context) { return run(context); }
export async function onRequestPost(context) { return run(context); }
export async function onRequestPut(context) { return run(context); }
export async function onRequestPatch(context) { return run(context); }
export async function onRequestDelete(context) { return run(context); }
export async function onRequestOptions() { return new Response(null, { status: 204 }); }
