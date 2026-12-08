-- Brand-agnostic 5-mile local floor Price Spike Alerts + Click-Gated Next-Day Follow-Up ("We were right!").
-- Zero extra provider requests: samples only from already-published national sweeps near active price_watches.
-- Follow-up is strictly gated on BOTH:
--   1. User actually clicked the first alert (opened_at is not null)
--   2. Live brand-agnostic cheap3 floor across their watched stations actually jumped >= +12c within 18-54h.

create table if not exists fuel_app_private.price_spike_deliveries (
  id uuid primary key default gen_random_uuid(),
  installation_id uuid not null references public.app_installations on delete cascade,
  product text not null default 'regular_gas',
  anchor_station_id text not null,
  watched_station_ids text[] not null,
  alert_low_price numeric not null,
  expected_price numeric not null,
  model_prob numeric not null,
  attempted_at timestamptz not null default now(),
  status text not null default 'sending',
  reason text,
  opened_at timestamptz,
  verified_at timestamptz,
  verified_low_price numeric,
  verified_jump_cents integer,
  followup_id uuid,
  followup_attempted_at timestamptz,
  followup_status text,
  followup_reason text
);

create index if not exists price_spike_deliveries_install_idx
  on fuel_app_private.price_spike_deliveries(installation_id, attempted_at desc);

create index if not exists price_spike_deliveries_pending_followup_idx
  on fuel_app_private.price_spike_deliveries(attempted_at)
  where status = 'accepted' and followup_status is null;

-- Lightweight 36-hour rolling hourly snapshot of regular credit prices ONLY for stations
-- within ~25 miles of active price_watches installations (pruned automatically > 36h).
create table if not exists fuel_app_private.spike_watch_snapshots (
  slot_hour timestamptz not null,
  station_id text not null,
  price numeric not null,
  reported_at timestamptz not null,
  primary key (slot_hour, station_id)
);

create index if not exists spike_watch_snapshots_station_idx
  on fuel_app_private.spike_watch_snapshots(station_id, slot_hour desc);

revoke all on fuel_app_private.price_spike_deliveries, fuel_app_private.spike_watch_snapshots
  from public, anon, authenticated, service_role;

-- Snapshot regular credit prices for all stations within ~0.40 deg (~25mi) bounding box
-- of active regular_gas price_watches installations. Idempotent per UTC hour.
create or replace function fuel_app_private.sample_spike_snapshots() returns integer
language plpgsql set search_path='' as $$
declare
  v_slot timestamptz := date_trunc('hour', now());
  v_inserted integer := 0;
begin
  delete from fuel_app_private.spike_watch_snapshots where slot_hour < now() - interval '36 hours';
  delete from fuel_app_private.price_spike_deliveries where attempted_at < now() - interval '45 days';

  with watch_centers as (
    select w.installation_id,
           avg(l.latitude) as clat,
           avg(l.longitude) as clon
    from fuel_app_private.price_watches w
    join public.fuel_station_latest l on l.station_id = any(w.stations)
    where w.refreshed_at >= now() - interval '7 days'
      and w.product = 'regular_gas'
      and l.latitude is not null and l.longitude is not null
    group by w.installation_id
  ),
  nearby_stations as (
    select distinct l.station_id
    from watch_centers c
    join public.fuel_station_latest l
      on l.latitude between c.clat - 0.38 and c.clat + 0.38
     and l.longitude between c.clon - 0.48 and c.clon + 0.48
  )
  insert into fuel_app_private.spike_watch_snapshots(slot_hour, station_id, price, reported_at)
  select v_slot, q.station_id, q.price, q.reported_at
  from nearby_stations ns
  join public.fuel_station_price_lookup q
    on q.station_id = ns.station_id
   and q.fuel_product = 'regular_gas'
   and q.payment = 'credit'
  where q.price > 0.5 and q.price < 15.0
    and q.reported_at between now() - interval '12 hours' and now()
  on conflict (slot_hour, station_id) do nothing;

  get diagnostics v_inserted = row_count;
  return v_inserted;
end $$;

-- Atomic claim for a brand-agnostic pre-spike alert.
-- Enforces: active regular_gas watch, daytime 8-18 local, 7-day spike cooldown,
-- 24-hour buffer after any recent price-drop alert, and active push device token.
create or replace function fuel_app_private.claim_price_spike_alert(
  p_installation_id uuid,
  p_anchor_station_id text,
  p_watched_station_ids text[],
  p_low_price numeric,
  p_expected_price numeric,
  p_model_prob numeric
) returns jsonb
language plpgsql set search_path='' as $$
declare
  w record;
  dev record;
  v_id uuid;
begin
  if not pg_try_advisory_xact_lock(hashtextextended('fuelup-price-spike-claim', 0)) then
    return null;
  end if;
  if p_low_price is null or p_expected_price is null or p_expected_price <= p_low_price then
    return null;
  end if;

  select * into w
  from fuel_app_private.price_watches
  where installation_id = p_installation_id
    and product = 'regular_gas'
    and refreshed_at > now() - interval '7 days'
    and extract(hour from now() at time zone zone) between 8 and 18
  for update;
  if not found then return null; end if;

  if exists (
    select 1 from fuel_app_private.price_spike_deliveries
    where installation_id = p_installation_id
      and attempted_at > now() - interval '7 days'
  ) then
    return null;
  end if;

  if exists (
    select 1 from fuel_app_private.price_alert_deliveries
    where installation_id = p_installation_id
      and attempted_at > now() - interval '24 hours'
  ) then
    return null;
  end if;

  select environment, device_token into dev
  from public.app_installation_push_devices
  where installation_id = p_installation_id;
  if not found then return null; end if;

  insert into fuel_app_private.price_spike_deliveries(
    installation_id, product, anchor_station_id, watched_station_ids,
    alert_low_price, expected_price, model_prob
  )
  values (
    p_installation_id, 'regular_gas', p_anchor_station_id, p_watched_station_ids,
    p_low_price, p_expected_price, p_model_prob
  )
  returning id into v_id;

  return jsonb_build_object(
    'id', v_id,
    'stationId', p_anchor_station_id,
    'lowPrice', p_low_price,
    'expectedPrice', p_expected_price,
    'environment', dev.environment,
    'deviceToken', dev.device_token,
    'expiresAt', extract(epoch from (now() + interval '4 hours'))
  );
end $$;

-- Atomic claim for the click-gated "We were right!" follow-up.
-- Strictly requires: status='accepted', opened_at is not null, followup_status is null,
-- 18-54h elapsed, daytime 9-19 local, and verified_jump_cents >= 12.
create or replace function fuel_app_private.claim_price_spike_followup(
  p_delivery_id uuid,
  p_verified_low_price numeric,
  p_verified_jump_cents integer
) returns jsonb
language plpgsql set search_path='' as $$
declare
  d record;
  w record;
  dev record;
  v_followup_id uuid := gen_random_uuid();
begin
  if not pg_try_advisory_xact_lock(hashtextextended('fuelup-price-spike-followup', 0)) then
    return null;
  end if;
  if p_verified_jump_cents is null or p_verified_jump_cents < 12 then
    return null;
  end if;

  select * into d
  from fuel_app_private.price_spike_deliveries
  where id = p_delivery_id
    and status = 'accepted'
    and opened_at is not null
    and followup_status is null
    and attempted_at between now() - interval '54 hours' and now() - interval '18 hours'
  for update;
  if not found then return null; end if;

  select * into w
  from fuel_app_private.price_watches
  where installation_id = d.installation_id
    and extract(hour from now() at time zone zone) between 9 and 19;
  if not found then return null; end if;

  select environment, device_token into dev
  from public.app_installation_push_devices
  where installation_id = d.installation_id;
  if not found then return null; end if;

  update fuel_app_private.price_spike_deliveries
  set verified_at = now(),
      verified_low_price = p_verified_low_price,
      verified_jump_cents = p_verified_jump_cents,
      followup_id = v_followup_id,
      followup_attempted_at = now(),
      followup_status = 'sending'
  where id = p_delivery_id;

  return jsonb_build_object(
    'id', v_followup_id,
    'deliveryId', p_delivery_id,
    'jumpCents', p_verified_jump_cents,
    'environment', dev.environment,
    'deviceToken', dev.device_token,
    'expiresAt', extract(epoch from (now() + interval '4 hours'))
  );
end $$;

revoke all on function
  fuel_app_private.sample_spike_snapshots(),
  fuel_app_private.claim_price_spike_alert(uuid, text, text[], numeric, numeric, numeric),
  fuel_app_private.claim_price_spike_followup(uuid, numeric, integer)
  from public, anon, authenticated, service_role;

select cron.schedule(
  'fuel-price-spike-snapshots',
  '12 * * * *',
  'select fuel_app_private.sample_spike_snapshots()'
);
