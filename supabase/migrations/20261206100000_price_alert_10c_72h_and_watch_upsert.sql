-- Upgrade nearby price-drop alerts based on production telemetry & 1.31M station-day price analysis:
-- 1. Drop threshold: flat >= $0.10/gal (removes the 3% penalty that demanded 15-17c drops on Diesel & CA gas).
-- 2. Cooldown: 72 hours (up from 48h, cutting back-to-back buzzes while keeping ~1.0 alert/user/wk).
-- 3. Baseline: compare against the most recent prior confirmed sample in the last 24h instead of the 24h max spike.
-- 4. Allow first-writer upsert in set_installation_price_watch (matching register_installation_push) so
--    Cloudflare-first installations can register and opt out of watches cleanly.

create or replace function public.set_installation_price_watch(
  p_id uuid,
  p_hash text,
  p_stations text[],
  p_product text,
  p_zone text
) returns jsonb
language plpgsql security definer set search_path='' as $$
declare ids text[];
begin
  if p_id is null or p_hash is null or p_hash !~ '^[a-f0-9]{64}$' then
    raise exception 'unauthorized';
  end if;
  -- Same first-writer credential rule as register_installation_push so Cloudflare-first
  -- installs can register or clear watches without failing before an event batch arrives.
  insert into public.app_installations(id, token_hash) values(p_id, p_hash) on conflict do nothing;
  perform 1 from public.app_installations where id = p_id and token_hash = p_hash for update;
  if not found then raise exception 'unauthorized'; end if;
  if cardinality(p_stations) = 0 then
    delete from fuel_app_private.price_watches where installation_id = p_id;
    return '{"watching":0}';
  end if;
  if cardinality(p_stations) not between 1 and 40
     or p_product not in ('regular_gas', 'midgrade_gas', 'premium_gas', 'diesel', 'e85')
     or not exists(select from pg_timezone_names where name = p_zone) then
    raise exception 'invalid_watch';
  end if;
  select array_agg(station_id order by station_id) into ids
  from public.fuel_station_latest where station_id = any(p_stations);
  if ids is null then raise exception 'invalid_stations'; end if;
  insert into fuel_app_private.price_watches as w(installation_id, stations, product, zone)
  values(p_id, ids, p_product, p_zone)
  on conflict(installation_id) do update set
    stations = excluded.stations,
    product = excluded.product,
    zone = excluded.zone,
    started_at = case
      when w.product <> excluded.product
        or not(w.stations && excluded.stations)
        or w.refreshed_at < now() - interval '7 days'
      then now()
      else w.started_at
    end,
    refreshed_at = now();
  return jsonb_build_object('watching', cardinality(ids));
end $$;

create or replace function fuel_app_private.claim_price_alert() returns jsonb
language plpgsql set search_path='' as $$
declare c record; delivery_id uuid;
begin
  if not pg_try_advisory_xact_lock(hashtextextended('fuelup-price-alert-claim', 0)) then return null; end if;
  with eligible as materialized (
    select w.* from fuel_app_private.price_watches w
    where w.refreshed_at > now() - interval '7 days'
      and extract(hour from now() at time zone w.zone) between 8 and 20
      and not exists(
        select from fuel_app_private.price_alert_deliveries d
        where d.installation_id = w.installation_id
          and d.attempted_at > now() - interval '72 hours'
      )
  ), current_prices as (
    select e.installation_id, e.started_at, p.*,
      min(p.price) over(partition by e.installation_id, p.payment) as cheapest
    from eligible e
    join fuel_app_private.watched_current_prices p
      on p.station_id = any(e.stations) and p.product = e.product
  )
  select p.*, old.price as previous, d.environment, d.device_token into c
  from current_prices p
  join public.app_installation_push_devices d using(installation_id)
  cross join lateral (
    select s.price from fuel_app_private.price_samples s
    where s.station_id = p.station_id
      and s.product = p.product
      and s.payment = p.payment
      and s.sampled_at >= p.started_at
      and s.reported_at < p.reported_at
      and s.reported_at >= p.reported_at - interval '24 hours'
    order by s.reported_at desc
    limit 1
  ) old
  where p.price <= p.cheapest + 0.05
    and old.price - p.price >= 0.10
    and p.reported_at >= p.started_at
    and not exists(
      select from fuel_app_private.price_alert_deliveries d2
      where d2.installation_id = p.installation_id
        and d2.station_id = p.station_id
        and d2.product = p.product
        and d2.payment = p.payment
        and d2.reported_at = p.reported_at
    )
  order by p.price, old.price - p.price desc, p.reported_at desc, p.station_id
  limit 1;
  if not found then return null; end if;
  -- Serialize with opt-out, replacement and token rotation before taking the claim.
  perform 1 from fuel_app_private.price_watches
  where installation_id = c.installation_id and c.station_id = any(stations) and product = c.product
  for update;
  if not found then return null; end if;
  insert into fuel_app_private.price_alert_deliveries(installation_id, station_id, product, payment, price, reported_at)
  values(c.installation_id, c.station_id, c.product, c.payment, c.price, c.reported_at)
  returning id into delivery_id;
  return jsonb_build_object(
    'id', delivery_id,
    'station', c.name,
    'stationId', c.station_id,
    'product', c.product,
    'payment', c.payment,
    'price', c.price,
    'previous', c.previous,
    'environment', c.environment,
    'deviceToken', c.device_token,
    'expiresAt', extract(epoch from least(now() + interval '1 hour', c.reported_at + interval '12 hours'))
  );
end $$;
