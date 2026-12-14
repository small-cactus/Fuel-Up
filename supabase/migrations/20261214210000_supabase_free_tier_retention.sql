-- Plan B: keep Supabase Postgres comfortably inside the Free-tier 500 MB database limit
-- while preserving 100% of live national sweeps, 8-day local trends in Cloudflare R2,
-- national trend leaderboards, and price-drop / price-spike alerts.

-- 1. Tighten fuel_local_daily_prices Postgres retention from 8 days to 2 UTC days (yesterday + today).
--    Cloudflare R2 tiles/v2/ already maintain the full 8-day rolling local trend history for 1.0.6+,
--    and fuel-cloudflare-sync only reads today's UTC day via cloudflare_sync_daily_page(p_day) on rollover.
create or replace function public.prune_fuel_local_daily_prices()
returns integer
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  affected integer;
begin
  delete from public.fuel_local_daily_prices
  where (station_id, day) in (
    select station_id, day
    from public.fuel_local_daily_prices
    where day < (now() at time zone 'UTC')::date - 1
    order by day
    limit 30000
    for update skip locked
  );
  get diagnostics affected = row_count;
  return affected;
end
$$;
revoke all on function public.prune_fuel_local_daily_prices() from public, anon, authenticated, service_role;

-- 2. Tighten cron.job_run_details retention from 7 days (66 MB) to 1 day (~4 MB), running every 6 hours.
do $$
begin
  if exists(select 1 from cron.job where jobname = 'cron-log-prune') then
    perform cron.unschedule('cron-log-prune');
  end if;
  perform cron.schedule(
    'cron-log-prune',
    '15 */6 * * *',
    $cron$delete from cron.job_run_details where start_time < now() - interval '1 day'$cron$
  );
end
$$;

-- 3. Drop completely unused 4 MB expression index on fuel_station_latest (idx_scan = 0).
drop index if exists public.fuel_station_latest_state;
