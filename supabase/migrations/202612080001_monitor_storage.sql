begin;

create schema monitor_private;
revoke all on schema monitor_private from public, anon, authenticated;

-- Storage se aprovisiona desde el Dashboard o la API de Storage.
create function monitor_private.storage_configuration_error()
returns text language sql stable set search_path = '' as $$
  select case
    when not exists (
      select 1 from storage.buckets
      where id = 'monitor-history' and public is false and file_size_limit = 8388608
    ) then 'Crea el bucket privado monitor-history con un límite de 8 MiB desde Storage.'
    when not exists (
      select 1 from pg_class where oid = 'storage.objects'::regclass and relrowsecurity
    ) then 'storage.objects debe tener RLS habilitado.'
    when not exists (
      select 1 from pg_roles where rolname = 'service_role' and rolbypassrls
    ) then 'El rol de servicio de Storage debe tener su acceso de servidor estándar.'
    when exists (
      select 1 from pg_roles client
      cross join pg_roles elevated
      where client.rolname in ('anon', 'authenticated')
        and (elevated.rolsuper or elevated.rolbypassrls or elevated.oid = (
          select relowner from pg_class where oid = 'storage.objects'::regclass
        ))
        and pg_has_role(client.oid, elevated.oid, 'MEMBER')
    ) then 'Un rol cliente puede eludir las políticas de Storage.'
    -- Rechazar cualquier política permisiva aplicable, sin interpretar su predicado.
    when exists (
      select 1 from pg_policy p
      cross join lateral unnest(p.polroles) as target(role_oid)
      where p.polrelid = 'storage.objects'::regclass and p.polpermissive
        and case when target.role_oid = 0 then true else
          pg_has_role('anon', target.role_oid, 'MEMBER')
          or pg_has_role('authenticated', target.role_oid, 'MEMBER')
        end
    ) then 'Hay políticas permisivas de Storage aplicables a clientes. Revisa el proyecto antes de continuar.'
  end;
$$;

revoke all on function monitor_private.storage_configuration_error() from public, anon, authenticated;

do $storage_preflight$
declare
  problem text := monitor_private.storage_configuration_error();
begin
  if problem is not null then
    raise exception '%', problem;
  end if;
end
$storage_preflight$;

create table public.monitor_devices (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id),
  name text not null check (char_length(name) between 1 and 80),
  source_label text not null check (char_length(source_label) between 1 and 128),
  variables text[] not null check (
    array_ndims(variables) = 1 and cardinality(variables) = 3
    and variables[1] <> variables[2] and variables[1] <> variables[3] and variables[2] <> variables[3]
    and char_length(variables[1]) between 1 and 128 and char_length(variables[2]) between 1 and 128
    and char_length(variables[3]) between 1 and 128 and array_position(variables, null) is null
  ),
  configuration_state text not null default 'configured' check (configuration_state = 'configured'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (owner_id, id)
);

create table monitor_private.credentials (
  device_id uuid primary key,
  owner_id uuid not null,
  encrypted_token text not null,
  fingerprint text not null,
  foreign key (owner_id, device_id) references public.monitor_devices(owner_id, id) on delete cascade,
  unique (owner_id, fingerprint)
);

create table public.monitor_recent (
  device_id uuid not null references public.monitor_devices(id) on delete cascade,
  variable text collate "C" not null,
  time_us bigint not null,
  value_text text check (octet_length(value_text) <= 4096),
  primary key (device_id, variable, time_us)
);

create table public.monitor_blocks (
  path text primary key,
  device_id uuid not null references public.monitor_devices(id) on delete cascade,
  variable text collate "C" not null,
  start_us bigint not null,
  end_us bigint not null check (end_us >= start_us),
  records integer not null check (records between 1 and 1000),
  original_bytes integer not null check (original_bytes > 0),
  binary_bytes integer not null check (binary_bytes > 0),
  compressed_bytes integer not null check (compressed_bytes > 0),
  sha256 text not null check (sha256 ~ '^[a-f0-9]{64}$'),
  processed_job uuid
);
create index monitor_block_range on public.monitor_blocks(device_id, variable, end_us, start_us);

create table monitor_private.series (
  device_id uuid not null references public.monitor_devices(id) on delete cascade,
  variable text collate "C" not null,
  sealed_through bigint not null,
  primary key (device_id, variable)
);
create table monitor_private.suppressed (
  owner_id uuid not null references auth.users(id),
  device_id uuid not null,
  source_label text not null,
  source_fingerprint text not null,
  from_us bigint,
  to_us numeric(20,0) not null,
  check (from_us is null or from_us < to_us)
);
create index monitor_suppressed_source on monitor_private.suppressed(owner_id, source_label);

create table monitor_private.accounts (
  owner_id uuid primary key references auth.users(id),
  revision bigint not null default 0,
  last_sync timestamptz,
  theme text check (theme in ('auto', 'light', 'dark'))
);
create table monitor_private.administrators (
  owner_id uuid primary key references auth.users(id)
);
create table monitor_private.delete_attempts (
  owner_id uuid not null references auth.users(id),
  attempted_at timestamptz not null default now()
);
create index monitor_attempt_window on monitor_private.delete_attempts(owner_id, attempted_at);

create table monitor_private.deletions (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id),
  spec jsonb not null,
  revision bigint not null,
  created_at timestamptz not null default now(),
  status text not null default 'preview' check (status in ('preview', 'running', 'done')),
  blocks_processed integer not null default 0,
  finished_at timestamptz
);
create unique index monitor_one_deletion on monitor_private.deletions(owner_id) where status = 'running';

create table monitor_private.objects (
  path text primary key,
  owner_id uuid not null references auth.users(id),
  state text not null check (state in ('staged', 'discard', 'claimed')),
  available_at timestamptz not null
);
create index monitor_object_cleanup on monitor_private.objects(owner_id, available_at);
create table monitor_private.audit (
  id bigint generated always as identity primary key,
  owner_id uuid not null references auth.users(id),
  job_id uuid,
  event text not null,
  at timestamptz not null default now()
);

alter table public.monitor_devices enable row level security;
alter table public.monitor_recent enable row level security;
alter table public.monitor_blocks enable row level security;

-- Las RPC SECURITY DEFINER conservan el acceso del rol propietario de las tablas.
alter table monitor_private.credentials enable row level security;
alter table monitor_private.series enable row level security;
alter table monitor_private.suppressed enable row level security;
alter table monitor_private.accounts enable row level security;
alter table monitor_private.administrators enable row level security;
alter table monitor_private.delete_attempts enable row level security;
alter table monitor_private.deletions enable row level security;
alter table monitor_private.objects enable row level security;
alter table monitor_private.audit enable row level security;

revoke all on public.monitor_devices, public.monitor_recent, public.monitor_blocks from public, anon, authenticated;
grant select on public.monitor_devices, public.monitor_recent, public.monitor_blocks to authenticated;
create policy monitor_own_devices on public.monitor_devices for select to authenticated
  using (owner_id = (select auth.uid()));
create policy monitor_own_recent on public.monitor_recent for select to authenticated
  using (exists (select 1 from public.monitor_devices d where d.id = device_id));
create policy monitor_own_blocks on public.monitor_blocks for select to authenticated
  using (exists (select 1 from public.monitor_devices d where d.id = device_id));

create function monitor_private.matches(spec jsonb, id uuid, first_us bigint, last_us bigint)
returns boolean language sql immutable set search_path = '' as $$
  select (jsonb_array_length(spec->'ids') = 0 or (spec->'ids') ? id::text)
    and (spec->>'from' is null or last_us >= (spec->>'from')::bigint)
    and (spec->>'to' is null or first_us < (spec->>'to')::bigint);
$$;

create function monitor_private.block_info(b public.monitor_blocks)
returns jsonb language sql stable set search_path = '' as $$
  select to_jsonb(b) || jsonb_build_object('start_us', b.start_us::text, 'end_us', b.end_us::text);
$$;

create function public.monitor_read(subject uuid, action text, args jsonb)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  rev bigint := coalesce((select revision from monitor_private.accounts where owner_id = subject), 0);
  device uuid := (args->>'device')::uuid;
  from_us bigint := (args->>'from')::bigint;
  to_us bigint := (args->>'to')::bigint;
  after_us bigint := (args->>'after')::bigint;
  vars text[] := array(select jsonb_array_elements_text(coalesce(args->'variables', '[]'::jsonb)));
  running_job jsonb;
  result jsonb;
begin
  if device is not null and not exists(select 1 from public.monitor_devices where id = device and owner_id = subject) then
    return jsonb_build_object('error', 'device');
  end if;
  if action in ('history', 'count', 'archive_candidate', 'deletion_next')
    and monitor_private.storage_configuration_error() is not null then
    return jsonb_build_object('error', 'storage_configuration');
  end if;

  select jsonb_build_object('id', id, 'mode', spec->>'mode', 'blocksProcessed', blocks_processed)
    into running_job from monitor_private.deletions where owner_id = subject and status = 'running';

  case action
    when 'session' then
      select jsonb_build_object(
        'revision', rev::text,
        'devices', coalesce((select jsonb_agg(to_jsonb(d) - 'owner_id' order by d.created_at, d.id)
          from public.monitor_devices d where d.owner_id = subject), '[]'::jsonb),
        'admin', exists(select 1 from monitor_private.administrators where owner_id = subject),
        'theme', (select theme from monitor_private.accounts where owner_id = subject),
        'job', case when exists(select 1 from monitor_private.administrators where owner_id = subject) then running_job end
      ) into result;

    when 'statistics' then
      select jsonb_build_object(
        'devices', (select count(*) from public.monitor_devices where owner_id = subject),
        'recent', (select count(*) from public.monitor_recent r join public.monitor_devices d on d.id = r.device_id where d.owner_id = subject),
        'recentBytes', (select coalesce(sum(pg_column_size(r)), 0) from public.monitor_recent r join public.monitor_devices d on d.id = r.device_id where d.owner_id = subject),
        'blocks', count(*), 'archived', coalesce(sum(b.records), 0),
        'originalBytes', coalesce(sum(b.original_bytes), 0),
        'binaryBytes', coalesce(sum(b.binary_bytes), 0),
        'compressedBytes', coalesce(sum(b.compressed_bytes), 0),
        'databaseUsage', null, 'databaseAvailable', null, 'storageUsage', null, 'storageAvailable', null,
        'lastSync', (select last_sync from monitor_private.accounts where owner_id = subject)
      ) into result from public.monitor_blocks b join public.monitor_devices d on d.id = b.device_id
      where d.owner_id = subject;

    when 'variables' then
      if running_job is not null then return jsonb_build_object('error', 'busy'); end if;
      select jsonb_build_object('revision', rev::text, 'variables', coalesce(jsonb_agg(variable order by variable), '[]'::jsonb))
        into result from (
          select unnest(variables) as variable from public.monitor_devices where id = device
          union select variable from public.monitor_recent where device_id = device
          union select variable from public.monitor_blocks where device_id = device
        ) s;

    when 'history' then
      if running_job is not null then return jsonb_build_object('error', 'busy'); end if;
      select jsonb_build_object(
        'revision', rev::text,
        'recent', coalesce((select jsonb_agg(jsonb_build_object('variable', variable, 'timestamp', time_us::text, 'value', value_text)
          order by time_us, variable) from (
            select r.variable, r.time_us, r.value_text from unnest(vars) v(label)
            cross join lateral (
              select r.variable, r.time_us, r.value_text from public.monitor_recent r
              where r.device_id = device and r.variable = v.label
                and (from_us is null or r.time_us >= from_us) and (to_us is null or r.time_us < to_us)
                and (after_us is null or r.time_us > after_us)
              order by r.time_us limit 253
            ) r order by r.time_us, r.variable limit 253
          ) s), '[]'::jsonb),
        'blocks', coalesce((select jsonb_agg(info) from (
          select distinct on (b.variable) monitor_private.block_info(b) || jsonb_build_object('more',
            exists (select 1 from public.monitor_blocks later where later.device_id = b.device_id
              and later.variable = b.variable and later.end_us > b.end_us
              and (to_us is null or later.start_us < to_us))) as info
          from public.monitor_blocks b where b.device_id = device and b.variable = any(vars)
            and (from_us is null or b.end_us >= from_us) and (to_us is null or b.start_us < to_us)
            and (after_us is null or b.end_us > after_us)
          order by b.variable, b.end_us, b.start_us
        ) s), '[]'::jsonb)
      ) into result;

    when 'count' then
      if running_job is not null then return jsonb_build_object('error', 'busy'); end if;
      select jsonb_build_object(
        'revision', rev::text,
        'whole', (select count(*) from public.monitor_recent r where r.device_id = device and r.variable = any(vars)
          and (from_us is null or r.time_us >= from_us) and (to_us is null or r.time_us < to_us)) +
          coalesce(sum(b.records) filter (where (from_us is null or b.start_us >= from_us) and (to_us is null or b.end_us < to_us)), 0),
        'partial', coalesce(jsonb_agg(monitor_private.block_info(b)) filter (
          where (from_us is not null and b.start_us < from_us) or (to_us is not null and b.end_us >= to_us)
        ), '[]'::jsonb)
      ) into result from public.monitor_blocks b where b.device_id = device and b.variable = any(vars)
        and (from_us is null or b.end_us >= from_us) and (to_us is null or b.start_us < to_us);

    when 'archive_candidate' then
      if running_job is not null then return jsonb_build_object('error', 'busy'); end if;
      if not exists(select 1 from monitor_private.administrators where owner_id = subject) then
        return jsonb_build_object('error', 'admin');
      end if;
      with candidate as (
        select r.device_id, r.variable from public.monitor_recent r join public.monitor_devices d on d.id = r.device_id
        where d.owner_id = subject and (device is null or d.id = device) and r.time_us < to_us
        order by r.device_id, r.variable, r.time_us limit 1
      )
      select jsonb_build_object('revision', rev::text, 'device', c.device_id, 'variable', c.variable,
        'rows', (select jsonb_agg(jsonb_build_object('timestamp', time_us::text, 'value', value_text) order by time_us)
          from (select r.time_us, r.value_text from public.monitor_recent r
            where r.device_id = c.device_id and r.variable = c.variable and r.time_us < to_us
            order by r.time_us limit 1000) s))
        into result from candidate c;
      result := coalesce(result, jsonb_build_object('rows', '[]'::jsonb));

    when 'deletion_next' then
      if not exists(select 1 from monitor_private.administrators where owner_id = subject) then
        return jsonb_build_object('error', 'admin');
      end if;
      select jsonb_build_object('status', j.status, 'mode', j.spec->>'mode', 'blocksProcessed', j.blocks_processed,
        'range', j.spec, 'block', (select monitor_private.block_info(b) from public.monitor_blocks b
          join public.monitor_devices d on d.id = b.device_id where d.owner_id = subject
            and monitor_private.matches(j.spec, b.device_id, b.start_us, b.end_us)
            and b.processed_job is distinct from j.id order by b.path limit 1))
        into result from monitor_private.deletions j where j.owner_id = subject and j.id = (args->>'job')::uuid
          and j.status in ('running', 'done');
      result := coalesce(result, jsonb_build_object('error', 'job'));
    else
      result := jsonb_build_object('error', 'action');
  end case;
  return result;
end;
$$;

create function public.monitor_write(subject uuid, action text, args jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  rev bigint;
  device uuid := (args->>'device')::uuid;
  block jsonb := args->'block';
  job_id uuid := (args->>'job')::uuid;
  job monitor_private.deletions;
  spec jsonb := args->'scope';
  old public.monitor_blocks;
  row_count_value integer;
  archive_count integer;
  affected_devices integer;
  original_count bigint;
  current_max numeric;
  from_us bigint;
  to_us numeric;
  path_value text := args->>'path';
  now_us bigint := floor(extract(epoch from clock_timestamp()) * 1000000)::bigint;
  is_admin boolean := exists(select 1 from monitor_private.administrators where owner_id = subject);
begin
  insert into monitor_private.accounts(owner_id) values (subject) on conflict do nothing;
  select revision into rev from monitor_private.accounts where owner_id = subject for update;

  if device is not null and not exists(select 1 from public.monitor_devices where owner_id = subject and id = device) then
    return jsonb_build_object('error', 'device');
  end if;
  if action in ('archive', 'preview_delete', 'attempt_delete', 'start_delete', 'apply_delete') and not is_admin then
    return jsonb_build_object('error', 'admin');
  end if;
  if action in ('stage', 'claim_cleanup', 'archive', 'start_delete', 'apply_delete')
    and monitor_private.storage_configuration_error() is not null then
    return jsonb_build_object('error', 'storage_configuration');
  end if;
  if action in ('save_device', 'ingest', 'archive', 'preview_delete', 'theme') and exists(
    select 1 from monitor_private.deletions where owner_id = subject and status = 'running'
  ) then
    return jsonb_build_object('error', 'busy');
  end if;

  case action
    when 'theme' then
      update monitor_private.accounts set theme = args->>'theme' where owner_id = subject;
      return jsonb_build_object('ok', true);

    when 'save_device' then
      if args->>'fingerprint' is not null and exists(select 1 from monitor_private.credentials
        where owner_id = subject and fingerprint = args->>'fingerprint' and device_id is distinct from device) then
        return jsonb_build_object('error', 'token_duplicate');
      end if;
      if device is null then
        if args->>'encrypted' is null then return jsonb_build_object('error', 'token_required'); end if;
        insert into public.monitor_devices(owner_id, name, source_label, variables)
          values (subject, args->>'name', args->>'label', array(select jsonb_array_elements_text(args->'variables')))
          returning id into device;
      else
        if exists(select 1 from public.monitor_devices where id = device and source_label <> args->>'label')
          and (exists(select 1 from public.monitor_recent where device_id = device)
            or exists(select 1 from monitor_private.series where device_id = device)) then
          return jsonb_build_object('error', 'source_locked');
        end if;
        update public.monitor_devices set name = args->>'name', source_label = args->>'label',
          variables = array(select jsonb_array_elements_text(args->'variables')), updated_at = now()
          where id = device;
      end if;
      if args->>'encrypted' is not null then
        insert into monitor_private.credentials(device_id, owner_id, encrypted_token, fingerprint)
          values (device, subject, args->>'encrypted', args->>'fingerprint')
          on conflict (device_id) do update set encrypted_token = excluded.encrypted_token, fingerprint = excluded.fingerprint;
      end if;

    when 'ingest' then
      if not exists(select 1 from public.monitor_devices where id = device and source_label = args->>'source') then
        return jsonb_build_object('error', 'device');
      end if;
      if exists (select 1 from jsonb_to_recordset(args->'rows') x(variable text, "timestamp" bigint, value text)
        join public.monitor_devices d on d.id = device where not (x.variable = any(d.variables))) then
        return jsonb_build_object('error', 'variable');
      end if;
      if exists (select 1 from jsonb_to_recordset(args->'rows') x(variable text, "timestamp" bigint, value text)
        join monitor_private.credentials c on c.device_id = device and c.owner_id = subject
        join monitor_private.suppressed s on s.owner_id = subject and s.source_label = args->>'source'
          and (s.device_id = device or s.source_fingerprint = c.fingerprint)
        where (s.from_us is null or x."timestamp" >= s.from_us) and x."timestamp" < s.to_us) then
        return jsonb_build_object('error', 'suppressed');
      end if;
      if exists (select 1 from jsonb_to_recordset(args->'rows') x(variable text, "timestamp" bigint, value text)
        join monitor_private.series s on s.device_id = device and s.variable = x.variable
        where x."timestamp" <= s.sealed_through) then
        return jsonb_build_object('error', 'sealed');
      end if;
      if exists (select 1 from jsonb_to_recordset(args->'rows') x(variable text, "timestamp" bigint, value text)
        join public.monitor_recent r on r.device_id = device and r.variable = x.variable and r.time_us = x."timestamp"
        where r.value_text is distinct from x.value) then
        return jsonb_build_object('error', 'conflict');
      end if;
      insert into public.monitor_recent(device_id, variable, time_us, value_text)
        select device, variable, "timestamp", value from jsonb_to_recordset(args->'rows') x(variable text, "timestamp" bigint, value text)
        on conflict do nothing;
      get diagnostics row_count_value = row_count;
      update monitor_private.accounts set revision = revision + 1, last_sync = now() where owner_id = subject;
      return jsonb_build_object('inserted', row_count_value);

    when 'stage' then
      if path_value not like subject::text || '/%' then return jsonb_build_object('error', 'object'); end if;
      insert into monitor_private.objects values (path_value, subject, 'staged', now() + interval '1 hour');
      return jsonb_build_object('ok', true);

    when 'claim_cleanup' then
      select path into path_value from monitor_private.objects
        where owner_id = subject and available_at <= now() order by available_at, path limit 1 for update skip locked;
      if path_value is not null then
        update monitor_private.objects set state = 'claimed', available_at = now() + interval '5 minutes'
          where path = path_value;
      end if;
      return jsonb_build_object('path', path_value);

    when 'finish_cleanup' then
      delete from monitor_private.objects where path = path_value and owner_id = subject and state = 'claimed';
      return jsonb_build_object('ok', true);

    when 'archive' then
      if rev <> (args->>'revision')::bigint then return jsonb_build_object('error', 'stale'); end if;
      if not exists(select 1 from monitor_private.objects where path = block->>'path' and owner_id = subject
        and state = 'staged' and available_at > now()) then return jsonb_build_object('error', 'object'); end if;
      select count(*) into original_count from public.monitor_recent r where r.device_id = device and r.variable = block->>'variable'
        and r.time_us <= (block->>'end_us')::bigint;
      if original_count <> (block->>'records')::integer then return jsonb_build_object('error', 'stale'); end if;
      insert into public.monitor_blocks select * from jsonb_populate_record(null::public.monitor_blocks, block);
      delete from monitor_private.objects where path = block->>'path';
      insert into monitor_private.series values (device, block->>'variable', (block->>'end_us')::bigint)
        on conflict (device_id, variable) do update set sealed_through = greatest(monitor_private.series.sealed_through, excluded.sealed_through);
      delete from public.monitor_recent where device_id = device and variable = block->>'variable'
        and time_us <= (block->>'end_us')::bigint;

    when 'preview_delete' then
      if jsonb_array_length(spec->'ids') <> 0 and
        (select count(*) from public.monitor_devices where owner_id = subject and (spec->'ids') ? id::text)
          <> jsonb_array_length(spec->'ids') then return jsonb_build_object('error', 'device'); end if;
      select count(*) into affected_devices from public.monitor_devices d where d.owner_id = subject
        and monitor_private.matches(spec, d.id, null, null) is not false;
      select count(*) into original_count from public.monitor_recent r join public.monitor_devices d on d.id = r.device_id
        where d.owner_id = subject and monitor_private.matches(spec, r.device_id, r.time_us, r.time_us);
      select count(*), coalesce(sum(b.records), 0) into archive_count, current_max
        from public.monitor_blocks b join public.monitor_devices d on d.id = b.device_id where d.owner_id = subject
          and monitor_private.matches(spec, b.device_id, b.start_us, b.end_us);
      delete from monitor_private.deletions where owner_id = subject and status = 'preview'
        and created_at < now() - interval '10 minutes';
      insert into monitor_private.deletions(owner_id, spec, revision) values (subject, spec, rev) returning id into job_id;
      return jsonb_build_object('job', job_id, 'devices', affected_devices, 'recent', original_count,
        'blocks', archive_count, 'archivedUpperBound', current_max);

    when 'attempt_delete' then
      if not exists(select 1 from monitor_private.deletions where id = job_id and owner_id = subject
        and (status <> 'preview' or created_at > now() - interval '10 minutes')) then return jsonb_build_object('error', 'job'); end if;
      delete from monitor_private.delete_attempts where owner_id = subject and attempted_at <= now() - interval '15 minutes';
      if (select count(*) from monitor_private.delete_attempts where owner_id = subject) >= 5 then
        return jsonb_build_object('error', 'rate');
      end if;
      insert into monitor_private.delete_attempts(owner_id) values (subject);
      return jsonb_build_object('ok', true);

    when 'failed_delete' then
      insert into monitor_private.audit(owner_id, job_id, event) values (subject, job_id, 'password_rejected');
      return jsonb_build_object('ok', true);

    when 'start_delete' then
      select * into job from monitor_private.deletions where id = job_id and owner_id = subject;
      if not found then return jsonb_build_object('error', 'job'); end if;
      if job.status <> 'preview' then return jsonb_build_object('status', job.status); end if;
      if exists(select 1 from monitor_private.deletions where owner_id = subject and status = 'running') then
        return jsonb_build_object('error', 'busy');
      end if;
      if job.revision <> rev or job.created_at <= now() - interval '10 minutes' then return jsonb_build_object('error', 'stale'); end if;
      select greatest(now_us, coalesce(max(stamp)::numeric + 1, now_us)) into current_max from (
        select r.time_us as stamp from public.monitor_recent r join public.monitor_devices d on d.id = r.device_id
          where d.owner_id = subject
        union all
        select b.end_us from public.monitor_blocks b join public.monitor_devices d on d.id = b.device_id
          where d.owner_id = subject
      ) timestamps;
      update monitor_private.deletions j set status = 'running', spec = j.spec || jsonb_build_object('suppressUntil', current_max::text)
        where id = job_id;
      update monitor_private.accounts set revision = revision + 1 where owner_id = subject;
      insert into monitor_private.audit(owner_id, job_id, event) values (subject, job_id, 'deletion_authorized');
      return jsonb_build_object('status', 'running');

    when 'apply_delete' then
      select * into job from monitor_private.deletions where id = job_id and owner_id = subject;
      if not found or job.status = 'preview' then return jsonb_build_object('error', 'job'); end if;
      if job.status = 'done' then return jsonb_build_object('status', 'done', 'mode', job.spec->>'mode'); end if;
      spec := job.spec;
      if path_value is not null then
        select b.* into old from public.monitor_blocks b join public.monitor_devices d on d.id = b.device_id
          where d.owner_id = subject and b.path = path_value and b.processed_job is distinct from job.id
            and monitor_private.matches(spec, b.device_id, b.start_us, b.end_us);
        if not found then return jsonb_build_object('status', 'running', 'blocksProcessed', job.blocks_processed); end if;
        if block is not null and block <> 'null'::jsonb then
          if block->>'device_id' <> old.device_id::text or block->>'variable' <> old.variable
            or (block->>'start_us')::bigint < old.start_us or (block->>'end_us')::bigint > old.end_us
            or not exists(select 1 from monitor_private.objects where path = block->>'path' and owner_id = subject
              and state = 'staged' and available_at > now()) then return jsonb_build_object('error', 'object'); end if;
          insert into public.monitor_blocks select * from jsonb_populate_record(null::public.monitor_blocks,
            block || jsonb_build_object('processed_job', job_id));
          delete from monitor_private.objects where path = block->>'path';
        end if;
        delete from public.monitor_blocks where path = path_value;
        insert into monitor_private.objects values (path_value, subject, 'discard', now());
        update monitor_private.deletions set blocks_processed = blocks_processed + 1 where id = job_id;
        update monitor_private.accounts set revision = revision + 1 where owner_id = subject;
        return jsonb_build_object('status', 'running', 'blocksProcessed', job.blocks_processed + 1);
      end if;

      if exists(select 1 from public.monitor_blocks b join public.monitor_devices d on d.id = b.device_id
        where d.owner_id = subject and b.processed_job is distinct from job_id
          and monitor_private.matches(spec, b.device_id, b.start_us, b.end_us)) then return jsonb_build_object('error', 'busy'); end if;
      from_us := (spec->>'from')::bigint;
      to_us := coalesce((spec->>'to')::bigint, (spec->>'suppressUntil')::numeric);
      insert into monitor_private.suppressed(owner_id, device_id, source_label, source_fingerprint, from_us, to_us)
        select subject, d.id, d.source_label, c.fingerprint, from_us, to_us from public.monitor_devices d
          join monitor_private.credentials c on c.device_id = d.id
        where d.owner_id = subject and (jsonb_array_length(spec->'ids') = 0 or (spec->'ids') ? d.id::text);
      delete from public.monitor_recent r using public.monitor_devices d where r.device_id = d.id and d.owner_id = subject
        and monitor_private.matches(spec, d.id, r.time_us, r.time_us);
      if (spec->>'mode') in ('devices', 'reset') then
        delete from public.monitor_devices d where d.owner_id = subject
          and (jsonb_array_length(spec->'ids') = 0 or (spec->'ids') ? d.id::text);
      end if;
      if spec->>'mode' = 'reset' then
        update monitor_private.accounts set theme = null, last_sync = null where owner_id = subject;
      end if;
      update monitor_private.deletions set status = 'done', finished_at = now() where id = job_id;
      update monitor_private.accounts set revision = revision + 1 where owner_id = subject;
      insert into monitor_private.audit(owner_id, job_id, event) values (subject, job_id, 'deletion_completed');
      return jsonb_build_object('status', 'done', 'mode', spec->>'mode', 'blocksProcessed', job.blocks_processed);

    else
      return jsonb_build_object('error', 'action');
  end case;

  update monitor_private.accounts set revision = revision + 1 where owner_id = subject;
  return jsonb_build_object('ok', true, 'device', device);
end;
$$;

revoke all on function public.monitor_read(uuid, text, jsonb), public.monitor_write(uuid, text, jsonb) from public, anon, authenticated;
grant execute on function public.monitor_read(uuid, text, jsonb), public.monitor_write(uuid, text, jsonb) to service_role;
commit;
