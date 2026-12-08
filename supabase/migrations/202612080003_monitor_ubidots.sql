begin;

create table monitor_private.ubidots_sync (
  device_id uuid primary key references public.monitor_devices(id) on delete cascade,
  source_label text not null,
  external_id text,
  cursors jsonb not null default '{}',
  lease uuid,
  eligible_at timestamptz not null default '-infinity'
);
alter table monitor_private.ubidots_sync enable row level security;
revoke all on monitor_private.ubidots_sync from public, anon, authenticated, service_role;

create function public.monitor_ubidots(subject uuid, action text, args jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  device uuid := (args->>'device')::uuid;
  source text := args->>'source';
  series text := args->>'variable';
  sync monitor_private.ubidots_sync;
  credential monitor_private.credentials;
  result jsonb;
  accepted jsonb;
  inserts jsonb;
  conflicts boolean;
  snapshot jsonb := '[]';
  now_time timestamptz;
begin
  if action = 'list' then
    return coalesce((select jsonb_agg(s.device_id) from monitor_private.ubidots_sync s
      join public.monitor_devices d on d.id = s.device_id and d.source_label = s.source_label
      where d.owner_id = subject and d.variables = array['bpm', 'beat', 'ppg']), '[]');
  end if;

  if action = 'connect' then
    insert into monitor_private.accounts(owner_id) values (subject) on conflict do nothing;
  end if;
  perform 1 from monitor_private.accounts where owner_id = subject for update;
  if action <> 'finish' and exists(select 1 from monitor_private.deletions
    where owner_id = subject and status = 'running') then
    return '{"error":"busy"}';
  end if;

  if action = 'rename' then
    select jsonb_build_object('device', d.id, 'name', args->>'name', 'label', d.source_label,
      'variables', d.variables) into result
    from public.monitor_devices d where d.id = device and d.owner_id = subject;
    if not found then return '{"error":"device"}'; end if;
    return public.monitor_write(subject, 'save_device', result);
  end if;

  if action = 'connect' then
    if exists(select 1 from public.monitor_devices d where d.owner_id = subject
      and d.source_label = source and d.id is distinct from device) then
      return '{"error":"ubidots_duplicate"}';
    end if;
    if device is not null and exists (select 1 from monitor_private.ubidots_sync s
      join public.monitor_devices d on d.id = s.device_id
      where s.device_id = device and d.owner_id = subject and (s.source_label <> source
        or (s.external_id is not null and args->>'externalId' is not null and s.external_id <> args->>'externalId'))) then
      return '{"error":"source_locked"}';
    end if;
    result := public.monitor_write(subject, 'save_device', jsonb_build_object(
      'device', device, 'name', args->>'name', 'label', source,
      'variables', array['bpm', 'beat', 'ppg'], 'encrypted', args->>'encrypted', 'fingerprint', args->>'fingerprint'));
    if result ? 'error' then return result; end if;
    insert into monitor_private.ubidots_sync as existing(device_id, source_label, external_id)
    values ((result->>'device')::uuid, source, args->>'externalId')
    on conflict (device_id) do update set external_id = coalesce(excluded.external_id, existing.external_id),
      lease = null, eligible_at = '-infinity';
    return result;
  end if;

  select s.* into sync from monitor_private.ubidots_sync s
    join public.monitor_devices d on d.id = s.device_id and d.source_label = s.source_label
    where s.device_id = device and d.owner_id = subject and d.variables = array['bpm', 'beat', 'ppg']
    for update of s;
  if not found then return '{"error":"device"}'; end if;
  now_time := clock_timestamp();

  if action = 'claim' then
    if args->'snapshot' = 'true'::jsonb then
      select coalesce(jsonb_agg(jsonb_build_object('variable', recent.variable,
        'timestamp', recent.time_us::text, 'value', recent.value_text)), '[]') into snapshot
      from unnest(array['bpm', 'beat', 'ppg']) as vars(variable)
      cross join lateral (select r.variable, r.time_us, r.value_text from public.monitor_recent r
        where r.device_id = device and r.variable = vars.variable order by r.time_us desc
        limit case when vars.variable = 'ppg' then 120 else 1 end) recent;
    end if;
    if sync.eligible_at > now_time then
      return jsonb_build_object('retryAfter', ceil(extract(epoch from sync.eligible_at - now_time))::integer, 'rows', snapshot);
    end if;
    select * into credential from monitor_private.credentials where device_id = device and owner_id = subject;
    if not found then return '{"error":"device"}'; end if;
    sync.lease := gen_random_uuid();
    update monitor_private.ubidots_sync set lease = sync.lease, eligible_at = now_time + interval '60 seconds'
      where device_id = device;
    return jsonb_build_object('label', sync.source_label, 'encrypted', credential.encrypted_token,
      'fingerprint', credential.fingerprint, 'lease', sync.lease, 'cursors', sync.cursors, 'rows', snapshot);
  end if;

  if sync.lease is distinct from (args->>'lease')::uuid or sync.lease is null then
    return '{"error":"stale"}';
  end if;
  if action = 'finish' then
    update monitor_private.ubidots_sync set lease = null,
      eligible_at = now_time + make_interval(secs => greatest(2, least(86400, (args->>'retryAfter')::integer)))
      where device_id = device;
    return '{"ok":true}';
  end if;
  if action <> 'commit' or series is null or series not in ('bpm', 'beat', 'ppg') then
    return '{"error":"input"}';
  end if;
  if not exists(select 1 from monitor_private.credentials c where c.device_id = device
    and c.owner_id = subject and c.fingerprint = args->>'fingerprint') then
    return '{"error":"stale"}';
  end if;

  -- Filter before calling the existing writer, which also checks ownership, restrictions and conflicts.
  -- The account lock above serializes these checks with ingestion, archiving and administrative deletions.
  select coalesce(jsonb_agg(x.row), '[]'), coalesce(jsonb_agg(x.row) filter (where r.device_id is null), '[]'),
    coalesce(bool_or(r.device_id is not null and r.value_text is distinct from x.row->>'value'), false)
  into accepted, inserts, conflicts
  from jsonb_array_elements(args->'rows') x(row)
  left join public.monitor_recent r on r.device_id = device and r.variable = series
    and r.time_us = (x.row->>'timestamp')::bigint
  where x.row->>'variable' = series and not exists (
    select 1 from monitor_private.suppressed s where s.owner_id = subject and s.source_label = sync.source_label
      and (s.from_us is null or (x.row->>'timestamp')::bigint >= s.from_us)
      and (x.row->>'timestamp')::bigint < s.to_us
  ) and not exists (
    select 1 from monitor_private.series s where s.device_id = device and s.variable = series
      and (x.row->>'timestamp')::bigint <= s.sealed_through
  );

  if conflicts then return '{"error":"conflict"}'; end if;
  if jsonb_array_length(inserts) > 0 then
    result := public.monitor_write(subject, 'ingest', jsonb_build_object('device', device,
      'source', sync.source_label, 'rows', inserts));
    if result ? 'error' then return result; end if;
  end if;

  update monitor_private.ubidots_sync set cursors = jsonb_set(cursors, array[series], args->'cursor')
    where device_id = device;
  return jsonb_build_object('rows', accepted, 'inserted', coalesce(result->'inserted', '0'));
end;
$$;
revoke all on function public.monitor_ubidots(uuid, text, jsonb) from public, anon, authenticated;
grant execute on function public.monitor_ubidots(uuid, text, jsonb) to service_role;

commit;
