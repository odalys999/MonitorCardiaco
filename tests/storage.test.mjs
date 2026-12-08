import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { databaseSetup, deletePassword, fixture, migration, origin, other, owner, project, stamp } from './fixture.mjs';

const alpha = (time, value = '1.000123456789123456789') => ({ variable: 'alpha', timestamp: stamp(time), value });
const selection = device => ({ device, variables: ['alpha', 'beta', 'gamma'] });
const scope = (mode, ids = []) => ({ mode, ids });

test('Storage preflight rejects missing bucket or permissive client policies', async t => {
  const sql = await readFile(migration, 'utf8');
  for (const [name, setup, expected] of [
    ['missing bucket', "update storage.buckets set id = 'other-bucket'", /Crea el bucket privado/],
    ['PUBLIC policy', 'create policy fixture_public on storage.objects to public using (true)', /políticas permisivas/],
    ['inherited policy', `create role storage_reader; grant storage_reader to authenticated;
      create policy fixture_inherited on storage.objects for select to storage_reader using (true)`, /políticas permisivas/],
    ['permissive policy on another bucket',
      "create policy fixture_other on storage.objects to anon using (bucket_id = 'other-bucket')", /políticas permisivas/],
  ]) {
    await t.test(name, async () => {
      const pg = new PGlite();
      try {
        await pg.exec(databaseSetup);
        await pg.exec(setup);
        await assert.rejects(pg.exec(sql), expected);
        await pg.exec('rollback');
        assert.equal((await pg.query("select to_regnamespace('monitor_private') as installed")).rows[0].installed, null);
      } finally {
        await pg.close();
      }
    });
  }
  await t.test('migration role can read Storage metadata without owning storage.objects', async () => {
    const pg = new PGlite();
    try {
      await pg.exec(databaseSetup);
      await pg.exec(`
        create role fixture_storage_owner;
        create role fixture_deployer;
        alter table storage.objects owner to fixture_storage_owner;
        grant create on database postgres to fixture_deployer;
        grant usage, create on schema public to fixture_deployer;
        grant usage on schema auth, storage to fixture_deployer;
        grant references on auth.users to fixture_deployer;
        grant select on storage.buckets to fixture_deployer;
        set role fixture_deployer;
      `);
      assert.equal((await pg.query(`select pg_has_role(current_user, relowner, 'USAGE') as can_manage
        from pg_class where oid = 'storage.objects'::regclass`)).rows[0].can_manage, false);
      await pg.exec(sql);
      assert.equal((await pg.query('select monitor_private.storage_configuration_error() as problem')).rows[0].problem, null);
      const { rows: privateTables } = await pg.query(`
        select relname, relrowsecurity, relforcerowsecurity from pg_class
        where relnamespace = 'monitor_private'::regnamespace and relkind = 'r' order by relname
      `);
      assert.deepEqual(privateTables.map(row => row.relname), [
        'accounts', 'administrators', 'audit', 'credentials', 'delete_attempts',
        'deletions', 'objects', 'series', 'suppressed',
      ]);
      assert(privateTables.every(row => row.relrowsecurity && !row.relforcerowsecurity));

      await pg.exec('reset role');
      await pg.query('insert into auth.users values ($1)', [owner]);
      await pg.exec('set role service_role');
      const write = await pg.query("select public.monitor_write($1, 'theme', '{\"theme\":\"dark\"}') as result", [owner]);
      assert.equal(write.rows[0].result.ok, true);
      const read = await pg.query("select public.monitor_read($1, 'session', '{}') as result", [owner]);
      assert.equal(read.rows[0].result.theme, 'dark');
      await assert.rejects(pg.query('select * from monitor_private.accounts'), /permission denied/);

      await pg.exec(`
        reset role;
        create role fixture_rls_probe;
        grant usage on schema monitor_private to fixture_rls_probe;
        grant select, insert on monitor_private.accounts to fixture_rls_probe;
        set role fixture_rls_probe;
      `);
      assert.deepEqual((await pg.query('select theme from monitor_private.accounts')).rows, []);
      await assert.rejects(pg.query('insert into monitor_private.accounts(owner_id) values ($1)', [other]), /row-level security/);
    } finally {
      await pg.close();
    }
  });
});

test('Edge suspends archive, history, and cleanup if Storage gains a client policy', async t => {
  const { pg, request, create, ingest, objects } = await fixture();
  t.after(() => pg.close());
  const device = await create('Alpha');
  assert.equal((await ingest(device, 'alpha', [alpha(1)])).body.inserted, 1);
  await pg.exec('create policy fixture_public on storage.objects to public using (true)');
  for (const [action, args] of [
    ['history', selection(device)],
    ['count', selection(device)],
    ['archive', { to: stamp(2) }],
    ['cleanup', {}],
  ]) {
    assert.deepEqual(await request(action, args), { status: 503, body: { error: 'storage_configuration' } });
  }
  assert.equal(objects.size, 0);
  assert.equal((await request('statistics')).body.recent, 1);
});

test('migration, isolation, hybrid pagination, failures, and five administrative deletions', async t => {
  const db = await fixture();
  t.after(() => db.pg.close());
  const { pg, request, create, ingest, objects, failures, handle } = db;
  const a = await create('Alpha');
  const b = await create('Beta');
  const c = await create('Gamma', 'other');
  assert.equal((await request('session', {}, false)).status, 401);
  assert.equal((await request('history', selection(a), 'other')).status, 404);
  assert.equal((await request('preview-delete', scope('all'), 'other')).status, 403);
  assert.equal((await request('archive', { to: stamp(999) }, 'other')).status, 403);
  assert.equal((await request('ingest', { owner, device: a, source: 'alpha', rows: [alpha(1)] })).status, 400);
  assert.equal((await handle(new Request(project + '/functions/v1/monitor', { method: 'OPTIONS', headers: { Origin: 'https://foreign.example' } }))).status, 403);
  assert.equal((await handle(new Request(project + '/functions/v1/monitor', { method: 'OPTIONS', headers: { Origin: origin } }))).status, 204);
  assert.equal((await request('save-device', { name: 'Duplicate', label: 'other', token: 'fixture-token-Alpha',
    variables: ['alpha', 'beta', 'gamma'] })).body.error, 'token_duplicate');
  const account = (await request('session')).body;
  assert.deepEqual(account.devices.map(row => row.name), ['Alpha', 'Beta']);
  assert(!JSON.stringify(account).includes('fixture-token'));
  assert.deepEqual(account.devices[0].variables, ['alpha', 'beta', 'gamma']);

  await pg.exec("set role service_role; insert into storage.objects(bucket_id) values ('monitor-history')");
  assert.deepEqual((await pg.query('select bucket_id from storage.objects')).rows, [{ bucket_id: 'monitor-history' }]);
  await pg.exec('reset role');
  for (const role of ['anon', 'authenticated']) {
    await pg.exec('set role ' + role);
    assert.deepEqual((await pg.query('select bucket_id from storage.objects')).rows, []);
    await assert.rejects(pg.query("insert into storage.objects(bucket_id) values ('monitor-history')"), /row-level security/);
    assert.deepEqual((await pg.query('update storage.objects set bucket_id = bucket_id returning id')).rows, []);
    assert.deepEqual((await pg.query('delete from storage.objects returning id')).rows, []);
    await pg.exec('reset role');
  }
  await pg.exec(`set role authenticated; set request.jwt.claim.sub = '${other}';`);
  assert.deepEqual((await pg.query('select id from public.monitor_devices')).rows, [{ id: c }]);
  await assert.rejects(pg.query("select public.monitor_read($1,'session','{}')", [owner]), /permission denied/);
  await assert.rejects(pg.query('select encrypted_token from monitor_private.credentials'), /permission denied/);
  await assert.rejects(pg.query('delete from public.monitor_devices'), /permission denied/);
  await pg.exec('reset role;');

  const many = Array.from({ length: 1300 }, (_, index) => alpha(index * 2));
  assert.equal((await ingest(a, 'alpha', many.slice(0, 1000))).body.inserted, 1000);
  assert.equal((await ingest(a, 'alpha', many.slice(1000))).body.inserted, 300);
  assert.equal((await ingest(a, 'alpha', [alpha(6), alpha(6)])).body.inserted, 0);
  assert.equal((await ingest(a, 'alpha', [alpha(6, 'false')])).body.error, 'conflict');
  assert.equal((await ingest(a, 'alpha', [{ ...alpha(20), variable: 'not-configured' }])).body.error, 'variable');
  assert.equal((await ingest(a, 'wrong', [alpha(12)])).status, 404);
  assert.equal((await ingest(a, 'alpha', [{ ...alpha(498, null), variable: 'beta' }, { ...alpha(501, '"preserve"'), variable: 'gamma' }])).body.inserted, 2);
  assert.equal((await ingest(b, 'beta', [alpha(1, 'true')])).body.inserted, 1);
  assert.equal((await ingest(c, 'gamma', [alpha(2, 'false')], other)).body.inserted, 1);

  await pg.exec(`set role authenticated; set request.jwt.claim.sub = '${other}';`);
  assert.deepEqual((await pg.query('select device_id from public.monitor_recent')).rows, [{ device_id: c }]);
  await pg.exec('reset role;');

  failures.write = true;
  assert.equal((await request('archive', { device: a, to: stamp(2400) })).status, 503);
  failures.write = false;
  failures.corrupt = true;
  assert.equal((await request('archive', { device: a, to: stamp(2400) })).body.error, 'integrity');
  failures.corrupt = false;
  assert.equal((await request('statistics')).body.recent, 1303);
  await pg.exec("update monitor_private.objects set available_at = now() - interval '1 minute'");
  assert.equal((await request('cleanup')).body.removed, 2);
  for (const count of [1000, 200, 1, 1]) {
    assert.equal((await request('archive', { device: a, to: stamp(2400) })).body.archived, count);
  }
  assert.equal(objects.size, 4);
  await pg.exec(`set role authenticated; set request.jwt.claim.sub = '${other}';`);
  assert.equal((await pg.query('select * from public.monitor_blocks')).rows.length, 0);
  await pg.exec('reset role;');

  assert.equal((await ingest(a, 'alpha', [alpha(10)])).body.error, 'sealed');
  let after = null;
  let revision;
  let pages = 0;
  const records = [];
  do {
    const { status, body } = await request('history', { ...selection(a), after, revision });
    assert.equal(status, 200);
    revision = body.revision;
    records.push(...body.rows);
    after = body.next;
    assert(++pages < 16);
  } while (after !== null);
  assert.equal(records.length, 1302);
  assert.equal(records.filter(row => row.tier === 'recent').length, 100);
  assert.equal(new Set(records.map(row => row.variable + ':' + row.timestamp)).size, records.length);
  assert(records.some(row => row.value === null));
  assert.equal(records[0].value, '1.000123456789123456789');
  assert.equal((await request('count', { ...selection(a), from: stamp(499), to: stamp(504) })).body.total, 3);

  failures.corrupt = true;
  assert.equal((await request('history', selection(a))).body.error, 'integrity');
  failures.corrupt = false;

  const wrong = (await request('preview-delete', scope('all'))).body.job;
  for (let index = 0; index < 5; index++) {
    assert.equal((await request('start-delete', { job: wrong, confirmation: 'ELIMINAR', password: 'incorrect' })).body.error, 'password');
  }
  assert.equal((await request('start-delete', { job: wrong, confirmation: 'ELIMINAR', password: deletePassword })).status, 429);
  assert.equal((await request('delete-step', { job: wrong })).status, 404);
  assert.equal((await request('statistics')).body.archived, 1202);
  await pg.exec("update monitor_private.delete_attempts set attempted_at = now() - interval '16 minutes'");

  async function approve(plan, expectedRecent) {
    const { body } = await request('preview-delete', plan);
    assert.equal(body.recent, expectedRecent);
    const args = { job: body.job, confirmation: 'ELIMINAR', password: deletePassword };
    assert.equal((await request('start-delete', args, 'other')).status, 403);
    assert.equal((await request('start-delete', { ...args, confirmation: 'oops' })).status, 400);
    assert.equal((await request('start-delete', args)).body.status, 'running');
    return args.job;
  }

  async function finish(job, mode) {
    let result;
    let attempts = 0;
    do {
      const response = await request('delete-step', { job });
      assert.equal(response.status, 200, JSON.stringify(response.body));
      result = response.body;
      assert(++attempts < 16);
    } while (result.status === 'running');
    assert.equal(result.status, 'done');
    assert.equal(result.mode, mode);
    assert.equal((await request('delete-step', { job })).body.status, 'done');
  }

  const ranged = await approve({ ...scope('range', [a]), from: stamp(500), to: stamp(501) }, 0);
  assert.equal((await request('history', selection(a))).body.error, 'busy');
  assert.equal((await request('session')).body.job.id, ranged);
  failures.read = true;
  assert.equal((await request('delete-step', { job: ranged })).body.error, 'integrity');
  assert.equal((await request('session')).body.job.blocksProcessed, 0);
  failures.read = false;
  failures.remove = true;
  await finish(ranged, 'range');
  assert.equal((await request('count', selection(a))).body.total, 1301);
  assert.equal((await request('count', { ...selection(a), from: stamp(500), to: stamp(501) })).body.total, 0);
  assert.equal((await ingest(a, 'alpha', [alpha(500)])).body.error, 'suppressed');
  failures.remove = false;
  await pg.exec("update monitor_private.objects set available_at = now() - interval '1 minute' where state = 'claimed'");
  assert.equal((await request('cleanup')).body.removed, 1);

  const one = await approve(scope('device', [a]), 100);
  await finish(one, 'device');
  assert.equal((await request('count', selection(a))).body.total, 0);
  assert.equal((await request('count', selection(b))).body.total, 1);
  assert.equal((await request('session')).body.devices.length, 2);

  const all = await approve(scope('all'), 1);
  await finish(all, 'all');
  assert.equal((await request('statistics')).body.recent, 0);
  assert.equal((await request('session')).body.devices.length, 2);
  assert.equal((await pg.query('select count(*)::int as total from monitor_private.credentials where owner_id = $1', [owner])).rows[0].total, 2);

  const devices = await approve(scope('devices', [a]), 0);
  await finish(devices, 'devices');
  assert.deepEqual((await request('session')).body.devices.map(row => row.id), [b]);
  assert.equal((await pg.query('select count(*)::int as total from monitor_private.credentials where owner_id = $1', [owner])).rows[0].total, 1);

  await request('theme', { theme: 'light' });
  const reset = await approve(scope('reset'), 0);
  await finish(reset, 'reset');
  const snapshot = (await request('session')).body;
  assert(snapshot.admin);
  assert.equal(snapshot.theme, null);
  assert.equal(snapshot.devices.length, 0);
  assert.equal(objects.size, 0);
  assert.equal((await request('count', selection(c), 'other')).body.total, 1);
  assert.equal((await pg.query('select count(*)::int as total from monitor_private.credentials where owner_id = $1', [owner])).rows[0].total, 0);
  const audit = (await pg.query('select event, count(*)::int from monitor_private.audit group by event order by event')).rows;
  assert.deepEqual(audit.map(({ count }) => count), [5, 5, 5]);
});
