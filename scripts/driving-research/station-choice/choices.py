"""Reconstruct choices with pre-decision features. All per-installation inputs stay local."""

import collections
import datetime as dt
import gzip
import json
import math
from pathlib import Path

import numpy as np
from sklearn.neighbors import BallTree

MI = 1609.344
EARTH = 6371000
PRODUCT = {
    "regular": "regular_gas",
    "midgrade": "midgrade_gas",
    "premium": "premium_gas",
    "diesel": "diesel",
    "e85": "e85",
}
HISTORY_TYPES = ("go", "tap", "stop", "fill", "no_fuel")
BASE = [
    "distance",
    "log_distance",
    "approach",
    "closing",
    "fresh_price",
    "price_delta",
    "relative_price",
    "known_catalog",
    "anchor",
    "bearing_distance",
    "speed_distance",
    "motion_distance",
]
PERSONAL = [
    f"{k}_{s}"
    for k in HISTORY_TYPES
    for s in ("station", "brand", "recent_station", "time_match")
] + [
    "last_go",
    "last_fill",
    "prior_tap_this_session",
    "brand_pref_match_count",
    "club_membership",
    "range_distance",
    "grade_price",
    "brand_distance",
    "brand_price",
    "past_price_gap",
    "repeat_days",
    "similar_route_station",
    "similar_route_brand",
    "weekly_station",
    "historical_distance_gap",
]
CONTEXT = [
    "weekend",
    "hour_sin",
    "hour_cos",
    "gps_age",
    "speed",
    "miles_since_fill",
    "steps_available",
    "automotive",
    "walking",
    "stationary",
    "app_foreground",
    "battery",
    "wifi",
    "grade_known",
    "needs_e85",
    "brand_count",
    "membership_count",
    "log_radius",
]


def read(path, name):
    return json.loads((path / (name + ".json")).read_text())


def angle(a, b):
    lat1, lat2 = map(math.radians, (a[0], b[0]))
    delta = math.radians(b[1] - a[1])
    return math.atan2(
        math.sin(delta) * math.cos(lat2),
        math.cos(lat1) * math.sin(lat2)
        - math.sin(lat1) * math.cos(lat2) * math.cos(delta),
    )


def distance(a, b):
    y = math.radians(b[0] - a[0])
    x = math.radians(b[1] - a[1]) * math.cos(math.radians((b[0] + a[0]) / 2))
    return EARTH * math.hypot(x, y)


def num(val, default=0):
    return default if val is None else float(val)


def stamp(value):
    try:
        t = float(value)
        return t / 1000 if t > 1e11 else t
    except (TypeError, ValueError):
        try:
            return dt.datetime.fromisoformat(str(value)).timestamp()
        except ValueError:
            return None


class Choices:
    def __init__(self, path, expanded=True):
        self.expanded = expanded
        self.path = path
        catalog = (
            Path(__file__).resolve().parents[3]
            / "docs/research/2026-09-30-national-prices/verified-catalog.json.gz"
        )
        with gzip.open(catalog) as f:
            known = {
                str(s) for region in json.load(f)["regions"] for s in region["ids"]
            }
        self.meta = {
            r["station"]: r for r in read(path, "inventory") if r["station"] in known
        }
        self.ids = sorted(self.meta)
        self.tree = BallTree(
            np.radians([self.coord(s) for s in self.ids]), metric="haversine"
        )
        self.actions = sorted(read(path, "actions"), key=lambda r: (r["t"], r["id"]))
        self.visits = sorted(read(path, "visits"), key=lambda r: (r["t"], r["id"]))
        self.windows = collections.defaultdict(list)
        for r in read(path, "windows"):
            self.windows[r["person"], r["visit"]].append(r)
        self.catalogs = collections.defaultdict(list)
        for r in sorted(read(path, "catalogs"), key=lambda r: r["t"]):
            self.catalogs[r["person"]].append(r)
        self.terminals = {}
        self.labels = {}
        self.links = collections.defaultdict(list)
        for r in self.visits:
            key = r["person"], r["visit"]
            if r["installation"]:
                self.links[r["person"]].append((r["t"], r["installation"].lower()))
            if r["kind"] == "visit_label":
                self.labels[key] = r
            else:
                self.terminals.setdefault(key, r)
        self.history = collections.defaultdict(list)
        self.prefs = collections.defaultdict(list)
        self.last_grade = collections.defaultdict(list)
        self.tap_sessions = collections.defaultdict(list)
        for a in self.actions:
            u = a["installation"]
            if a["kind"] == "preferences_changed":
                self.prefs[u].append(a)
            if a["grade"] in PRODUCT:
                self.last_grade[u].append((a["t"], a["grade"]))
            if a["action"] in ("station_go", "station_select"):
                kind = "go" if a["action"] == "station_go" else "tap"
                self.history[u].append((a["t"], kind, a["station"], a["session"]))
                if kind == "tap":
                    self.tap_sessions[u, a["session"]].append(a)
        self.prices = collections.defaultdict(list)
        self.snapshot_prices = collections.defaultdict(list)
        for a in read(path, "research_actions"):
            t = stamp(a["posted"])
            grade = a["grade"] or a["fuel"]
            if t and a["price"] and grade in PRODUCT:
                self.snapshot_prices[a["person"], a["station"], grade].append(
                    (a["t"], t, float(a["price"]))
                )

        self.prior_routes = collections.defaultdict(list)
        for g in self.decisions():
            if g["origin"] is not None:
                self.prior_routes[g["task"], g["user"]].append(
                    (
                        g["known"],
                        g["target"],
                        g["origin"],
                        g.get("fix", {}).get("course", -1),
                        distance(g["origin"], self.coord(g["target"]))
                        if g["target"] in self.meta
                        else None,
                    )
                )

    def load_prices(self, prices):
        for r in prices:
            for prod, entry in r["prices"].items():
                posted = stamp(entry.get("postedTime"))
                if posted and entry.get("price"):
                    self.prices[r["station"], prod].append(
                        (r["t"], posted, float(entry["price"]))
                    )

    def coord(self, s):
        return self.meta[s]["lat"], self.meta[s]["lon"]

    def brand(self, s):
        return self.meta.get(s, {}).get("brand") or ""

    def candidates(self, origin, radius):
        distances, indices = self.tree.query(
            np.radians([origin]), k=min(30, len(self.ids))
        )
        return [
            (self.ids[i], float(d) * EARTH)
            for i, d in zip(indices[0], distances[0])
            if d * EARTH <= radius * MI
        ]

    def linked(self, p, t):
        ids = {u for tt, u in self.links[p] if tt <= t}
        return next(iter(ids)) if len(ids) == 1 else None

    def decisions(self):
        # One navigation choice per client session. A first station tap locates its market;
        # all later taps, including the one immediately before Go, are hidden.
        seen = set()
        for a in self.actions:
            if a["action"] != "station_go":
                continue
            key = a["installation"], a["session"]
            if key in seen:
                continue
            seen.add(key)
            taps = [
                r for r in self.tap_sessions[key] if a["t"] - 1800 <= r["t"] < a["t"]
            ]
            anchor = taps[0] if taps else None
            sid = anchor["station"] if anchor else None
            t = anchor["t"] if anchor else a["t"]
            if self.expanded and sid not in self.meta:
                recent = next(
                    (
                        h
                        for h in reversed(self.history[key[0]])
                        if h[0] < t and t - h[0] <= 86400 and h[2] in self.meta
                    ),
                    None,
                )
                if recent:
                    sid = recent[2]
            people = [p for p in self.links if self.linked(p, t) == key[0]]
            yield {
                "task": "directions",
                "user": key[0],
                "install": key[0],
                "person": people[0] if len(people) == 1 else None,
                "t": t,
                "known": a["t"],
                "target": a["station"],
                "rank": a["displayed_rank"],
                "session": key[1],
                "anchor": sid,
                "origin": self.coord(sid) if sid in self.meta else None,
            }
        for k, last in self.labels.items():
            if last["label"] != "fueled":
                continue
            v = self.terminals.get(k)
            if not v:
                raise ValueError("Confirmed fill lacks a terminal visit")
            t = v["arrival"] - 300
            data = sorted(self.windows[k], key=lambda w: w["known"])
            fixes = [
                r["sensor"]
                for r in data
                if r["kind"] == "location"
                and r["known"] <= t
                and r["sensor"].get("quality") == "accepted"
                and not r["sensor"].get("simulated")
                and max(r["sensor"]["timestamp"], r["sensor"].get("receivedAt", 0)) <= t
            ]
            fixes.sort(key=lambda x: x["timestamp"])
            f = fixes[-1] if fixes and t - fixes[-1]["timestamp"] <= 120 else {}
            older = next(
                (
                    x
                    for x in reversed(fixes)
                    if f and 30 <= f["timestamp"] - x["timestamp"] <= 300
                ),
                {},
            )
            motion = next(
                (
                    r["sensor"]
                    for r in reversed(data)
                    if r["kind"] == "motion"
                    and r["known"] <= t
                    and r["sensor"]["timestamp"] <= t
                ),
                {},
            )
            cat = next((r for r in reversed(self.catalogs[k[0]]) if r["t"] <= t), {})
            yield {
                "task": "purchase",
                "user": k[0],
                "person": k[0],
                "install": self.linked(k[0], t),
                "t": t,
                "known": last["t"],
                "target": v["station"],
                "rank": None,
                "session": None,
                "anchor": None,
                "origin": (f["latitude"], f["longitude"]) if f else None,
                "fix": f,
                "earlier": older,
                "motion": motion,
                "catalog": set(cat.get("stations", [])),
            }

    def history_at(self, d):
        t = d["t"]
        p = d["person"]
        rows = [h for h in self.history[d["install"]] if h[0] < t]
        if p:
            labels = {}
            for r in self.visits:
                if r["person"] != p or r["t"] >= t:
                    continue
                if r["kind"] == "visit_label":
                    labels[r["visit"]] = r
                elif r["last_inside"] - r["arrival"] >= 180:
                    rows.append((r["t"], "stop", r["station"], None))
            for r in labels.values():
                if r["label"] in ("fueled", "not_fueling", "not_a_stop"):
                    rows.append(
                        (
                            r["t"],
                            "fill" if r["label"] == "fueled" else "no_fuel",
                            r["station"],
                            None,
                        )
                    )
        return sorted(rows, key=lambda h: h[0])

    def pref_at(self, d):
        return next(
            (r for r in reversed(self.prefs[d["install"]]) if r["t"] < d["t"]), {}
        )

    def shortlist(self, d, radius, hist):
        origin = d["origin"]
        if not origin:
            return []
        base = self.candidates(origin, radius)
        if not self.expanded or d["task"] != "purchase":
            return base
        # Five minutes of driving can move well beyond a dense urban nearest-30 list.
        # Use only prior catalog captures, choices and a straight-line route projection.
        radius_m = max(radius * MI, 25000)
        ids = {s for s, _ in base}
        ids.update(h[2] for h in hist)
        for cat in self.catalogs[d["person"]]:
            if cat["t"] <= d["t"]:
                ids.update(str(x) for x in cat["stations"])
        f = d.get("fix", {})
        course = f.get("course", -1)
        speed = min(40, max(0, f.get("speed", 0)))
        if course >= 0 and speed >= 2.5:
            az = math.radians(course)
            for ahead in (60, 180, 300):
                travel = speed * ahead
                projected = (
                    origin[0] + math.degrees(travel * math.cos(az) / EARTH),
                    origin[1]
                    + math.degrees(
                        travel
                        * math.sin(az)
                        / (EARTH * max(0.01, math.cos(math.radians(origin[0]))))
                    ),
                )
                ids.update(s for s, _ in self.candidates(projected, radius))
        opts = [(s, distance(origin, self.coord(s))) for s in ids if s in self.meta]
        return sorted((s, m) for s, m in opts if m <= radius_m)

    def build(self, d):
        t = d["t"]
        pref = self.pref_at(d)
        radius = num(pref.get("radius"), 10)
        hist = self.history_at(d)
        previous = [
            h for h in hist if h[1] == ("fill" if d["task"] == "purchase" else "go")
        ]
        d["prior"] = len(previous)
        if not d["origin"]:
            return []
        grade = next(
            (g for tt, g in reversed(self.last_grade[d["install"]]) if tt < t), None
        )
        chosen_grade = grade or "regular"
        nearby = self.shortlist(d, radius, hist)
        f = d.get("fix", {})
        earlier = d.get("earlier", {})
        mot = d.get("motion", {})
        ctx = f.get("contextAtReceipt", {})
        net = f.get("networkAtReceipt", {})
        hour = (t + num(f.get("receiptUTCOffsetSeconds"))) % 86400 / 3600
        weekday = dt.datetime.fromtimestamp(
            t + num(f.get("receiptUTCOffsetSeconds")), dt.UTC
        ).weekday()

        def price(s, when):
            server = self.prices[s, PRODUCT[chosen_grade]]
            local = self.snapshot_prices[d["person"], s, chosen_grade]
            valid = [
                v for v in server + local if v[0] < when and 0 <= when - v[1] < 86400
            ]
            return max(valid)[2] if valid else None

        available = {s: price(s, t) for s, _ in nearby}
        val = [v for v in available.values() if v is not None]
        reference = float(np.median(val)) if val else 0
        past_prices = [price(h[2], h[0]) for h in previous[-12:]]
        past_prices = [x for x in past_prices if x is not None]
        # Captured mileage is partial. Treat a reset or mismatched epoch as missing.
        mileage = f.get("mileageAtReceipt", {})
        miles = 0
        if previous and d["person"] and mileage.get("epoch"):
            prev = previous[-1]
            for r in reversed(self.visits):
                if (
                    r["person"] == d["person"]
                    and r["station"] == prev[2]
                    and r["label"] == "fueled"
                    and r["t"] == prev[0]
                ):
                    old = self.terminals.get((r["person"], r["visit"]), {})
                    if (
                        old.get("epoch") == mileage["epoch"]
                        and old.get("meters") is not None
                    ):
                        miles = math.log1p(
                            max(0, mileage.get("capturedMeters", 0) - old["meters"])
                            / MI
                        )
                    break
        speed = max(0, num(f.get("speed")))
        heading = f.get("course", -1)
        e85 = str(pref.get("e85", "")).lower() == "true"
        shared = [
            int(weekday >= 5),
            math.sin(hour * math.pi / 12),
            math.cos(hour * math.pi / 12),
            min(120, t - f["timestamp"]) / 120 if f else 0,
            speed / 25,
            miles,
            int(bool(ctx.get("stepCountingAvailable"))),
            int(bool(mot.get("automotive"))),
            int(bool(mot.get("walking"))),
            int(bool(mot.get("stationary"))),
            int(bool(ctx.get("foregroundSessionActive"))),
            num(ctx.get("batteryLevel")),
            int(bool(net.get("wifi"))),
            int(bool(grade)),
            int(e85),
            num(pref.get("brands")),
            num(pref.get("memberships")),
            math.log1p(radius),
        ]
        routes = [r for r in self.prior_routes[d["task"], d["user"]] if r[0] < t]
        typical_dist = [r[4] for r in routes if r[4] is not None]
        typical = float(np.median(typical_dist)) if typical_dist else None
        out = []
        for s, meters in nearby:
            brand = self.brand(s)
            ld = math.log1p(meters / 100)
            a = (
                math.cos(angle(d["origin"], self.coord(s)) - math.radians(heading))
                if heading >= 0 and speed >= 2.5
                else 0
            )
            closing = (
                (
                    distance((earlier["latitude"], earlier["longitude"]), self.coord(s))
                    - meters
                )
                / (f["timestamp"] - earlier["timestamp"])
                if earlier
                else 0
            )
            v = available[s]
            delta = v - reference if v is not None else 0
            base = [
                meters / MI,
                ld,
                a,
                max(-50, min(50, closing)) / 20,
                int(v is not None),
                delta,
                v - min(val) if v is not None else 0,
                int(s in d.get("catalog", ())),
                int(s == d["anchor"]),
                ld * a,
                ld * speed / 25,
                ld * int(bool(mot.get("automotive"))),
            ]
            x = []
            brand_go = 0
            for kind in HISTORY_TYPES:
                same = [h for h in hist if h[1] == kind and h[2] == s]
                related = [
                    h
                    for h in hist
                    if h[1] == kind and brand and self.brand(h[2]) == brand
                ]
                same_clock = sum(
                    math.cos((t - h[0]) * 2 * math.pi / 86400) for h in same
                )
                x.extend(
                    [
                        math.log1p(len(same)),
                        math.log1p(len(related)),
                        sum(math.exp(-(t - h[0]) / 604800) for h in same),
                        same_clock,
                    ]
                )
                if kind in ("go", "fill"):
                    brand_go += len(related)
            last = lambda k: next((h[2] for h in reversed(hist) if h[1] == k), None)
            repeat = [h for h in previous if h[2] == s]
            x.extend(
                [
                    int(last("go") == s),
                    int(last("fill") == s),
                    int(
                        any(
                            h[3]
                            and h[3] == d["session"]
                            and h[1] == "tap"
                            and h[2] == s
                            for h in hist
                        )
                    ),
                    math.log1p(brand_go) * num(pref.get("brands")),
                    int(any(k in brand for k in ("costco", "sam’s", "sam's", "bj's")))
                    * num(pref.get("memberships")),
                    meters / (MI * max(1, radius)),
                    int(grade is not None) * delta,
                    math.log1p(brand_go) * ld,
                    math.log1p(brand_go) * delta,
                    abs(v - np.median(past_prices))
                    if v is not None and past_prices
                    else 0,
                    math.exp(-(t - repeat[-1][0]) / (30 * 86400)) if repeat else 0,
                ]
            )

            def affinity(r):
                alignment = (
                    (1 + math.cos(math.radians(heading - r[3]))) / 2
                    if min(heading, r[3]) >= 0
                    else 1
                )
                return alignment * math.exp(-distance(d["origin"], r[2]) / 1000)

            x.extend(
                [
                    max((affinity(r) for r in routes if r[1] == s), default=0),
                    max(
                        (
                            affinity(r)
                            for r in routes
                            if brand and self.brand(r[1]) == brand
                        ),
                        default=0,
                    ),
                    sum(
                        math.cos((t - h[0]) * 2 * math.pi / (7 * 86400)) for h in repeat
                    ),
                    abs(ld - math.log1p(typical / 100)) if typical is not None else 0,
                ]
            )
            # Context is common to the list. Interact it with candidate attributes so it can affect order.
            out.append(
                {
                    "s": s,
                    "base": base,
                    "personal": x,
                    "context": [
                        z * w for z in shared for w in (ld, delta, math.log1p(brand_go))
                    ],
                    "distance": meters,
                    "price": v,
                    "habit": sum(h[2] == s for h in previous),
                }
            )
        return out
