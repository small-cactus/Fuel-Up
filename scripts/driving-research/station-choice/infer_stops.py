"""Estimate fuel outcomes of unanswered stops using confirmed examples and same-person neighbors."""

import math
from collections import defaultdict

import numpy as np
from choices import read
from sklearn.linear_model import LogisticRegression
from sklearn.preprocessing import StandardScaler

ANSWERS = {"fueled": 1, "not_fueling": 0, "not_a_stop": 0}


def assemble(path):
    events = defaultdict(list)
    for event in read(path, "stop_events"):
        events[event["person"], event["visit"]].append(event)
    geometry = {(r["person"], r["visit"]): r for r in read(path, "stop_geometry")}
    cases = []
    for key, records in events.items():
        records.sort(key=lambda r: (r["t"], r["id"]))
        terminal = next(
            (r for r in records if r["kind"] in ("visit_gap", "visit_departure")), None
        )
        if not terminal:
            continue
        ped = next((r for r in records if r["kind"] == "visit_pedometer"), {})
        g = geometry[key]
        answers = [r for r in records if r["kind"] == "visit_label"]
        cases.append(
            dict(
                **{
                    k: terminal[k]
                    for k in (
                        "person",
                        "visit",
                        "station",
                        "arrival",
                        "samples",
                        "kind",
                    )
                },
                dwell=terminal["last_inside"] - terminal["arrival"],
                steps=ped.get("steps"),
                slow_fraction=g["slow_fraction"],
                slow_count=g["slow_count"],
                distance=g["distance_m"],
                known=max(terminal["known"], g["fix_known"] or 0, ped.get("known", 0)),
                answers=answers,
            )
        )
    return sorted(cases, key=lambda c: c["arrival"])


def answered_as_of(cases, when):
    labeled = []
    for c in cases:
        if c["known"] >= when:
            continue
        available = [a for a in c["answers"] if a["known"] < when]
        if available and available[-1]["label"] in ANSWERS:
            labeled.append((c, ANSWERS[available[-1]["label"]]))
    return labeled


def features(c):
    def log(x):
        return math.log1p(max(0, x)) if x is not None else np.nan

    return [
        log(c["dwell"]),
        abs(log(c["dwell"]) - math.log1p(300)),
        log(c["samples"]),
        log(c["slow_count"]),
        log(c["distance"]),
        c["slow_fraction"] if c["slow_fraction"] is not None else np.nan,
        log(c["steps"]),
        float(c["kind"] == "visit_gap"),
    ]


class StopModel:
    def __init__(self, labels):
        self.cases = [c for c, _ in labels]
        self.y = np.array([y for _, y in labels])
        data = np.array([features(c) for c in self.cases], dtype=float)
        self.median = np.array(
            [
                np.median(col[np.isfinite(col)]) if np.isfinite(col).any() else 0
                for col in data.T
            ]
        )
        self.scaler = StandardScaler().fit(self.impute(data))
        self.x = self.transform(data)
        self.model = LogisticRegression(C=0.25, solver="lbfgs").fit(self.x, self.y)
        self.min_dwell = min(c["dwell"] for c in self.cases)
        self.max_dwell = max(c["dwell"] for c in self.cases)

    def impute(self, x):
        return np.hstack(
            [np.where(np.isnan(x), self.median, x), np.isnan(x).astype(float)]
        )

    def transform(self, x):
        return np.clip(self.scaler.transform(self.impute(x)), -4, 4)

    def score(self, c):
        x = self.transform(np.array([features(c)], dtype=float))[0]
        pooled = float(self.model.predict_proba([x])[0, 1])
        own = [i for i, r in enumerate(self.cases) if r["person"] == c["person"]]
        # Nearby examples in stop-feature space get more weight; same-station evidence gets double.
        weights = [
            math.exp(-np.mean((x - self.x[i]) ** 2))
            * (2 if self.cases[i]["station"] == c["station"] else 1)
            for i in own
        ]
        personal = float(
            (4 * pooled + np.dot(weights, self.y[own])) / (4 + sum(weights))
        )
        supported = (
            self.min_dwell <= c["dwell"] <= self.max_dwell
            and c["slow_count"] >= 2
            and c["samples"] >= 2
        )
        return {
            "pooled": pooled,
            "score": personal,
            "own": len(own),
            "prior_rate": float(self.y[own].mean() if own else self.y.mean()),
            "supported": supported,
        }


def model_before(cases, when):
    labels = answered_as_of(cases, when)
    if len(labels) < 8 or len({y for _, y in labels}) < 2:
        return None
    return StopModel(labels)


def prospective_scores(cases, freeze):
    """Use only answers and sensor data available before the visit's UTC day; freeze weights for testing."""
    models = {}
    scores = []
    for c in cases:
        cutoff = min(freeze, c["arrival"] // 86400 * 86400)
        if cutoff not in models:
            models[cutoff] = model_before(cases, cutoff)
        if models[cutoff] is not None:
            scores.append((c, models[cutoff].score(c)))
    return scores
