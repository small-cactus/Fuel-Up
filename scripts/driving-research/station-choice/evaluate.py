"""Train time-ordered offline rankers; write only aggregate counts to the shareable report."""

import argparse
import collections
import datetime as dt
import json
import math
import os
from pathlib import Path

import joblib
import numpy as np
from choices import BASE, CONTEXT, PERSONAL, Choices, read
from sklearn.ensemble import HistGradientBoostingClassifier
from sklearn.linear_model import LogisticRegression
from sklearn.preprocessing import StandardScaler


def utc(t):
    return dt.datetime.fromtimestamp(t, dt.UTC).isoformat()


def usable(g):
    return len(g["rows"]) >= 2 and any(r["s"] == g["target"] for r in g["rows"])


def vector(r, g, mode, people):
    # For the ablation remove station/brand history, user-specific slopes and all interactions with affinity.
    if mode == "generic":
        return r["base"] + [v for i, v in enumerate(r["context"]) if i % 3 != 2]
    x = r["base"] + r["personal"] + r["context"]
    if mode == "individual":
        slopes = [r["base"][1], r["base"][5], r["base"][2], math.log1p(r["habit"])]
        individual = np.zeros(4 * len(people))
        if g["user"] in people:
            start = 4 * people[g["user"]]
            individual[start : start + 4] = slopes
        x = x + individual.tolist()
    return x


def fit(groups, mode, c):
    people = (
        {p: i for i, p in enumerate(sorted({g["user"] for g in groups}))}
        if mode == "individual"
        else {}
    )
    if c == "tree":
        rows = []
        labels = []
        weights = []
        for g in groups:
            if not usable(g):
                continue
            for r in g["rows"]:
                match = r["s"] == g["target"]
                rows.append(vector(r, g, mode, people))
                labels.append(int(match))
                weights.append(
                    g.get("weight", 1) * (1 if match else 1 / (len(g["rows"]) - 1))
                )
        tree = HistGradientBoostingClassifier(
            max_iter=60,
            max_leaf_nodes=4,
            min_samples_leaf=10,
            l2_regularization=1,
            learning_rate=0.06,
            random_state=0,
            early_stopping=False,
        )
        tree.fit(rows, labels, sample_weight=weights)
        return {"mode": mode, "people": people, "tree": tree, "C": c}
    pairs = []
    weights = []
    for g in groups:
        if not usable(g):
            continue
        x = np.array([vector(r, g, mode, people) for r in g["rows"]])
        target = next(i for i, r in enumerate(g["rows"]) if r["s"] == g["target"])
        diff = x[target] - np.delete(x, target, axis=0)
        pairs.extend(diff)
        weights.extend([g.get("weight", 1) / len(diff)] * len(diff))
    if not pairs:
        raise ValueError("No trainable choices")
    # Both directions give a symmetric pairwise objective. Every decision has equal total weight.
    a = np.array(pairs)
    x = np.concatenate([a, -a])
    y = np.repeat([1, 0], len(a))
    w = np.tile(weights, 2)
    scaler = StandardScaler(with_mean=False).fit(x, sample_weight=w)
    # Near-constant sensor columns should not receive unbounded leverage in a later cohort.
    scaler.scale_ = np.maximum(0.1, scaler.scale_)
    model = LogisticRegression(
        C=c, fit_intercept=False, max_iter=500, solver="liblinear", random_state=0
    )
    model.fit(scaler.transform(x), y, sample_weight=w)
    return {
        "mode": mode,
        "people": people,
        "weights": model.coef_[0] / scaler.scale_,
        "C": c,
    }


def ranks(groups, model):
    results = []
    for g in groups:
        rows = g["rows"]
        if isinstance(model, str):

            def key(r):
                if model == "nearest":
                    return (r["distance"], r["s"])
                if model == "habit":
                    return (-r["habit"], r["distance"], r["s"])
                if model == "price":
                    return (r["price"] is None, r["price"] or 0, r["distance"], r["s"])
                raise ValueError(model)

            order = sorted(rows, key=key)
        elif "tree" in model and rows:
            values = model["tree"].decision_function(
                [vector(r, g, model["mode"], model["people"]) for r in rows]
            )
            order = [
                rows[i]
                for i in sorted(
                    range(len(rows)),
                    key=lambda i: (-values[i], rows[i]["distance"], rows[i]["s"]),
                )
            ]
        else:
            order = sorted(
                rows,
                key=lambda r: (
                    -float(
                        np.dot(
                            vector(r, g, model["mode"], model["people"]),
                            model["weights"],
                        )
                    ),
                    r["distance"],
                    r["s"],
                ),
            )
        rank = next((i for i, r in enumerate(order, 1) if r["s"] == g["target"]), None)
        results.append(rank)
    return results


def summary(groups, model):
    rr = ranks(groups, model)
    user_rates = collections.defaultdict(list)
    for g, r in zip(groups, rr):
        user_rates[g["user"]].append(r == 1)
    return {
        "n": len(rr),
        "users": len(user_rates),
        "top1": rr.count(1),
        "top3": sum(r is not None and r <= 3 for r in rr),
        "mrr": round(sum(1 / r for r in rr if r) / len(rr), 4) if rr else None,
        "mean_user_top1": round(
            float(np.mean([np.mean(a) for a in user_rates.values()])), 4
        )
        if rr
        else None,
    }


def tune(groups, modes, auxiliary=()):
    groups = sorted(groups, key=lambda g: g["t"])
    cut = groups[int(0.7 * len(groups))]["t"]
    early = [g for g in groups if g["t"] < cut and g["known"] < cut]
    validation = [g for g in groups if g["t"] >= cut]
    best = None
    # Directions are weaker evidence. Try them as quarter-weight auxiliary examples
    # only when they were already known at the relevant training cutoff.
    for mix in [False, True] if auxiliary else [False]:
        aux = [dict(g, weight=0.25) for g in auxiliary] if mix else []
        train = early + [g for g in aux if g["t"] < cut and g["known"] < cut]
        for mode in modes:
            for c in (
                (0.03, 0.3, 3.0) if mode == "individual" else (0.03, 0.3, 3.0, "tree")
            ):
                trial = fit(train, mode, c)
                metric = summary(validation, trial)["mrr"]
                if best is None or metric > best[0]:
                    best = (metric, mode, c, aux)
    fitted = fit(groups + best[3], best[1], best[2])
    names = BASE.copy()
    if fitted["mode"] != "generic":
        names.extend(PERSONAL)
    context_terms = (
        ("distance", "price_delta")
        if fitted["mode"] == "generic"
        else ("distance", "price_delta", "brand_affinity")
    )
    names.extend(field + "*" + term for field in CONTEXT for term in context_terms)
    names.extend(
        "user" + str(index) + "*" + term
        for index in range(len(fitted["people"]))
        for term in ("log_distance", "price_delta", "approach", "habit")
    )
    count = (
        fitted["tree"].n_features_in_ if "tree" in fitted else len(fitted["weights"])
    )
    assert len(names) == count
    fitted["features"] = names
    fitted["auxiliary_training_choices"] = sum(usable(g) for g in best[3])
    return fitted


def run(path, expanded=True):
    engine = Choices(path, expanded=expanded)
    engine.load_prices(read(path, "prices"))
    groups = sorted(engine.decisions(), key=lambda g: g["t"])
    for g in groups:
        g["rows"] = engine.build(g)
    report = {}
    saved = {}
    for task in ("purchase", "directions"):
        all_g = [g for g in groups if g["task"] == task]
        cut = all_g[int(0.70 * len(all_g))]["t"]
        before = [g for g in all_g if g["t"] < cut and g["known"] < cut]
        later = [g for g in all_g if g["t"] >= cut]
        auxiliary = [
            g
            for g in groups
            if expanded
            and task == "purchase"
            and g["task"] == "directions"
            and g["t"] < cut
            and g["known"] < cut
            and usable(g)
        ]
        generic = tune(before, ["generic"], auxiliary)
        personal = tune(before, ["pooled", "individual"], auxiliary)
        models = {
            "nearest": "nearest",
            "lowest_available_price": "price",
            "habit": "habit",
            "generic": generic,
            "personal": personal,
        }
        saved[task] = {"generic": generic, "personal": personal}

        def profile(gs):
            return {
                "choices": len(gs),
                "users": len({g["user"] for g in gs}),
                "with_context": sum(bool(g["rows"]) for g in gs),
                "target_in_candidates": sum(
                    any(r["s"] == g["target"] for r in g["rows"]) for g in gs
                ),
                "trainable": sum(usable(g) for g in gs),
                "repeat_choices": sum(g["prior"] > 0 for g in gs),
                "priced_target_and_alternative": sum(
                    any(
                        r["s"] == g["target"] and r["price"] is not None
                        for r in g["rows"]
                    )
                    and any(
                        r["s"] != g["target"] and r["price"] is not None
                        for r in g["rows"]
                    )
                    for g in gs
                ),
                "two_or_more_prices": sum(
                    sum(r["price"] is not None for r in g["rows"]) >= 2 for g in gs
                ),
            }

        subsets = {
            "all": later,
            "prior_choice": [g for g in later if g["prior"]],
            "same_training_user": [
                g
                for g in later
                if g["user"] in {a["user"] for a in before if usable(a)}
            ],
            "covered": [g for g in later if usable(g)],
            "cold": [g for g in later if not g["prior"]],
        }
        result = {
            "freeze": utc(cut),
            "total": profile(all_g),
            "training": profile(before),
            "test": profile(later),
            "training_targets_not_yet_known": len(all_g) - len(before) - len(later),
            "test_counts_by_user": sorted(
                collections.Counter(g["user"] for g in later).values(), reverse=True
            ),
            "auxiliary_options": len(auxiliary),
            "auxiliary_selected": personal["auxiliary_training_choices"],
            "mode": personal["mode"],
            "C": personal["C"],
            "generic_C": generic["C"],
            "results": {
                k: {n: summary(gs, m) for n, m in models.items()}
                for k, gs in subsets.items()
            },
        }
        for subset, gs in subsets.items():
            left = ranks(gs, personal)
            result["results"][subset]["paired_top1"] = {}
            for name, baseline in (
                ("generic", generic),
                ("nearest", "nearest"),
                ("habit", "habit"),
            ):
                right = ranks(gs, baseline)
                result["results"][subset]["paired_top1"][name] = {
                    "personalized_only": sum(
                        a == 1 and b != 1 for a, b in zip(left, right)
                    ),
                    "baseline_only": sum(
                        a != 1 and b == 1 for a, b in zip(left, right)
                    ),
                }
        if task == "directions":
            result["observed_app_top1"] = sum(int(g["rank"] or 999) == 1 for g in later)
            result["observed_app_top3"] = sum(int(g["rank"] or 999) <= 3 for g in later)
        report[task] = result
    stem = "" if expanded else "nearest-shortlist-"
    joblib.dump(saved, path / (stem + "station-choice-models.joblib"))
    (path / (stem + "report.json")).write_text(json.dumps(report, indent=2) + "\n")
    return report


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("private_dir", type=Path)
    parser.add_argument(
        "--nearest-shortlist",
        action="store_true",
        help="Replay the original shortlisting experiment",
    )
    args = parser.parse_args()
    os.umask(0o077)
    run(args.private_dir, expanded=not args.nearest_shortlist)
