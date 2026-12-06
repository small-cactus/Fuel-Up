const { haversineDistanceMeters } = require('../../screens/onboarding/predictive/simulationMath.cjs');
const { estimateFuelState } = require('../rangeEstimator.js');
const { DEFAULT_OPTIONS } = require('./options.js');
const { clamp } = require('./math.js');
const {
  computeMeanSpeed,
  computeTripDurationMs,
  buildPresentationPlan,
} = require('./tripContext.js');
const { recommend } = require('./recommend.js');

/**
 * Create a stateful recommender that tracks per-station cooldowns so the same
 * station isn't recommended repeatedly. Usage mirrors the engine:
 *
 *   const rec = createPredictiveRecommender({ cooldownMs: 600000 });
 *   rec.setStations(stations);
 *   rec.setProfile(profile);
 *   rec.pushLocation(sample) → null | recommendation
 */
function createPredictiveRecommender(options = {}) {
  const opts = { ...DEFAULT_OPTIONS, ...options };
  let window = [];
  let stations = [];
  let profile = null;
  let lastSample = null;
  let milesSinceLastFill = null;
  let tripDistanceMeters = 0;
  const cooldowns = new Map(); // stationId -> expiry ms
  const firedEvents = []; // history of all recommendations this session
  let pendingRecommendation = null;
  let recommendationCandidate = null;
  let latestDecisionSnapshot = null;
  let latestSuppression = null;
  const learnedCommitmentStates = new Map();
  let noOfferCommitment = 0;
  let learnedSuppressionAccumulator = null;
  const enforcePresentationTiming = Boolean(opts.enforcePresentationTiming);

  function getTotalHistoryVisits() {
    if (!profile || !Array.isArray(profile.visitHistory)) return 0;
    return profile.visitHistory.reduce((sum, entry) => sum + (Number(entry?.visitCount) || 0), 0);
  }

  function initializeFuelStateFromProfile(nextProfile) {
    if (Number.isFinite(Number(nextProfile?.estimatedMilesSinceLastFill))) {
      return Number(nextProfile.estimatedMilesSinceLastFill);
    }
    const fillUpHistory = Array.isArray(nextProfile?.fillUpHistory) ? nextProfile.fillUpHistory : [];
    if (fillUpHistory.length === 0) {
      return null;
    }
    return estimateFuelState(fillUpHistory, {
      typicalIntervalMiles: nextProfile?.typicalFillUpIntervalMiles,
    }).milesSinceLastFill;
  }

  function getLearnedCommitmentState(stationId) {
    if (!stationId) return null;
    return learnedCommitmentStates.get(String(stationId)) || null;
  }

  function decayLearnedCommitmentStates(nowMs, visibleStationIds = new Set()) {
    for (const [stationId, state] of learnedCommitmentStates.entries()) {
      const visible = visibleStationIds.has(String(stationId));
      const decayedScore = (Number(state?.score) || 0) * (visible ? 1 : opts.learnedCommitmentAccumulatorDecay);
      const updatedState = {
        ...state,
        score: decayedScore,
        persistenceSamples: visible ? (Number(state?.persistenceSamples) || 0) : 0,
        notVisibleSamples: visible ? 0 : ((Number(state?.notVisibleSamples) || 0) + 1),
        lastUpdatedAt: nowMs,
      };
      if (updatedState.score < 0.05 && (updatedState.notVisibleSamples || 0) >= 6) {
        learnedCommitmentStates.delete(stationId);
      } else {
        learnedCommitmentStates.set(stationId, updatedState);
      }
    }
    noOfferCommitment *= opts.learnedCommitmentAccumulatorNoOfferDecay;
  }

  function cloneDecisionSnapshotWithSelectedCandidate(snapshot, selectedStationId, recommendation) {
    if (!snapshot) return null;
    return {
      ...snapshot,
      recommendation: recommendation
        ? {
          stationId: recommendation.stationId,
          type: recommendation.type,
          confidence: recommendation.confidence,
          forwardDistance: recommendation.forwardDistance,
        }
        : null,
      candidates: Array.isArray(snapshot.candidates)
        ? snapshot.candidates.map(candidate => ({
          ...candidate,
          selected: candidate?.stationId === selectedStationId,
        }))
        : [],
    };
  }

  function computeLearnedCommitmentSupport(snapshot, candidate, state) {
    if (!snapshot || !candidate) {
      return { support: 0, noOfferPressure: 0, margin: 0 };
    }
    const tripFuelIntentSurplus = Math.max(
      0,
      (Number(snapshot.tripFuelIntentScore) || 0) - (Number(snapshot.tripFuelIntentThreshold) || 0)
    );
    const leadMargin = Math.max(
      0,
      (Number(candidate.destinationMarginToLeader) || 0) * -1
    );
    const closingAlongTrack = (
      Number.isFinite(Number(state?.lastAlongTrack)) &&
      Number.isFinite(Number(candidate.alongTrack)) &&
      Number(candidate.alongTrack) < Number(state.lastAlongTrack)
    ) ? 1 : 0;
    const support = clamp(
      (tripFuelIntentSurplus * 0.26) +
      ((Number(snapshot.tripFuelIntentScore) || 0) * 0.14) +
      ((Number(snapshot.fuelNeedScore) || 0) * 0.10) +
      ((Number(candidate.intentEvidence) || 0) * 0.18) +
      ((Number(candidate.effectiveDestinationProbability) || 0) * 0.10) +
      ((Number(candidate.contextualObservedConversionRate) || 0) * 0.10) +
      ((Number(candidate.observedConversionRate) || 0) * 0.06) +
      ((Number(candidate.visitShare) || 0) * 0.08) +
      ((Number(candidate.routeHabitShare) || 0) * 0.10) +
      ((Number(candidate.predictedDefaultAligned) ? 0.08 : 0)) +
      ((Number(candidate.destinationRank) === 1 ? 0.04 : 0)) +
      (leadMargin * 0.04) +
      (closingAlongTrack * 0.04) -
      ((Number(candidate.observedSkipScore) || 0) * 0.10),
      0,
      1.1,
    );
    const strongestHistorySignal = Math.max(
      Number(candidate.visitShare) || 0,
      Number(candidate.routeHabitShare) || 0,
      Number(candidate.contextualObservedConversionRate) || 0,
      Number(candidate.observedConversionRate) || 0,
    );
    const noOfferPressure = clamp(
      opts.learnedCommitmentAccumulatorNoOfferBase +
      (clamp((0.28 - (Number(snapshot.fuelNeedScore) || 0)) / 0.28, 0, 1) * opts.learnedCommitmentAccumulatorNoOfferLowNeedWeight) +
      (clamp((0.10 - Math.max(0, leadMargin)) / 0.10, 0, 1) * opts.learnedCommitmentAccumulatorNoOfferAmbiguityWeight) +
      (clamp((0.18 - strongestHistorySignal) / 0.18, 0, 1) * opts.learnedCommitmentAccumulatorNoOfferWeakHistoryWeight),
      0,
      1,
    );
    const nextScore = clamp(
      ((Number(state?.score) || 0) * opts.learnedCommitmentAccumulatorDecay) +
      (support * 0.22),
      0,
      1.6
    );
    const nextNoOfferCommitment = clamp(
      (noOfferCommitment * opts.learnedCommitmentAccumulatorNoOfferDecay) +
      (noOfferPressure * 0.22),
      0,
      1.6
    );
    return {
      support,
      noOfferPressure,
      nextScore,
      nextNoOfferCommitment,
      margin: nextScore - nextNoOfferCommitment,
    };
  }

  function updateLearnedCommitmentAccumulator(snapshot, nowMs) {
    if (!opts.enableLearnedCommitmentAccumulator || !snapshot || getTotalHistoryVisits() < opts.learnedCommitmentAccumulatorMinHistoryVisits) {
      decayLearnedCommitmentStates(nowMs);
      return;
    }
    const candidateCount = Number(snapshot?.candidateCount) || 0;
    const visibleCandidates = Array.isArray(snapshot?.candidates) ? snapshot.candidates : [];
    const visibleStationIds = new Set(visibleCandidates.map(candidate => String(candidate?.stationId || '')));
    decayLearnedCommitmentStates(nowMs, visibleStationIds);
    if (candidateCount <= 0 || candidateCount > opts.learnedCommitmentAccumulatorMaxCandidateCount) {
      return;
    }
    for (const candidate of visibleCandidates) {
      const stationId = String(candidate?.stationId || '');
      if (!stationId) continue;
      const meaningfulLearnedSupport = (
        (Number(candidate.visitShare) || 0) >= opts.learnedCommitmentAccumulatorMinVisitShare ||
        (Number(candidate.routeHabitShare) || 0) >= opts.learnedCommitmentAccumulatorMinRouteHabitShare ||
        (Number(candidate.contextualObservedConversionRate) || 0) >= opts.learnedCommitmentAccumulatorMinContextualObservedConversionRate ||
        (Number(candidate.observedConversionRate) || 0) >= opts.learnedCommitmentAccumulatorMinObservedConversionRate
      );
      if (!meaningfulLearnedSupport) continue;
      const priorState = getLearnedCommitmentState(stationId) || {
        score: 0,
        visibleSamples: 0,
        persistenceSamples: 0,
        notVisibleSamples: 0,
        lastAlongTrack: null,
      };
      const metrics = computeLearnedCommitmentSupport(snapshot, candidate, priorState);
      const persistentLeader = Boolean(
        candidate?.selected ||
        candidate?.predictedDefaultAligned ||
        Number(candidate?.destinationRank) === 1
      );
      learnedCommitmentStates.set(stationId, {
        score: metrics.nextScore,
        visibleSamples: (Number(priorState.visibleSamples) || 0) + 1,
        persistenceSamples: persistentLeader
          ? ((Number(priorState.persistenceSamples) || 0) + 1)
          : 0,
        lastSeenAt: nowMs,
        lastUpdatedAt: nowMs,
        lastAlongTrack: Number(candidate?.alongTrack) || null,
        lastCandidateCount: candidateCount,
        lastMargin: metrics.margin,
        lastSupport: metrics.support,
        lastTripFuelIntentSurplus: Math.max(
          0,
          (Number(snapshot.tripFuelIntentScore) || 0) - (Number(snapshot.tripFuelIntentThreshold) || 0)
        ),
        lastFuelNeedScore: Number(snapshot.fuelNeedScore) || 0,
        lastIntentEvidence: Number(candidate.intentEvidence) || 0,
        lastEffectiveProbability: Number(candidate.effectiveDestinationProbability) || 0,
        lastVisitShare: Number(candidate.visitShare) || 0,
        lastRouteHabitShare: Number(candidate.routeHabitShare) || 0,
        lastContextualObservedConversionRate: Number(candidate.contextualObservedConversionRate) || 0,
        lastObservedConversionRate: Number(candidate.observedConversionRate) || 0,
        lastObservedSkipScore: Number(candidate.observedSkipScore) || 0,
      });
      noOfferCommitment = metrics.nextNoOfferCommitment;
    }
  }

  function getLearnedCommitmentBoost(snapshot, recommendation) {
    if (
      !opts.enableLearnedCommitmentAccumulator ||
      !snapshot ||
      !recommendation ||
      recommendation.type !== 'predicted_stop'
    ) {
      return null;
    }
    const candidate = findMatchingDecisionCandidate(snapshot, recommendation);
    const state = getLearnedCommitmentState(recommendation.stationId);
    if (!candidate || !state) {
      return null;
    }
    return {
      score: Number(state.score) || 0,
      margin: Number(state.lastMargin) || 0,
      visibleSamples: Number(state.visibleSamples) || 0,
      persistenceSamples: Number(state.persistenceSamples) || 0,
      candidate,
    };
  }

  function buildAccumulatedLearnedRecommendation(snapshot) {
    if (
      !opts.enableLearnedCommitmentAccumulator ||
      !latestSuppression ||
      !snapshot ||
      getTotalHistoryVisits() < opts.learnedCommitmentAccumulatorMinHistoryVisits
    ) {
      return null;
    }
    if (
      latestSuppression.reason !== 'predicted_stop_below_probability_or_confidence' &&
      latestSuppression.reason !== 'predicted_stop_low_specificity_blocked'
    ) {
      return null;
    }
    const candidateCount = Number(snapshot?.candidateCount) || 0;
    if (candidateCount <= 0 || candidateCount > opts.learnedCommitmentAccumulatorMaxCandidateCount) {
      return null;
    }
    const candidateStationId = String(
      latestSuppression.candidateStationId ||
      latestSuppression.predictedDefaultStationId ||
      snapshot.predictedDefaultStationId ||
      ''
    );
    if (!candidateStationId) {
      return null;
    }
    const candidate = Array.isArray(snapshot.candidates)
      ? snapshot.candidates.find(entry => String(entry?.stationId || '') === candidateStationId)
      : null;
    const state = getLearnedCommitmentState(candidateStationId);
    const tripFuelIntentSurplus = Math.max(
      0,
      (Number(snapshot.tripFuelIntentScore) || 0) - (Number(snapshot.tripFuelIntentThreshold) || 0)
    );
    if (!candidate || !state) {
      return null;
    }
    if (
      (Number(state.visibleSamples) || 0) < opts.learnedCommitmentAccumulatorMinVisibleSamples ||
      (Number(state.persistenceSamples) || 0) < opts.learnedCommitmentAccumulatorMinPersistenceSamples ||
      (Number(state.score) || 0) < opts.learnedCommitmentAccumulatorMinScore ||
      (Number(state.lastMargin) || 0) < opts.learnedCommitmentAccumulatorMinMargin ||
      (Number(candidate.alongTrack) || 0) < opts.minTriggerDistanceMeters ||
      (Number(candidate.alongTrack) || 0) > opts.learnedCommitmentAccumulatorMaxDistanceMeters ||
      (Number(snapshot.fuelNeedScore) || 0) < opts.learnedCommitmentAccumulatorMinFuelNeed ||
      tripFuelIntentSurplus < opts.learnedCommitmentAccumulatorMinTripFuelIntentSurplus ||
      (Number(candidate.intentEvidence) || 0) < opts.learnedCommitmentAccumulatorMinIntentEvidence ||
      (Number(candidate.effectiveDestinationProbability) || 0) < opts.learnedCommitmentAccumulatorMinEffectiveProbability ||
      (Number(candidate.observedSkipScore) || 0) > opts.learnedCommitmentAccumulatorMaxObservedSkip
    ) {
      return null;
    }
    const recommendation = {
      stationId: candidate.stationId,
      type: 'predicted_stop',
      confidence: clamp(
        0.42 +
        ((Number(state.score) || 0) * 0.16) +
        ((Number(state.lastMargin) || 0) * 0.30),
        0,
        0.82
      ),
      reason: `Predicted stop (accumulated corridor support ${Math.round(clamp(Number(state.score) || 0, 0, 1.5) * 100 / 1.5)}%)`,
      forwardDistance: Number(candidate.alongTrack) || 0,
      fuelNeedScore: Number(snapshot.fuelNeedScore) || 0,
      decisionSnapshot: null,
      mlFeatures: {
        tripFuelIntentScore: Number(snapshot.tripFuelIntentScore) || 0,
        tripFuelIntentThreshold: Number(snapshot.tripFuelIntentThreshold) || 0,
        timePatternStrength: Number(snapshot.timePatternStrength) || 0,
        fuelNeedScore: Number(snapshot.fuelNeedScore) || 0,
        historyStrength: Number(snapshot.historyStrength) || 0,
        candidateEffectiveDestinationProbability: Number(candidate.effectiveDestinationProbability) || 0,
        candidateIntentEvidence: Number(candidate.intentEvidence) || 0,
        candidateVisitShare: Number(candidate.visitShare) || 0,
        candidateRouteHabitShare: Number(candidate.routeHabitShare) || 0,
        candidateContextualObservedConversionRate: Number(candidate.contextualObservedConversionRate) || 0,
        candidateObservedConversionRate: Number(candidate.observedConversionRate) || 0,
        candidateObservedSkipScore: Number(candidate.observedSkipScore) || 0,
        commitmentScore: Number(state.score) || 0,
        commitmentMargin: Number(state.lastMargin) || 0,
        commitmentVisibleSamples: Number(state.visibleSamples) || 0,
        commitmentPersistenceSamples: Number(state.persistenceSamples) || 0,
      },
    };
    recommendation.decisionSnapshot = cloneDecisionSnapshotWithSelectedCandidate(
      snapshot,
      candidate.stationId,
      recommendation,
    );
    recommendation.presentation = buildPresentationPlan(window, recommendation, candidate, opts);
    recommendation.commitmentAccumulator = {
      score: Number(state.score) || 0,
      margin: Number(state.lastMargin) || 0,
      visibleSamples: Number(state.visibleSamples) || 0,
      persistenceSamples: Number(state.persistenceSamples) || 0,
      synthesized: true,
      suppressionReason: latestSuppression.reason,
    };
    return recommendation;
  }

  function resetLearnedSuppressionAccumulator() {
    learnedSuppressionAccumulator = null;
  }

  function updateLearnedSuppressionAccumulator(suppression) {
    if (
      !opts.enableLearnedSuppressionAccumulatorRecovery ||
      !suppression ||
      getTotalHistoryVisits() < opts.learnedSuppressionAccumulatorMinHistoryVisits
    ) {
      resetLearnedSuppressionAccumulator();
      return;
    }
    if (suppression.reason !== 'predicted_stop_below_probability_or_confidence') {
      resetLearnedSuppressionAccumulator();
      return;
    }
    const snapshot = suppression.decisionSnapshot;
    const stationId = String(
      suppression.candidateStationId ||
      suppression.predictedDefaultStationId ||
      snapshot?.predictedDefaultStationId ||
      ''
    );
    const candidate = Array.isArray(snapshot?.candidates)
      ? snapshot.candidates.find(entry => String(entry?.stationId || '') === stationId)
      : null;
    const candidateCount = Number(snapshot?.candidateCount) || 0;
    const tripFuelIntentSurplus = Math.max(
      0,
      (Number(snapshot?.tripFuelIntentScore) || 0) - (Number(snapshot?.tripFuelIntentThreshold) || 0)
    );
    const eligible = Boolean(
      stationId &&
      candidate &&
      candidateCount === opts.learnedSuppressionAccumulatorMaxCandidateCount &&
      (Number(candidate.alongTrack) || 0) <= opts.learnedSuppressionAccumulatorMaxDistanceMeters &&
      (Number(snapshot?.fuelNeedScore) || 0) >= opts.learnedSuppressionAccumulatorMinFuelNeed &&
      tripFuelIntentSurplus >= opts.learnedSuppressionAccumulatorMinTripFuelIntentSurplus &&
      (Number(candidate.intentEvidence) || 0) >= opts.learnedSuppressionAccumulatorMinIntentEvidence &&
      (Number(candidate.visitShare) || 0) >= opts.learnedSuppressionAccumulatorMinVisitShare &&
      (Number(candidate.routeHabitShare) || 0) >= opts.learnedSuppressionAccumulatorMinRouteHabitShare &&
      (
        (Number(candidate.contextualObservedConversionRate) || 0) >= opts.learnedSuppressionAccumulatorMinContextualObservedConversionRate ||
        (Number(candidate.observedConversionRate) || 0) >= opts.learnedSuppressionAccumulatorMinObservedConversionRate
      )
    );
    if (!eligible) {
      resetLearnedSuppressionAccumulator();
      return;
    }
    const routeSampleIndex = Number.isInteger(suppression?.routeSampleIndex)
      ? suppression.routeSampleIndex
      : null;
    const consecutive = Boolean(
      learnedSuppressionAccumulator &&
      learnedSuppressionAccumulator.stationId === stationId &&
      routeSampleIndex != null &&
      learnedSuppressionAccumulator.lastRouteSampleIndex != null &&
      routeSampleIndex <= (learnedSuppressionAccumulator.lastRouteSampleIndex + opts.learnedSuppressionAccumulatorGapToleranceSamples)
    );
    const priorAccumulator = consecutive ? learnedSuppressionAccumulator : null;
    const priorProbability = Number(priorAccumulator?.lastEffectiveProbability);
    const priorIntentEvidence = Number(priorAccumulator?.lastIntentEvidence);
    const priorTripFuelIntent = Number(priorAccumulator?.lastTripFuelIntentScore);
    const currentProbability = Number(candidate.effectiveDestinationProbability) || 0;
    const currentIntentEvidence = Number(candidate.intentEvidence) || 0;
    const currentTripFuelIntent = Number(snapshot?.tripFuelIntentScore) || 0;
    const observedSamples = priorAccumulator ? (Number(priorAccumulator.observedSamples) || 0) + 1 : 1;
    const sumAbsProbabilityDelta = (Number(priorAccumulator?.sumAbsProbabilityDelta) || 0) +
      (priorAccumulator && Number.isFinite(priorProbability)
        ? Math.abs(currentProbability - priorProbability)
        : 0);
    const sumAbsIntentDelta = (Number(priorAccumulator?.sumAbsIntentDelta) || 0) +
      (priorAccumulator && Number.isFinite(priorIntentEvidence)
        ? Math.abs(currentIntentEvidence - priorIntentEvidence)
        : 0);
    const sumAbsTripFuelIntentDelta = (Number(priorAccumulator?.sumAbsTripFuelIntentDelta) || 0) +
      (priorAccumulator && Number.isFinite(priorTripFuelIntent)
        ? Math.abs(currentTripFuelIntent - priorTripFuelIntent)
        : 0);
    const minEffectiveProbability = priorAccumulator
      ? Math.min(Number(priorAccumulator.minEffectiveProbability) || currentProbability, currentProbability)
      : currentProbability;
    const maxEffectiveProbability = priorAccumulator
      ? Math.max(Number(priorAccumulator.maxEffectiveProbability) || currentProbability, currentProbability)
      : currentProbability;
    learnedSuppressionAccumulator = {
      stationId,
      streak: priorAccumulator ? (priorAccumulator.streak + 1) : 1,
      observedSamples,
      lastRouteSampleIndex: routeSampleIndex,
      candidate,
      snapshot,
      suppressionReason: suppression.reason,
      lastEffectiveProbability: currentProbability,
      lastIntentEvidence: currentIntentEvidence,
      lastTripFuelIntentScore: currentTripFuelIntent,
      sumAbsProbabilityDelta,
      sumAbsIntentDelta,
      sumAbsTripFuelIntentDelta,
      minEffectiveProbability,
      maxEffectiveProbability,
    };
  }

  function buildSuppressionAccumulatedRecommendation() {
    if (
      !opts.enableLearnedSuppressionAccumulatorRecovery ||
      !latestSuppression ||
      !learnedSuppressionAccumulator ||
      learnedSuppressionAccumulator.streak < opts.learnedSuppressionAccumulatorMinStreak
    ) {
      return null;
    }
    const stationId = String(
      latestSuppression.candidateStationId ||
      latestSuppression.predictedDefaultStationId ||
      ''
    );
    if (!stationId || learnedSuppressionAccumulator.stationId !== stationId) {
      return null;
    }
    const candidate = learnedSuppressionAccumulator.candidate;
    const snapshot = learnedSuppressionAccumulator.snapshot;
    if (!candidate || !snapshot) {
      return null;
    }
    const tripFuelIntentSurplus = Math.max(
      0,
      (Number(snapshot.tripFuelIntentScore) || 0) - (Number(snapshot.tripFuelIntentThreshold) || 0)
    );
    const observedSamples = Math.max(1, Number(learnedSuppressionAccumulator.observedSamples) || 1);
    const averageProbabilityDelta = (Number(learnedSuppressionAccumulator.sumAbsProbabilityDelta) || 0) / Math.max(1, observedSamples - 1);
    const averageIntentDelta = (Number(learnedSuppressionAccumulator.sumAbsIntentDelta) || 0) / Math.max(1, observedSamples - 1);
    const averageTripFuelIntentDelta = (Number(learnedSuppressionAccumulator.sumAbsTripFuelIntentDelta) || 0) / Math.max(1, observedSamples - 1);
    const probabilitySpan = Math.max(
      0,
      (Number(learnedSuppressionAccumulator.maxEffectiveProbability) || 0) -
      (Number(learnedSuppressionAccumulator.minEffectiveProbability) || 0)
    );
    if (
      (Number(candidate.alongTrack) || 0) < opts.learnedSuppressionAccumulatorMinDistanceMeters ||
      (Number(candidate.alongTrack) || 0) > opts.learnedSuppressionAccumulatorMaxDistanceMeters ||
      (Number(snapshot.fuelNeedScore) || 0) < opts.learnedSuppressionAccumulatorMinFuelNeed ||
      tripFuelIntentSurplus < opts.learnedSuppressionAccumulatorMinTripFuelIntentSurplus ||
      (Number(candidate.intentEvidence) || 0) < opts.learnedSuppressionAccumulatorMinIntentEvidence ||
      (Number(candidate.effectiveDestinationProbability) || 0) < opts.learnedSuppressionAccumulatorMinEffectiveProbability ||
      (Number(candidate.visitShare) || 0) < opts.learnedSuppressionAccumulatorMinVisitShare ||
      (Number(candidate.routeHabitShare) || 0) < opts.learnedSuppressionAccumulatorMinRouteHabitShare ||
      (Number(candidate.observedSkipScore) || 0) > opts.learnedSuppressionAccumulatorMaxObservedSkip ||
      averageProbabilityDelta > opts.learnedSuppressionAccumulatorMaxAverageProbabilityDelta ||
      averageIntentDelta > opts.learnedSuppressionAccumulatorMaxAverageIntentDelta ||
      averageTripFuelIntentDelta > opts.learnedSuppressionAccumulatorMaxAverageTripFuelIntentDelta ||
      probabilitySpan < opts.learnedSuppressionAccumulatorMinProbabilitySpan
    ) {
      return null;
    }
    const recommendation = {
      stationId: candidate.stationId,
      type: 'predicted_stop',
      confidence: clamp(
        0.46 + (Math.min(0.18, (learnedSuppressionAccumulator.streak - opts.learnedSuppressionAccumulatorMinStreak) * 0.02)),
        0,
        0.70
      ),
      reason: `Predicted stop (stable learned support ${learnedSuppressionAccumulator.streak}x)`,
      forwardDistance: Number(candidate.alongTrack) || 0,
      fuelNeedScore: Number(snapshot.fuelNeedScore) || 0,
      decisionSnapshot: null,
      mlFeatures: {
        tripFuelIntentScore: Number(snapshot.tripFuelIntentScore) || 0,
        tripFuelIntentThreshold: Number(snapshot.tripFuelIntentThreshold) || 0,
        timePatternStrength: Number(snapshot.timePatternStrength) || 0,
        fuelNeedScore: Number(snapshot.fuelNeedScore) || 0,
        historyStrength: Number(snapshot.historyStrength) || 0,
        candidateEffectiveDestinationProbability: Number(candidate.effectiveDestinationProbability) || 0,
        candidateIntentEvidence: Number(candidate.intentEvidence) || 0,
        candidateVisitShare: Number(candidate.visitShare) || 0,
        candidateRouteHabitShare: Number(candidate.routeHabitShare) || 0,
        candidateContextualObservedConversionRate: Number(candidate.contextualObservedConversionRate) || 0,
        candidateObservedConversionRate: Number(candidate.observedConversionRate) || 0,
        candidateObservedSkipScore: Number(candidate.observedSkipScore) || 0,
        learnedSuppressionStreak: learnedSuppressionAccumulator.streak,
        learnedSuppressionAverageProbabilityDelta: averageProbabilityDelta,
        learnedSuppressionAverageIntentDelta: averageIntentDelta,
        learnedSuppressionAverageTripFuelIntentDelta: averageTripFuelIntentDelta,
        learnedSuppressionProbabilitySpan: probabilitySpan,
      },
    };
    recommendation.decisionSnapshot = cloneDecisionSnapshotWithSelectedCandidate(
      snapshot,
      candidate.stationId,
      recommendation,
    );
    recommendation.presentation = buildPresentationPlan(window, recommendation, candidate, opts);
    recommendation.commitmentAccumulator = {
      synthesized: true,
      suppressionStreak: learnedSuppressionAccumulator.streak,
      suppressionReason: learnedSuppressionAccumulator.suppressionReason,
      averageProbabilityDelta,
      averageIntentDelta,
      averageTripFuelIntentDelta,
      probabilitySpan,
    };
    return recommendation;
  }

  function updateFuelState(sample) {
    if (!lastSample) {
      lastSample = sample;
      return;
    }
    const elapsedMs = Math.max(0, Number(sample?.timestamp) - Number(lastSample?.timestamp));
    const deltaMeters = haversineDistanceMeters(
      { latitude: lastSample.latitude, longitude: lastSample.longitude },
      { latitude: sample.latitude, longitude: sample.longitude }
    );
    lastSample = sample;
    if (!Number.isFinite(deltaMeters) || deltaMeters <= 3 || deltaMeters > 2500) {
      return;
    }
    if (elapsedMs > 0) {
      const inferredSpeed = deltaMeters / (elapsedMs / 1000);
      if (inferredSpeed > opts.maxDrivingSpeedMps * 1.5) {
        return;
      }
    }
    if (milesSinceLastFill == null) {
      milesSinceLastFill = initializeFuelStateFromProfile(profile) || 0;
    }
    tripDistanceMeters += deltaMeters;
    milesSinceLastFill += deltaMeters / 1609.344;
  }

  function getRequiredConsistencyCount(recommendation) {
    if (!recommendation) return opts.minStableRecommendationCount;
    const fuelNeed = clamp(Number(recommendation.fuelNeedScore) || 0, 0, 1);
    if (recommendation.type === 'urgent_any') {
      return opts.minStableRecommendationCountUrgent;
    }
    if (recommendation.type === 'turn_in_commitment') {
      return opts.minStableRecommendationCountCommitment;
    }
    const hasHistory = getTotalHistoryVisits() > 0;
    let required = hasHistory
      ? opts.minStableRecommendationCountWithHistory
      : opts.minStableRecommendationCount;
    const routineSingleCandidate = (
      recommendation.type === 'predicted_stop' &&
      recommendation.decisionSnapshot?.candidateCount === 1 &&
      typeof recommendation.reason === 'string' &&
      (
        recommendation.reason.startsWith('Routine stop ahead') ||
        recommendation.reason.startsWith('Anchored routine stop ahead') ||
        recommendation.reason.startsWith('Timed routine stop ahead')
      )
    );
    if (routineSingleCandidate) {
      required = hasHistory
        ? Math.min(
          required,
          typeof recommendation.reason === 'string' && recommendation.reason.startsWith('Anchored routine stop ahead')
            ? opts.minStableRecommendationCountAnchoredRoutineSingleCandidate
            : (
              typeof recommendation.reason === 'string' && recommendation.reason.startsWith('Timed routine stop ahead')
                ? opts.minStableRecommendationCountTimedRoutineRecovery
                : opts.minStableRecommendationCountRoutineSingleCandidate
            )
        )
        : required;
    }
    const selectedDecisionCandidate = Array.isArray(recommendation.decisionSnapshot?.candidates)
      ? recommendation.decisionSnapshot.candidates.find(candidate => candidate?.selected)
      : null;
    const runnerUpDecisionCandidate = Array.isArray(recommendation.decisionSnapshot?.candidates)
      ? recommendation.decisionSnapshot.candidates
        .filter(candidate => candidate && !candidate.selected)
        .sort((left, right) =>
          (Number(right?.effectiveDestinationProbability) || 0) - (Number(left?.effectiveDestinationProbability) || 0) ||
          (Number(right?.intentEvidence) || 0) - (Number(left?.intentEvidence) || 0)
        )[0] || null
      : null;
    const noHistoryStrongSingleCandidatePattern = Boolean(
      !hasHistory &&
      recommendation.type === 'cold_start_best_value' &&
      Number(recommendation.decisionSnapshot?.candidateCount) === 1 &&
      selectedDecisionCandidate &&
      (Number(selectedDecisionCandidate.alongTrack) || 0) <= opts.lowSavingsColdStartRecoveryMaxDistanceMeters &&
      fuelNeed >= opts.lowSavingsColdStartRecoveryMinFuelNeed &&
      (Number(recommendation.decisionSnapshot?.tripFuelIntentScore) || 0) >= opts.lowSavingsColdStartRecoveryMinTripFuelIntentScore &&
      Math.max(
        0,
        (Number(recommendation.decisionSnapshot?.tripFuelIntentScore) || 0) -
        (Number(recommendation.decisionSnapshot?.tripFuelIntentThreshold) || 0)
      ) >= opts.lowSavingsColdStartRecoveryMinTripFuelIntentSurplus &&
      (Number(selectedDecisionCandidate.intentEvidence) || 0) >= opts.lowSavingsColdStartRecoveryMinIntentEvidence &&
      (Number(selectedDecisionCandidate.effectiveDestinationProbability) || 0) >= opts.lowSavingsColdStartRecoveryMinEffectiveProbability &&
      (Number(selectedDecisionCandidate.observedSkipScore) || 0) <= opts.zeroSavingsColdStartRecoveryMaxObservedSkip
    );
    const noHistoryHighFuelSingleCandidatePattern = Boolean(
      !hasHistory &&
      recommendation.type === 'cold_start_best_value' &&
      Number(recommendation.decisionSnapshot?.candidateCount) === 1 &&
      selectedDecisionCandidate &&
      (Number(selectedDecisionCandidate.alongTrack) || 0) <= opts.highFuelSingleCandidateLowSavingsRecoveryMaxDistanceMeters &&
      fuelNeed >= opts.highFuelSingleCandidateLowSavingsRecoveryMinFuelNeed &&
      (Number(recommendation.decisionSnapshot?.tripFuelIntentScore) || 0) >= opts.highFuelSingleCandidateLowSavingsRecoveryMinTripFuelIntentScore &&
      Math.max(
        0,
        (Number(recommendation.decisionSnapshot?.tripFuelIntentScore) || 0) -
        (Number(recommendation.decisionSnapshot?.tripFuelIntentThreshold) || 0)
      ) >= opts.highFuelSingleCandidateLowSavingsRecoveryMinTripFuelIntentSurplus &&
      (Number(selectedDecisionCandidate.intentEvidence) || 0) >= opts.highFuelSingleCandidateLowSavingsRecoveryMinIntentEvidence &&
      (Number(selectedDecisionCandidate.effectiveDestinationProbability) || 0) >= opts.highFuelSingleCandidateLowSavingsRecoveryMinEffectiveProbability
    );
    const noHistoryValueLeaderRecoveryPattern = Boolean(
      !hasHistory &&
      recommendation.type === 'cold_start_best_value' &&
      Number(recommendation.decisionSnapshot?.candidateCount) > 1 &&
      Number(recommendation.decisionSnapshot?.candidateCount) <= opts.noHistoryValueLeaderRecoveryMaxCandidateCount &&
      selectedDecisionCandidate &&
      runnerUpDecisionCandidate &&
      (Number(selectedDecisionCandidate.alongTrack) || 0) <= opts.noHistoryValueLeaderRecoveryMaxDistanceMeters &&
      fuelNeed >= opts.noHistoryValueLeaderRecoveryMinFuelNeed &&
      (Number(recommendation.decisionSnapshot?.tripFuelIntentScore) || 0) >= opts.noHistoryValueLeaderRecoveryMinTripFuelIntentScore &&
      Math.max(
        0,
        (Number(recommendation.decisionSnapshot?.tripFuelIntentScore) || 0) -
        (Number(recommendation.decisionSnapshot?.tripFuelIntentThreshold) || 0)
      ) >= opts.noHistoryValueLeaderRecoveryMinTripFuelIntentSurplus &&
      (Number(recommendation.decisionSnapshot?.leadMargin) || 0) >= opts.noHistoryValueLeaderRecoveryMinLeadMargin &&
      (Number(selectedDecisionCandidate.intentEvidence) || 0) >= opts.noHistoryValueLeaderRecoveryMinIntentEvidence &&
      (Number(selectedDecisionCandidate.effectiveDestinationProbability) || 0) >= opts.noHistoryValueLeaderRecoveryMinEffectiveProbability &&
      ((Number(selectedDecisionCandidate.valueScore) || 0) - (Number(runnerUpDecisionCandidate.valueScore) || 0)) >= opts.noHistoryValueLeaderRecoveryMinValueAdvantage &&
      ((Number(selectedDecisionCandidate.intentEvidence) || 0) - (Number(runnerUpDecisionCandidate.intentEvidence) || 0)) >= opts.noHistoryValueLeaderRecoveryMinIntentAdvantage
    );
    const routineSmallCandidateObservedPattern = Boolean(
      hasHistory &&
      recommendation.type === 'predicted_stop' &&
      Number(recommendation.decisionSnapshot?.candidateCount) > 0 &&
      Number(recommendation.decisionSnapshot?.candidateCount) <= opts.smallCandidateObservedRoutineMaxCandidateCount &&
      selectedDecisionCandidate &&
      (selectedDecisionCandidate.observedBehaviorStrength || 0) >= opts.smallCandidateObservedRoutineMinObservedBehaviorStrength &&
      (selectedDecisionCandidate.visitShare || 0) >= opts.smallCandidateObservedRoutineMinVisitShare &&
      (selectedDecisionCandidate.observedSkipScore || 0) <= opts.smallCandidateObservedRoutineMaxObservedSkip
    );
    if (routineSmallCandidateObservedPattern) {
      required = Math.min(required, opts.minStableRecommendationCountObservedRoutineSmallCandidate);
    }
    const supportedLowSpecificityPattern = Boolean(
      recommendation.type === 'predicted_stop' &&
      Number(recommendation.decisionSnapshot?.candidateCount) > 0 &&
      Number(recommendation.decisionSnapshot?.candidateCount) <= opts.supportedLowSpecificityMaxCandidateCount &&
      typeof recommendation.reason === 'string' &&
      recommendation.reason.startsWith('Viable stop ahead')
    );
    if (supportedLowSpecificityPattern) {
      required = Math.min(required, opts.minStableRecommendationCountSupportedLowSpecificity);
    }
    const valueDrivenLowSpecificityPattern = Boolean(
      recommendation.type === 'predicted_stop' &&
      typeof recommendation.reason === 'string' &&
      recommendation.reason.startsWith('High-value stop ahead')
    );
    if (valueDrivenLowSpecificityPattern) {
      required = Math.min(required, opts.minStableRecommendationCountSupportedLowSpecificity);
    }
    const highFuelCorridorRecoveryPattern = Boolean(
      recommendation.type === 'predicted_stop' &&
      typeof recommendation.reason === 'string' &&
      recommendation.reason === 'Predicted stop (high-fuel corridor recovery)'
    );
    if (highFuelCorridorRecoveryPattern) {
      required = 1;
    }
    const observedCorridorCapturePattern = Boolean(
      recommendation.type === 'predicted_stop' &&
      typeof recommendation.reason === 'string' &&
      recommendation.reason === 'Predicted stop (observed corridor capture)'
    );
    if (observedCorridorCapturePattern) {
      required = 1;
    }
    const lateObservedCorridorRecoveryPattern = Boolean(
      recommendation.type === 'predicted_stop' &&
      typeof recommendation.reason === 'string' &&
      recommendation.reason === 'Predicted stop (late observed corridor recovery)'
    );
    if (lateObservedCorridorRecoveryPattern) {
      required = 1;
    }
    const stableLearnedCorridorPattern = Boolean(
      recommendation.type === 'predicted_stop' &&
      typeof recommendation.reason === 'string' &&
      recommendation.reason === 'Predicted stop (stable corridor match)'
    );
    if (stableLearnedCorridorPattern) {
      required = 1;
    }
    const routeHabitLowNeedRecoveryPattern = hasHistory && isRouteHabitLowNeedRecoveryRecommendation(recommendation);
    if (routeHabitLowNeedRecoveryPattern) {
      required = 1;
    }
    if (noHistoryStrongSingleCandidatePattern) {
      required = Math.min(required, opts.minStableRecommendationCountNoHistoryStrongSingleCandidate);
    }
    if (noHistoryHighFuelSingleCandidatePattern) {
      required = Math.min(required, opts.minStableRecommendationCountNoHistoryHighFuelSingleCandidate);
    }
    if (noHistoryValueLeaderRecoveryPattern) {
      required = Math.min(required, opts.minStableRecommendationCountNoHistoryValueLeaderRecovery);
    }
    if (recommendation.type === 'cheaper_alternative') {
      required = hasHistory
        ? Math.max(2, opts.minStableRecommendationCountWithHistory - 1)
        : opts.minStableRecommendationCount;
    }
    if (fuelNeed >= opts.fuelNeedHighThreshold) {
      return Math.max(1, required - 2);
    }
    if (fuelNeed >= opts.fuelNeedMediumThreshold) {
      return Math.max(2, required - 1);
    }
    return required;
  }

  function findMatchingDecisionCandidate(snapshot, recommendation) {
    if (!snapshot || !recommendation || !Array.isArray(snapshot.candidates)) {
      return null;
    }
    return snapshot.candidates.find(candidate => candidate?.stationId === recommendation.stationId) || null;
  }

  function isRouteHabitLowNeedRecoveryRecommendation(recommendation) {
    if (!recommendation || recommendation.type !== 'predicted_stop') {
      return false;
    }
    const snapshot = recommendation.decisionSnapshot;
    const candidate = findMatchingDecisionCandidate(snapshot, recommendation);
    if (!snapshot || !candidate) {
      return false;
    }
    return Boolean(
      Number(snapshot?.candidateCount) >= opts.routeHabitLowNeedRecoveryMinCandidateCount &&
      Number(snapshot?.candidateCount) <= opts.routeHabitLowNeedRecoveryMaxCandidateCount &&
      (Number(candidate.routeHabitShare) || 0) >= opts.routeHabitLowNeedRecoveryMinRouteHabitShare &&
      (Number(candidate.visitShare) || 0) >= opts.routeHabitLowNeedRecoveryMinVisitShare &&
      (Number(candidate.visitShare) || 0) <= opts.routeHabitLowNeedRecoveryMaxVisitShare &&
      (Number(candidate.routeObservedSupport) || 0) <= opts.routeHabitLowNeedRecoveryMaxRouteObservedSupport &&
      (Number(candidate.contextualObservedConversionRate) || 0) >= opts.routeHabitLowNeedRecoveryMinContextualObservedConversionRate &&
      (Number(snapshot.tripFuelIntentScore) || 0) >= opts.routeHabitLowNeedRecoveryMinTripFuelIntentScore &&
      (Number(snapshot.fuelNeedScore) || 0) <= opts.routeHabitLowNeedRecoveryMaxFuelNeed &&
      (Number(candidate.effectiveDestinationProbability) || 0) >= opts.routeHabitLowNeedRecoveryMinEffectiveProbability &&
      (Number(candidate.observedSkipScore) || 0) <= opts.routeHabitLowNeedRecoveryMaxObservedSkip
    );
  }

  function buildPendingCarryCandidate(snapshot, recommendation) {
    const currentCandidate = findMatchingDecisionCandidate(snapshot, recommendation);
    const pendingSnapshotCandidate = findMatchingDecisionCandidate(recommendation?.decisionSnapshot, recommendation);
    if (!currentCandidate && !pendingSnapshotCandidate) {
      return { currentCandidate: null, pendingSnapshotCandidate: null, candidate: null };
    }
    if (!currentCandidate) {
      const fallbackCandidate = {
        ...(pendingSnapshotCandidate || {}),
      };
      if (Number.isFinite(Number(recommendation?.forwardDistance))) {
        fallbackCandidate.alongTrack = Math.max(0, Number(recommendation.forwardDistance));
      }
      return {
        currentCandidate: null,
        pendingSnapshotCandidate,
        candidate: fallbackCandidate,
      };
    }
    if (!pendingSnapshotCandidate) {
      return {
        currentCandidate,
        pendingSnapshotCandidate: null,
        candidate: currentCandidate,
      };
    }
    const candidate = {
      ...pendingSnapshotCandidate,
      ...currentCandidate,
    };
    const stickyMaxFields = [
      'intentEvidence',
      'effectiveDestinationProbability',
      'destinationProbability',
      'historyStrength',
      'visitShare',
      'routeHabitShare',
      'routeObservedSupport',
      'observedConversionRate',
      'contextualObservedConversionRate',
      'observedBehaviorStrength',
      'routeObservedConversionRate',
      'routeObservedExposureShare',
    ];
    for (const field of stickyMaxFields) {
      candidate[field] = Math.max(
        Number(currentCandidate?.[field]) || 0,
        Number(pendingSnapshotCandidate?.[field]) || 0,
      );
    }
    const stickyMinFields = [
      'observedSkipScore',
      'routeObservedSkipScore',
      'predictedDefaultGap',
      'destinationMarginToLeader',
    ];
    for (const field of stickyMinFields) {
      const values = [
        Number(currentCandidate?.[field]),
        Number(pendingSnapshotCandidate?.[field]),
      ].filter(value => Number.isFinite(value));
      if (values.length > 0) {
        candidate[field] = Math.min(...values);
      }
    }
    if (Number.isFinite(Number(currentCandidate?.alongTrack))) {
      candidate.alongTrack = Number(currentCandidate.alongTrack);
    } else if (Number.isFinite(Number(recommendation?.forwardDistance))) {
      candidate.alongTrack = Math.max(0, Number(recommendation.forwardDistance));
    } else if (Number.isFinite(Number(pendingSnapshotCandidate?.alongTrack))) {
      candidate.alongTrack = Number(pendingSnapshotCandidate.alongTrack);
    }
    return {
      currentCandidate,
      pendingSnapshotCandidate,
      candidate,
    };
  }

  function getColdStartGuardSuppressionReason(recommendation) {
    if (!recommendation) {
      return null;
    }
    const recommendationReason = String(recommendation.reason || '');
    const isColdStartLikeRecommendation = (
      recommendation.type === 'cold_start_best_value' ||
      recommendationReason.startsWith('High-value stop ahead') ||
      recommendationReason.startsWith('Viable stop ahead') ||
      recommendationReason.startsWith('Best stop ahead')
    );
    if (!isColdStartLikeRecommendation) {
      return null;
    }
    const snapshot = recommendation.decisionSnapshot;
    if (!snapshot || !Array.isArray(snapshot.candidates)) {
      return null;
    }
    const selectedCandidate = findMatchingDecisionCandidate(snapshot, recommendation);
    if (!selectedCandidate) {
      return null;
    }
    const candidateCount = Number(snapshot?.candidateCount) || snapshot.candidates.length || 0;
    const historyVisitCount = Number(snapshot?.historyVisitCount) || 0;
    const fuelNeedScore = Number(recommendation.fuelNeedScore) || 0;
    const recommendationSavings = Math.max(0, Number(recommendation.savings) || 0);
    const selectedEffectiveProbability = Number(selectedCandidate.effectiveDestinationProbability) || 0;
    const selectedObservedSkip = Number(selectedCandidate.observedSkipScore) || 0;
    const tripDemandPressure = Number(snapshot?.tripDemandPressure) || 0;
    const tripFuelIntentScore = Number(snapshot?.tripFuelIntentScore) || 0;
    const tripFuelIntentThreshold = Number(snapshot?.tripFuelIntentThreshold) || 0;
    const tripFuelIntentSurplus = Math.max(0, tripFuelIntentScore - tripFuelIntentThreshold);
    const lowSpecificityColdStart = Boolean(snapshot?.lowSpecificityColdStart);
    const isHighwayCruise = Boolean(snapshot?.isHighwayCruise);
    const selectedAlongTrack = Number(selectedCandidate.alongTrack) || 0;
    const selectedWeakRouteSupport = Math.max(
      Number(selectedCandidate.routeHabitShare) || 0,
      Number(selectedCandidate.routeObservedSupport) || 0,
      Number(selectedCandidate.observedBehaviorStrength) || 0,
      Number(selectedCandidate.contextualObservedConversionRate) || 0,
      Number(selectedCandidate.observedConversionRate) || 0,
      Number(selectedCandidate.visitShare) || 0,
    );
    const selectedRouteMemorySupport = Math.max(
      Number(selectedCandidate.routeHabitShare) || 0,
      Number(selectedCandidate.routeObservedSupport) || 0,
    );

    if (
      historyVisitCount === 0 &&
      candidateCount === opts.noHistoryShortRangeCompetitiveColdStartMaxCandidateCount &&
      lowSpecificityColdStart &&
      selectedAlongTrack <= opts.noHistoryShortRangeCompetitiveColdStartMaxDistanceMeters &&
      fuelNeedScore <= opts.noHistoryShortRangeCompetitiveColdStartMaxFuelNeed &&
      tripDemandPressure <= opts.noHistoryShortRangeCompetitiveColdStartMaxTripDemandPressure &&
      selectedEffectiveProbability >= opts.noHistoryShortRangeCompetitiveColdStartMinEffectiveProbability &&
      (Number(selectedCandidate.valueScore) || 0) >= opts.noHistoryShortRangeCompetitiveColdStartMinValueScore
    ) {
      return 'blocked_cold_start_no_history_short_range_competitive';
    }

    if (opts.enableNoHistoryFarValueLeaderGuard && historyVisitCount === 0) {
      const rankedByDistance = [...snapshot.candidates]
        .filter(Boolean)
        .sort((left, right) =>
          (Number(left?.alongTrack) || Number.POSITIVE_INFINITY) - (Number(right?.alongTrack) || Number.POSITIVE_INFINITY)
        );
      const nearestAlternativeCandidate = rankedByDistance.find(candidate => candidate?.stationId !== selectedCandidate.stationId) || null;
      const selectedProbability = Number(selectedCandidate.effectiveDestinationProbability) || 0;
      const selectedIntentEvidence = Number(selectedCandidate.intentEvidence) || 0;
      const selectedAlongTrack = Number(selectedCandidate.alongTrack) || Number.POSITIVE_INFINITY;
      const nearestAlternativeAlongTrack = Number(nearestAlternativeCandidate?.alongTrack) || Number.POSITIVE_INFINITY;
      const nearestAlternativeProbability = Number(nearestAlternativeCandidate?.effectiveDestinationProbability) || 0;
      const nearestAlternativeIntentEvidence = Number(nearestAlternativeCandidate?.intentEvidence) || 0;
      const selectedDistanceLead = Number.isFinite(selectedAlongTrack) && Number.isFinite(nearestAlternativeAlongTrack)
        ? selectedAlongTrack - nearestAlternativeAlongTrack
        : 0;
      const selectedIsPureValueLeader = Boolean(
        Number(selectedCandidate.valueRank) === 1 &&
        Number(selectedCandidate.intentRank) !== 1 &&
        Number(selectedCandidate.destinationRank) !== 1
      );
      const closerAlternativeLooksPlausible = Boolean(
        nearestAlternativeCandidate &&
        (selectedProbability - nearestAlternativeProbability) <= opts.noHistoryFarValueLeaderGuardMaxProbabilityGap &&
        (nearestAlternativeIntentEvidence - selectedIntentEvidence) >= opts.noHistoryFarValueLeaderGuardMinIntentAdvantage
      );
      if (
        lowSpecificityColdStart &&
        candidateCount >= opts.noHistoryFarValueLeaderGuardMinCandidateCount &&
        fuelNeedScore <= opts.noHistoryFarValueLeaderGuardMaxFuelNeed &&
        tripFuelIntentScore <= opts.noHistoryFarValueLeaderGuardMaxTripFuelIntentScore &&
        selectedAlongTrack >= opts.noHistoryFarValueLeaderGuardMinSelectedDistanceMeters &&
        selectedDistanceLead >= opts.noHistoryFarValueLeaderGuardMinDistanceLeadMeters &&
        selectedIsPureValueLeader &&
        closerAlternativeLooksPlausible
      ) {
        return 'blocked_cold_start_far_value_leader';
      }
    }

    if (
      lowSpecificityColdStart &&
      isHighwayCruise &&
      candidateCount <= opts.highDemandWeakSupportColdStartMaxCandidateCount &&
      tripDemandPressure >= opts.highDemandWeakSupportColdStartMinTripDemandPressure &&
      fuelNeedScore >= opts.highDemandWeakSupportColdStartMinFuelNeed &&
      selectedAlongTrack >= opts.highDemandWeakSupportColdStartMinDistanceMeters &&
      selectedWeakRouteSupport <= opts.highDemandWeakSupportColdStartMaxWeakSupport
    ) {
      return 'blocked_cold_start_high_demand_weak_support';
    }

    const historyPresentSpeculativeColdStart = Boolean(
      historyVisitCount >= opts.historyPresentSpeculativeColdStartMinHistoryVisits &&
      selectedRouteMemorySupport <= opts.historyPresentSpeculativeColdStartMaxWeakSupport
    );
    if (
      historyPresentSpeculativeColdStart &&
      !isHighwayCruise &&
      recommendationReason.startsWith('Viable stop ahead') &&
      candidateCount <= opts.historyPresentSpeculativeCityViableMaxCandidateCount &&
      fuelNeedScore <= opts.historyPresentSpeculativeCityViableMaxFuelNeed &&
      (
        (Number(selectedCandidate.visitShare) || 0) >= 0.10 ||
        (Number(selectedCandidate.contextualObservedConversionRate) || 0) >= 0.09
      ) &&
      selectedEffectiveProbability <= opts.historyPresentSpeculativeCityViableMaxProbability
    ) {
      return 'blocked_history_present_speculative_city_viable_stop';
    }
    if (
      historyPresentSpeculativeColdStart &&
      isHighwayCruise &&
      recommendationReason.startsWith('Viable stop ahead') &&
      candidateCount <= opts.historyPresentSpeculativeHighwayViableMaxCandidateCount &&
      selectedAlongTrack >= opts.historyPresentSpeculativeHighwayViableMinDistanceMeters &&
      selectedEffectiveProbability <= opts.historyPresentSpeculativeHighwayViableMaxProbability
    ) {
      return 'blocked_history_present_speculative_highway_viable_stop';
    }
    if (
      historyPresentSpeculativeColdStart &&
      recommendationReason.startsWith('Best stop ahead') &&
      candidateCount >= opts.historyPresentSpeculativeBestStopMinCandidateCount &&
      selectedAlongTrack >= opts.historyPresentSpeculativeBestStopMinDistanceMeters &&
      selectedEffectiveProbability <= opts.historyPresentSpeculativeBestStopMaxProbability
    ) {
      return 'blocked_history_present_speculative_best_stop';
    }
    if (
      historyVisitCount >= opts.historyPresentSpeculativeColdStartMinHistoryVisits &&
      fuelNeedScore >= opts.historyPresentHighFuelNoSupportColdStartMinFuelNeed &&
      selectedRouteMemorySupport <= opts.historyPresentHighFuelNoSupportColdStartMaxRouteMemorySupport &&
      recommendationReason.startsWith('Viable stop ahead') &&
      candidateCount <= opts.historyPresentHighFuelNoSupportColdStartMaxCandidateCount &&
      selectedAlongTrack >= opts.historyPresentHighFuelNoSupportColdStartMinDistanceMeters
    ) {
      return 'blocked_history_present_high_fuel_no_support_viable_stop';
    }
    if (
      historyVisitCount >= opts.historyPresentSpeculativeColdStartMinHistoryVisits &&
      fuelNeedScore >= opts.historyPresentHighFuelNoSupportColdStartMinFuelNeed &&
      selectedRouteMemorySupport <= opts.historyPresentHighFuelNoSupportColdStartMaxRouteMemorySupport &&
      recommendationReason.startsWith('Best stop ahead') &&
      candidateCount >= 2 &&
      selectedAlongTrack >= opts.historyPresentHighFuelNoSupportBestStopMinDistanceMeters
    ) {
      return 'blocked_history_present_high_fuel_no_support_best_stop';
    }

    if (opts.enableNoHistoryColdStartGuard && historyVisitCount === 0) {
      const rankedByCost = [...snapshot.candidates]
        .filter(candidate => candidate?.stationId !== selectedCandidate.stationId)
        .sort((left, right) =>
          (Number(left?.netStationCost) || Number.POSITIVE_INFINITY) - (Number(right?.netStationCost) || Number.POSITIVE_INFINITY) ||
          (Number(right?.effectiveDestinationProbability) || 0) - (Number(left?.effectiveDestinationProbability) || 0)
        );
      const nextBestCostCandidate = rankedByCost[0] || null;
      const leadGap = nextBestCostCandidate
        ? Math.abs(
          (Number(selectedCandidate.effectiveDestinationProbability) || 0) -
          (Number(nextBestCostCandidate.effectiveDestinationProbability) || 0)
        )
        : (Number(selectedCandidate.effectiveDestinationProbability) || 0);
      const netSavingsVsNextBest = nextBestCostCandidate
        ? Math.max(
          0,
          (Number(nextBestCostCandidate.netStationCost) || Number.POSITIVE_INFINITY) -
          (Number(selectedCandidate.netStationCost) || Number.POSITIVE_INFINITY)
        )
        : 0;
      const selectedIntentEvidence = Number(selectedCandidate.intentEvidence) || 0;
      const nextBestIntentEvidence = Number(nextBestCostCandidate?.intentEvidence) || 0;
      const selectedValueScore = Number(selectedCandidate.valueScore) || 0;
      const nextBestValueScore = Number(nextBestCostCandidate?.valueScore) || 0;
      const strongSingleCandidateRecovery = Boolean(
        opts.enableNoHistoryStrongSingleCandidateRecovery &&
        candidateCount === 1 &&
        selectedAlongTrack <= opts.noHistoryStrongSingleCandidateRecoveryMaxDistanceMeters &&
        fuelNeedScore >= opts.noHistoryStrongSingleCandidateRecoveryMinFuelNeed &&
        tripFuelIntentScore >= opts.noHistoryStrongSingleCandidateRecoveryMinTripFuelIntentScore &&
        tripFuelIntentSurplus >= opts.noHistoryStrongSingleCandidateRecoveryMinTripFuelIntentSurplus &&
        selectedIntentEvidence >= opts.noHistoryStrongSingleCandidateRecoveryMinIntentEvidence &&
        selectedEffectiveProbability >= opts.noHistoryStrongSingleCandidateRecoveryMinEffectiveProbability &&
        selectedObservedSkip <= opts.noHistoryStrongSingleCandidateRecoveryMaxObservedSkip
      );
    const strongValueLeaderRecovery = Boolean(
      opts.enableNoHistoryValueLeaderRecovery &&
      candidateCount > 1 &&
        candidateCount <= opts.noHistoryValueLeaderRecoveryMaxCandidateCount &&
        selectedAlongTrack <= opts.noHistoryValueLeaderRecoveryMaxDistanceMeters &&
        fuelNeedScore >= opts.noHistoryValueLeaderRecoveryMinFuelNeed &&
        tripFuelIntentScore >= opts.noHistoryValueLeaderRecoveryMinTripFuelIntentScore &&
        tripFuelIntentSurplus >= opts.noHistoryValueLeaderRecoveryMinTripFuelIntentSurplus &&
        selectedIntentEvidence >= opts.noHistoryValueLeaderRecoveryMinIntentEvidence &&
        selectedEffectiveProbability >= opts.noHistoryValueLeaderRecoveryMinEffectiveProbability &&
        leadGap >= opts.noHistoryValueLeaderRecoveryMinLeadMargin &&
        (selectedValueScore - nextBestValueScore) >= opts.noHistoryValueLeaderRecoveryMinValueAdvantage &&
        (selectedIntentEvidence - nextBestIntentEvidence) >= opts.noHistoryValueLeaderRecoveryMinIntentAdvantage
      );
      if (
        candidateCount === 1 &&
        fuelNeedScore < opts.noHistoryColdStartSingleCandidateMinFuelNeed &&
        !strongSingleCandidateRecovery
      ) {
        return 'blocked_cold_start_no_history_single_candidate_low_need';
      }
      if (
        candidateCount > 1 &&
        (
          selectedAlongTrack > opts.noHistoryColdStartMaxDistanceMeters ||
          leadGap < opts.noHistoryColdStartMinLeadMargin ||
          netSavingsVsNextBest < opts.noHistoryColdStartMinNetSavings
      ) &&
      !strongValueLeaderRecovery
    ) {
      return 'blocked_cold_start_no_history_ambiguous_low_value';
    }

  }

    const zeroSavingsColdStartRecovery = Boolean(
      opts.enableZeroSavingsColdStartRecovery &&
      historyVisitCount === 0 &&
      candidateCount === 1 &&
      selectedAlongTrack <= opts.zeroSavingsColdStartRecoveryMaxDistanceMeters &&
      fuelNeedScore >= opts.zeroSavingsColdStartRecoveryMinFuelNeed &&
      tripFuelIntentScore >= opts.zeroSavingsColdStartRecoveryMinTripFuelIntentScore &&
      tripFuelIntentSurplus >= opts.zeroSavingsColdStartRecoveryMinTripFuelIntentSurplus &&
      (Number(selectedCandidate.intentEvidence) || 0) >= opts.zeroSavingsColdStartRecoveryMinIntentEvidence &&
      selectedEffectiveProbability >= opts.zeroSavingsColdStartRecoveryMinEffectiveProbability &&
      selectedObservedSkip <= opts.zeroSavingsColdStartRecoveryMaxObservedSkip
    );
    if (
      opts.enableZeroSavingsColdStartGuard &&
      candidateCount === 1 &&
      recommendationSavings <= opts.zeroSavingsColdStartMaxSavings &&
      fuelNeedScore <= opts.zeroSavingsColdStartMaxFuelNeed &&
      selectedObservedSkip >= opts.zeroSavingsColdStartMinObservedSkip &&
      selectedEffectiveProbability <= opts.zeroSavingsColdStartMaxProbability &&
      !zeroSavingsColdStartRecovery
    ) {
      return 'blocked_cold_start_zero_savings_single_candidate';
    }

    const lowSavingsColdStartRecovery = Boolean(
      opts.enableLowSavingsColdStartRecovery &&
      historyVisitCount === 0 &&
      candidateCount === 1 &&
      selectedAlongTrack <= opts.lowSavingsColdStartRecoveryMaxDistanceMeters &&
      fuelNeedScore >= opts.lowSavingsColdStartRecoveryMinFuelNeed &&
      tripFuelIntentScore >= opts.lowSavingsColdStartRecoveryMinTripFuelIntentScore &&
      tripFuelIntentSurplus >= opts.lowSavingsColdStartRecoveryMinTripFuelIntentSurplus &&
      (Number(selectedCandidate.intentEvidence) || 0) >= opts.lowSavingsColdStartRecoveryMinIntentEvidence &&
      selectedEffectiveProbability >= opts.lowSavingsColdStartRecoveryMinEffectiveProbability
    );
    const highFuelSingleCandidateLowSavingsRecovery = Boolean(
      opts.enableHighFuelSingleCandidateLowSavingsRecovery &&
      historyVisitCount === 0 &&
      candidateCount === 1 &&
      selectedAlongTrack <= opts.highFuelSingleCandidateLowSavingsRecoveryMaxDistanceMeters &&
      fuelNeedScore >= opts.highFuelSingleCandidateLowSavingsRecoveryMinFuelNeed &&
      tripFuelIntentScore >= opts.highFuelSingleCandidateLowSavingsRecoveryMinTripFuelIntentScore &&
      tripFuelIntentSurplus >= opts.highFuelSingleCandidateLowSavingsRecoveryMinTripFuelIntentSurplus &&
      (Number(selectedCandidate.intentEvidence) || 0) >= opts.highFuelSingleCandidateLowSavingsRecoveryMinIntentEvidence &&
      selectedEffectiveProbability >= opts.highFuelSingleCandidateLowSavingsRecoveryMinEffectiveProbability
    );
    if (
      opts.enableZeroSavingsColdStartGuard &&
      candidateCount <= 2 &&
      recommendationSavings <= opts.lowSavingsColdStartMaxSavings &&
      fuelNeedScore <= opts.lowSavingsColdStartMaxFuelNeed &&
      selectedEffectiveProbability <= opts.lowSavingsColdStartMaxProbability &&
      !lowSavingsColdStartRecovery &&
      !highFuelSingleCandidateLowSavingsRecovery
    ) {
      return 'blocked_cold_start_low_savings';
    }

    if (
      candidateCount <= 1 ||
      candidateCount > opts.coldStartRouteSupportedCompetitorMaxCandidateCount
    ) {
      return null;
    }

    const routeSupportedCompetitor = [...snapshot.candidates]
      .filter(candidate => candidate?.stationId !== selectedCandidate.stationId)
      .sort((left, right) =>
        (Number(right?.routeObservedSupport) || 0) - (Number(left?.routeObservedSupport) || 0) ||
        (Number(right?.routeHabitShare) || 0) - (Number(left?.routeHabitShare) || 0) ||
        (Number(right?.contextualObservedConversionRate) || 0) - (Number(left?.contextualObservedConversionRate) || 0) ||
        (Number(right?.effectiveDestinationProbability) || 0) - (Number(left?.effectiveDestinationProbability) || 0)
      )[0] || null;
    if (!routeSupportedCompetitor) {
      return null;
    }

    const selectedRouteHabitShare = Number(selectedCandidate.routeHabitShare) || 0;
    const selectedRouteObservedSupport = Number(selectedCandidate.routeObservedSupport) || 0;
    const selectedObservedBehaviorStrength = Number(selectedCandidate.observedBehaviorStrength) || 0;
    const competitorRouteHabitShare = Number(routeSupportedCompetitor.routeHabitShare) || 0;
    const competitorRouteObservedSupport = Number(routeSupportedCompetitor.routeObservedSupport) || 0;
    const competitorRouteObservedExposureCount = Number(routeSupportedCompetitor.routeObservedExposureCount) || 0;
    const competitorContextualObservedConversionRate = Number(routeSupportedCompetitor.contextualObservedConversionRate) || 0;
    const competitorRouteObservedSkip = Number(routeSupportedCompetitor.routeObservedSkipScore) || 0;
    const competitorEffectiveProbability = Number(routeSupportedCompetitor.effectiveDestinationProbability) || 0;
    const leadGap = Math.abs(selectedEffectiveProbability - competitorEffectiveProbability);

    if (
      fuelNeedScore >= opts.coldStartRouteSupportedCompetitorMinFuelNeed &&
      competitorRouteHabitShare >= opts.coldStartRouteSupportedCompetitorMinRouteHabitShare &&
      competitorRouteObservedSupport >= opts.coldStartRouteSupportedCompetitorMinRouteObservedSupport &&
      competitorRouteObservedExposureCount >= opts.coldStartRouteSupportedCompetitorMinRouteObservedExposureCount &&
      competitorContextualObservedConversionRate >= opts.coldStartRouteSupportedCompetitorMinContextualObservedConversionRate &&
      competitorRouteObservedSkip <= opts.coldStartRouteSupportedCompetitorMaxRouteObservedSkip &&
      leadGap <= opts.coldStartRouteSupportedCompetitorMaxLeadGap &&
      selectedRouteHabitShare <= opts.coldStartRouteSupportedCompetitorSelectedMaxRouteHabitShare &&
      selectedRouteObservedSupport <= opts.coldStartRouteSupportedCompetitorSelectedMaxRouteObservedSupport &&
      selectedObservedBehaviorStrength <= opts.coldStartRouteSupportedCompetitorSelectedMaxObservedBehaviorStrength
    ) {
      return 'blocked_cold_start_route_supported_competitor';
    }

    const selectedColdStartScore = Number(selectedCandidate.coldStartScore) || 0;
    const selectedIntentEvidence = Number(selectedCandidate.intentEvidence) || 0;
    const ambiguousFarCompetitor = [...snapshot.candidates]
      .filter(candidate => candidate?.stationId !== selectedCandidate.stationId)
      .find(candidate => {
        const competitorAlongTrack = Number(candidate?.alongTrack) || 0;
        const competitorEffectiveProbability = Number(candidate?.effectiveDestinationProbability) || 0;
        const competitorColdStartScore = Number(candidate?.coldStartScore) || 0;
        const competitorIntentEvidence = Number(candidate?.intentEvidence) || 0;
        const competitorWeakRouteSupport = Math.max(
          Number(candidate?.routeHabitShare) || 0,
          Number(candidate?.routeObservedSupport) || 0,
          Number(candidate?.observedBehaviorStrength) || 0,
          Number(candidate?.contextualObservedConversionRate) || 0,
          Number(candidate?.visitShare) || 0,
        );
        return (
          competitorAlongTrack >= selectedAlongTrack + opts.coldStartAmbiguousFarCompetitorMinAlongTrackGapMeters &&
          competitorEffectiveProbability >= selectedEffectiveProbability - opts.coldStartAmbiguousFarCompetitorMaxLeadGap &&
          competitorColdStartScore >= selectedColdStartScore + opts.coldStartAmbiguousFarCompetitorMinColdStartAdvantage &&
          competitorIntentEvidence >= opts.coldStartAmbiguousFarCompetitorMinIntentEvidence &&
          competitorWeakRouteSupport <= opts.coldStartAmbiguousFarCompetitorMaxRouteSupport
        );
      }) || null;

    if (
      fuelNeedScore >= opts.coldStartAmbiguousFarCompetitorMinFuelNeed &&
      selectedAlongTrack <= opts.coldStartAmbiguousFarCompetitorMaxSelectedDistanceMeters &&
      selectedWeakRouteSupport <= opts.coldStartAmbiguousFarCompetitorMaxRouteSupport &&
      selectedObservedBehaviorStrength <= opts.coldStartAmbiguousFarCompetitorMaxObservedBehaviorStrength &&
      selectedIntentEvidence >= opts.coldStartAmbiguousFarCompetitorMinIntentEvidence &&
      snapshot.candidates.length <= opts.coldStartAmbiguousFarCompetitorMaxCandidateCount &&
      ambiguousFarCompetitor
    ) {
      return 'blocked_cold_start_ambiguous_far_competitor';
    }

    return null;
  }

  function getCheaperAlternativeGuardSuppressionReason(recommendation) {
    if (!recommendation || recommendation.type !== 'cheaper_alternative') {
      return null;
    }
    const snapshot = recommendation.decisionSnapshot;
    if (!snapshot || !Array.isArray(snapshot.candidates)) {
      return null;
    }
    const selectedCandidate = findMatchingDecisionCandidate(snapshot, recommendation);
    const defaultStationId = recommendation.predictedDefault || snapshot.predictedDefaultStationId;
    const defaultCandidate = snapshot.candidates.find(candidate => candidate?.stationId === defaultStationId) || null;
    const historyVisitCount = Number(snapshot?.historyVisitCount) || 0;
    const fuelNeedScore = Number(recommendation.fuelNeedScore) || 0;
    const candidateCount = Number(snapshot?.candidateCount) || snapshot.candidates.length || 0;
    if (!selectedCandidate || !defaultCandidate) {
      return null;
    }
    const selectedSupport = Math.max(
      Number(selectedCandidate.routeHabitShare) || 0,
      Number(selectedCandidate.routeObservedSupport) || 0,
      Number(selectedCandidate.observedBehaviorStrength) || 0,
      Number(selectedCandidate.contextualObservedConversionRate) || 0,
      Number(selectedCandidate.observedConversionRate) || 0,
      Number(selectedCandidate.visitShare) || 0,
    );
    const defaultGap = Math.abs(
      (Number(defaultCandidate.effectiveDestinationProbability) || 0) -
      (Number(selectedCandidate.effectiveDestinationProbability) || 0)
    );
    if (
      historyVisitCount >= opts.speculativeCheaperAlternativeMinHistoryVisits &&
      candidateCount <= opts.speculativeCheaperAlternativeMaxCandidateCount &&
      fuelNeedScore <= opts.speculativeCheaperAlternativeMaxFuelNeed &&
      (Number(selectedCandidate.alongTrack) || 0) <= opts.speculativeCheaperAlternativeMaxDistanceMeters &&
      selectedSupport <= opts.speculativeCheaperAlternativeMaxSelectedSupport &&
      (Number(selectedCandidate.observedSkipScore) || 0) >= opts.speculativeCheaperAlternativeMinSelectedObservedSkip &&
      (Number(defaultCandidate.routeHabitShare) || 0) >= opts.speculativeCheaperAlternativeMinDefaultRouteHabitShare &&
      (Number(defaultCandidate.contextualObservedConversionRate) || 0) >= opts.speculativeCheaperAlternativeMinDefaultContextualObservedConversionRate &&
      defaultGap <= opts.speculativeCheaperAlternativeMaxDefaultGap
    ) {
      return 'blocked_speculative_cheaper_alternative';
    }
    return null;
  }

  function getRecommendationGuardSuppressionReason(recommendation) {
    return (
      getColdStartGuardSuppressionReason(recommendation) ||
      getCheaperAlternativeGuardSuppressionReason(recommendation) ||
      getRoutineGuardSuppressionReason(recommendation)
    );
  }

  function getRoutineGuardSuppressionReason(recommendation) {
    if (!recommendation || recommendation.type !== 'predicted_stop') {
      return null;
    }
    const reason = String(recommendation.reason || '');
    const isRoutineReason = (
      reason.startsWith('Predicted stop') ||
      reason.startsWith('Routine stop ahead') ||
      reason.startsWith('Anchored routine stop ahead') ||
      reason.startsWith('Observed routine stop ahead')
    );
    if (!isRoutineReason) {
      return null;
    }
    if (reason === 'Predicted stop (late observed corridor recovery)') {
      return null;
    }
    const snapshot = recommendation.decisionSnapshot;
    const candidate = findMatchingDecisionCandidate(snapshot, recommendation);
    if (!candidate) {
      return null;
    }

    const candidateCount = Number(snapshot?.candidateCount) || 0;
    const effectiveProbability = Number(candidate.effectiveDestinationProbability) || 0;
    const routeHabitShare = Number(candidate.routeHabitShare) || 0;
    const routeObservedSkipScore = Number(candidate.routeObservedSkipScore) || 0;
    const routeObservedReliability = Number(candidate.routeObservedReliability) || 0;
    const visitShare = Number(candidate.visitShare) || 0;
    const contextualObservedConversionRate = Number(candidate.contextualObservedConversionRate) || 0;
    const observedBehaviorStrength = Number(candidate.observedBehaviorStrength) || 0;
    const brandAffinity = Number(candidate.brandAffinity) || 0;
    const alongTrack = Number(candidate.alongTrack) || 0;
    const fuelNeedScore = Number(recommendation.fuelNeedScore) || 0;
    const timePatternStrength = Number(snapshot?.timePatternStrength) || 0;
    const observedSkipScore = Number(candidate.observedSkipScore) || 0;
    const recommendationSavings = Math.max(0, Number(recommendation.savings) || 0);
    const tripDemandPressure = Number(snapshot?.tripDemandPressure) || 0;
    const isPredictedStopRoutineReason = (
      reason.startsWith('Predicted stop') ||
      reason.startsWith('Routine stop ahead') ||
      reason.startsWith('Anchored routine stop ahead') ||
      reason.startsWith('Observed routine stop ahead')
    );

    if (
      isPredictedStopRoutineReason &&
      candidateCount === 1 &&
      routeHabitShare >= opts.routeObservedRoutineLeakMinRouteHabitShare &&
      routeObservedReliability >= opts.routeObservedRoutineLeakMinRouteObservedReliability &&
      routeObservedSkipScore >= opts.routeObservedRoutineLeakMinRouteObservedSkip &&
      contextualObservedConversionRate >= opts.routeObservedRoutineLeakMinContextualObservedConversionRate &&
      observedSkipScore >= opts.routeObservedRoutineLeakMinObservedSkip
    ) {
      return 'blocked_route_observed_routine_leak';
    }

    if (
      isPredictedStopRoutineReason &&
      candidateCount <= opts.routeHabitRepeatPredictedStopMaxCandidateCount &&
      routeHabitShare >= opts.routeHabitRepeatPredictedStopMinRouteHabitShare &&
      visitShare >= opts.routeHabitRepeatPredictedStopMinVisitShare &&
      fuelNeedScore <= opts.routeHabitRepeatPredictedStopMaxFuelNeed &&
      timePatternStrength <= opts.routeHabitRepeatPredictedStopMaxTimePatternStrength &&
      alongTrack >= opts.routeHabitRepeatPredictedStopMinDistanceMeters &&
      effectiveProbability <= opts.routeHabitRepeatPredictedStopMaxProbability
    ) {
      return 'blocked_route_habit_repeat_low_need_predicted_stop';
    }

    if (
      reason.startsWith('Predicted stop') &&
      candidateCount <= opts.routeHabitLowNeedPredictedStopMaxCandidateCount &&
      routeHabitShare >= opts.routeHabitLowNeedPredictedStopMinRouteHabitShare &&
      contextualObservedConversionRate >= opts.routeHabitLowNeedPredictedStopMinContextualObservedConversionRate &&
      fuelNeedScore <= opts.routeHabitLowNeedPredictedStopMaxFuelNeed &&
      timePatternStrength <= opts.routeHabitLowNeedPredictedStopMaxTimePatternStrength &&
      alongTrack >= opts.routeHabitLowNeedPredictedStopMinDistanceMeters &&
      effectiveProbability <= opts.routeHabitLowNeedPredictedStopMaxProbability
    ) {
      return 'blocked_route_habit_low_need_predicted_stop';
    }

    if (
      candidateCount === 1 &&
      routeHabitShare >= opts.routeHabitObservedRoutineMinShare &&
      brandAffinity >= opts.brandHabitFallbackMinBrandAffinity &&
      visitShare < opts.brandHabitFallbackMinVisitShare &&
      contextualObservedConversionRate < opts.brandHabitFallbackMaxContextualObservedConversionRate &&
      effectiveProbability < opts.brandHabitFallbackMinProbability
    ) {
      return 'blocked_brand_habit_routine';
    }

    if (
      candidateCount === 1 &&
      alongTrack > opts.lowNeedLongDistanceRoutineMeters &&
      fuelNeedScore < opts.lowNeedLongDistanceRoutineMinFuelNeed &&
      timePatternStrength < opts.strongObservedRoutineMinTimePatternStrength &&
      effectiveProbability < opts.lowNeedLongDistanceRoutineMinProbability
    ) {
      return 'blocked_low_need_long_distance_routine';
    }

    if (
      reason.startsWith('Observed routine stop ahead') &&
      routeHabitShare < opts.weakObservedRoutineMaxRouteHabitShare &&
      observedBehaviorStrength < opts.weakObservedRoutineMaxObservedBehaviorStrength &&
      effectiveProbability < opts.weakObservedRoutineMinProbability
    ) {
      return 'blocked_weak_observed_routine';
    }

    if (
      reason.startsWith('Observed routine stop ahead') &&
      (Number(candidate.observedSkipScore) || 0) >= opts.highSkipObservedRoutineMinSkip &&
      effectiveProbability < opts.highSkipObservedRoutineMaxProbability
    ) {
      return 'blocked_high_skip_observed_routine';
    }

    if (
      reason.startsWith('Observed routine stop ahead') &&
      tripDemandPressure <= opts.lowDemandObservedRoutineMaxTripDemandPressure &&
      fuelNeedScore <= opts.lowDemandObservedRoutineMaxFuelNeed &&
      alongTrack >= opts.lowDemandObservedRoutineMinDistanceMeters &&
      routeHabitShare <= opts.lowDemandObservedRoutineMaxRouteHabitShare &&
      (Number(candidate.routeObservedSupport) || 0) <= opts.lowDemandObservedRoutineMaxRouteObservedSupport
    ) {
      return 'blocked_low_demand_observed_routine';
    }

    if (
      reason.startsWith('Observed routine stop ahead') &&
      candidateCount === 1 &&
      alongTrack >= opts.longDistanceObservedRoutineMinDistanceMeters &&
      tripDemandPressure <= opts.longDistanceObservedRoutineMaxTripDemandPressure &&
      fuelNeedScore <= opts.longDistanceObservedRoutineMaxFuelNeed &&
      effectiveProbability <= opts.longDistanceObservedRoutineMaxProbability
    ) {
      return 'blocked_long_distance_observed_routine';
    }

    if (
      reason === 'Predicted stop (observed corridor capture)' &&
      tripDemandPressure <= opts.lowDemandObservedCaptureMaxTripDemandPressure &&
      fuelNeedScore <= opts.lowDemandObservedCaptureMaxFuelNeed &&
      routeHabitShare <= opts.lowDemandObservedCaptureMaxRouteHabitShare
    ) {
      return 'blocked_low_demand_observed_capture';
    }

    if (
      reason === 'Predicted stop (observed corridor capture)' &&
      candidateCount === 1 &&
      routeHabitShare >= opts.routeHabitObservedCaptureLeakMinRouteHabitShare &&
      (Number(candidate.routeObservedSupport) || 0) <= opts.routeHabitObservedCaptureLeakMaxRouteObservedSupport &&
      routeObservedSkipScore >= opts.routeHabitObservedCaptureLeakMinRouteObservedSkip &&
      tripDemandPressure <= opts.routeHabitObservedCaptureLeakMaxTripDemandPressure &&
      fuelNeedScore <= opts.routeHabitObservedCaptureLeakMaxFuelNeed
    ) {
      return 'blocked_route_habit_observed_capture_leak';
    }

    if (
      opts.enableZeroSavingsObservedCaptureGuard &&
      reason === 'Predicted stop (observed corridor capture)' &&
      candidateCount === 1 &&
      recommendationSavings <= opts.zeroSavingsObservedCaptureMaxSavings &&
      fuelNeedScore <= opts.zeroSavingsObservedCaptureMaxFuelNeed &&
      alongTrack >= opts.zeroSavingsObservedCaptureMinDistanceMeters &&
      effectiveProbability <= opts.zeroSavingsObservedCaptureMaxProbability &&
      observedSkipScore >= opts.zeroSavingsObservedCaptureMinObservedSkip
    ) {
      return 'blocked_zero_savings_observed_capture';
    }

    if (
      opts.enableZeroSavingsRoutineGuard &&
      candidateCount === 1 &&
      recommendationSavings <= opts.zeroSavingsRoutineMaxSavings &&
      fuelNeedScore <= opts.zeroSavingsRoutineMaxFuelNeed &&
      alongTrack >= opts.zeroSavingsRoutineMinDistanceMeters &&
      effectiveProbability <= opts.zeroSavingsRoutineMaxProbability &&
      observedSkipScore >= opts.zeroSavingsRoutineMinObservedSkip &&
      (
        reason.startsWith('Observed routine stop ahead') ||
        reason.startsWith('Routine stop ahead') ||
        reason.startsWith('Anchored routine stop ahead')
      )
    ) {
      return 'blocked_zero_savings_routine';
    }

    if (
      reason.startsWith('Predicted stop') &&
      candidateCount === 1 &&
      fuelNeedScore <= opts.genericBrandHabitPredictedStopMaxFuelNeed &&
      routeHabitShare >= opts.routeHabitObservedRoutineMinShare &&
      brandAffinity >= opts.brandHabitFallbackMinBrandAffinity &&
      visitShare < opts.brandHabitFallbackMinVisitShare &&
      contextualObservedConversionRate < opts.brandHabitFallbackMaxContextualObservedConversionRate &&
      effectiveProbability < opts.genericBrandHabitPredictedStopMinProbability
    ) {
      return 'blocked_generic_brand_habit_predicted_stop';
    }

    if (
      reason.startsWith('Predicted stop') &&
      candidateCount === 1 &&
      fuelNeedScore <= opts.genericPredictedStopLowTimePatternMaxFuelNeed &&
      timePatternStrength <= opts.genericPredictedStopLowTimePatternMaxTimePatternStrength &&
      routeHabitShare >= opts.genericPredictedStopLowTimePatternMinRouteHabitShare &&
      brandAffinity >= opts.genericPredictedStopLowTimePatternMinBrandAffinity &&
      visitShare <= opts.genericPredictedStopLowTimePatternMaxVisitShare &&
      contextualObservedConversionRate <= opts.genericPredictedStopLowTimePatternMaxContextualObservedConversionRate &&
      effectiveProbability <= opts.genericPredictedStopLowTimePatternMaxProbability
    ) {
      return 'blocked_generic_low_time_pattern_predicted_stop';
    }

    if (
      reason.startsWith('Routine stop ahead') &&
      candidateCount === 1 &&
      routeHabitShare >= opts.highConversionRouteHabitRoutineMinRouteHabitShare &&
      visitShare >= opts.highConversionRouteHabitRoutineMinVisitShare &&
      contextualObservedConversionRate >= opts.highConversionRouteHabitRoutineMinContextualObservedConversionRate &&
      timePatternStrength >= opts.highConversionRouteHabitRoutineMinTimePatternStrength &&
      alongTrack >= opts.highConversionRouteHabitRoutineMinDistanceMeters &&
      fuelNeedScore <= opts.highConversionRouteHabitRoutineMaxFuelNeed &&
      effectiveProbability <= opts.highConversionRouteHabitRoutineMaxProbability
    ) {
      return 'blocked_high_conversion_route_habit_routine';
    }

    if (
      reason.startsWith('Routine stop ahead') &&
      candidateCount === 1 &&
      fuelNeedScore <= opts.lowNeedRoutineMaxFuelNeed &&
      timePatternStrength <= opts.lowNeedRoutineMaxTimePatternStrength &&
      routeHabitShare >= opts.lowNeedRoutineMinRouteHabitShare &&
      effectiveProbability <= opts.lowNeedRoutineMaxProbability
    ) {
      return 'blocked_low_need_routine';
    }

    if (
      reason.startsWith('Anchored routine stop ahead') &&
      candidateCount === 1 &&
      fuelNeedScore <= opts.highSkipAnchoredRoutineMaxFuelNeed &&
      timePatternStrength <= opts.highSkipAnchoredRoutineMaxTimePatternStrength &&
      routeHabitShare >= opts.highSkipAnchoredRoutineMinRouteHabitShare &&
      (Number(candidate.observedSkipScore) || 0) >= opts.highSkipAnchoredRoutineMinSkip &&
      effectiveProbability <= opts.highSkipAnchoredRoutineMaxProbability
    ) {
      return 'blocked_high_skip_anchored_routine';
    }

    if (
      (
        reason.startsWith('Routine stop ahead') ||
        reason.startsWith('Anchored routine stop ahead')
      ) &&
      alongTrack >= opts.longDistanceRoutineMinDistanceMeters &&
      fuelNeedScore <= opts.longDistanceRoutineMaxFuelNeed &&
      effectiveProbability < opts.longDistanceRoutineMaxProbability
    ) {
      return 'blocked_long_distance_routine';
    }

    if (
      reason.startsWith('Routine stop ahead') &&
      candidateCount === 1 &&
      alongTrack >= opts.speculativeLongDistanceRouteHabitRoutineMinDistanceMeters &&
      fuelNeedScore <= opts.speculativeLongDistanceRouteHabitRoutineMaxFuelNeed &&
      (Number(snapshot?.tripFuelIntentScore) || 0) <= opts.speculativeLongDistanceRouteHabitRoutineMaxTripFuelIntentScore &&
      routeHabitShare >= opts.speculativeLongDistanceRouteHabitRoutineMinRouteHabitShare &&
      effectiveProbability <= opts.speculativeLongDistanceRouteHabitRoutineMaxProbability
    ) {
      return 'blocked_speculative_long_distance_route_habit_routine';
    }

    if (
      reason.startsWith('Viable stop ahead') &&
      routeHabitShare < opts.weakObservedRoutineMaxRouteHabitShare &&
      observedBehaviorStrength < opts.weakObservedRoutineMaxObservedBehaviorStrength &&
      effectiveProbability < opts.weakSupportedLowSpecificityMaxProbability
    ) {
      return 'blocked_weak_supported_low_specificity';
    }

    return null;
  }

  function shouldAllowPendingRelease(snapshot, recommendation, minReleaseDistanceMeters) {
    const pendingCarryReason = String(recommendation?.reason || '');
    const noHistorySingleCandidatePendingCarrySupport = Boolean(
      getTotalHistoryVisits() === 0 &&
      recommendation?.type === 'cold_start_best_value' &&
      (Number(recommendation?.decisionSnapshot?.candidateCount) || 0) === 1 &&
      (Number(recommendation?.decisionSnapshot?.fuelNeedScore) || 0) >= opts.lowSavingsColdStartRecoveryMinFuelNeed &&
      (Number(recommendation?.decisionSnapshot?.tripFuelIntentScore) || 0) >= opts.lowSavingsColdStartRecoveryMinTripFuelIntentScore &&
      Math.max(
        0,
        (Number(recommendation?.decisionSnapshot?.tripFuelIntentScore) || 0) -
        (Number(recommendation?.decisionSnapshot?.tripFuelIntentThreshold) || 0)
      ) >= opts.lowSavingsColdStartRecoveryMinTripFuelIntentSurplus
    );
    const noHistoryHighFuelSingleCandidatePendingCarrySupport = Boolean(
      getTotalHistoryVisits() === 0 &&
      recommendation?.type === 'cold_start_best_value' &&
      (Number(recommendation?.decisionSnapshot?.candidateCount) || 0) === 1 &&
      (Number(recommendation?.decisionSnapshot?.fuelNeedScore) || 0) >= opts.highFuelSingleCandidateLowSavingsRecoveryMinFuelNeed &&
      (Number(recommendation?.decisionSnapshot?.tripFuelIntentScore) || 0) >= opts.highFuelSingleCandidateLowSavingsRecoveryMinTripFuelIntentScore &&
      Math.max(
        0,
        (Number(recommendation?.decisionSnapshot?.tripFuelIntentScore) || 0) -
        (Number(recommendation?.decisionSnapshot?.tripFuelIntentThreshold) || 0)
      ) >= opts.highFuelSingleCandidateLowSavingsRecoveryMinTripFuelIntentSurplus
    );
    const carryPatternEligible = (
      (
        recommendation?.type === 'predicted_stop' &&
        (
          pendingCarryReason === 'Predicted stop (observed corridor capture)' ||
          pendingCarryReason === 'Predicted stop (late observed corridor recovery)' ||
          pendingCarryReason === 'Predicted stop (stable corridor match)'
        )
      ) ||
      noHistorySingleCandidatePendingCarrySupport ||
      noHistoryHighFuelSingleCandidatePendingCarrySupport
    );
    const {
      currentCandidate,
      candidate,
    } = carryPatternEligible
      ? buildPendingCarryCandidate(snapshot, recommendation)
      : {
        currentCandidate: findMatchingDecisionCandidate(snapshot, recommendation),
        candidate: findMatchingDecisionCandidate(snapshot, recommendation),
      };
    if (!candidate) {
      return { allow: false, reason: 'candidate_missing', candidate: null };
    }
    if (
      Number.isFinite(Number(candidate.alongTrack)) &&
      Number(candidate.alongTrack) < minReleaseDistanceMeters
    ) {
      return { allow: false, reason: 'candidate_too_near', candidate };
    }
    const snapshotTripFuelIntentScore = (
      snapshot && snapshot.tripFuelIntentScore != null
        ? Number(snapshot.tripFuelIntentScore)
        : Number(recommendation?.decisionSnapshot?.tripFuelIntentScore)
    ) || 0;
    const snapshotTripFuelIntentThreshold = (
      snapshot && snapshot.tripFuelIntentThreshold != null
        ? Number(snapshot.tripFuelIntentThreshold)
        : Number(recommendation?.decisionSnapshot?.tripFuelIntentThreshold)
    ) || 0;
    const snapshotFuelNeedScore = (
      snapshot && snapshot.fuelNeedScore != null
        ? Number(snapshot.fuelNeedScore)
        : (
          Number(recommendation?.fuelNeedScore) ||
          Number(recommendation?.decisionSnapshot?.fuelNeedScore)
        )
    ) || 0;
    const liveIntentSatisfied = (
      snapshotTripFuelIntentScore >= (snapshotTripFuelIntentThreshold + 0.02) ||
      snapshotFuelNeedScore >= opts.fuelNeedMediumThreshold
    );
    if (!liveIntentSatisfied) {
      return { allow: false, reason: 'live_intent_too_low', candidate };
    }
    const observedOrHabitSupport = Math.max(
      Number(candidate.observedBehaviorStrength) || 0,
      Number(candidate.routeHabitShare) || 0,
      Number(candidate.contextualObservedConversionRate) || 0,
      Number(candidate.observedConversionRate) || 0,
      Number(candidate.historyStrength) || 0,
    );
    const currentSpecificitySupport = (
      snapshot?.predictedDefaultStationId === recommendation.stationId ||
      (candidate.intentRank === 1 && (Number(candidate.intentEvidence) || 0) >= 0.42) ||
      (candidate.destinationRank === 1 && (Number(candidate.effectiveDestinationProbability) || 0) >= 0.16) ||
      observedOrHabitSupport >= 0.18
    );
    if (!currentSpecificitySupport) {
      return { allow: false, reason: 'specificity_too_low', candidate };
    }
    const observedPendingCarrySupport = Boolean(
      recommendation?.type === 'predicted_stop' &&
      typeof recommendation?.reason === 'string' &&
      recommendation.reason.startsWith('Observed routine stop ahead') &&
      (Number(candidate.visitShare) || 0) >= opts.observedPendingCarryMinVisitShare &&
      (Number(candidate.routeHabitShare) || 0) <= opts.observedPendingCarryMaxRouteHabitShare &&
      (
        (Number(candidate.contextualObservedConversionRate) || 0) >= opts.observedPendingCarryMinContextualObservedConversionRate ||
        (Number(candidate.observedConversionRate) || 0) >= opts.observedPendingCarryMinObservedConversionRate
      ) &&
      (Number(candidate.observedSkipScore) || 0) <= opts.observedPendingCarryMaxObservedSkip &&
      (Number(candidate.alongTrack) || 0) <= opts.observedPendingCarryMaxDistanceMeters &&
      snapshotTripFuelIntentScore >= 0.50
    );
    const stableLearnedCorridorPendingCarrySupport = Boolean(
      recommendation?.type === 'predicted_stop' &&
      recommendation?.reason === 'Predicted stop (stable corridor match)' &&
      (Number(candidate.visitShare) || 0) >= opts.stableLearnedCorridorMinVisitShare &&
      (Number(candidate.routeHabitShare) || 0) >= opts.stableLearnedCorridorMinRouteHabitShare &&
      (Number(candidate.observedBehaviorStrength) || 0) >= opts.stableLearnedCorridorMinObservedBehaviorStrength &&
      (
        (Number(candidate.contextualObservedConversionRate) || 0) >= opts.stableLearnedCorridorMinContextualObservedConversionRate ||
        (Number(candidate.observedConversionRate) || 0) >= opts.stableLearnedCorridorMinObservedConversionRate
      ) &&
      (Number(candidate.alongTrack) || 0) <= opts.stableLearnedCorridorMaxDistanceMeters &&
      snapshotTripFuelIntentScore >= (snapshotTripFuelIntentThreshold + opts.stableLearnedCorridorMinTripFuelIntentSurplus)
    );
    const highFuelObservedPendingCarrySupport = Boolean(
      recommendation?.type === 'predicted_stop' &&
      (Number(snapshot?.candidateCount) || 0) <= opts.highFuelObservedLowSpecificityMaxCandidateCount &&
      snapshotFuelNeedScore >= opts.highFuelObservedLowSpecificityMinFuelNeed &&
      snapshotTripFuelIntentScore >= opts.highFuelObservedLowSpecificityMinTripFuelIntentScore &&
      (Number(candidate.visitShare) || 0) >= opts.highFuelObservedLowSpecificityMinVisitShare &&
      (
        (Number(candidate.contextualObservedConversionRate) || 0) >= opts.highFuelObservedLowSpecificityMinContextualObservedConversionRate ||
        (Number(candidate.observedConversionRate) || 0) >= opts.highFuelObservedLowSpecificityMinObservedConversionRate
      ) &&
      (Number(candidate.intentEvidence) || 0) >= opts.highFuelObservedLowSpecificityMinIntentEvidence &&
      (Number(candidate.effectiveDestinationProbability) || 0) >= opts.highFuelObservedLowSpecificityMinEffectiveProbability &&
      (Number(candidate.observedSkipScore) || 0) <= opts.highFuelObservedLowSpecificityMaxObservedSkip &&
      (Number(candidate.alongTrack) || 0) <= opts.highFuelObservedLowSpecificityMaxDistanceMeters
    );
    const observedCorridorPendingCarrySupport = Boolean(
      recommendation?.type === 'predicted_stop' &&
      recommendation?.reason === 'Predicted stop (observed corridor capture)' &&
      (Number(snapshot?.candidateCount) || 0) <= opts.observedCorridorCaptureMaxCandidateCount &&
      snapshotTripFuelIntentScore >= opts.observedCorridorCaptureMinTripFuelIntentScore &&
      (Number(candidate.intentEvidence) || 0) >= opts.observedCorridorCaptureMinIntentEvidence &&
      (Number(candidate.effectiveDestinationProbability) || 0) >= opts.observedCorridorCaptureMinEffectiveProbability &&
      (Number(candidate.visitShare) || 0) >= opts.observedCorridorCaptureMinVisitShare &&
      (
        (Number(candidate.contextualObservedConversionRate) || 0) >= opts.observedCorridorCaptureMinContextualObservedConversionRate ||
        (Number(candidate.observedConversionRate) || 0) >= opts.observedCorridorCaptureMinObservedConversionRate
      ) &&
      (Number(candidate.observedSkipScore) || 0) <= opts.smallCandidateObservedRoutineMaxObservedSkip &&
      (Number(candidate.alongTrack) || 0) <= opts.observedCorridorCaptureMaxDistanceMeters
    );
    const lateObservedCorridorPendingCarrySupport = Boolean(
      recommendation?.type === 'predicted_stop' &&
      recommendation?.reason === 'Predicted stop (late observed corridor recovery)' &&
      (Number(snapshot?.candidateCount) || 0) <= opts.lateObservedCorridorRecoveryMaxCandidateCount &&
      snapshotFuelNeedScore >= opts.lateObservedCorridorRecoveryMinFuelNeed &&
      (snapshotTripFuelIntentScore - snapshotTripFuelIntentThreshold) >= opts.lateObservedCorridorRecoveryMinTripFuelIntentSurplus &&
      (Number(candidate.intentEvidence) || 0) >= opts.lateObservedCorridorPendingCarryMinIntentEvidence &&
      (Number(candidate.effectiveDestinationProbability) || 0) >= opts.lateObservedCorridorPendingCarryMinEffectiveProbability &&
      (
        (Number(candidate.contextualObservedConversionRate) || 0) >= opts.lateObservedCorridorPendingCarryMinContextualObservedConversionRate ||
        (Number(candidate.observedConversionRate) || 0) >= opts.lateObservedCorridorPendingCarryMinObservedConversionRate
      ) &&
      (
        (Number(candidate.visitShare) || 0) >= opts.lateObservedCorridorPendingCarryMinVisitShare ||
        (Number(candidate.routeHabitShare) || 0) >= opts.lateObservedCorridorPendingCarryMinRouteHabitShare ||
        (Number(candidate.routeObservedSupport) || 0) >= opts.lateObservedCorridorPendingCarryMinRouteObservedSupport
      ) &&
      (Number(candidate.observedSkipScore) || 0) <= opts.lateObservedCorridorPendingCarryMaxObservedSkip &&
      (Number(candidate.alongTrack) || 0) <= opts.lateObservedCorridorRecoveryMaxDistanceMeters
    );
    if (
      snapshot?.lowSpecificityColdStart &&
      (Number(candidate.routeHabitShare) || 0) < opts.routeHabitLowSpecificityMinShare &&
      observedOrHabitSupport < 0.22 &&
      !observedPendingCarrySupport &&
      !stableLearnedCorridorPendingCarrySupport &&
      !highFuelObservedPendingCarrySupport &&
      !observedCorridorPendingCarrySupport &&
      !lateObservedCorridorPendingCarrySupport &&
      !noHistorySingleCandidatePendingCarrySupport &&
      !noHistoryHighFuelSingleCandidatePendingCarrySupport
    ) {
      return { allow: false, reason: 'low_specificity_snapshot', candidate };
    }
    if (
      (Number(candidate.observedSkipScore) || 0) > opts.smallCandidateObservedRoutineMaxObservedSkip &&
      !stableLearnedCorridorPendingCarrySupport &&
      !lateObservedCorridorPendingCarrySupport
    ) {
      return { allow: false, reason: 'observed_skip_too_high', candidate };
    }
    if (
      !currentCandidate &&
      carryPatternEligible &&
      !noHistorySingleCandidatePendingCarrySupport &&
      !noHistoryHighFuelSingleCandidatePendingCarrySupport &&
      !observedCorridorPendingCarrySupport &&
      !lateObservedCorridorPendingCarrySupport &&
      !stableLearnedCorridorPendingCarrySupport
    ) {
      return { allow: false, reason: 'candidate_missing', candidate: null };
    }
    return { allow: true, reason: 'supported', candidate };
  }

  function pushLocation(sample, extraContext = {}) {
    window.push(sample);
    const windowCap = opts.windowCap || 20;
    if (window.length > windowCap) window = window.slice(window.length - windowCap);
    updateFuelState(sample);

    const nowMs = sample.timestamp || Date.now();
    const traceEvaluationFields = {
      routeId: extraContext.routeId || null,
      routeSampleIndex: Number.isInteger(extraContext.routeSampleIndex) ? extraContext.routeSampleIndex : null,
      routeSampleCount: Number.isInteger(extraContext.routeSampleCount) ? extraContext.routeSampleCount : null,
      routeProgress: Number.isFinite(Number(extraContext.routeProgress)) ? Number(extraContext.routeProgress) : null,
    };
    latestSuppression = null;
    const releasePendingRecommendation = () => {
      if (!enforcePresentationTiming || !pendingRecommendation) {
        return null;
      }
      const pendingAgeMs = Math.max(0, nowMs - (pendingRecommendation.pendingSince || nowMs));
      if (pendingAgeMs > opts.pendingRecommendationMaxAgeMs) {
        pendingRecommendation = null;
        return null;
      }
      const tripDistanceDeltaMeters = Math.max(
        0,
        tripDistanceMeters - (pendingRecommendation.pendingTripDistanceMeters || tripDistanceMeters)
      );
      const pendingSelectedCandidate = Array.isArray(pendingRecommendation?.decisionSnapshot?.candidates)
        ? pendingRecommendation.decisionSnapshot.candidates.find(candidate => candidate?.selected)
        : null;
      const strongObservedPendingPattern = Boolean(
        pendingRecommendation?.type === 'predicted_stop' &&
        pendingSelectedCandidate &&
        (pendingSelectedCandidate.visitShare || 0) >= opts.strongObservedRoutineMinVisitShare &&
        (pendingSelectedCandidate.observedSkipScore || 0) <= opts.strongObservedRoutineMaxObservedSkip &&
        (
          (pendingSelectedCandidate.contextualObservedConversionRate || 0) >= opts.strongObservedRoutineMinContextualObservedConversionRate ||
          (pendingSelectedCandidate.observedConversionRate || 0) >= opts.strongObservedRoutineMinObservedConversionRate
        )
      );
      const observedPendingCarryPattern = Boolean(
        pendingRecommendation?.type === 'predicted_stop' &&
        typeof pendingRecommendation?.reason === 'string' &&
        pendingRecommendation.reason.startsWith('Observed routine stop ahead') &&
        pendingSelectedCandidate &&
        (pendingSelectedCandidate.visitShare || 0) >= opts.observedPendingCarryMinVisitShare &&
        (pendingSelectedCandidate.routeHabitShare || 0) <= opts.observedPendingCarryMaxRouteHabitShare &&
        (
          (pendingSelectedCandidate.contextualObservedConversionRate || 0) >= opts.observedPendingCarryMinContextualObservedConversionRate ||
          (pendingSelectedCandidate.observedConversionRate || 0) >= opts.observedPendingCarryMinObservedConversionRate
        ) &&
        (pendingSelectedCandidate.observedSkipScore || 0) <= opts.observedPendingCarryMaxObservedSkip &&
        (pendingSelectedCandidate.alongTrack || 0) <= opts.observedPendingCarryMaxDistanceMeters
      );
      const stableLearnedCorridorPendingCarryPattern = Boolean(
        pendingRecommendation?.type === 'predicted_stop' &&
        pendingRecommendation?.reason === 'Predicted stop (stable corridor match)' &&
        pendingSelectedCandidate &&
        (Number(pendingSelectedCandidate.visitShare) || 0) >= opts.stableLearnedCorridorMinVisitShare &&
        (Number(pendingSelectedCandidate.routeHabitShare) || 0) >= opts.stableLearnedCorridorMinRouteHabitShare &&
        (Number(pendingSelectedCandidate.observedBehaviorStrength) || 0) >= opts.stableLearnedCorridorMinObservedBehaviorStrength &&
        (
          (Number(pendingSelectedCandidate.contextualObservedConversionRate) || 0) >= opts.stableLearnedCorridorMinContextualObservedConversionRate ||
          (Number(pendingSelectedCandidate.observedConversionRate) || 0) >= opts.stableLearnedCorridorMinObservedConversionRate
        ) &&
        (Number(pendingSelectedCandidate.alongTrack) || 0) <= opts.stableLearnedCorridorMaxDistanceMeters
      );
      const highFuelObservedPendingCarryPattern = Boolean(
        pendingRecommendation?.type === 'predicted_stop' &&
        pendingSelectedCandidate &&
        (Number(pendingRecommendation?.decisionSnapshot?.candidateCount) || 0) <= opts.highFuelObservedLowSpecificityMaxCandidateCount &&
        (Number(pendingRecommendation?.fuelNeedScore) || 0) >= opts.highFuelObservedLowSpecificityMinFuelNeed &&
        (Number(pendingSelectedCandidate.visitShare) || 0) >= opts.highFuelObservedLowSpecificityMinVisitShare &&
        (
          (Number(pendingSelectedCandidate.contextualObservedConversionRate) || 0) >= opts.highFuelObservedLowSpecificityMinContextualObservedConversionRate ||
          (Number(pendingSelectedCandidate.observedConversionRate) || 0) >= opts.highFuelObservedLowSpecificityMinObservedConversionRate
        ) &&
        (Number(pendingSelectedCandidate.intentEvidence) || 0) >= opts.highFuelObservedLowSpecificityMinIntentEvidence &&
        (Number(pendingSelectedCandidate.effectiveDestinationProbability) || 0) >= opts.highFuelObservedLowSpecificityMinEffectiveProbability &&
        (Number(pendingSelectedCandidate.observedSkipScore) || 0) <= opts.highFuelObservedLowSpecificityMaxObservedSkip &&
        (Number(pendingSelectedCandidate.alongTrack) || 0) <= opts.highFuelObservedLowSpecificityMaxDistanceMeters
      );
      const observedCorridorPendingCarryPattern = Boolean(
        pendingRecommendation?.type === 'predicted_stop' &&
        pendingRecommendation?.reason === 'Predicted stop (observed corridor capture)' &&
        pendingSelectedCandidate &&
        (Number(pendingRecommendation?.decisionSnapshot?.candidateCount) || 0) <= opts.observedCorridorCaptureMaxCandidateCount &&
        (Number(pendingSelectedCandidate.visitShare) || 0) >= opts.observedCorridorCaptureMinVisitShare &&
        (
          (Number(pendingSelectedCandidate.contextualObservedConversionRate) || 0) >= opts.observedCorridorCaptureMinContextualObservedConversionRate ||
          (Number(pendingSelectedCandidate.observedConversionRate) || 0) >= opts.observedCorridorCaptureMinObservedConversionRate
        ) &&
        (Number(pendingSelectedCandidate.intentEvidence) || 0) >= opts.observedCorridorCaptureMinIntentEvidence &&
        (Number(pendingSelectedCandidate.effectiveDestinationProbability) || 0) >= opts.observedCorridorCaptureMinEffectiveProbability &&
        (Number(pendingSelectedCandidate.observedSkipScore) || 0) <= opts.smallCandidateObservedRoutineMaxObservedSkip &&
        (Number(pendingSelectedCandidate.alongTrack) || 0) <= opts.observedCorridorCaptureMaxDistanceMeters
      );
      const lateObservedCorridorPendingCarryPattern = Boolean(
        pendingRecommendation?.type === 'predicted_stop' &&
        pendingRecommendation?.reason === 'Predicted stop (late observed corridor recovery)' &&
        pendingSelectedCandidate &&
        (Number(pendingRecommendation?.decisionSnapshot?.candidateCount) || 0) <= opts.lateObservedCorridorRecoveryMaxCandidateCount &&
        (Number(pendingRecommendation?.fuelNeedScore) || 0) >= opts.lateObservedCorridorRecoveryMinFuelNeed &&
        (Number(pendingSelectedCandidate.intentEvidence) || 0) >= opts.lateObservedCorridorRecoveryMinIntentEvidence &&
        (
          (Number(pendingSelectedCandidate.visitShare) || 0) >= opts.lateObservedCorridorRecoveryMinVisitShare ||
          (Number(pendingSelectedCandidate.routeHabitShare) || 0) >= opts.lateObservedCorridorRecoveryMinRouteHabitShare
        ) &&
        (
          (Number(pendingSelectedCandidate.contextualObservedConversionRate) || 0) >= opts.lateObservedCorridorRecoveryMinContextualObservedConversionRate ||
          (Number(pendingSelectedCandidate.observedConversionRate) || 0) >= opts.lateObservedCorridorRecoveryMinObservedConversionRate
        ) &&
        (Number(pendingSelectedCandidate.effectiveDestinationProbability) || 0) >= opts.lateObservedCorridorRecoveryMinEffectiveProbability &&
        (Number(pendingSelectedCandidate.observedSkipScore) || 0) <= opts.lateObservedCorridorRecoveryMaxObservedSkip &&
        (Number(pendingSelectedCandidate.alongTrack) || 0) <= opts.lateObservedCorridorRecoveryMaxDistanceMeters
      );
      const routeHabitLowNeedPendingCarryPattern = Boolean(
        pendingRecommendation?.type === 'predicted_stop' &&
        pendingSelectedCandidate &&
        Number(pendingRecommendation?.decisionSnapshot?.candidateCount) >= opts.routeHabitLowNeedRecoveryMinCandidateCount &&
        Number(pendingRecommendation?.decisionSnapshot?.candidateCount) <= opts.routeHabitLowNeedRecoveryMaxCandidateCount &&
        (Number(pendingSelectedCandidate.routeHabitShare) || 0) >= opts.routeHabitLowNeedRecoveryMinRouteHabitShare &&
        (Number(pendingSelectedCandidate.visitShare) || 0) >= opts.routeHabitLowNeedRecoveryMinVisitShare &&
        (Number(pendingSelectedCandidate.contextualObservedConversionRate) || 0) >= opts.routeHabitLowNeedRecoveryMinContextualObservedConversionRate &&
        (Number(pendingRecommendation?.decisionSnapshot?.tripFuelIntentScore) || 0) >= opts.routeHabitLowNeedRecoveryMinTripFuelIntentScore &&
        (Number(pendingRecommendation?.decisionSnapshot?.fuelNeedScore) || 0) <= opts.routeHabitLowNeedRecoveryMaxFuelNeed &&
        (Number(pendingSelectedCandidate.effectiveDestinationProbability) || 0) >= opts.routeHabitLowNeedRecoveryMinEffectiveProbability &&
        (Number(pendingSelectedCandidate.observedSkipScore) || 0) <= opts.routeHabitLowNeedRecoveryMaxObservedSkip
      );
      const noHistorySingleCandidatePendingCarryPattern = Boolean(
        getTotalHistoryVisits() === 0 &&
        pendingRecommendation?.type === 'cold_start_best_value' &&
        pendingSelectedCandidate &&
        (Number(pendingRecommendation?.decisionSnapshot?.candidateCount) || 0) === 1 &&
        (Number(pendingSelectedCandidate.alongTrack) || 0) <= opts.lowSavingsColdStartRecoveryMaxDistanceMeters &&
        (Number(pendingRecommendation?.decisionSnapshot?.fuelNeedScore) || 0) >= opts.lowSavingsColdStartRecoveryMinFuelNeed &&
        (Number(pendingRecommendation?.decisionSnapshot?.tripFuelIntentScore) || 0) >= opts.lowSavingsColdStartRecoveryMinTripFuelIntentScore &&
        Math.max(
          0,
          (Number(pendingRecommendation?.decisionSnapshot?.tripFuelIntentScore) || 0) -
          (Number(pendingRecommendation?.decisionSnapshot?.tripFuelIntentThreshold) || 0)
        ) >= opts.lowSavingsColdStartRecoveryMinTripFuelIntentSurplus &&
        (Number(pendingSelectedCandidate.intentEvidence) || 0) >= opts.lowSavingsColdStartRecoveryMinIntentEvidence &&
        (Number(pendingSelectedCandidate.effectiveDestinationProbability) || 0) >= opts.lowSavingsColdStartRecoveryMinEffectiveProbability &&
        (Number(pendingSelectedCandidate.observedSkipScore) || 0) <= opts.zeroSavingsColdStartRecoveryMaxObservedSkip
      );
      const noHistoryHighFuelSingleCandidatePendingCarryPattern = Boolean(
        getTotalHistoryVisits() === 0 &&
        pendingRecommendation?.type === 'cold_start_best_value' &&
        pendingSelectedCandidate &&
        (Number(pendingRecommendation?.decisionSnapshot?.candidateCount) || 0) === 1 &&
        (Number(pendingSelectedCandidate.alongTrack) || 0) <= opts.highFuelSingleCandidateLowSavingsRecoveryMaxDistanceMeters &&
        (Number(pendingRecommendation?.decisionSnapshot?.fuelNeedScore) || 0) >= opts.highFuelSingleCandidateLowSavingsRecoveryMinFuelNeed &&
        (Number(pendingRecommendation?.decisionSnapshot?.tripFuelIntentScore) || 0) >= opts.highFuelSingleCandidateLowSavingsRecoveryMinTripFuelIntentScore &&
        Math.max(
          0,
          (Number(pendingRecommendation?.decisionSnapshot?.tripFuelIntentScore) || 0) -
          (Number(pendingRecommendation?.decisionSnapshot?.tripFuelIntentThreshold) || 0)
        ) >= opts.highFuelSingleCandidateLowSavingsRecoveryMinTripFuelIntentSurplus &&
        (Number(pendingSelectedCandidate.intentEvidence) || 0) >= opts.highFuelSingleCandidateLowSavingsRecoveryMinIntentEvidence &&
        (Number(pendingSelectedCandidate.effectiveDestinationProbability) || 0) >= opts.highFuelSingleCandidateLowSavingsRecoveryMinEffectiveProbability
      );
      const minPendingReleaseDistanceMeters = strongObservedPendingPattern
        ? 0
        : opts.pendingRecommendationMinReleaseDistanceMeters;
      if (
        !strongObservedPendingPattern &&
        !observedPendingCarryPattern &&
        !stableLearnedCorridorPendingCarryPattern &&
        !highFuelObservedPendingCarryPattern &&
        !observedCorridorPendingCarryPattern &&
        !lateObservedCorridorPendingCarryPattern &&
        !routeHabitLowNeedPendingCarryPattern &&
        !noHistorySingleCandidatePendingCarryPattern &&
        !noHistoryHighFuelSingleCandidatePendingCarryPattern
      ) {
        if (typeof opts.onRecommendationEvaluation === 'function') {
          opts.onRecommendationEvaluation({
            ...traceEvaluationFields,
            recommendation: pendingRecommendation,
            sample,
            nowMs,
            streak: pendingRecommendation.streak || 0,
            requiredConsistencyCount: pendingRecommendation.requiredConsistencyCount || 0,
            historyVisitCount: getTotalHistoryVisits(),
            milesSinceLastFill,
            tripDistanceMeters,
            pendingRecommendation,
            status: 'dropped_pending_mode',
          });
        }
        pendingRecommendation = null;
        return null;
      }
      const refreshedForwardDistance = Number.isFinite(Number(pendingRecommendation.forwardDistance))
        ? Math.max(0, Number(pendingRecommendation.forwardDistance) - tripDistanceDeltaMeters)
        : pendingRecommendation.forwardDistance;
      if (
        Number.isFinite(Number(refreshedForwardDistance)) &&
        refreshedForwardDistance < minPendingReleaseDistanceMeters
      ) {
        pendingRecommendation = null;
        return null;
      }
      const pendingSupportDecision = shouldAllowPendingRelease(
        latestDecisionSnapshot,
        {
          ...pendingRecommendation,
          forwardDistance: refreshedForwardDistance,
        },
        minPendingReleaseDistanceMeters,
      );
      const allowVanishingNoHistoryPendingRelease = Boolean(
        !pendingSupportDecision.allow &&
        pendingSupportDecision.reason === 'candidate_missing' &&
        (noHistorySingleCandidatePendingCarryPattern || noHistoryHighFuelSingleCandidatePendingCarryPattern) &&
        Number.isFinite(Number(refreshedForwardDistance)) &&
        Number(refreshedForwardDistance) <= opts.noHistoryStrongSingleCandidateRecoveryMaxDistanceMeters &&
        (
          Number(pendingRecommendation?.decisionSnapshot?.tripFuelIntentScore) || 0
        ) >= opts.noHistoryStrongSingleCandidateRecoveryMinTripFuelIntentScore &&
        (
          Number(pendingRecommendation?.decisionSnapshot?.fuelNeedScore) || 0
        ) >= opts.noHistoryStrongSingleCandidateRecoveryMinFuelNeed
      );
      if (!pendingSupportDecision.allow) {
        if (allowVanishingNoHistoryPendingRelease) {
          // Fall through and release from the last strong pending snapshot before the corridor disappears.
        } else {
        if (typeof opts.onRecommendationEvaluation === 'function') {
          opts.onRecommendationEvaluation({
            ...traceEvaluationFields,
            recommendation: pendingRecommendation,
            sample,
            nowMs,
            streak: pendingRecommendation.streak || 0,
            requiredConsistencyCount: pendingRecommendation.requiredConsistencyCount || 0,
            historyVisitCount: getTotalHistoryVisits(),
            milesSinceLastFill,
            tripDistanceMeters,
            pendingRecommendation,
            status: 'dropped_pending_support',
            pendingSupportReason: pendingSupportDecision.reason,
            decisionSnapshot: latestDecisionSnapshot,
          });
        }
        pendingRecommendation = null;
        return null;
        }
      }
      const refreshedRecommendation = {
        ...pendingRecommendation,
        forwardDistance: refreshedForwardDistance,
        decisionSnapshot: latestDecisionSnapshot || pendingRecommendation.decisionSnapshot,
      };
      const pendingRecommendationGuardSuppressionReason = getRecommendationGuardSuppressionReason(refreshedRecommendation);
      if (pendingRecommendationGuardSuppressionReason) {
        if (typeof opts.onRecommendationEvaluation === 'function') {
          opts.onRecommendationEvaluation({
            ...traceEvaluationFields,
            recommendation: refreshedRecommendation,
            sample,
            nowMs,
            streak: pendingRecommendation.streak || 0,
            requiredConsistencyCount: pendingRecommendation.requiredConsistencyCount || 0,
            historyVisitCount: getTotalHistoryVisits(),
            milesSinceLastFill,
            tripDistanceMeters,
            pendingRecommendation,
            status: pendingRecommendationGuardSuppressionReason,
            decisionSnapshot: refreshedRecommendation.decisionSnapshot,
          });
        }
        pendingRecommendation = null;
        return null;
      }
      const allowNoHistoryPendingColdStartRelease = Boolean(
        refreshedRecommendation.type === 'cold_start_best_value' &&
        (
          noHistorySingleCandidatePendingCarryPattern ||
          noHistoryHighFuelSingleCandidatePendingCarryPattern
        )
      );
      const allowLateNoHistoryPendingForceRelease = Boolean(
        opts.enableNoHistoryLatePendingForceRelease &&
        allowNoHistoryPendingColdStartRelease &&
        pendingSelectedCandidate &&
        Number.isFinite(Number(refreshedForwardDistance)) &&
        Number(refreshedForwardDistance) <= opts.noHistoryLatePendingForceReleaseMaxDistanceMeters &&
        (Number(pendingRecommendation?.decisionSnapshot?.fuelNeedScore) || 0) >= opts.noHistoryLatePendingForceReleaseMinFuelNeed &&
        (Number(pendingRecommendation?.decisionSnapshot?.tripFuelIntentScore) || 0) >= opts.noHistoryLatePendingForceReleaseMinTripFuelIntentScore &&
        Math.max(
          0,
          (Number(pendingRecommendation?.decisionSnapshot?.tripFuelIntentScore) || 0) -
          (Number(pendingRecommendation?.decisionSnapshot?.tripFuelIntentThreshold) || 0)
        ) >= opts.noHistoryLatePendingForceReleaseMinTripFuelIntentSurplus &&
        (Number(pendingSelectedCandidate.intentEvidence) || 0) >= opts.noHistoryLatePendingForceReleaseMinIntentEvidence &&
        (Number(pendingSelectedCandidate.effectiveDestinationProbability) || 0) >= opts.noHistoryLatePendingForceReleaseMinEffectiveProbability
      );
      const allowLateLearnedPendingForceRelease = Boolean(
        opts.enableLearnedLatePendingForceRelease &&
        refreshedRecommendation.type === 'predicted_stop' &&
        pendingSelectedCandidate &&
        (Number(pendingRecommendation?.decisionSnapshot?.candidateCount) || 0) <= opts.learnedLatePendingForceReleaseMaxCandidateCount &&
        Number.isFinite(Number(refreshedForwardDistance)) &&
        Number(refreshedForwardDistance) <= opts.learnedLatePendingForceReleaseMaxDistanceMeters &&
        (Number(pendingRecommendation?.decisionSnapshot?.tripFuelIntentScore) || 0) >= opts.learnedLatePendingForceReleaseMinTripFuelIntentScore &&
        (Number(pendingSelectedCandidate.intentEvidence) || 0) >= opts.learnedLatePendingForceReleaseMinIntentEvidence &&
        (Number(pendingSelectedCandidate.effectiveDestinationProbability) || 0) >= opts.learnedLatePendingForceReleaseMinEffectiveProbability &&
        (Number(pendingSelectedCandidate.visitShare) || 0) >= opts.learnedLatePendingForceReleaseMinVisitShare &&
        (
          (Number(pendingSelectedCandidate.contextualObservedConversionRate) || 0) >= opts.learnedLatePendingForceReleaseMinContextualObservedConversionRate ||
          (Number(pendingSelectedCandidate.observedConversionRate) || 0) >= opts.learnedLatePendingForceReleaseMinObservedConversionRate
        ) &&
        (Number(pendingSelectedCandidate.observedSkipScore) || 0) <= opts.learnedLatePendingForceReleaseMaxObservedSkip
      );
      if (
        refreshedRecommendation.type !== 'predicted_stop' &&
        refreshedRecommendation.type !== 'history_recovery_stop' &&
        refreshedRecommendation.type !== 'cheaper_alternative' &&
        !allowNoHistoryPendingColdStartRelease
      ) {
        return null;
      }
      refreshedRecommendation.presentation = buildPresentationPlan(
        window,
        refreshedRecommendation,
        null,
        opts
      );
      const attentionState = String(refreshedRecommendation.presentation?.attentionState || '');
      const pauseWindowReady = (
        refreshedRecommendation.presentation?.surfaceNow &&
        (
          attentionState === 'traffic_light_pause' ||
          attentionState === 'stop_sign_pause'
        )
      );
      if (
        !pauseWindowReady &&
        !allowVanishingNoHistoryPendingRelease &&
        !allowLateNoHistoryPendingForceRelease &&
        !allowLateLearnedPendingForceRelease
      ) {
        return null;
      }
      const expiry = cooldowns.get(refreshedRecommendation.stationId) || 0;
      if (nowMs < expiry) {
        if (typeof opts.onRecommendationEvaluation === 'function') {
          opts.onRecommendationEvaluation({
            ...traceEvaluationFields,
            recommendation: refreshedRecommendation,
            sample,
            nowMs,
            streak: pendingRecommendation.streak || 0,
            requiredConsistencyCount: pendingRecommendation.requiredConsistencyCount || 0,
            historyVisitCount: getTotalHistoryVisits(),
            milesSinceLastFill,
            tripDistanceMeters,
            pendingRecommendation,
            status: 'blocked_cooldown',
            cooldownExpiryMs: expiry,
          });
        }
        return null;
      }
      const triggerDistance = refreshedRecommendation.forwardDistance;
      const event = {
        ...refreshedRecommendation,
        triggeredAt: nowMs,
        triggerDistance,
        location: sample,
        historyVisitCount: getTotalHistoryVisits(),
        milesSinceLastFill,
        tripDistanceMeters,
        tripDurationSeconds: Math.round(computeTripDurationMs(window) / 1000),
        meanSpeedMps: computeMeanSpeed(window),
        recommendationStreak: pendingRecommendation.streak || 0,
      };
      const pendingTriggerRoutineGuardSuppressionReason = getRoutineGuardSuppressionReason(event);
      if (pendingTriggerRoutineGuardSuppressionReason) {
        if (typeof opts.onRecommendationEvaluation === 'function') {
          opts.onRecommendationEvaluation({
            ...traceEvaluationFields,
            recommendation: refreshedRecommendation,
            sample,
            nowMs,
            streak: pendingRecommendation.streak || 0,
            requiredConsistencyCount: pendingRecommendation.requiredConsistencyCount || 0,
            historyVisitCount: getTotalHistoryVisits(),
            milesSinceLastFill,
            tripDistanceMeters,
            pendingRecommendation,
            status: pendingTriggerRoutineGuardSuppressionReason,
            event,
          });
        }
        pendingRecommendation = null;
        return null;
      }
      if (opts.mlGate && typeof opts.mlGate.evaluate === 'function') {
        const gateDecision = opts.mlGate.evaluate({
          event,
          recommendation: refreshedRecommendation,
          sample,
          window: window.slice(),
          profile,
          stations,
          milesSinceLastFill,
          tripDistanceMeters,
          historyVisitCount: event.historyVisitCount,
        }) || null;
        if (gateDecision?.allow === false) {
          if (typeof opts.onRecommendationEvaluation === 'function') {
          opts.onRecommendationEvaluation({
            ...traceEvaluationFields,
            recommendation: refreshedRecommendation,
            sample,
            nowMs,
              streak: pendingRecommendation.streak || 0,
              requiredConsistencyCount: pendingRecommendation.requiredConsistencyCount || 0,
              historyVisitCount: getTotalHistoryVisits(),
              milesSinceLastFill,
              tripDistanceMeters,
              pendingRecommendation,
              status: 'blocked_ml_gate',
              mlGateDecision: gateDecision,
            });
          }
          return null;
        }
        if (Number.isFinite(Number(gateDecision?.score))) {
          event.mlGateScore = Number(gateDecision.score);
        }
        if (typeof gateDecision?.model === 'string' && gateDecision.model) {
          event.mlGateModel = gateDecision.model;
        }
      }
      cooldowns.set(refreshedRecommendation.stationId, nowMs + opts.cooldownMs);
      firedEvents.push(event);
      if (typeof opts.onRecommendationEvaluation === 'function') {
          opts.onRecommendationEvaluation({
            ...traceEvaluationFields,
            recommendation: refreshedRecommendation,
            sample,
            nowMs,
          streak: pendingRecommendation.streak || 0,
          requiredConsistencyCount: pendingRecommendation.requiredConsistencyCount || 0,
          historyVisitCount: getTotalHistoryVisits(),
          milesSinceLastFill,
          tripDistanceMeters,
          pendingRecommendation,
          status: 'triggered_pending_release',
          event,
        });
      }
      pendingRecommendation = null;
      recommendationCandidate = null;
      if (typeof opts.onTrigger === 'function') {
        opts.onTrigger(event);
      }
      return event;
    };
    const recommendation = recommend(window, profile, stations, {
      ...opts,
      onDecisionSnapshot: snapshot => {
        latestDecisionSnapshot = snapshot;
        if (typeof opts.onDecisionSnapshot === 'function') {
          opts.onDecisionSnapshot(snapshot);
        }
      },
      onRecommendationSuppressed: suppression => {
        latestSuppression = suppression || null;
        updateLearnedSuppressionAccumulator(latestSuppression);
        if (typeof opts.onRecommendationSuppressed === 'function') {
          opts.onRecommendationSuppressed(suppression);
        }
      },
      milesSinceLastFill,
      tripDistanceMeters,
      ...extraContext,
    });
    updateLearnedCommitmentAccumulator(latestDecisionSnapshot, nowMs);
    const accumulatedRecommendation = recommendation ||
      buildSuppressionAccumulatedRecommendation() ||
      buildAccumulatedLearnedRecommendation(latestDecisionSnapshot);
    const effectiveRecommendation = accumulatedRecommendation;
    if (!effectiveRecommendation) {
      const candidateAgeMs = recommendationCandidate
        ? Math.max(0, nowMs - (recommendationCandidate.lastSeenAt || nowMs))
        : Number.POSITIVE_INFINITY;
      const allowConsistencyGap = Boolean(
        recommendationCandidate &&
        recommendationCandidate.recommendation?.type === 'predicted_stop' &&
        candidateAgeMs <= opts.consistencyGapToleranceMs
      );
      if (!allowConsistencyGap) {
        recommendationCandidate = null;
      }
      return releasePendingRecommendation();
    }

    const recommendationGuardSuppressionReason =
      getRecommendationGuardSuppressionReason(effectiveRecommendation);
    if (recommendationGuardSuppressionReason) {
      if (typeof opts.onRecommendationEvaluation === 'function') {
        opts.onRecommendationEvaluation({
          recommendation: effectiveRecommendation,
          sample,
          nowMs,
          ...traceEvaluationFields,
          historyVisitCount: getTotalHistoryVisits(),
          milesSinceLastFill,
          tripDistanceMeters,
          pendingRecommendation,
          status: recommendationGuardSuppressionReason,
        });
      }
      recommendationCandidate = null;
      return releasePendingRecommendation();
    }

    const consistencyKey = `${effectiveRecommendation.stationId}:${effectiveRecommendation.type}`;
    if (recommendationCandidate?.key === consistencyKey) {
      recommendationCandidate = {
        ...recommendationCandidate,
        streak: recommendationCandidate.streak + 1,
        lastSeenAt: nowMs,
        recommendation: effectiveRecommendation,
      };
    } else {
      recommendationCandidate = {
        key: consistencyKey,
        streak: 1,
        firstSeenAt: nowMs,
        lastSeenAt: nowMs,
        recommendation: effectiveRecommendation,
      };
    }
    const commitmentBoost = getLearnedCommitmentBoost(latestDecisionSnapshot, effectiveRecommendation);
    const requiredConsistencyCount = getRequiredConsistencyCount(effectiveRecommendation);
    const effectiveRequiredConsistencyCount = commitmentBoost &&
      commitmentBoost.score >= opts.learnedCommitmentAccumulatorReduceConsistencyMinScore &&
      commitmentBoost.margin >= opts.learnedCommitmentAccumulatorReduceConsistencyMinMargin &&
      commitmentBoost.visibleSamples >= opts.learnedCommitmentAccumulatorMinVisibleSamples &&
      commitmentBoost.persistenceSamples >= opts.learnedCommitmentAccumulatorMinPersistenceSamples
      ? Math.max(1, requiredConsistencyCount - opts.learnedCommitmentAccumulatorReduceConsistencyBy)
      : requiredConsistencyCount;
    const baseEvaluation = {
      recommendation: effectiveRecommendation,
      sample,
      nowMs,
      ...traceEvaluationFields,
      streak: recommendationCandidate.streak,
      requiredConsistencyCount: effectiveRequiredConsistencyCount,
      historyVisitCount: getTotalHistoryVisits(),
      milesSinceLastFill,
      tripDistanceMeters,
      pendingRecommendation,
      commitmentAccumulator: commitmentBoost,
    };

    if (recommendationCandidate.streak < effectiveRequiredConsistencyCount) {
      if (typeof opts.onRecommendationEvaluation === 'function') {
        opts.onRecommendationEvaluation({
          ...baseEvaluation,
          status: 'blocked_consistency',
        });
      }
      return null;
    }

    const allowRouteHabitLowNeedImmediateRelease = isRouteHabitLowNeedRecoveryRecommendation(effectiveRecommendation);
    if (
      enforcePresentationTiming &&
      !effectiveRecommendation.presentation?.surfaceNow &&
      !allowRouteHabitLowNeedImmediateRelease
    ) {
      const preserveExistingPendingRecommendation = Boolean(
        pendingRecommendation?.stationId === effectiveRecommendation.stationId &&
        pendingRecommendation?.type &&
        pendingRecommendation.type !== 'cold_start_best_value' &&
        effectiveRecommendation.type === 'cold_start_best_value'
      );
      const pendingPayload = preserveExistingPendingRecommendation
        ? {
          ...effectiveRecommendation,
          type: pendingRecommendation.type,
          reason: pendingRecommendation.reason,
          confidence: Math.max(
            Number(pendingRecommendation.confidence) || 0,
            Number(effectiveRecommendation.confidence) || 0
          ),
        }
        : effectiveRecommendation;
      pendingRecommendation = {
        ...pendingPayload,
        pendingSince: pendingRecommendation?.stationId === effectiveRecommendation.stationId
          ? pendingRecommendation.pendingSince
          : nowMs,
        pendingTripDistanceMeters: tripDistanceMeters,
        streak: preserveExistingPendingRecommendation
          ? Math.max(
            pendingRecommendation?.streak || 0,
            recommendationCandidate.streak
          )
          : recommendationCandidate.streak,
        requiredConsistencyCount: preserveExistingPendingRecommendation
          ? Math.min(
            pendingRecommendation?.requiredConsistencyCount || effectiveRequiredConsistencyCount,
            effectiveRequiredConsistencyCount
          )
          : effectiveRequiredConsistencyCount,
      };
      if (typeof opts.onRecommendationEvaluation === 'function') {
        opts.onRecommendationEvaluation({
          ...baseEvaluation,
          pendingRecommendation,
          status: 'deferred_presentation',
        });
      }
      return null;
    }

    const expiry = cooldowns.get(effectiveRecommendation.stationId) || 0;
    if (nowMs < expiry) {
      if (typeof opts.onRecommendationEvaluation === 'function') {
        opts.onRecommendationEvaluation({
          ...baseEvaluation,
          status: 'blocked_cooldown',
          cooldownExpiryMs: expiry,
        });
      }
      return null;
    }
    const triggerDistance = effectiveRecommendation.forwardDistance;
    const event = {
      ...effectiveRecommendation,
      triggeredAt: nowMs,
      triggerDistance,
      location: sample,
      historyVisitCount: getTotalHistoryVisits(),
      milesSinceLastFill,
      tripDistanceMeters,
      tripDurationSeconds: Math.round(computeTripDurationMs(window) / 1000),
      meanSpeedMps: computeMeanSpeed(window),
      recommendationStreak: recommendationCandidate.streak,
    };
    const triggerRecommendationGuardSuppressionReason =
      getRecommendationGuardSuppressionReason(event);
    if (triggerRecommendationGuardSuppressionReason) {
      if (typeof opts.onRecommendationEvaluation === 'function') {
        opts.onRecommendationEvaluation({
          ...baseEvaluation,
          status: triggerRecommendationGuardSuppressionReason,
          event,
        });
      }
      return null;
    }
    if (opts.mlGate && typeof opts.mlGate.evaluate === 'function') {
      const gateDecision = opts.mlGate.evaluate({
        event,
        recommendation: effectiveRecommendation,
        sample,
        window: window.slice(),
        profile,
        stations,
        milesSinceLastFill,
        tripDistanceMeters,
        historyVisitCount: event.historyVisitCount,
      }) || null;
      if (gateDecision?.allow === false) {
        if (typeof opts.onRecommendationEvaluation === 'function') {
          opts.onRecommendationEvaluation({
            ...baseEvaluation,
            status: 'blocked_ml_gate',
            mlGateDecision: gateDecision,
          });
        }
        return null;
      }
      if (Number.isFinite(Number(gateDecision?.score))) {
        event.mlGateScore = Number(gateDecision.score);
      }
      if (typeof gateDecision?.model === 'string' && gateDecision.model) {
        event.mlGateModel = gateDecision.model;
      }
    }
    cooldowns.set(effectiveRecommendation.stationId, nowMs + opts.cooldownMs);
    firedEvents.push(event);
    pendingRecommendation = null;
    recommendationCandidate = null;
    if (typeof opts.onRecommendationEvaluation === 'function') {
      opts.onRecommendationEvaluation({
        ...baseEvaluation,
        status: 'triggered',
        event,
      });
    }
    if (typeof opts.onTrigger === 'function') {
      opts.onTrigger(event);
    }
    return event;
  }

  return {
    setStations(s) {
      stations = s || [];
      latestDecisionSnapshot = null;
    },
    setProfile(p) {
      profile = p;
      milesSinceLastFill = initializeFuelStateFromProfile(profile);
      tripDistanceMeters = 0;
      latestSuppression = null;
      learnedCommitmentStates.clear();
      noOfferCommitment = 0;
      resetLearnedSuppressionAccumulator();
    },
    pushLocation,
    reset() {
      window = [];
      lastSample = null;
      milesSinceLastFill = initializeFuelStateFromProfile(profile);
      tripDistanceMeters = 0;
      cooldowns.clear();
      firedEvents.length = 0;
      pendingRecommendation = null;
      recommendationCandidate = null;
      latestDecisionSnapshot = null;
      latestSuppression = null;
      learnedCommitmentStates.clear();
      noOfferCommitment = 0;
      resetLearnedSuppressionAccumulator();
    },
    getEvents() { return firedEvents.slice(); },
    getWindow() { return window.slice(); },
    getPendingRecommendation() { return pendingRecommendation ? { ...pendingRecommendation } : null; },
    getLearnedCommitmentStates() {
      return Array.from(learnedCommitmentStates.entries()).map(([stationId, state]) => ({
        stationId,
        ...state,
      }));
    },
    getDebugState() {
      return {
        latestDecisionSnapshot,
        latestSuppression,
        learnedSuppressionAccumulator: learnedSuppressionAccumulator
          ? { ...learnedSuppressionAccumulator }
          : null,
      };
    },
  };
}

module.exports = { createPredictiveRecommender };
