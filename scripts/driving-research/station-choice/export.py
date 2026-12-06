"""Export just the records needed for the two offline choice tasks into a private directory."""

import json
import os
import subprocess
import sys
import uuid
from pathlib import Path

from choices import Choices

CUTOFF = "2026-12-06T05:00:00Z"
BASE = Path(sys.argv[1]).resolve()
if BASE.is_relative_to(Path.cwd().resolve()):
    raise ValueError("Keep private research records outside the checkout")
os.umask(0o077)
BASE.mkdir(mode=0o700, parents=True, exist_ok=True)


def read(sql):
    result = subprocess.run(
        [
            "npx",
            "--no-install",
            "supabase@2.118.0",
            "db",
            "query",
            "--linked",
            "--project-ref",
            "vjindchxfebaltbslqwc",
            "set transaction read only; set local statement_timeout='24s'; "
            "set local lock_timeout='1s'; "
            + sql.replace(":cutoff", "'" + CUTOFF + "'::timestamptz"),
            "--output",
            "json",
        ],
        capture_output=True,
        timeout=50,
        check=False,
    )
    if result.returncode:
        raise RuntimeError(result.stderr.decode()[:500])
    return json.loads(result.stdout)["rows"]


def dataset(name, sql):
    path = BASE / (name + ".json")
    rows = read(sql)
    path.write_text(json.dumps(rows))
    print(name, len(rows), flush=True)
    return rows


vis = dataset(
    "visits",
    """
    select participant_id person,kind,extract(epoch from recorded_at)::float8 t,e.id,
    p->>'visitId' visit,p->>'stationId' station,(p->>'startedAt')::float8 arrival,
    (p->>'lastInsideAt')::float8 last_inside,p->>'label' label,p->>'installationId' installation,p#>>'{mileageAtReceipt,epoch}' epoch,
    (p#>>'{mileageAtReceipt,capturedMeters}')::float8 meters
    from driving_research_events e join driving_research_participants u on u.id=e.participant_id
    cross join lateral (select (event->>'payload')::jsonb p) u1
    where revoked_at is null and received_at<:cutoff and kind in ('visit_label','visit_departure','visit_gap')
""",
)
clicks = dataset(
    "actions",
    """
    select installation_id installation,extract(epoch from occurred_at)::float8 t,id,
      kind,payload->>'sessionId' session,payload->>'action' action,payload->>'stationId' station,
      payload->>'surface' surface,payload->>'fuelGrade' grade,payload->>'radiusMiles' radius,
      payload->>'selectedBrandCount' brands,payload->>'membershipCount' memberships,
      payload->>'requiresE85' e85,payload->>'displayedRank' displayed_rank
    from app_installation_events where received_at<:cutoff and occurred_at<:cutoff and
      (kind='preferences_changed' or kind='ui_action' and payload->>'action' in ('station_go','station_select'))
""",
)
latest, terminals = {}, {}
for row in sorted(vis, key=lambda r: (r["t"], r["id"])):
    key = row["person"], row["visit"]
    if row["kind"] == "visit_label":
        latest[key] = row
    else:
        terminals.setdefault(key, row)
targets = [
    key for key, row in latest.items() if row["label"] == "fueled" and key in terminals
]
windows = []
for i in range(0, len(targets), 8):
    values = ",".join(
        f"('{uuid.UUID(p)}'::uuid,'{uuid.UUID(v)}'::text,{float(terminals[p, v]['arrival']) - 300}::float8)"
        for p, v in targets[i : i + 8]
    )
    windows.extend(
        read(f"""select w.person,w.visit,w.t,e.kind,extract(epoch from e.recorded_at)::float8 known,
        (e.event->>'payload')::jsonb - 'sessionId' - 'deviceTimeZone' - 'installationId' as sensor
        from (values {values}) w(person,visit,t)
        cross join lateral (select event,kind,recorded_at from driving_research_events
        where participant_id=w.person and recorded_at between to_timestamp(w.t-300) and to_timestamp(w.t)
        and received_at<:cutoff and kind in ('location','motion') offset 0) e""")
    )
(BASE / "windows.json").write_text(json.dumps(windows))
print("windows", len(windows), flush=True)
people = sorted({r["person"] for r in vis if r["label"] == "fueled"})
ids = ",".join("'" + str(uuid.UUID(x)) + "'" for x in people)
catalogs = dataset(
    "catalogs",
    f"""
    select participant_id person,extract(epoch from recorded_at)::float8 t,p->'stationIds' stations
    from driving_research_events e cross join lateral (select (e.event->>'payload')::jsonb p) d
    where kind='station_catalog' and participant_id in ({ids}) and received_at<:cutoff""",
)
interactions = dataset(
    "research_actions",
    f"""
    select participant_id person,extract(epoch from recorded_at)::float8 t,p->>'action' action,
      p#>>'{{station,id}}' station,p#>>'{{station,price}}' price,p#>>'{{station,priceUpdatedAt}}' posted,
      p#>>'{{station,fuelGrade}}' grade,p#>>'{{station,fuelType}}' fuel
    from driving_research_events e cross join lateral (select (event->>'payload')::jsonb p) d
    where kind='diagnostic' and participant_id in ({ids}) and received_at<:cutoff
      and p->>'action' in ('station_go','station_select') and p#>>'{{station,id}}' is not null""",
)
# The fixed inventory predates both evaluations. Fetch only station metadata here.
inventory = []
cursor = ""
while True:
    escaped = cursor.replace("'", "''")
    page = read(f"""select station_id station, latitude lat, longitude lon,
        lower(coalesce(nullif(station#>>'{{brands,0,name}}',''),nullif(station->>'name',''))) brand
        from fuel_station_latest where station_id > '{escaped}' order by station_id limit 9000""")
    inventory.extend(page)
    if len(page) < 9000:
        break
    cursor = page[-1]["station"]
(BASE / "inventory.json").write_text(json.dumps(inventory))

# Every reconstructed alternative gets the same historical price lookup, whether chosen or not.
experiment = Choices(BASE)
keys = set()
for d in experiment.decisions():
    if d["origin"]:
        radius = float(experiment.pref_at(d).get("radius") or 10)
        keys.update(
            s for s, _ in experiment.shortlist(d, radius, experiment.history_at(d))
        )
keys.update(r["station"] for r in clicks + vis if r["station"])
prices = []
keys = sorted(keys)
for start in range(0, len(keys), 500):
    subset = ",".join(
        "'" + key.replace("'", "''") + "'" for key in keys[start : start + 500]
    )
    prices.extend(
        read(f"""select h.station_id station,extract(epoch from greatest(j.completed_at,j.observed_at))::float8 t,h.prices
        from fuel_local_daily_prices h join fuel_national_jobs j on h.job_id=j.id
        where h.station_id in ({subset}) and j.status='succeeded' and j.completed_at<:cutoff""")
    )
(BASE / "prices.json").write_text(json.dumps(prices))
print("Candidate price observations:", len(prices))
