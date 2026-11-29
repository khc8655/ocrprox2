import { onRequest as handle } from '../../../_hub/api/admin/model-catalog.js';
export async function onRequest(context) { return handle(context); }
export async function onRequestGet(context) { return handle(context); }
export async function onRequestPost(context) { return handle(context); }
export async function onRequestPut(context) { return handle(context); }
export async function onRequestPatch(context) { return handle(context); }
export async function onRequestDelete(context) { return handle(context); }
export async function onRequestOptions() { return new Response(null, { status: 204 }); }
