# Can Fuel Up learn which gas station a person prefers?

Fuel Up has enough repeated choices for a habit-based prototype. This retrospective experiment found no advantage over recommending a person's usual station on later confirmed fills. The evidence is particularly thin for learning what someone will pay for a preferred brand or a shorter drive.

## Results

The purchase task ranks stations five minutes before a detected visit where the participant subsequently reported getting fuel. The directions task predicts the first station for which an installation requested directions in a session. A session may include many taps. Each task uses the first 70% of decisions by time for development, then tests on later decisions. Missing context or a missing destination counts as a miss.

| First-ranked station matched | Personalized model | Usual station | Model without personal history |
| --- | ---: | ---: | ---: |
| Later confirmed fills | 6 / 15 | 6 / 15 | 1 / 15 |
| Later confirmed fills with prior fill history | 5 / 14 | 6 / 14 | 1 / 14 |
| Later directions choices | 16 / 66 | 20 / 66 | 22 / 66 |
| Later directions choices with prior directions history | 13 / 45 | 17 / 45 | 19 / 45 |

“Usual station” picks the most frequently chosen candidate on the corresponding task and breaks ties by distance. On confirmed fills the personalized model and this rule each put the destination in their top three 7 times. Each got one first choice right that the other missed. Thirteen of the 15 test fills came from one participant. A success on a single visit from a new participant moved the overall result up to a tie.

On the navigation task, the chosen station was present in 32 of the 66 reconstructed lists. On those 32 decisions the personalized model ranked it first 16 times, versus 22 for the model without personal history. The original app recorded a displayed rank of one for the chosen station on 46 of all 66 Go actions. That describes what people tapped under the existing interface. The alternatives visible on screen were not logged, so this last figure is observational and the replay cannot reproduce the exact lists.

## Records and timing

The protected read used records received before 2026-12-06 05:00 UTC. The latest explicit answer per study visit yielded 47 confirmed fills from four currently consenting participants, distributed 39, 6, 1 and 1. The driving data was joined to app history only when the participant's device had already recorded its installation identifier. Across the app there were 5,030 recorded station selections and 239 Go actions, yielding 219 first navigation choices from 116 installations. App installations and study participants are different units.

The purchase freeze was November 11 at 20:13 UTC. Of 32 earlier confirmed fills, 29 had usable location and candidate data. The test had 12 reconstructable lists for 15 fills. For directions the freeze was November 27 at 23:51 UTC. Of 153 earlier choices, 73 had usable training lists. Sixty-six later choices came from 28 installations. Only 12 test choices came from installations that had usable earlier navigation examples during fitting.

Each replay uses client-side information known by the decision time. Training labels had to be known before the training freeze. Historical preferences and previous labels update as they become known during the replay; the trained model weights stay fixed. Station identity, brand and geometry use a present-day lookup restricted to the fixed inventory verified in September. Phone coordinates are used only for consenting study participants. The model ranks an observed encounter retrospectively; this does not establish when someone needs gas or what would happen if the app changed its recommendations.

## Candidates and features

The initial experiment considered up to 30 nearby inventory stations within the known search radius (default ten miles). On the purchase task it recovered the target for only 6 of 32 earlier fills. Its personalized model got 1 of 15 later fills right. After inspecting that result we broadened retrieval and reran the same time split. The expanded results above are exploratory. All candidates come from information available before the choice.

For confirmed fills we required an accepted GPS fix no more than two minutes old. We expanded the shortlist with earlier device catalogs, prior station interactions and stops, and nearby inventory along a straight-line heading projection, bounded to the larger of 25 km and the search radius. For navigation, the first prior station tap in the session locates the browsing area; a station interaction from the preceding 24 hours is the fallback. This predicts choices after some browsing or prior interaction. It cannot reconstruct a new user's initial search from a Go event alone.

The trained rankers can use:

- Distance, heading alignment, closing speed, speed, motion, time and day, recent app context and partial captured driving mileage when available.
- Earlier confirmed fills, negative answers, other station stops, brand and station visit frequencies, recency, repeated approaches, and station taps and directions history.
- Fuel grade, E85 and radius settings, brand-selection and membership counts, and eligible historical price comparisons. Program and brand names selected in settings were not present in the exported preference events. Inferred brand affinity comes from earlier station choices.
- Candidate-by-context interactions and, where validation favored them, per-user distance, price, heading and habit coefficients. Missing signals get explicit availability features where applicable or a neutral value; an unknown fuel grade uses regular as a price proxy.

The price lookup used retained daily station observations and prior timestamped research UI price snapshots. Both had to be known before the decision with a posting age under 24 hours. No current price was substituted for an expired observation. Across all 47 confirmed fills, **zero** had a matched price for the actual destination and a fresh price for another candidate in these sources. Fifteen later navigation choices had such comparisons, but zero earlier navigation training choices did. Cheapest-price rankings therefore have very limited interpretive value. Detailed station impressions, the full set of prices actually offered, brand-specific membership discounts and actual gallons or receipts were unavailable in this replay.

## Training and reproducibility

Within each earlier period a forward validation split selected models by mean reciprocal rank, assigning zero to misses. Candidates included regularized pairwise logistic ranking and shallow gradient boosting, plus a linear model with per-user coefficients. The generic comparison drops personal history, affinity interactions and per-user slopes. The purchase experiment also allowed earlier directions choices as quarter-weight auxiliary labels. Validation selected a pooled personalized pairwise model with 29 purchase examples and 18 auxiliary directions choices. For directions it selected a linear model with individual slopes.

The protected exporter and offline training scripts live in `scripts/driving-research/station-choice/`. Use Python 3.11 with NumPy, scikit-learn and joblib. This experiment used NumPy 2.3.3 and scikit-learn 1.6.1. Run from the repository root using a private directory outside the checkout:

```sh
python3.11 scripts/driving-research/station-choice/export.py "$private_dir"
python3.11 scripts/driving-research/station-choice/evaluate.py "$private_dir"
python3.11 scripts/driving-research/station-choice/evaluate.py "$private_dir" --nearest-shortlist
```

The model bundle stays local because its individual-slope lookup can contain installation identifiers. Only aggregate evaluation results are published. The frozen private snapshot is needed to reproduce exact results as retention, consent and station metadata change.
