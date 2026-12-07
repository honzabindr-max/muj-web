-- TARS Health — schema + grants. Run as superuser on the tars_health DB:
--   sudo -u postgres psql -v ON_ERROR_STOP=1 -d tars_health -f grants.sql
-- (install.sh concatenates the migrations before this file; tables are created as tars_health_owner.)

reset role;
alter schema public owner to tars_health_owner;
revoke all on schema public from public;
grant usage on schema public to tars_health_ingest, tars_health_sync;

revoke all on all tables in schema public from tars_health_ingest, tars_health_sync;
revoke all on all sequences in schema public from tars_health_ingest, tars_health_sync;

-- Ingest: upsert data + append its run log. No delete, no read of sync runs.
grant select, insert, update on health_metrics, health_sleep, health_workouts to tars_health_ingest;
grant insert on health_ingest_runs to tars_health_ingest;
grant usage on sequence health_metrics_id_seq, health_sleep_id_seq, health_ingest_runs_id_seq to tars_health_ingest;

-- Sync: read data and import runs, append its own run log. No insert/update/delete on data.
grant select on health_metrics, health_sleep, health_workouts, health_ingest_runs to tars_health_sync;
grant insert on health_sync_runs to tars_health_sync;
grant usage on sequence health_sync_runs_id_seq to tars_health_sync;
