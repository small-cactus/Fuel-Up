# What unanswered visits add to Fuel Up’s station recommendations

Adding inferred stops ranked the correct station first on one additional confirmed fill. Both the original and expanded models ranked the correct station in their top three on 7 of 15 later fills. Thirteen of the test fills came from one person.

## What we could infer

The frozen December 6 snapshot contained 1,898 distinct terminal visits for six consenting participants. Participants reported getting fuel on 47 visits, gave a definitive negative answer on 40, and answered “unsure” on one. The remaining 1,810 visits had no recorded answer. This includes encounters too brief to trigger the current three-minute prompt. The denominator represents detected station encounters and excludes unobserved trips and installations with only app activity.

We trained a regularized logistic model on dwell, distance from the station while moving slowly, slow-fix counts and fractions, sample count, available step counts and whether location tracking ended in a gap. For an individual prediction, the model gives extra weight to that participant’s confirmed visits with similar measurements, including visits to the same station. Four units of pooled evidence stabilize the personal estimate. The 0.5 decision threshold gives a binary guess for every unanswered visit. Scores have no independent calibration on unanswered visits.

| Evidence available at the snapshot cutoff | Unanswered | Estimated fuel | Estimated no fuel |
| --- | ---: | ---: | ---: |
| Some answers from the same person (four participants) | 1,743 | 459 | 1,284 |
| Only answers from other people (two participants) | 67 | 13 | 54 |
| Total | 1,810 | 472 | 1,338 |

Of the 472 estimated fills, 377 were visits under two minutes. That leaves **95 estimated fills among 227 longer visits**. The short-visit estimates are especially unreliable. Only five short visits had an explicit answer, all from one person, and all five were negative. When we withheld all five and trained on longer visits, the personalized model called all five fills. This duration check uses other answers from the full snapshot and measures transfer to short visits. The small, selectively answered sample cannot establish the true number of purchases.

## Fuel detection checks

The main holdout froze the classifier on 70 answers available before November 11 at 20:13 UTC. We also replayed visits in time order, starting once eight earlier definitive answers and both classes were available. For earlier visits each model learned only from evidence available before the start of the visit’s UTC day. We capped every training cutoff at the original November freeze. The 17 later visits overlap the 79-visit replay.

| Prediction rule | Correct in chronological replay | Correct on later holdout |
| --- | ---: | ---: |
| Similar visits from the same person plus pooled evidence | 56 / 79 | 14 / 17 |
| Pooled stop measurements alone | 51 / 79 | 11 / 17 |
| Person’s usual answer, with pooled majority as fallback | 43 / 79 | 13 / 17 |
| Always guess fuel | 46 / 79 | 15 / 17 |

The personalized replay detected 39 of 46 reported fills and incorrectly called 16 of 33 reported negatives fills. On the later holdout it detected 13 of 15 fills and one of two negatives. All five answered visits under two minutes predated the first eligible replay model.

## Station recommendations

We reran the [previous station-choice experiment](../2026-12-06-personal-station-choice/README.md) on identical confirmed examples, candidates and model settings. Both arms used the same 29 usable confirmed training choices and 18 quarter-weight directions examples. The expanded ranker learned from earlier inferred fuel and no-fuel history by station and brand. Only completed stops with repeated observations and dwell inside the training range contributed. Guesses stopped contributing to an individual's inferred history as soon as an explicit answer became available.

For extra training destinations we used unanswered stops with a prospective fuel score of at least 0.65. Twenty earlier stops qualified and 16 had reconstructable alternatives and an approach fix five minutes before arrival. Each carried at most one-quarter the weight of a confirmation, scaled by the model’s confidence. Combined, those 16 carried the weight of 1.60 confirmed examples. The ranker saw only pre-arrival features for the choice it was predicting. A Go action contributed navigation intent. Every test destination came from a participant-reported fill. Missing candidate lists counted as misses.

| Method | Correct first choice | Correct in top three |
| --- | ---: | ---: |
| Usual station | 6 / 15 | 7 / 15 |
| Original personalized model | 6 / 15 | 7 / 15 |
| With inferred visits | 7 / 15 | 7 / 15 |
| With inferred visits of at least two minutes only | 7 / 15 | 7 / 15 |

The experiment supports using longer inferred stops as discounted preference evidence in further testing. It provides little evidence that learning from brief encounters improves destination recommendations. There were no later confirmed purchases available for testing the two participants who never answered.

## Reproduction

Use the private choice snapshot from the linked experiment. From the repository root, run the following with Python 3.11, NumPy, scikit-learn and joblib. Both paths should be private local directories outside the repository.

```sh
python3.11 scripts/driving-research/station-choice/export_stop_evidence.py "$STOP_SNAPSHOT"
python3.11 scripts/driving-research/station-choice/weak_choices.py "$CHOICE_SNAPSHOT" "$STOP_SNAPSHOT"
```

The first command uses protected read-only queries to export the consented stop measurements. The second reads the additional pre-arrival windows for eligible training visits on its first run and caches them locally. It checks the cohort and reproduces the original model’s holdout metrics before saving the new models, individual estimates and aggregate results. Only aggregate results are included here.
