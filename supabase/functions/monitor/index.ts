import { createHandler } from './handler.mjs';

Deno.serve(createHandler({
  url: Deno.env.get('SUPABASE_URL'),
  publicKey: Deno.env.get('SUPABASE_ANON_KEY'),
  serviceKey: Deno.env.get('SUPABASE_SERVICE_ROLE_KEY'),
  origins: (Deno.env.get('MONITOR_ALLOWED_ORIGINS') ?? '').split(',').map(origin => origin.trim()).filter(Boolean),
  tokenKey: Deno.env.get('MONITOR_TOKEN_KEY'),
  deleteHash: Deno.env.get('MONITOR_DELETE_PASSWORD_HASH'),
  ingestKey: Deno.env.get('MONITOR_INGEST_KEY'),
}));
