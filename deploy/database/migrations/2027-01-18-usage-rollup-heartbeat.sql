-- Scope the usage projection worker's heartbeat to its own job.
-- @package @vxture/database
-- @layer Infrastructure
-- @category migration
-- @author AI-Generated
-- @date 2026-12-24

BEGIN;
SET LOCAL search_path = pg_catalog;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '20s';

-- The worker can report only usage-rollup. It has no grants on the heartbeat table.
CREATE OR REPLACE FUNCTION metering.start_usage_rollup_run(interval_value integer)
RETURNS text
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $rollup$
  INSERT INTO provisioning.background_jobs (job_name, status, interval_ms, last_started_at, updated_at)
  VALUES ('usage-rollup', 'running', interval_value, clock_timestamp(), clock_timestamp())
  ON CONFLICT (job_name) DO UPDATE SET
    status = 'running',
    interval_ms = excluded.interval_ms,
    last_started_at = greatest(
      excluded.last_started_at,
      provisioning.background_jobs.last_started_at + interval '1 microsecond'
    ),
    updated_at = clock_timestamp()
  RETURNING last_started_at::text
$rollup$;

CREATE OR REPLACE FUNCTION metering.finish_usage_rollup_run(
  run_started timestamptz, duration_ms integer, processed integer, failure text
)
RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $rollup$
  WITH finished AS (
    UPDATE provisioning.background_jobs SET
      status = CASE WHEN failure IS NULL THEN 'success' ELSE 'failed' END,
      last_finished_at = clock_timestamp(),
      last_duration_ms = duration_ms,
      last_items_processed = CASE WHEN failure IS NULL THEN processed ELSE last_items_processed END,
      last_error = left(failure, 1024),
      run_count = run_count + (failure IS NULL)::integer,
      failure_count = failure_count + (failure IS NOT NULL)::integer,
      updated_at = clock_timestamp()
    WHERE job_name = 'usage-rollup' AND last_started_at = run_started AND status = 'running'
    RETURNING 1
  )
  SELECT EXISTS (SELECT FROM finished)
$rollup$;

REVOKE ALL ON FUNCTION metering.start_usage_rollup_run(integer),
  metering.finish_usage_rollup_run(timestamptz, integer, integer, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION metering.start_usage_rollup_run(integer),
  metering.finish_usage_rollup_run(timestamptz, integer, integer, text) TO svc_usage_rollup;

COMMIT;
