"""Export consented terminal stop evidence locally for the frozen choice experiment."""

import json
import os
import subprocess
import sys
import uuid
from pathlib import Path

CUTOFF = "2026-12-06T05:00:00Z"


def read(sql):
    args = [
        "npx",
        "--no-install",
        "supabase@2.118.0",
        "db",
        "query",
        "--linked",
        "--project-ref",
        "vjindchxfebaltbslqwc",
        "set transaction read only; "
        "set local statement_timeout='22s'; set local lock_timeout='1s'; " + sql,
        "--output",
        "json",
    ]
    result = subprocess.run(args, capture_output=True, timeout=45, check=False)
    if result.returncode:
        raise RuntimeError(result.stderr.decode()[:300])
    return json.loads(result.stdout)["rows"]


def export(path):
    os.umask(0o077)
    if path.is_relative_to(Path.cwd().resolve()):
        raise ValueError("Use a private directory outside the checkout")
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    rows = read(f"""
        select participant_id person,p->>'visitId' visit,p->>'stationId' station,
          e.kind,e.id, extract(epoch from recorded_at)::float8 t,
          extract(epoch from greatest(recorded_at,received_at))::float8 known,
          (p->>'startedAt')::float8 arrival,(p->>'lastInsideAt')::float8 last_inside,
          (p->>'samples')::int samples, p->>'label' label,
          case when p->>'status'='available' and not coalesce((p->>'truncated')::boolean,false)
               then (p->>'steps')::int end steps
        from driving_research_events e join driving_research_participants u
          on u.id=e.participant_id and u.revoked_at is null
        cross join lateral (select (event->>'payload')::jsonb p) d
        where received_at<'{CUTOFF}' and recorded_at<'{CUTOFF}'
          and kind in ('visit_label','visit_pedometer','visit_departure','visit_gap')
    """)
    (path / "stop_events.json").write_text(json.dumps(rows))
    stops = {}
    for r in sorted(rows, key=lambda r: (r["t"], r["id"])):
        if r["kind"] in ("visit_gap", "visit_departure"):
            stops.setdefault((r["person"], r["visit"]), r)
    cases = list(stops.values())
    geometry = []
    for i in range(0, len(cases), 55):
        vals = ",".join(
            f"('{uuid.UUID(r['person'])}'::uuid,'{uuid.UUID(r['visit'])}'::text,"
            f"{float(r['arrival'])}::float8,{float(r['last_inside'])}::float8,"
            + "'"
            + r["station"].replace("'", "''")
            + "')"
            for r in cases[i : i + 55]
        )
        geometry.extend(
            read(f"""
          select w.person,w.visit,g.* from (values {vals}) w(person,visit,a,b,station)
          left join fuel_station_latest s on s.station_id=w.station
          cross join lateral (
            select count(*) filter(where speed between 0 and 2.5) slow_count,
              avg((speed between 0 and 2.5)::int) filter(where speed>=0) slow_fraction,
              percentile_cont(0.5) within group(order by meters) filter(where speed between 0 and 2.5) distance_m,
              max(available) fix_known
            from (select (p->>'speed')::float8 speed,extract(epoch from greatest(e.received_at,e.recorded_at))::float8 available,
                111195*sqrt(power((p->>'latitude')::float8-s.latitude,2)+
                power(((p->>'longitude')::float8-s.longitude)*cos(radians(s.latitude)),2)) meters
              from driving_research_events e cross join lateral (select (e.event->>'payload')::jsonb p) d
              where participant_id=w.person and kind='location' and received_at<'{CUTOFF}'
                and recorded_at between to_timestamp(w.a-5) and to_timestamp(w.b+30)
                and (p->>'timestamp')::float8 between w.a and w.b
                and p->>'quality'='accepted' and not coalesce((p->>'simulated')::boolean,false)
            ) fixes
          ) g
        """)
        )
    assert len(cases) == len(geometry)
    (path / "stop_geometry.json").write_text(json.dumps(geometry))
    print(f"Exported {len(cases)} stops")


if __name__ == "__main__":
    export(Path(sys.argv[1]).resolve())
