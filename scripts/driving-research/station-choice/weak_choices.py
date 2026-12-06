"""Backtest inferred visit history and discounted inferred choices on later confirmed fills."""

import argparse
import collections
import datetime as dt
import json
import math
import os
import uuid
from pathlib import Path

import joblib
from choices import Choices, read
from evaluate import fit, ranks, summary, usable
from export_stop_evidence import CUTOFF
from export_stop_evidence import read as query
from infer_stops import (
    StopModel,
    answered_as_of,
    assemble,
    model_before,
    prospective_scores,
)


def load_training_windows(cases, path):
    # Local cache keyed by exact visit set, for reproducible offline replay.
    filename = path / "weak_windows.json"
    keys = sorted((c["person"], c["visit"]) for c in cases)
    if filename.exists():
        cache = json.loads(filename.read_text())
        if cache["keys"] == [list(k) for k in keys]:
            return cache["rows"]
    rows = []
    for i in range(0, len(cases), 12):
        values = ",".join(
            f"('{uuid.UUID(c['person'])}'::uuid,'{uuid.UUID(c['visit'])}'::text,{float(c['arrival']) - 300}::float8)"
            for c in cases[i : i + 12]
        )
        rows.extend(
            query(f"""select w.person,w.visit,e.kind,extract(epoch from e.recorded_at)::float8 known,
            (e.event->>'payload')::jsonb - 'installationId' - 'sessionId' - 'deviceTimeZone' sensor
            from (values {values}) w(person,visit,t)
            cross join lateral (select kind,event,recorded_at from driving_research_events
            where participant_id=w.person and recorded_at between to_timestamp(w.t-300) and to_timestamp(w.t)
            and kind in ('location','motion') and received_at<'{CUTOFF}' offset 0) e""")
        )
    filename.write_text(json.dumps({"keys": keys, "rows": rows}))
    return rows


def classifier_results(cases):
    results = {}
    for name, field in (
        ("personal", "score"),
        ("pooled", "pooled"),
        ("usual_answer", "prior_rate"),
        ("always_fuel", None),
    ):
        tp = fp = tn = fn = 0
        for _, y, score in cases:
            positive = field is None or score[field] >= 0.5
            if positive and y:
                tp += 1
            elif positive:
                fp += 1
            elif y:
                fn += 1
            else:
                tn += 1
        results[name] = {
            "tp": tp,
            "fp": fp,
            "tn": tn,
            "fn": fn,
            "correct": tp + tn,
            "n": len(cases),
        }
    results["with_personal_training_answers"] = sum(s["own"] > 0 for _, _, s in cases)
    results["people"] = len({c["person"] for c, _, _ in cases})
    return results


def augment(group, scored, engine):
    # Only earlier completed stops count, and any subsequent explicit answer supersedes its guess.
    station = collections.defaultdict(lambda: [0.0, 0.0])
    brand = collections.defaultdict(lambda: [0.0, 0.0])
    for c, s in scored:
        if (
            group["task"] != "purchase"
            or c["person"] != group["person"]
            or c["known"] >= group["t"]
            or not s["supported"]
            or any(a["known"] < group["t"] for a in c["answers"])
        ):
            continue
        delta = 2 * s["score"] - 1
        side = int(delta < 0)
        station[c["station"]][side] += abs(delta)
        b = engine.brand(c["station"])
        if b:
            brand[b][side] += abs(delta)
    rows = []
    for r in group["rows"]:
        history = station[r["s"]] + brand[engine.brand(r["s"])]
        rows.append(dict(r, personal=r["personal"] + [math.log1p(v) for v in history]))
    return dict(group, rows=rows)


def run(base, path):
    os.umask(0o077)
    if path.resolve().is_relative_to(Path.cwd().resolve()):
        raise ValueError("Use a private output folder outside the checkout")
    reference = read(base, "report")["purchase"]
    freeze = dt.datetime.fromisoformat(reference["freeze"]).timestamp()
    end = dt.datetime.fromisoformat(CUTOFF).timestamp()
    cases = assemble(path)
    labels = answered_as_of(cases, end)
    unanswered = [c for c in cases if not c["answers"]]
    fitted = model_before(cases, end)
    guesses = [(c, fitted.score(c)) for c in unanswered]
    private = [
        dict(
            person=c["person"],
            visit=c["visit"],
            station=c["station"],
            dwell_seconds=c["dwell"],
            **s,
            guess="fuel" if s["score"] >= 0.5 else "no_fuel",
        )
        for c, s in guesses
    ]
    (path / "unanswered_estimates.json").write_text(json.dumps(private))

    def counts(pairs):
        return {
            "visits": len(pairs),
            "people": len({c["person"] for c, _ in pairs}),
            "likely_fuel": sum(s["score"] >= 0.5 for _, s in pairs),
            "likely_no_fuel": sum(s["score"] < 0.5 for _, s in pairs),
        }

    frozen = model_before(cases, freeze)
    held = [(c, y) for c, y in labels if c["arrival"] - 300 >= freeze]
    scored = prospective_scores(cases, freeze)
    outcomes = {(c["person"], c["visit"]): y for c, y in labels}
    rolling = [
        (c, outcomes[c["person"], c["visit"]], s)
        for c, s in scored
        if (c["person"], c["visit"]) in outcomes
    ]
    weak = [
        (c, s)
        for c, s in scored
        if c["known"] < freeze
        and c["arrival"] - 300 < freeze
        and not any(a["known"] < freeze for a in c["answers"])
        and s["supported"]
        and s["score"] >= 0.65
    ]
    engine = Choices(base)
    if set(engine.terminals) != {(c["person"], c["visit"]) for c in cases}:
        raise ValueError("Export cohorts differ; refresh the choice snapshot")
    engine.load_prices(read(base, "prices"))
    groups = list(engine.decisions())
    for w in load_training_windows([c for c, _ in weak], path):
        engine.windows[w["person"], w["visit"]].append(w)
    extra = []
    for c, s in weak:
        g = engine.purchase_decision((c["person"], c["visit"]), c["known"])
        g["weight"] = 0.25 * (2 * s["score"] - 1)
        extra.append(g)
    for g in groups + extra:
        g["rows"] = engine.build(g)
    before = [
        g
        for g in groups
        if g["task"] == "purchase" and max(g["known"], g["t"]) < freeze
    ]
    later = sorted(
        [g for g in groups if g["task"] == "purchase" and g["t"] >= freeze],
        key=lambda g: g["t"],
    )
    auxiliary = [
        dict(g, weight=0.25)
        for g in groups
        if g["task"] == "directions" and max(g["known"], g["t"]) < freeze and usable(g)
    ]
    assert len(auxiliary) == reference["auxiliary_selected"]
    control = fit(before + auxiliary, reference["mode"], reference["C"])
    augmented = fit(
        [augment(g, scored, engine) for g in before + auxiliary + extra],
        reference["mode"],
        reference["C"],
    )
    augmented_later = [augment(g, scored, engine) for g in later]
    ra = ranks(augmented_later, augmented)
    rc = ranks(later, control)
    # Sensitivity check: omit all sub-two-minute guesses from both supervision and history.
    longer_scored = [(c, s) for c, s in scored if c["dwell"] >= 120]
    longer_extra = [
        g for g, (c, _) in zip(extra, weak, strict=True) if c["dwell"] >= 120
    ]
    longer_model = fit(
        [augment(g, longer_scored, engine) for g in before + auxiliary + longer_extra],
        reference["mode"],
        reference["C"],
    )
    longer_test = [augment(g, longer_scored, engine) for g in later]
    stats = {
        "excluding_short_guesses": summary(longer_test, longer_model),
        "control": summary(later, control),
        "augmented": summary(augmented_later, augmented),
        "usual_station": summary(later, "habit"),
        "new_top1": sum(a == 1 and b != 1 for a, b in zip(ra, rc)),
        "lost_top1": sum(a != 1 and b == 1 for a, b in zip(ra, rc)),
        "weak_candidates": len(extra),
        "weak_trainable": sum(usable(g) for g in extra),
        "effective_weak_weight": sum(g["weight"] for g in extra if usable(g)),
        "confirmed_trainable": sum(usable(g) for g in before),
        "auxiliary": len(auxiliary),
        "test_count_by_person": sorted(
            collections.Counter(g["person"] for g in later).values(), reverse=True
        ),
    }
    assert stats["control"] == reference["results"]["all"]["personal"]
    joblib.dump(
        {
            "classifier": fitted,
            "ranker": augmented,
            "ranker_excluding_short_guesses": longer_model,
        },
        path / "inferred-models.joblib",
    )
    # All short definitive answers predate the rolling test. Hide them together for a separate retrospective check.
    longer_classifier = StopModel([(c, y) for c, y in labels if c["dwell"] >= 120])
    short_test = [
        (c, y, longer_classifier.score(c)) for c, y in labels if c["dwell"] < 120
    ]
    return {
        "short_duration_transfer": classifier_results(short_test),
        "freeze": reference["freeze"],
        "cutoff": CUTOFF,
        "terminals": len(cases),
        "confirmed": len(labels),
        "confirmed_fuel": sum(y for _, y in labels),
        "explicit_other": len(cases) - len(labels) - len(unanswered),
        "training_answers": len(frozen.y),
        "classifier": classifier_results([(c, y, frozen.score(c)) for c, y in held]),
        "rolling_classifier": classifier_results(rolling),
        "rolling_short_visits": classifier_results(
            [row for row in rolling if row[0]["dwell"] < 120]
        ),
        "unanswered": counts(guesses),
        "with_personal_answers": counts([(c, s) for c, s in guesses if s["own"]]),
        "pooled_only": counts([(c, s) for c, s in guesses if not s["own"]]),
        "repeated_fixes_within_training_dwell_range": counts(
            [(c, s) for c, s in guesses if s["supported"]]
        ),
        "under_two_minutes": counts([(c, s) for c, s in guesses if c["dwell"] < 120]),
        "answered_under_two_minutes": sum(c["dwell"] < 120 for c, _ in labels),
        "ranker": stats,
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("choice_snapshot", type=Path)
    parser.add_argument("stop_snapshot", type=Path)
    args = parser.parse_args()
    report = run(args.choice_snapshot, args.stop_snapshot)
    output = json.dumps(report, indent=2, allow_nan=False) + "\n"
    (args.stop_snapshot / "results.json").write_text(output)
    print(output)
