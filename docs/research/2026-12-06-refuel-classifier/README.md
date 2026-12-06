# Predicting whether a station visit included a fuel purchase

The offline classifier detected 5 of 7 participant-reported fills on a 20-visit holdout. Six of its 11 positive calls were false alarms. That error rate makes it unsuitable for automatically logging purchases.

## Dataset and evaluation

A protected production read used events received before 2026-12-06 05:00 UTC for participants with current consent at extraction. The latest explicit answer for each participant and visit supplied the reference outcome. Of 88 uniquely answered visits, 87 had a definitive answer and a terminal event. One “unsure” answer was excluded. A negative answer could mean “stopped, no fuel” or “not a stop.” Unanswered visits were excluded.

The split reserved whole participants, targeting 30% of eligible visits by count and requiring at least two participants on each side. Outcome values did not determine group selection. Training comprised 67 visits from two participants (40 fills and 27 negatives). Testing comprised 20 visits from the other two (7 fills and 13 negatives). One participant accounted for 65 training visits, another for 18 test visits. These are repeated observations in a small, self-selected study.

The class-balanced logistic regression used L2 regularization (C = 0.25) and a decision threshold of 0.5. Training data alone determined missing-value medians and standardization. Inputs were observed dwell, departure or tracking gap, typical distance of slow fixes from the catalog station point, fraction of fixes at low speed, and phone steps during the visit. A transformed dwell feature captures how far the duration is from five minutes. Truncated step windows were treated as missing. The analysis is retrospective, after terminal events and pedometer processing. Catalog coordinates were read at extraction. The model does not use responses, participant identity or station identity as predictive features. Scores from balanced training are uncalibrated.

| Held-out outcome | Predicted fill | Predicted no fill |
| --- | ---: | ---: |
| Reported fill | 5 | 2 |
| Reported no fill | 6 | 7 |

Accuracy was 60%, precision 45%, recall 71%, specificity 54%, and ROC AUC 0.75. Always predicting no fill would have scored 65% accuracy and missed all seven fills. Three of the six false alarms were stops without fueling, and three were reported as no stop.

A separate manual assessment assigned a yes/no best guess, confidence and rationale to every test visit before opening the model calls or participant answers. It matched 15 of 20 participant answers, including 5 of 7 fills. The reviewer marked 16 calls low-confidence and four moderate-confidence. Dwell, phone movement and proximity can establish that a phone was near a station. They cannot establish that payment occurred. The private case review retains each independent judgment alongside the participant response.

## Reproduction

Use the protected read-only SQL in `scripts/driving-research/refuelVisitFeatures.sql`. Substitute the quoted UTC timestamp above for `:cutoff` and save the resulting rows as a JSON array in a private directory. Keep the private rows, sealed outcomes and case review outside Git. This run used Python 3.11, NumPy 2.3.3 and scikit-learn 1.6.1.

```sh
umask 077
python3 scripts/driving-research/trainRefuelVisit.py fit "$private_dir/features.json" "$private_dir"
python3 scripts/driving-research/trainRefuelVisit.py score "$private_dir/model.json" "$private_dir/blinded.json"
```

The fit command writes fitted parameters, a blind review sheet, and a separate sealed outcome file. The score command accepts a JSON array of terminal visit features and returns predictions in the same order. Re-extraction depends on current consent and the current station catalog. The fitted model and scores for this evaluation are saved locally.
