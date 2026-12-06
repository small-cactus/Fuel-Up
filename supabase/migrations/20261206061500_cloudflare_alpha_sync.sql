-- Non-blocking hourly dual-write mirror from completed Supabase sweeps to Cloudflare R2 alpha.
-- Strictly read-only queries against existing tables; never alters Supabase collection or serving.

create or replace function public.cloudflare_sync_run_changes(
  p_run_id bigint,
  p_after_station text default '',
  p_limit integer default 1000
)
returns table(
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
as $$
  select
    l.station_id,
    l.latitude,
    l.longitude,
    l.observed_at,
    (l.e85_listed_at is not null or exists(
      select 1 from public.fuel_e85_directory d
      where d.active and d.matched_station_id = l.station_id
    )) as offers_e85,
    l.station
  from public.fuel_national_jobs j
  join public.fuel_station_latest l on l.job_id = j.id
  where j.run_id = p_run_id
    and j.status = 'succeeded'
    and l.station_id > coalesce(p_after_station, '')
  order by l.station_id
  limit least(greatest(coalesce(p_limit, 1000), 1), 1000);
$$;

create or replace function public.cloudflare_sync_daily_page(
  p_day date,
  p_after_station text default '',
  p_limit integer default 1000
)
returns table(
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
as $$
  select
    h.station_id,
    l.latitude,
    l.longitude,
    j.observed_at,
    h.prices
  from public.fuel_local_daily_prices h
  join public.fuel_national_jobs j on j.id = h.job_id
  join public.fuel_national_runs r on r.id = j.run_id
  join public.fuel_station_latest l on l.station_id = h.station_id
  where h.day = p_day
    and h.station_id > coalesce(p_after_station, '')
    and r.status = 'complete'
    and j.status = 'succeeded'
  order by h.station_id
  limit least(greatest(coalesce(p_limit, 1000), 1), 1000);
$$;

create or replace function public.dispatch_fuel_cloudflare_sync()
returns bigint
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  endpoint text;
  secret text;
  request_id bigint;
begin
  if not pg_try_advisory_xact_lock(71892410) then return null; end if;
  if not exists(
    select 1 from public.fuel_national_runs
    where status = 'complete' and completed_at >= now() - interval '6 hours'
  ) then
    return null;
  end if;
  select decrypted_secret into endpoint from vault.decrypted_secrets where name = 'fuel_national_endpoint';
  select decrypted_secret into secret from vault.decrypted_secrets where name = 'fuel_research_secret';
  if endpoint is null or secret is null or endpoint !~ '/fuel-national$' then
    return null;
  end if;
  select net.http_post(
    url := regexp_replace(endpoint, '/fuel-national$', '/fuel-cloudflare-sync'),
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-fuel-research-key', secret,
      'x-region', 'us-east-1'
    ),
    body := '{}'::jsonb,
    timeout_milliseconds := 120000
  ) into request_id;
  return request_id;
end
$$;

revoke all on function public.cloudflare_sync_run_changes(bigint, text, integer) from public, anon, authenticated;
grant execute on function public.cloudflare_sync_run_changes(bigint, text, integer) to service_role;

revoke all on function public.cloudflare_sync_daily_page(date, text, integer) from public, anon, authenticated;
grant execute on function public.cloudflare_sync_daily_page(date, text, integer) to service_role;

revoke all on function public.dispatch_fuel_cloudflare_sync() from public, anon, authenticated;
grant execute on function public.dispatch_fuel_cloudflare_sync() to service_role;

do $$
begin
  if exists(select 1 from cron.job where jobname = 'fuel-cloudflare-sync') then
    perform cron.unschedule('fuel-cloudflare-sync');
  end if;
  perform cron.schedule('fuel-cloudflare-sync', '20,40 * * * *', 'select public.dispatch_fuel_cloudflare_sync();');
end
$$;
