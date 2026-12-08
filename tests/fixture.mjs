import { PGlite } from '@electric-sql/pglite';
import { readFile } from 'node:fs/promises';
import { createHandler } from '../supabase/functions/monitor/handler.mjs';
import { passwordHash, toBase64 } from '../supabase/functions/monitor/security.mjs';

export const owner = '00000000-0000-0000-0000-000000000001';
export const other = '00000000-0000-0000-0000-000000000002';
export const origin = 'https://review.example';
export const project = 'https://fixture.supabase.co';
export const publicKey = 'sb_publishable_fixture';
export const deletePassword = 'isolated-test-password';
export const ingestKey = 'isolated-test-ingestion-not-a-secret';
const serviceKey = 'sandbox-service-only';
export const stamp = n => (1700000000000000n + BigInt(n)).toString();

export const databaseSetup = `
  create role anon;
  create role authenticated;
  create role service_role bypassrls;
  create schema auth;
  create table auth.users(id uuid primary key);
  create function auth.uid() returns uuid language sql as $$ select nullif(current_setting('request.jwt.claim.sub', true),'')::uuid $$;
  grant usage on schema auth to authenticated;
  create schema storage;
  create table storage.buckets(id text primary key,name text,public boolean,file_size_limit bigint);
  create table storage.objects(id uuid primary key default gen_random_uuid(),bucket_id text);
  alter table storage.objects enable row level security;
  grant usage on schema storage to anon, authenticated, service_role;
  grant select, insert, update, delete on storage.objects to anon, authenticated, service_role;
  insert into storage.buckets(id, name, public, file_size_limit)
    values ('monitor-history', 'monitor-history', false, 8388608);
`;

export const migration = new URL('../supabase/migrations/202612080001_monitor_storage.sql', import.meta.url);

export async function fixture({ ubidotsFetch, now } = {}) {
  const pg = new PGlite();
  const objects = new Map();
  const failures = { write: false, read: false, remove: false, corrupt: false };
  await pg.exec(databaseSetup);
  await pg.exec(await readFile(migration, 'utf8'));
  await pg.exec(await readFile(new URL('../supabase/migrations/202612080003_monitor_ubidots.sql', import.meta.url), 'utf8'));
  await pg.query('insert into auth.users values ($1), ($2)', [owner, other]);
  await pg.query('insert into monitor_private.administrators values ($1)', [owner]);
  const config = {
    url: project, publicKey, serviceKey, origins: [origin], ingestKey, ubidots: { spacing: 0, now },
    tokenKey: toBase64(new Uint8Array(32).fill(45)),
    deleteHash: await passwordHash(deletePassword, new Uint8Array(24).fill(18)),
  };

  const reply = (data, status = 200) => Response.json(data, { status });
  async function serviceFetch(url, init) {
    const request = new Request(url, init);
    if (new URL(url).origin === 'https://industrial.api.ubidots.com') {
      if (!ubidotsFetch) throw new Error('Unexpected provider request');
      return ubidotsFetch(request);
    }
    const { pathname } = new URL(url);
    const auth = request.headers.get('Authorization');
    if (pathname === '/auth/v1/user') {
      const id = { 'Bearer authorized-owner': owner, 'Bearer authorized-other': other }[auth];
      return id ? reply({ id }) : reply({ error: 'invalid' }, 401);
    }
    if (auth !== 'Bearer ' + serviceKey) return reply({}, 403);
    if (pathname.startsWith('/rest/v1/rpc/monitor_')) {
      const method = pathname.split('/').at(-1);
      const { subject, action, args } = await request.json();
      const { rows } = await pg.transaction(async tx => {
        await tx.exec('set local role service_role');
        if (!['monitor_read', 'monitor_write', 'monitor_ubidots'].includes(method)) throw new Error('Unknown fixture RPC');
        return tx.query('select public.' + method + '($1, $2, $3) as result', [subject, action, args]);
      });
      return reply(rows[0].result);
    }
    if (pathname === '/storage/v1/object/monitor-history' && request.method === 'DELETE') {
      if (failures.remove) return reply({}, 503);
      const { prefixes } = await request.json();
      for (const key of prefixes) objects.delete(key);
      return reply([]);
    }
    const key = pathname.replace('/storage/v1/object/monitor-history/', '');
    if (request.method === 'POST') {
      if (failures.write || objects.has(key)) return reply({}, 503);
      objects.set(key, new Uint8Array(await request.arrayBuffer()));
      return reply({ key });
    }
    if (failures.read) return reply({}, 503);
    if (!objects.has(key)) return reply({}, 404);
    const data = objects.get(key).slice();
    if (failures.corrupt) data[0] ^= 255;
    return new Response(data);
  }

  const handle = createHandler(config, serviceFetch);
  async function request(action, args = {}, identity = 'owner') {
    const headers = { Origin: origin, 'Content-Type': 'application/json' };
    if (identity === 'ingest') headers['X-Monitor-Ingest-Key'] = ingestKey;
    else if (identity) headers.Authorization = 'Bearer authorized-' + identity;
    const response = await handle(new Request(project + '/functions/v1/monitor', {
      method: 'POST', headers, body: JSON.stringify({ action, ...args }),
    }));
    return { status: response.status, body: await response.json() };
  }

  async function create(name, identity = 'owner', variables = ['alpha', 'beta', 'gamma']) {
    const { body, status } = await request('save-device', {
      name, label: name.toLowerCase(), token: 'fixture-token-' + name, variables,
    }, identity);
    if (status !== 200) throw new Error('fixture device: ' + JSON.stringify(body));
    return body.device;
  }

  function ingest(device, source, rows, user = owner) {
    return request('ingest', { owner: user, device, source, rows }, 'ingest');
  }

  return { pg, objects, failures, handle, request, create, ingest };
}
