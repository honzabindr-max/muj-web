-- TARS Health — database, roles and log hygiene on the hz Postgres (DEC-012 D1 = B).
-- Run as superuser on the maintenance DB:  sudo -u postgres psql -v ON_ERROR_STOP=1 -d postgres -f setup-db.sql
-- Idempotent. No passwords: the service roles log in over the local unix socket with peer auth
-- (OS user tars_health_ingest -> role tars_health_ingest, same for sync). TCP logins are not granted a password.

select 'create database tars_health' where not exists (select 1 from pg_database where datname = 'tars_health') \gexec

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'tars_health_owner') then
    create role tars_health_owner nologin;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'tars_health_ingest') then
    create role tars_health_ingest login;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'tars_health_sync') then
    create role tars_health_sync login;
  end if;
end $$;

-- A login role without a password cannot authenticate over TCP (scram/md5); peer over the socket only.
alter role tars_health_ingest password null connection limit 5;
alter role tars_health_sync password null connection limit 2;

alter database tars_health owner to tars_health_owner;
revoke all on database tars_health from public;
grant connect on database tars_health to tars_health_ingest, tars_health_sync;

-- Log hygiene: health data must never reach the Postgres log (GPT gate, povinná změna 3).
-- Applies to the service roles and to anyone working in this database (incl. postgres during purge).
-- log_min_messages = panic also hides ERROR lines, whose DETAIL can quote key values.
alter role tars_health_ingest set log_statement = 'none';
alter role tars_health_ingest set log_min_duration_statement = -1;
alter role tars_health_ingest set log_min_error_statement = 'panic';
alter role tars_health_ingest set log_min_messages = 'panic';
alter role tars_health_ingest set log_parameter_max_length = 0;
alter role tars_health_ingest set log_parameter_max_length_on_error = 0;
alter role tars_health_sync set log_statement = 'none';
alter role tars_health_sync set log_min_duration_statement = -1;
alter role tars_health_sync set log_min_error_statement = 'panic';
alter role tars_health_sync set log_min_messages = 'panic';
alter role tars_health_sync set log_parameter_max_length = 0;
alter role tars_health_sync set log_parameter_max_length_on_error = 0;
alter database tars_health set log_statement = 'none';
alter database tars_health set log_min_duration_statement = -1;
alter database tars_health set log_min_error_statement = 'panic';
alter database tars_health set log_min_messages = 'panic';
alter database tars_health set log_parameter_max_length = 0;
alter database tars_health set log_parameter_max_length_on_error = 0;
