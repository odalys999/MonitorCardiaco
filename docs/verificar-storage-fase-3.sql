-- Ejecutar como instalador, después de la migración. Solo lectura.
select id, public as es_publico, file_size_limit as limite_bytes
from storage.buckets
where id = 'monitor-history';

select monitor_private.storage_configuration_error() as problema_storage;

select n.nspname as esquema, c.relname as tabla, c.relrowsecurity as rls_activo
from pg_catalog.pg_class c
join pg_catalog.pg_namespace n on n.oid = c.relnamespace
where (n.nspname = 'storage' and c.relname = 'objects')
  or (n.nspname = 'public' and c.relname in ('monitor_devices', 'monitor_recent', 'monitor_blocks'))
  or (n.nspname = 'monitor_private' and c.relkind = 'r')
order by n.nspname, c.relname;

select p.proname as funcion, p.prosecdef as security_definer
from pg_catalog.pg_proc p
where p.oid in ('public.monitor_read(uuid,text,jsonb)'::regprocedure,
                'public.monitor_write(uuid,text,jsonb)'::regprocedure)
order by p.proname;

select r.rolname as rol,
  has_function_privilege(r.rolname, 'public.monitor_read(uuid,text,jsonb)', 'EXECUTE') as ejecuta_lectura,
  has_function_privilege(r.rolname, 'public.monitor_write(uuid,text,jsonb)', 'EXECUTE') as ejecuta_escritura
from pg_catalog.pg_roles r
where r.rolname in ('anon', 'authenticated', 'service_role')
order by r.rolname;
