-- Nano-friendly job-paginated Cloudflare sync RPCs + steady-state bloat prevention.
-- Zero changes to user-facing or archived data.

-- 1. Job-paginated run-change sync: eliminates 81 MB random read + 26 MB external disk sort
--    on Supabase Free Nano by iterating completed jobs in job_id order using existing indexes.
create or replace function public.cloudflare_sync_run_changes_by_job(
  p_run_id bigint,
  p_after_job_id bigint default 0,
  p_job_limit integer default 5
)
returns table(
  job_id bigint,
  station_id text,
  latitude double precision,
  longitude double precision,
  observed_at timestamptz,
  offers_e85 boolean,
  station jsonb
)
language sql
stable
security definer
set search_path = public, pg_temp
set statement_timeout = '30s'
as $$
  with target_jobs as (
    select j.id
    from public.fuel_national_jobs j
    where j.run_id = p_run_id
      and j.status = 'succeeded'
      and j.id > coalesce(p_after_job_id, 0)
      and exists (
        select 1
        from public.fuel_station_latest l0
        where l0.job_id = j.id
      )
    order by j.id
    limit least(greatest(coalesce(p_job_limit, 5), 1), 20)
  )
  select
    tj.id as job_id,
    l.station_id,
    l.latitude,
    l.longitude,
    l.observed_at,
    (l.e85_listed_at is not null or exists(
      select 1 from public.fuel_e85_directory d
      where d.active and d.matched_station_id = l.station_id
    )) as offers_e85,
    l.station
  from target_jobs tj
  join public.fuel_station_latest l on l.job_id = tj.id
  order by tj.id, l.station_id;
$$;

-- 2. Job-paginated daily snapshot sync: iterates p_day's completed jobs directly via
--    fuel_national_jobs + fuel_local_daily_prices_job with zero full-day disk sort.
create or replace function public.cloudflare_sync_daily_page_by_job(
  p_day date,
  p_after_job_id bigint default 0,
  p_job_limit integer default 4
)
returns table(
  job_id bigint,
  station_id text,
  latitude double precision,
  longitude double precision,
  observed_at timestamptz,
  prices jsonb
)
language sql
stable
security definer
set search_path = public, pg_temp
set statement_timeout = '30s'
as $$
  with target_jobs as (
    select j.id, j.observed_at
    from public.fuel_national_jobs j
    join public.fuel_national_runs r on r.id = j.run_id
    where j.observed_at >= (p_day::timestamp at time zone 'UTC')
      and j.observed_at < ((p_day + 1)::timestamp at time zone 'UTC')
      and j.status = 'succeeded'
      and r.status = 'complete'
      and j.id > coalesce(p_after_job_id, 0)
      and exists (
        select 1
        from public.fuel_local_daily_prices h0
        where h0.job_id = j.id
          and h0.day = p_day
      )
    order by j.id
    limit least(greatest(coalesce(p_job_limit, 4), 1), 20)
  )
  select
    tj.id as job_id,
    h.station_id,
    l.latitude,
    l.longitude,
    tj.observed_at,
    h.prices
  from target_jobs tj
  join public.fuel_local_daily_prices h on h.job_id = tj.id and h.day = p_day
  join public.fuel_station_latest l on l.station_id = h.station_id
  order by tj.id, h.station_id;
$$;

revoke all on function public.cloudflare_sync_run_changes_by_job(bigint, bigint, integer) from public, anon, authenticated;
grant execute on function public.cloudflare_sync_run_changes_by_job(bigint, bigint, integer) to service_role;

revoke all on function public.cloudflare_sync_daily_page_by_job(date, bigint, integer) from public, anon, authenticated;
grant execute on function public.cloudflare_sync_daily_page_by_job(date, bigint, integer) to service_role;

-- Also raise function-level statement_timeout on legacy sync RPCs for backward safety.
alter function public.cloudflare_sync_run_changes(bigint, text, integer) set statement_timeout = '30s';
alter function public.cloudflare_sync_daily_page(date, text, integer) set statement_timeout = '30s';

-- 3. Keep only 1 UTC day in Postgres fuel_local_daily_prices after 02:00 UTC (preserving a 2h
--    rollover buffer during 00:00-01:59 UTC). Cloudflare R2 tiles/v2/ retain the full 8-day history.
create or replace function public.prune_fuel_local_daily_prices()
returns integer
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  affected integer;
  utc_now timestamp := (now() at time zone 'UTC');
  cutoff_day date := case
    when extract(hour from utc_now) < 2 then utc_now::date - 1
    else utc_now::date
  end;
begin
  delete from public.fuel_local_daily_prices
  where (station_id, day) in (
    select station_id, day
    from public.fuel_local_daily_prices
    where day < cutoff_day
    order by day
    limit 45000
    for update skip locked
  );
  get diagnostics affected = row_count;
  return affected;
end
$$;
revoke all on function public.prune_fuel_local_daily_prices() from public, anon, authenticated, service_role;

-- 4. Tighten autovacuum thresholds & fillfactor on hourly-churn tables so dead tuples and
--    B-tree index splits are reclaimed continuously instead of creeping toward 500 MB.
alter table public.fuel_station_price_lookup set (
  autovacuum_vacuum_scale_factor = 0.02,
  autovacuum_analyze_scale_factor = 0.05,
  fillfactor = 80
);
alter table public.fuel_local_daily_prices set (
  autovacuum_vacuum_scale_factor = 0.05,
  autovacuum_analyze_scale_factor = 0.05
);
alter table public.fuel_station_latest set (
  autovacuum_vacuum_scale_factor = 0.03,
  autovacuum_analyze_scale_factor = 0.05,
  fillfactor = 95
);
alter table public.fuel_station_collection_state set (
  autovacuum_vacuum_scale_factor = 0.05,
  autovacuum_analyze_scale_factor = 0.05,
  fillfactor = 85
);
alter table public.fuel_national_trend_batches set (
  autovacuum_vacuum_scale_factor = 0.05
);
alter table fuel_app_private.spike_watch_snapshots set (
  autovacuum_vacuum_scale_factor = 0.05
);

-- 5. Slim fuel_national_price_order by dropping redundant INCLUDE (reported_at, payment) across
--    ~294k rows; national_fuel_station_cache() only fetches LIMIT 5 per grade (<1 ms heap lookup).
drop index if exists public.fuel_national_price_order;
create index fuel_national_price_order
  on public.fuel_station_price_lookup (fuel_product, price, station_id)
  with (fillfactor = 80);

