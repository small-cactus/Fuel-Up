"""Fit a post-visit research classifier and reveal only the blinded holdout on stdout."""
import argparse
import collections
import json
import math
from pathlib import Path

import numpy as np
from sklearn.linear_model import LogisticRegression
from sklearn.preprocessing import StandardScaler

FEATURES = ["log_dwell", "distance_from_five_minute_dwell", "log_station_distance",
            "slow_fraction", "log_steps", "ended_in_gap"]
LABELS = {"fueled": 1, "not_fueling": 0, "not_a_stop": 0}


def features(row):
    dwell = math.log1p(row["dwell_s"])
    distance = row["distance_m"]
    steps = row["steps"] if not row["steps_truncated"] else None
    return [dwell, abs(dwell - math.log1p(300)), math.log1p(distance) if distance is not None else np.nan,
            row["slow_fraction"], math.log1p(steps) if steps is not None else np.nan, float(row["terminal"] == "visit_gap")]


def split(rows):
    counts = collections.Counter(r["person"] for r in rows)
    # Choose group sizes before looking at outcomes. Require multiple people on both sides.
    if len(counts) < 4:
        raise ValueError("Need at least four participants for two on each side of the split.")
    # Keep the first group for each (participant count, visit count), avoiding an
    # exponential enumeration when the pilot grows.
    candidates = {(0, 0): ()}
    for person, count in sorted(counts.items()):
        for (size, visits), group in list(candidates.items()):
            key = (size + 1, visits + count)
            candidate = group + (person,)
            if key not in candidates or candidate < candidates[key]:
                candidates[key] = candidate
    held = min((abs(visits - 0.3 * len(rows)), group)
               for (size, visits), group in candidates.items() if 2 <= size <= len(counts) - 2)[1]
    return [r for r in rows if r["person"] not in held], [r for r in rows if r["person"] in held]


def train(source, dest):
    raw = json.loads(source.read_text())
    rows = [r for r in raw if r["label"] in LABELS and r["terminal"] and r["dwell_s"] >= 0]
    train_rows, test_rows = split(rows)
    x = np.array([features(r) for r in train_rows], dtype=float)
    medians = np.nanmedian(x, axis=0)
    scaler = StandardScaler()
    scaled = scaler.fit_transform(np.where(np.isnan(x), medians, x))
    model = LogisticRegression(C=0.25, class_weight="balanced", solver="lbfgs")
    model.fit(scaled, [LABELS[r["label"]] for r in train_rows])
    params = dict(features=FEATURES, impute=medians.tolist(), mean=scaler.mean_.tolist(),
                  scale=scaler.scale_.tolist(), coefficients=model.coef_[0].tolist(),
                  intercept=model.intercept_[0], threshold=0.5)
    (dest / "model.json").write_text(json.dumps(params, indent=2, allow_nan=False) + "\n")
    # Assign case IDs in visit order; never expose identities or absolute times to the reviewer.
    blinded, answers = [], []
    for i, row in enumerate(test_rows, 1):
        case = f"V{i:02d}"
        evidence = {k: row[k] for k in ("dwell_s", "samples", "slow_fixes", "distance_m", "slow_fraction",
                                         "steps", "steps_truncated", "terminal", "near30_fraction", "closest_m", "farthest_m")}
        blinded.append(dict(case=case, **evidence))
        f = np.array(features(row), dtype=float)
        x_test = scaler.transform([np.where(np.isnan(f), medians, f)])
        score = float(model.predict_proba(x_test)[0, 1])
        answers.append(dict(case=case, label=row["label"], score=score, predicted=int(score >= 0.5)))
    (dest / "blinded.json").write_text(json.dumps(blinded))
    (dest / "sealed-results.json").write_text(json.dumps(dict(test=answers, train_labels=dict(collections.Counter(
        r["label"] for r in train_rows)), train_people=len({r["person"] for r in train_rows}),
        test_people=len({r["person"] for r in test_rows}), excluded=len(raw)-len(rows))))
    for r in blinded:
        print(r["case"], " ".join(k+"="+(str(round(v,2)) if type(v) is float else str(v))
                                 for k,v in r.items() if k!="case"))


def score_rows(rows, params):
    if params["features"] != FEATURES:
        raise ValueError("Feature schema does not match the trained model.")
    for row in rows:
        x = np.array(features(row), dtype=float)
        filled = np.where(np.isnan(x), params["impute"], x)
        standardized = (filled - params["mean"]) / params["scale"]
        logit = standardized @ params["coefficients"] + params["intercept"]
        score = float(np.exp(-np.logaddexp(0, -logit)))
        yield {"score": score, "predicts_fueling": score >= params["threshold"]}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    fit = commands.add_parser("fit", help="Train and prepare a blinded review")
    fit.add_argument("features", type=Path)
    fit.add_argument("private_output_dir", type=Path)
    predict = commands.add_parser("score", help="Score terminal visit rows in input order")
    predict.add_argument("model", type=Path)
    predict.add_argument("features", type=Path)
    args = parser.parse_args()
    if args.command == "fit":
        train(args.features, args.private_output_dir)
    else:
        rows = json.loads(args.features.read_text())
        params = json.loads(args.model.read_text())
        print(json.dumps(list(score_rows(rows, params)), indent=2))
