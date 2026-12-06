-- Offline, post-visit research. No locations, station IDs or participant IDs in the output.
-- The caller supplies a fixed cutoff in place of :cutoff (a quoted timestamp).
with events as materialized (
  select e.participant_id, e.id, e.kind, e.recorded_at, (e.event->>'payload')::jsonb as p
  from driving_research_events e
  join driving_research_participants u on u.id=e.participant_id and u.revoked_at is null
  where e.received_at < :cutoff and e.kind in
    ('visit_label','visit_departure','visit_gap','visit_pedometer')
), labels as (
  select distinct on (participant_id, p->>'visitId') participant_id, p->>'visitId' as visit, p->>'label' as label
  from events where kind='visit_label'
  order by participant_id, p->>'visitId', recorded_at desc, id desc
), visits as (
  select l.*, t.kind as terminal, (t.p->>'startedAt')::float8 as start_s,
    (t.p->>'lastInsideAt')::float8 as end_s, t.recorded_at as terminal_time,
    (t.p->>'samples')::int as samples, t.p->>'stationId' as station,
    case when ped.p->>'status'='available' then (ped.p->>'steps')::int end as steps,
    (ped.p->>'truncated')::boolean as steps_truncated
  from labels l
  left join lateral (select * from events e where e.participant_id=l.participant_id
    and e.p->>'visitId'=l.visit and kind in ('visit_departure','visit_gap')
    order by recorded_at,id limit 1) t on true
  left join lateral (select * from events e where e.participant_id=l.participant_id
    and e.p->>'visitId'=l.visit and kind='visit_pedometer'
    order by recorded_at,id limit 1) ped on true
)
select dense_rank() over(order by v.participant_id) as person,
  row_number() over(order by v.start_s nulls last, v.participant_id,v.visit) as visit_number,
  v.label, v.terminal, v.end_s-v.start_s as dwell_s, v.samples, v.steps, v.steps_truncated,
  geom.slow_fixes, geom.distance_m, geom.slow_fraction, geom.near30_fraction, geom.closest_m, geom.farthest_m
from visits v left join fuel_station_latest s on s.station_id=v.station
left join lateral (
  select count(*) filter(where f.speed between 0 and 2.5) as slow_fixes,
    percentile_cont(0.5) within group(order by f.distance_m) filter(where f.speed between 0 and 2.5) as distance_m,
    avg((f.distance_m <= 30)::int) filter(where f.speed between 0 and 2.5) as near30_fraction,
    percentile_cont(0.1) within group(order by f.distance_m) filter(where f.speed between 0 and 2.5) as closest_m,
    percentile_cont(0.9) within group(order by f.distance_m) filter(where f.speed between 0 and 2.5) as farthest_m,
    avg((f.speed between 0 and 2.5)::int) filter(where f.speed>=0) as slow_fraction
  from (
    select (p->>'speed')::float8 as speed,
      111195 * sqrt(power((p->>'latitude')::float8-s.latitude,2) +
        power(((p->>'longitude')::float8-s.longitude)*cos(radians(s.latitude)),2)) as distance_m
    from driving_research_events e
    cross join lateral (select (e.event->>'payload')::jsonb as p) decoded
    where e.participant_id=v.participant_id and kind='location' and e.received_at < :cutoff
      and e.recorded_at between to_timestamp(v.start_s)-interval '5 seconds' and v.terminal_time
      and (p->>'timestamp')::float8 between v.start_s and v.end_s
      and p->>'quality'='accepted' and not coalesce((p->>'simulated')::boolean,false)
  ) f
) geom on true
order by visit_number
