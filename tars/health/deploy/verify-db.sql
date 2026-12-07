-- Read-only checks after setup (GO step 5). Prints settings and grants, never data.
--   sudo -u postgres psql -v ON_ERROR_STOP=1 -d tars_health -f verify-db.sql
\echo '== role/database log settings (expect log_statement=none, log_parameter_max_length=0, log_min_messages=panic)'
select coalesce(r.rolname, '(database)') as scope, unnest(s.setconfig) as setting
  from pg_db_role_setting s
  left join pg_roles r on r.oid = s.setrole
  left join pg_database d on d.oid = s.setdatabase
 where r.rolname like 'tars_health_%' or d.datname = 'tars_health'
 order by 1, 2;
\echo '== passwords (expect false for every login role)'
select rolname, rolcanlogin, rolpassword is not null as has_password from pg_authid where rolname like 'tars_health_%' order by 1;
\echo '== table privileges'
select grantee, table_name, string_agg(privilege_type, ',' order by privilege_type) as privileges
  from information_schema.role_table_grants
 where table_schema = 'public' and grantee like 'tars_health_%'
 group by 1, 2 order by 1, 2;
\echo '== local peer rules in pg_hba (expect a local peer line that covers tars_health)'
select line_number, type, database, user_name, auth_method from pg_hba_file_rules where type = 'local';
\echo '== row counts (numbers only)'
select (select count(*) from health_metrics) as metrics, (select count(*) from health_sleep) as sleep, (select count(*) from health_workouts) as workouts,
       (select count(*) from health_ingest_runs) as ingest_runs, (select count(*) from health_sync_runs) as sync_runs;
\echo '== workout value checks (expect hr_range, hr_order, kcal_range, time_order)'
select conname from pg_constraint where conrelid = 'health_workouts'::regclass and contype = 'c' order by 1;
\echo '== metric value checks (expect health_metrics_allowlist, health_metrics_values, health_sleep_hours)'
select conname from pg_constraint where conrelid in ('health_metrics'::regclass, 'health_sleep'::regclass) and contype = 'c' order by 1;
