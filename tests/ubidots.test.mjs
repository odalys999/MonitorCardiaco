import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture, other, owner, deletePassword, origin, project } from './fixture.mjs';

const now = 1_800_000_000_000;
const precise = '1.012345678901234567891';
const tokenA = 'fixture-read-A';
const tokenB = 'fixture-read-B';
const tokenC = 'fixture-read-C';
const keyFor = { medidor1: tokenA, medidor2: tokenB, medidor3: tokenC };

function provider() {
  const calls = [];
  const values = new Map();
  const failures = new Map();
  const queryFailures = new Map();
  const metadata = new Map([['medidor2', { variablesNumber: 3 }], ['medidor3', { variablesNumber: 0 }]]);
  const disconnected = new Set();
  const fetch = async request => {
    const url = new URL(request.url);
    const [, api, version, , label, variable] = url.pathname.split('/');
    const token = request.headers.get('X-Auth-Token');
    assert.equal(api, 'api');
    assert(!url.searchParams.has('token'));
    assert.equal(request.redirect, 'error');
    const start = url.searchParams.get('start');
    const size = Number(url.searchParams.get('page_size'));
    calls.push({ label, variable, start, end: url.searchParams.get('end'), size });
    const name = label.replace(/^~/, '');
    const authorized = keyFor[name] === token || (name === 'medidor1' && token === 'fixture-rotated')
      || (['medidor1', 'medidor2'].includes(name) && token === 'fixture-multiple')
      || (name === 'medidor1' && token === 'fixture-empty-unverified');
    if (version === 'v2.0') {
      return authorized && metadata.has(name)
        ? Response.json({ id: 'fixture-device-id-' + name, label: name, ...metadata.get(name) })
        : new Response(null, { status: 403 });
    }
    if (token === 'fixture-invalid') return new Response(null, { status: 401 });
    if (token === 'fixture-write-only') return new Response(null, { status: 403 });
    if (!authorized) return new Response(null, { status: 404 });
    if (disconnected.has(label)) throw new Error('fixture network unavailable');
    const failure = failures.get(label) ?? queryFailures.get(variable)?.(start !== null, size);
    if (failure) return new Response(null, { status: failure, headers: { 'Retry-After': '137' } });
    const table = token === 'fixture-empty-unverified' ? [] : values.get(label)?.[variable];
    if (!table) return new Response(null, { status: 404 });
    const from = Number(url.searchParams.get('start') ?? 0);
    const to = Number(url.searchParams.get('end') ?? now);
    const matching = table.filter(row => row.timestamp >= from && row.timestamp <= to)
      .toSorted((a, b) => b.timestamp - a.timestamp);
    const dots = matching.slice(0, size).map(dot => `{"timestamp":${dot.timestamp},"value":${dot.value}}`);
    // A returned pagination URL must never receive credentials.
    return new Response(`{"next":${matching.length > size ? '"https://invalid.example/a"' : 'null'},"results":[${dots}]}`);
  };
  return { fetch, calls, values, failures, queryFailures, disconnected };
}

test('Ubidots registration, encrypted isolation, bounded recovery and deletion protection', async t => {
  const source = provider();
  const { pg, request } = await fixture({ ubidotsFetch: source.fetch, now: () => now });
  t.after(() => pg.close());

  const connect = (token, identity = 'owner') => request('connect-ubidots', { name: 'Personalizado', token }, identity);
  assert.equal((await connect(tokenA, false)).status, 401);
  assert.equal(source.calls.length, 0);
  assert.equal((await connect('fixture-invalid')).body.error, 'ubidots_credentials');
  assert.equal((await connect('fixture-write-only')).body.error, 'ubidots_permission');
  assert.equal((await connect('fixture-unknown')).body.error, 'ubidots_device');
  assert.equal((await connect('fixture-empty-unverified')).body.error, 'ubidots_unconfirmed');
  assert.deepEqual((await request('session')).body.devices, []);

  source.values.set('medidor2', { bpm: [], beat: [], ppg: [] });
  const registeredB = await connect(tokenB);
  assert.equal(registeredB.status, 200, JSON.stringify(registeredB));
  assert.equal(registeredB.body.label, 'medidor2');
  assert.equal(registeredB.body.state, 'waiting');
  const b = registeredB.body.device;
  const registeredC = await connect(tokenC);
  assert.equal(registeredC.status, 200, JSON.stringify(registeredC));
  assert.equal(registeredC.body.label, 'medidor3');
  assert.equal(registeredC.body.state, 'waiting');
  const c = registeredC.body.device;
  source.values.set('medidor1', { bpm: [{ timestamp: now - 1000, value: '73' }],
    beat: [{ timestamp: now - 1000, value: '1' }],
    ppg: Array.from({ length: 65 }, (_, i) => ({ timestamp: now - 8000 + i * 100, value: precise })) });

  const ambiguous = await connect('fixture-multiple');
  assert.equal(ambiguous.status, 409);
  assert.equal(ambiguous.body.error, 'ubidots_ambiguous');
  assert.equal((await request('session')).body.devices.length, 2);

  source.disconnected.add('medidor1');
  const connection = await connect(tokenA);
  assert.equal(connection.body.error, 'ubidots_connection');
  assert.equal(source.calls.slice(-2).filter(call => call.label === 'medidor1' && call.variable === 'bpm').length, 2);
  source.disconnected.delete('medidor1');
  source.failures.set('medidor1', 429);
  const quota = await connect(tokenA);
  assert.deepEqual(quota, { status: 429, body: { error: 'ubidots_rate', retryAfter: 137 } });
  source.failures.delete('medidor1');
  const registeredA = await connect(tokenA);
  assert.equal(registeredA.status, 200, JSON.stringify(registeredA));
  assert.equal(registeredA.body.state, 'connected');
  assert.equal(registeredA.body.label, 'medidor1');
  const a = registeredA.body.device;
  assert.equal((await connect(tokenA)).body.error, 'ubidots_duplicate');
  const session = (await request('session')).body;
  assert.deepEqual(new Set(session.ubidots), new Set([a, b, c]));
  assert.deepEqual(session.devices.find(device => device.id === a).variables, ['bpm', 'beat', 'ppg']);
  assert(!JSON.stringify(session).includes(tokenA));
  assert(!JSON.stringify(session).includes('encrypted_token'));
  const details = await pg.query('select external_id from monitor_private.ubidots_sync where device_id = $1', [b]);
  assert.equal(details.rows[0].external_id, 'fixture-device-id-medidor2');
  const ciphertext = await pg.query('select encrypted_token from monitor_private.credentials where device_id = $1', [a]);
  assert.match(ciphertext.rows[0].encrypted_token, /^aes-gcm-hkdf\$/);
  assert(!ciphertext.rows[0].encrypted_token.includes(tokenA));
  assert.equal((await request('sync-ubidots', { device: a }, 'other')).status, 404);
  assert.deepEqual((await request('session', {}, 'other')).body.ubidots, []);
  await pg.exec('set role authenticated');
  await assert.rejects(pg.query("select public.monitor_ubidots($1, 'claim', '{}')", [owner]), /permission denied/);
  await pg.exec('reset role');

  const allow = device => pg.query("update monitor_private.ubidots_sync set eligible_at = '-infinity' where device_id = $1", [device]);
  const sync = device => request('sync-ubidots', { device });
  assert.deepEqual((await sync(b)).body.rows, []);
  source.values.set('medidor2', { bpm: [{ timestamp: now - 300, value: '62' }] });
  await allow(b);
  assert.deepEqual((await sync(b)).body.rows.map(row => row.value), ['62']);
  const otherValidation = await request('validate-ubidots', { device: a }, 'other');
  assert.equal(otherValidation.status, 404);
  const validation = await request('validate-ubidots', { device: a });
  assert.deepEqual(validation, { status: 200, body: { label: 'medidor1', state: 'connected' } });
  const queued = await request('validate-ubidots', { device: a });
  assert.equal(queued.body.error, 'ubidots_wait');
  await allow(a);
  const syncStart = source.calls.length;
  const first = await sync(a);
  assert(source.calls.slice(syncStart).every(call => call.label === 'medidor1'));

  assert.equal(first.status, 200, JSON.stringify(first));
  assert(first.body.pending);
  assert(first.body.rows.some(row => row.value === precise));
  assert.equal((await sync(a)).body.skipped, true);

  await allow(a);
  source.failures.set('medidor1', 429);
  const limited = await sync(a);
  assert.equal(limited.body.problem, 'ubidots_rate');
  assert.equal(limited.body.retryAfter, 137);
  source.failures.delete('medidor1');
  await allow(a);
  source.failures.set('medidor1', 503);
  assert.equal((await sync(a)).body.problem, 'ubidots_connection');
  source.failures.delete('medidor1');
  await allow(a);
  assert((await sync(a)).body.pending);
  await allow(a);
  assert.equal((await sync(a)).body.pending, false);
  const resume = await request('sync-ubidots', { device: a, snapshot: true });
  assert.equal(resume.status, 200, JSON.stringify(resume));
  assert(resume.body.skipped);
  assert.equal(resume.body.rows.length, 67);
  await allow(a);
  assert.equal((await sync(a)).status, 200);

  const recent = await pg.query("select count(*)::int as n from public.monitor_recent where device_id = $1", [a]);
  assert.equal(recent.rows[0].n, 67);
  assert.equal((await pg.query("select count(*)::int as n from public.monitor_recent where device_id = $1", [b])).rows[0].n, 1);
  assert(source.calls.some(call => call.variable === 'ppg' && Number(call.end) < now));
  assert(source.calls.some(call => call.variable === 'bpm' && Number(call.start) > now - 200_000));

  const job = (await request('preview-delete', { mode: 'devices', ids: [a] })).body.job;
  assert.equal((await request('start-delete', { job, password: deletePassword, confirmation: 'ELIMINAR' })).status, 200);
  assert.equal((await request('delete-step', { job })).body.status, 'done');
  const reconnected = await connect('fixture-rotated');
  assert.equal(reconnected.status, 200, JSON.stringify(reconnected));
  const fresh = reconnected.body.device;
  assert.deepEqual((await sync(fresh)).body.rows, []);
  assert.equal((await pg.query("select count(*)::int as n from public.monitor_recent where device_id = $1", [fresh])).rows[0].n, 0);
});

test('cancelling detection stops provider probes and leaves no device', async t => {
  const controller = new AbortController();
  let requests = 0;
  const { pg, handle, request } = await fixture({ ubidotsFetch() {
    requests++;
    controller.abort();
    return new Response(null, { status: 404 });
  } });
  t.after(() => pg.close());
  const result = await handle(new Request(project + '/functions/v1/monitor', {
    method: 'POST', headers: { Origin: origin, Authorization: 'Bearer authorized-owner', 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'connect-ubidots', name: 'Cancelado', token: tokenA }), signal: controller.signal,
  }));
  assert.equal((await result.json()).error, 'ubidots_connection');
  assert.equal(requests, 1);
  assert.deepEqual((await request('session')).body.devices, []);
});

test('sync distinguishes HTTP failures per variable and keeps the history cursor after a successful recent read', async t => {
  const source = provider();
  let currentTime = now;
  const { pg, request } = await fixture({ ubidotsFetch: source.fetch, now: () => currentTime });
  t.after(() => pg.close());

  const initial = { timestamp: now - 1000, value: '76' };
  const dots = { bpm: [initial], beat: [{ ...initial, value: '1' }], ppg: [{ ...initial, value: precise }] };
  source.values.set('medidor1', dots);
  const connect = (token, name) => request('connect-ubidots', { name, token });
  const registered = await connect(tokenA, 'Medidor 1');
  assert.equal(registered.status, 200, JSON.stringify(registered));
  const device = registered.body.device;
  const allow = id => pg.query("update monitor_private.ubidots_sync set eligible_at = '-infinity' where device_id = $1", [id]);
  const sync = id => request('sync-ubidots', { device: id });
  const cursors = async () => (await pg.query('select cursors from monitor_private.ubidots_sync where device_id = $1', [device])).rows[0].cursors;
  assert.equal((await sync(device)).body.rows.length, 3);
  const first = await cursors();

  currentTime += 60_000;
  dots.bpm.push({ timestamp: now - 500, value: '77' });
  dots.ppg.push({ timestamp: now - 300, value: '2.4' });
  source.queryFailures.set('bpm', ranged => ranged ? 403 : null);
  source.queryFailures.set('beat', () => 404);
  await allow(device);
  const limited = await sync(device);
  assert.equal(limited.body.problem, undefined);
  assert(limited.body.pending);
  assert(limited.body.rows.some(row => row.variable === 'bpm' && row.value === '77'));
  assert(limited.body.rows.some(row => row.variable === 'ppg' && row.value === '2.4'));
  assert.deepEqual(limited.body.issues, [
    { code: 'ubidots_recent_only', variable: 'bpm' },
    { code: 'ubidots_not_found', variable: 'beat' },
  ]);
  let saved = await cursors();
  assert.deepEqual(saved.bpm, first.bpm);
  assert.deepEqual(saved.beat, first.beat);
  assert.equal(saved.ppg.completed, currentTime);

  source.queryFailures.set('bpm', (_ranged, size) => size > 1 ? 403 : null);
  dots.bpm.push({ timestamp: now - 250, value: '78' });
  await allow(device);
  const single = await sync(device);
  assert(single.body.rows.some(row => row.variable === 'bpm' && row.value === '78'));
  assert.deepEqual((await cursors()).bpm, first.bpm);

  source.queryFailures.set('bpm', () => 403);
  dots.ppg.push({ timestamp: now - 200, value: precise });
  await allow(device);
  const refused = await sync(device);
  assert.equal(refused.body.problem, 'ubidots_permission');
  assert(!refused.body.rows.some(row => row.variable === 'bpm'));
  assert(refused.body.rows.some(row => row.variable === 'ppg' && row.timestamp === String(BigInt(now - 200) * 1000n)));
  assert.deepEqual(refused.body.issues, [
    { code: 'ubidots_permission', variable: 'bpm' },
    { code: 'ubidots_not_found', variable: 'beat' },
  ]);

  source.queryFailures.set('bpm', () => 401);
  await allow(device);
  let mark = source.calls.length;
  const invalid = await sync(device);
  assert.equal(invalid.body.problem, 'ubidots_credentials');
  assert.equal(source.calls.length - mark, 1);
  assert.deepEqual(invalid.body.rows, []);

  source.queryFailures.set('bpm', () => 404);
  source.queryFailures.set('ppg', () => 404);
  await allow(device);
  mark = source.calls.length;
  const missing = await sync(device);
  assert.equal(missing.body.problem, 'ubidots_not_found');
  assert.equal(missing.body.issues.length, 3);
  assert(source.calls.slice(mark, mark + 3).every(call => call.start !== null));
  assert.deepEqual(missing.body.rows, []);

  source.queryFailures.clear();
  const noVariables = await connect(tokenC, 'Medidor sin variables');
  assert.deepEqual((await sync(noVariables.body.device)).body.issues, [{ code: 'ubidots_variables_pending' }]);
  source.values.set('medidor2', { bpm: [], beat: [], ppg: [] });
  const noData = await connect(tokenB, 'Medidor sin datos');
  const empty = await sync(noData.body.device);
  assert.deepEqual(empty.body.rows, []);
  assert.deepEqual(empty.body.issues, []);
  assert.equal(empty.body.problem, undefined);
});
