const {
  normalizePreferredBrands,
  normalizeStationBrand,
  stationBrandNames,
} = require('../stationPreferences.js');
const {
  computeHistoryScore,
  computeContextualHistoryScore,
  computeHistoryContextMatch,
  computeVisitShare,
  computeProfileHistoryConcentration,
  computeObservedConversionRate,
  computeContextualObservedConversionRate,
  computeExposureContextMatch,
  computeObservedSkipScore,
  computeTimePatternScore,
} = require('../userFuelingProfile.js');
const { estimateFuelState } = require('../rangeEstimator.js');
const { scoreStation } = require('../predictiveFuelingEngine.js');
const { DEFAULT_OPTIONS } = require('./options.js');
const { smoothstep, clamp } = require('./math.js');
const {
  computeMeanSpeed,
  computeRoadComplexity,
  inferTrafficPause,
  buildPresentationPlan,
  detectHighwayCruise,
  computeProjectionDistance,
  findCorridorCandidates,
} = require('./tripContext.js');
const {
  computeAccessPenaltyPrice,
  computeNetStationCost,
  computeBrandAffinity,
  computeProfileValueSeekingScore,
  computeOpportunisticFillScore,
  computeColdStartScore,
  computeIntentEvidence,
  computeObservedBehaviorStrength,
  computeHistoryReliability,
  computeTripFuelIntentScore,
  computeTripFuelIntentThreshold,
  computeTurnInCommitmentScore,
  computeRouteStationHabitShare,
  computeRouteStationObservedMetrics,
  computeRouteObservedSupport,
  getCandidateDisplayedPrice,
  scoreDestinationLikelihood,
} = require('./stationScoring.js');

/**
 * Main entry point: given current window + profile + stations, decide whether
 * to recommend a station, and if so which one.
 *
 * Returns: null (no recommendation) or
 *   {
 *     stationId,            // the recommended station
 *     type,                 // 'cheaper_alternative' | 'predicted_stop' | 'urgent_any'
 *     confidence,           // 0-1
 *     reason,               // short description
 *     forwardDistance,      // how far ahead the station is (meters)
 *     predictedDefault,     // the user's would-have-been default, if applicable
 *     savings,              // price savings per gal vs predictedDefault, if applicable
 *     detourExtraMeters,    // detour cost vs predictedDefault path
 *   }
 */
function recommend(window, profile, stations, options = {}) {
  const opts = { ...DEFAULT_OPTIONS, ...options };
  const preferredBrands = new Set(normalizePreferredBrands(opts.explicitPreferredBrands));
  if (preferredBrands.size && !opts.evaluatingPreferredBrands) {
    const preferredStations = (stations || []).filter(station =>
      stationBrandNames(station).some(name => preferredBrands.has(normalizeStationBrand(name))));
    if (preferredStations.length && preferredStations.length < (stations || []).length) {
      // Explicit choices take precedence only when the normal recommendation
      // gates accept a preferred station. Preserve actual prices and fall back
      // to all stations if preferred brands are off-route or otherwise unsafe.
      const preferredRecommendation = recommend(window, profile, preferredStations, {
        ...opts, evaluatingPreferredBrands: true, onRecommendationSkipped: undefined,
      });
      if (preferredRecommendation) return preferredRecommendation;
    }
  }
  const emitSkip = (reason, extra = {}) => {
    if (typeof opts.onRecommendationSkipped === 'function') {
      opts.onRecommendationSkipped({
        reason,
        routeId: opts.routeId || null,
        routeSampleIndex: Number.isInteger(opts.routeSampleIndex) ? opts.routeSampleIndex : null,
        routeSampleCount: Number.isInteger(opts.routeSampleCount) ? opts.routeSampleCount : null,
        routeProgress: Number.isFinite(Number(opts.routeProgress)) ? Number(opts.routeProgress) : null,
        ...extra,
      });
    }
    return null;
  };
  if (!window || window.length < opts.minWindowSize) return emitSkip('window_too_small');
  if (!stations || stations.length === 0) return emitSkip('no_stations');

  // Require the vehicle to be actively driving. Multiple sub-1mps samples in
  // a row mean "parked", not "at a stop light".
  const recent = window.slice(-Math.max(6, opts.minWindowSize + 1));
  const activeRecent = recent.filter(s => (s.speed || 0) >= opts.stoppedSpeedMps);
  const trafficPause = inferTrafficPause(recent, opts);
  const allowsTrafficPauseEvaluation = trafficPause.likelyTrafficPause || trafficPause.stopLightLike || trafficPause.stopSignLike;
  if (activeRecent.length < 3 && !allowsTrafficPauseEvaluation) {
    return emitSkip('not_actively_driving', {
      activeRecentCount: activeRecent.length,
      trafficPauseLike: allowsTrafficPauseEvaluation,
    });
  }
  // Reject unreasonable speeds (driving modes only).
  const maxSpeedInWindow = Math.max(...window.map(s => s.speed || 0));
  if (maxSpeedInWindow > opts.maxDrivingSpeedMps) {
    return emitSkip('unreasonable_speed', {
      maxSpeedInWindow,
    });
  }

  const nowMs = window[window.length - 1].timestamp || Date.now();

  // Corridor lookup.
  const trackedMilesSinceLastFill = Number.isFinite(Number(options.milesSinceLastFill))
    ? Number(options.milesSinceLastFill)
    : (Number.isFinite(Number(profile?.estimatedMilesSinceLastFill))
      ? Number(profile.estimatedMilesSinceLastFill)
      : null);
  const fuelState = profile && profile.fillUpHistory
    ? estimateFuelState(profile.fillUpHistory, {
      milesSinceLastFill: trackedMilesSinceLastFill,
      typicalIntervalMiles: profile.typicalFillUpIntervalMiles,
    })
    : null;
  const urgency = typeof options.urgency === 'number'
    ? options.urgency
    : (fuelState ? fuelState.urgency : 0);
  const fuelNeedScore = clamp(Math.max(
    fuelState?.fuelNeedScore || 0,
    urgency,
  ), 0, 1);
  const effectiveCorridorHalfWidthMeters = clamp(
    opts.corridorHalfWidthMeters + (fuelNeedScore * 140) + (computeMeanSpeed(window) <= 5 ? 60 : 0),
    opts.corridorHalfWidthMeters,
    opts.corridorHalfWidthMeters + 220
  );
  const effectiveMinTriggerDistanceMeters = fuelNeedScore >= opts.fuelNeedMediumThreshold
    ? Math.max(1000, opts.minTriggerDistanceMeters - 500)
    : opts.minTriggerDistanceMeters;
  const effectiveProjectionDistance = computeProjectionDistance(window, opts, urgency);
  const isHighwayCruise = detectHighwayCruise(window, opts);
  const meanSpeedMps = computeMeanSpeed(window);
  const tripDistanceMeters = Math.max(0, Number(options.tripDistanceMeters) || 0);
  const estimatedRemainingMiles = Number(fuelState?.estimatedRemainingMiles) || 0;
  const tripDemandPressure = estimatedRemainingMiles > 0
    ? clamp(
      ((tripDistanceMeters / 1609.344) + (effectiveProjectionDistance / 1609.344)) /
      Math.max(30, estimatedRemainingMiles),
      0,
      2
    )
    : 0;
  const roadComplexity = computeRoadComplexity(window, opts);
  const liveHistoryContext = {
    isHighwayCruise,
    isCityGridLike: roadComplexity.gridlock || (!isHighwayCruise && roadComplexity.meanHeadingDelta >= opts.complexHeadingDeltaDegrees && meanSpeedMps <= 8),
    meanSpeedMps,
  };

  // Each location update needs only these three limits for the corridor lookup.
  const candidates = findCorridorCandidates(window, stations, {
    minAheadDistanceMeters: opts.minAheadDistanceMeters,
    projectionDistanceMeters: effectiveProjectionDistance,
    corridorHalfWidthMeters: effectiveCorridorHalfWidthMeters,
  });
  if (candidates.length === 0) {
    return emitSkip('no_corridor_candidates', {
      effectiveProjectionDistance,
      effectiveCorridorHalfWidthMeters,
      effectiveMinTriggerDistanceMeters,
    });
  }

  // Score each candidate's destinationProbability.
  const corridorStations = candidates.map(candidate => candidate.station);
  const initiallyScored = candidates.map(candidate => {
    const accessPenaltyPrice = computeAccessPenaltyPrice(candidate, opts, nowMs, isHighwayCruise);
    const physicalFeatures = scoreStation(window, candidate.station, {
      triggerThreshold: 0.72,
      userProfile: null,
      urgency: 0,
      isRoadTripHint: false,
    }, corridorStations);
    const physicalIntentScore = clamp(Number(physicalFeatures?.confidence) || 0, 0, 1);
    const rawGenericHistoryScore = computeHistoryScore(candidate.station, profile, nowMs);
    const rawContextualHistoryScore = computeContextualHistoryScore(candidate.station, profile, nowMs, liveHistoryContext);
    const rawHistoryContextMatch = computeHistoryContextMatch(candidate.station, profile, nowMs, liveHistoryContext);
    const observedConversionRate = computeObservedConversionRate(candidate.station, profile);
    const contextualObservedConversionRate = computeContextualObservedConversionRate(candidate.station, profile, nowMs, liveHistoryContext);
    const exposureContextMatch = computeExposureContextMatch(candidate.station, profile, nowMs, liveHistoryContext);
    const observedSkipScore = computeObservedSkipScore(candidate.station, profile, nowMs, liveHistoryContext);
    const historyReliability = computeHistoryReliability({
      observedConversionRate,
      contextualObservedConversionRate,
      exposureContextMatch,
      observedSkipScore,
    });
    const genericHistoryScore = rawGenericHistoryScore * historyReliability;
    const contextualHistoryScore = rawContextualHistoryScore * historyReliability;
    const historyContextMatch = rawHistoryContextMatch * historyReliability;
    const timePatternScore = computeTimePatternScore(candidate.station, profile, nowMs) * historyReliability;
    const coldStartScore = computeColdStartScore({
      ...candidate,
      accessPenaltyPrice,
      physicalIntentScore,
      physicalFeatures,
    }, candidates, profile, stations, urgency, effectiveProjectionDistance, opts);
    const destinationProbability = scoreDestinationLikelihood(candidate.station, profile, nowMs, {
      candidate: {
        ...candidate,
        accessPenaltyPrice,
        coldStartScore,
        physicalIntentScore,
        physicalFeatures,
        genericHistoryScore,
        contextualHistoryScore,
        historyContextMatch,
        timePatternScore,
        observedConversionRate,
        contextualObservedConversionRate,
        exposureContextMatch,
        observedSkipScore,
      },
      corridorCandidates: candidates,
      allStations: stations,
      urgency,
      projectionDistanceMeters: effectiveProjectionDistance,
      options: opts,
      historyContext: liveHistoryContext,
    });

    return {
      ...candidate,
      accessPenaltyPrice,
      brandAffinity: computeBrandAffinity(candidate.station, profile),
      coldStartScore,
      destinationProbability,
      genericHistoryScore,
      contextualHistoryScore,
      historyContextMatch,
      timePatternScore,
      historyReliability,
      observedConversionRate,
      contextualObservedConversionRate,
      exposureContextMatch,
      observedSkipScore,
      physicalIntentScore,
      physicalFeatures,
    };
  }).map(candidate => {
    const observedBehaviorStrength = computeObservedBehaviorStrength(candidate);
    const routeHabitShare = computeRouteStationHabitShare(profile, candidate.station, nowMs);
    const routeObservedMetrics = computeRouteStationObservedMetrics(profile, candidate.station, nowMs);
    const routeObservedSupport = computeRouteObservedSupport({
      routeObservedConversionRate: routeObservedMetrics.conversionRate,
      routeObservedSkipScore: routeObservedMetrics.skipScore,
      routeObservedReliability: routeObservedMetrics.reliability,
    });
    const historyStrengthCandidate = Math.max(
      candidate.contextualHistoryScore || 0,
      candidate.timePatternScore || 0,
      (candidate.genericHistoryScore || 0) * (0.22 + ((candidate.historyContextMatch || 0) * 0.78)),
      routeHabitShare * (0.34 + ((candidate.historyContextMatch || 0) * 0.40)),
      (routeObservedMetrics.conversionRate || 0) * (0.22 + ((routeObservedMetrics.reliability || 0) * 0.26)),
      observedBehaviorStrength * 0.95
    );
    return {
      ...candidate,
      visitShare: computeVisitShare(candidate.station, profile),
      routeHabitShare,
      routeObservedConversionRate: routeObservedMetrics.conversionRate || 0,
      routeObservedExposureShare: routeObservedMetrics.exposureShare || 0,
      routeObservedSkipScore: routeObservedMetrics.skipScore || 0,
      routeObservedReliability: routeObservedMetrics.reliability || 0,
      routeObservedExposureCount: routeObservedMetrics.exposureCount || 0,
      routeObservedSupport,
      observedBehaviorStrength,
      historyStrength: historyStrengthCandidate,
      intentEvidence: computeIntentEvidence(candidate, opts, urgency, historyStrengthCandidate, isHighwayCruise),
      netStationCost: computeNetStationCost(candidate, opts, isHighwayCruise),
    };
  });
  const finiteNetCosts = initiallyScored
    .map(candidate => Number(candidate.netStationCost))
    .filter(cost => Number.isFinite(cost));
  const cheapestNetCost = finiteNetCosts.length ? Math.min(...finiteNetCosts) : 0;
  const mostExpensiveNetCost = finiteNetCosts.length ? Math.max(...finiteNetCosts) : cheapestNetCost;
  const netCostSpread = Math.max(0.01, mostExpensiveNetCost - cheapestNetCost);
  let scored = initiallyScored.map(candidate => ({
    ...candidate,
    valueScore: clamp(
      1 - ((candidate.netStationCost - cheapestNetCost) / netCostSpread),
      0,
      1
    ),
    historyLift: smoothstep(0.28, 0.70, candidate.intentEvidence || 0),
    effectiveDestinationProbability: clamp(
      candidate.destinationProbability * (0.30 + (candidate.intentEvidence * 0.70)),
      0,
      1
    ),
  }));
  const visibleDisplayedPrices = scored
    .map(candidate => getCandidateDisplayedPrice(candidate))
    .filter(price => Number.isFinite(price))
    .sort((left, right) => left - right);
  const cheapestVisibleDisplayedPrice = visibleDisplayedPrices[0] ?? null;
  const secondCheapestVisibleDisplayedPrice = visibleDisplayedPrices.length > 1
    ? visibleDisplayedPrices[1]
    : cheapestVisibleDisplayedPrice;
  const mostExpensiveVisibleDisplayedPrice = visibleDisplayedPrices.length
    ? visibleDisplayedPrices[visibleDisplayedPrices.length - 1]
    : cheapestVisibleDisplayedPrice;
  const visibleMarketPriceSpread = (
    Number.isFinite(cheapestVisibleDisplayedPrice) &&
    Number.isFinite(mostExpensiveVisibleDisplayedPrice)
  )
    ? Math.max(0, mostExpensiveVisibleDisplayedPrice - cheapestVisibleDisplayedPrice)
    : 0;
  scored = scored.map(candidate => {
    const displayedPrice = getCandidateDisplayedPrice(candidate);
    const priceLeader = Boolean(
      Number.isFinite(displayedPrice) &&
      Number.isFinite(cheapestVisibleDisplayedPrice) &&
      displayedPrice <= (cheapestVisibleDisplayedPrice + opts.visiblePriceLeaderTolerancePerGal)
    );
    const visiblePriceGapToCheapest = (
      Number.isFinite(displayedPrice) &&
      Number.isFinite(cheapestVisibleDisplayedPrice)
    )
      ? Math.max(0, displayedPrice - cheapestVisibleDisplayedPrice)
      : 0;
    const visiblePriceGapToSecondCheapest = (
      priceLeader &&
      Number.isFinite(displayedPrice) &&
      Number.isFinite(secondCheapestVisibleDisplayedPrice)
    )
      ? Math.max(0, secondCheapestVisibleDisplayedPrice - displayedPrice)
      : 0;
    const visiblePriceOpportunity = (
      priceLeader &&
      Number.isFinite(displayedPrice) &&
      Number.isFinite(mostExpensiveVisibleDisplayedPrice)
    )
      ? Math.max(0, mostExpensiveVisibleDisplayedPrice - displayedPrice)
      : 0;
    return {
      ...candidate,
      effectiveStationPrice: displayedPrice,
      priceLeader,
      visiblePriceGapToCheapest,
      visiblePriceGapToSecondCheapest,
      visiblePriceOpportunity,
      visibleMarketPriceSpread,
    };
  });
  const computeCandidateVisibleSavings = candidate => {
    if (!candidate) return 0;
    const nextBestVisible = [...scored]
      .filter(entry => entry?.station?.stationId !== candidate?.station?.stationId)
      .sort((left, right) =>
        (Number(left?.netStationCost) || Number.POSITIVE_INFINITY) - (Number(right?.netStationCost) || Number.POSITIVE_INFINITY)
      )[0] || null;
    if (!nextBestVisible) {
      return 0;
    }
    return Math.max(
      0,
      (Number(nextBestVisible.netStationCost) || Number.POSITIVE_INFINITY) -
      (Number(candidate.netStationCost) || Number.POSITIVE_INFINITY)
    );
  };
  const recentFillPrices = (Array.isArray(profile?.fillUpHistory) ? profile.fillUpHistory : [])
    .slice(-opts.estimatedSavingsRecentFillWindow)
    .map(entry => Number(entry?.pricePerGallon))
    .filter(value => Number.isFinite(value) && value > 0);
  const recentFillPriceBaseline = recentFillPrices.length >= opts.estimatedSavingsMinRecentFills
    ? [...recentFillPrices].sort((left, right) => left - right)[Math.floor(recentFillPrices.length / 2)]
    : null;
  const computeCandidateEstimatedSavings = candidate => {
    if (!candidate) return 0;
    const visibleSavings = computeCandidateVisibleSavings(candidate);
    const candidatePrice = Number(candidate?.effectiveStationPrice) ||
      Number(candidate?.station?.price) ||
      Number(candidate?.station?.observedPrice) ||
      0;
    const historyBaselineOpportunity = (
      Number.isFinite(recentFillPriceBaseline) &&
      candidatePrice > 0
    )
      ? clamp(recentFillPriceBaseline - candidatePrice, 0, opts.estimatedSavingsMaxHistoryDelta)
      : 0;
    const visiblePriceOpportunity = clamp(
      Number(candidate?.visiblePriceOpportunity) || 0,
      0,
      opts.estimatedSavingsMaxHistoryDelta
    );
    return Math.max(visibleSavings, visiblePriceOpportunity, historyBaselineOpportunity);
  };
  const rankedByDestination = [...scored].sort((a, b) =>
    b.effectiveDestinationProbability - a.effectiveDestinationProbability ||
    b.destinationProbability - a.destinationProbability
  );
  const rankedByObservedBehavior = [...scored].sort((a, b) =>
    (b.observedBehaviorStrength || 0) - (a.observedBehaviorStrength || 0) ||
    (b.effectiveDestinationProbability || 0) - (a.effectiveDestinationProbability || 0)
  );

  // Find the user's "predicted default" — the candidate with highest
  // destinationProbability. This is where they'd stop if the app didn't say
  // anything.
  const coldStartPredictedDefault = [...scored].sort((a, b) =>
    (a.netStationCost - (a.intentEvidence * 0.22) - (a.coldStartScore * 0.12)) -
    (b.netStationCost - (b.intentEvidence * 0.22) - (b.coldStartScore * 0.12)) ||
    b.intentEvidence - a.intentEvidence
  )[0] || null;
  const intentLeader = [...scored].sort((a, b) =>
    (b.intentEvidence || 0) - (a.intentEvidence || 0)
  )[0] || null;
  const valueLeader = [...scored].sort((a, b) =>
    (b.valueScore || 0) - (a.valueScore || 0)
  )[0] || null;
  const learnedPredictedDefault = rankedByDestination[0] || null;
  const learnedHistoryStrength = learnedPredictedDefault
    ? Math.max(learnedPredictedDefault.historyStrength || 0, learnedPredictedDefault.observedBehaviorStrength || 0)
    : 0;
  const totalHistoryVisits = Array.isArray(profile?.visitHistory)
    ? profile.visitHistory.reduce((sum, entry) => sum + (Number(entry?.visitCount) || 0), 0)
    : 0;
  const tripFuelIntentScore = computeTripFuelIntentScore(scored, opts, urgency, isHighwayCruise);
  const highFuelObservedDefaultOverride = Boolean(
    learnedPredictedDefault &&
    coldStartPredictedDefault &&
    learnedPredictedDefault.station?.stationId !== coldStartPredictedDefault.station?.stationId &&
    scored.length > 1 &&
    scored.length <= opts.highFuelObservedDefaultOverrideMaxCandidateCount &&
    totalHistoryVisits >= opts.highFuelObservedLowSpecificityMinHistoryVisits &&
    fuelNeedScore >= opts.highFuelObservedLowSpecificityMinFuelNeed &&
    tripFuelIntentScore >= opts.highFuelObservedLowSpecificityMinTripFuelIntentScore &&
    learnedPredictedDefault.alongTrack <= opts.highFuelObservedDefaultOverrideMaxDistanceMeters &&
    (learnedPredictedDefault.visitShare || 0) >= opts.highFuelObservedLowSpecificityMinVisitShare &&
    (
      (learnedPredictedDefault.contextualObservedConversionRate || 0) >= opts.highFuelObservedLowSpecificityMinContextualObservedConversionRate ||
      (learnedPredictedDefault.observedConversionRate || 0) >= opts.highFuelObservedLowSpecificityMinObservedConversionRate
    ) &&
    (learnedPredictedDefault.observedSkipScore || 0) <= opts.highFuelObservedLowSpecificityMaxObservedSkip &&
    (learnedPredictedDefault.intentEvidence || 0) >= opts.highFuelObservedLowSpecificityMinIntentEvidence &&
      (learnedPredictedDefault.effectiveDestinationProbability || 0) >= opts.highFuelObservedLowSpecificityMinEffectiveProbability
  );
  const observedBehaviorLeader = rankedByObservedBehavior[0] || null;
  const routeObservedLeader = [...scored].sort((a, b) =>
    (b.routeObservedSupport || 0) - (a.routeObservedSupport || 0) ||
    (b.routeHabitShare || 0) - (a.routeHabitShare || 0) ||
    (b.contextualObservedConversionRate || 0) - (a.contextualObservedConversionRate || 0) ||
    (b.effectiveDestinationProbability || 0) - (a.effectiveDestinationProbability || 0)
  )[0] || null;
  const routeSupportedColdStartDefaultOverride = Boolean(
    routeObservedLeader &&
    coldStartPredictedDefault &&
    routeObservedLeader.station?.stationId !== coldStartPredictedDefault.station?.stationId &&
    scored.length > 1 &&
    scored.length <= opts.routeSupportedColdStartOverrideMaxCandidateCount &&
    fuelNeedScore >= opts.routeSupportedColdStartOverrideMinFuelNeed &&
    tripFuelIntentScore >= opts.routeSupportedColdStartOverrideMinTripFuelIntentScore &&
    routeObservedLeader.alongTrack <= opts.routeSupportedColdStartOverrideMaxDistanceMeters &&
    (routeObservedLeader.routeHabitShare || 0) >= opts.routeSupportedColdStartOverrideMinRouteHabitShare &&
    (routeObservedLeader.routeObservedSupport || 0) >= opts.routeSupportedColdStartOverrideMinRouteObservedSupport &&
    (routeObservedLeader.contextualObservedConversionRate || 0) >= opts.routeSupportedColdStartOverrideMinContextualObservedConversionRate &&
    (routeObservedLeader.routeObservedSkipScore || 0) <= opts.routeSupportedColdStartOverrideMaxRouteObservedSkip &&
    (routeObservedLeader.intentEvidence || 0) >= opts.routeSupportedColdStartOverrideMinIntentEvidence &&
    (routeObservedLeader.effectiveDestinationProbability || 0) >= opts.routeSupportedColdStartOverrideMinEffectiveProbability &&
    Math.abs(
      (coldStartPredictedDefault.effectiveDestinationProbability || 0) -
      (routeObservedLeader.effectiveDestinationProbability || 0)
    ) <= opts.routeSupportedColdStartOverrideMaxLeadGap &&
    (coldStartPredictedDefault.routeHabitShare || 0) <= opts.routeSupportedColdStartDefaultMaxRouteHabitShare &&
    (coldStartPredictedDefault.routeObservedSupport || 0) <= opts.routeSupportedColdStartDefaultMaxRouteObservedSupport &&
    (coldStartPredictedDefault.observedBehaviorStrength || 0) <= opts.routeSupportedColdStartDefaultMaxObservedBehaviorStrength
  );
  const nearTieObservedDefaultOverride = Boolean(
    opts.enableNearTieObservedDefaultOverride &&
    observedBehaviorLeader &&
    coldStartPredictedDefault &&
    observedBehaviorLeader.station?.stationId !== coldStartPredictedDefault.station?.stationId &&
    scored.length > 1 &&
    scored.length <= opts.nearTieObservedDefaultOverrideMaxCandidateCount &&
    totalHistoryVisits >= opts.nearTieObservedDefaultOverrideMinHistoryVisits &&
    tripFuelIntentScore >= opts.nearTieObservedDefaultOverrideMinTripFuelIntentScore &&
    observedBehaviorLeader.alongTrack <= opts.nearTieObservedDefaultOverrideMaxDistanceMeters &&
    (observedBehaviorLeader.visitShare || 0) >= opts.nearTieObservedDefaultOverrideMinVisitShare &&
    (
      (observedBehaviorLeader.contextualObservedConversionRate || 0) >= opts.nearTieObservedDefaultOverrideMinContextualObservedConversionRate ||
      (observedBehaviorLeader.observedConversionRate || 0) >= opts.nearTieObservedDefaultOverrideMinObservedConversionRate
    ) &&
    (observedBehaviorLeader.observedSkipScore || 0) <= opts.nearTieObservedDefaultOverrideMaxObservedSkip &&
    (observedBehaviorLeader.intentEvidence || 0) >= opts.nearTieObservedDefaultOverrideMinIntentEvidence &&
    Math.abs(
      (coldStartPredictedDefault.effectiveDestinationProbability || 0) -
      (observedBehaviorLeader.effectiveDestinationProbability || 0)
    ) <= opts.nearTieObservedDefaultOverrideMaxLeadGap &&
    Math.max(
      coldStartPredictedDefault.visitShare || 0,
      coldStartPredictedDefault.routeHabitShare || 0,
      coldStartPredictedDefault.routeObservedSupport || 0,
      coldStartPredictedDefault.observedBehaviorStrength || 0,
      coldStartPredictedDefault.contextualObservedConversionRate || 0,
      coldStartPredictedDefault.observedConversionRate || 0
    ) <= opts.nearTieObservedDefaultOverrideColdStartDefaultMaxObservedSupport &&
    (coldStartPredictedDefault.observedSkipScore || 0) >= opts.nearTieObservedDefaultOverrideColdStartDefaultMinObservedSkip
  );
  const skipDominatedColdStartDefaultOverride = Boolean(
    observedBehaviorLeader &&
    coldStartPredictedDefault &&
    intentLeader &&
    observedBehaviorLeader.station?.stationId !== coldStartPredictedDefault.station?.stationId &&
    observedBehaviorLeader.station?.stationId === intentLeader.station?.stationId &&
    scored.length > 1 &&
    scored.length <= opts.skipDominatedColdStartOverrideMaxCandidateCount &&
    totalHistoryVisits >= opts.highFuelObservedLowSpecificityMinHistoryVisits &&
    fuelNeedScore >= opts.skipDominatedColdStartOverrideMinFuelNeed &&
    tripFuelIntentScore >= opts.skipDominatedColdStartOverrideMinTripFuelIntentScore &&
    observedBehaviorLeader.alongTrack <= opts.skipDominatedColdStartOverrideMaxDistanceMeters &&
    (observedBehaviorLeader.visitShare || 0) >= opts.skipDominatedColdStartOverrideMinVisitShare &&
    (observedBehaviorLeader.routeHabitShare || 0) >= opts.skipDominatedColdStartOverrideMinRouteHabitShare &&
    (
      (observedBehaviorLeader.contextualObservedConversionRate || 0) >= opts.skipDominatedColdStartOverrideMinContextualObservedConversionRate ||
      (observedBehaviorLeader.observedConversionRate || 0) >= opts.skipDominatedColdStartOverrideMinObservedConversionRate
    ) &&
    (observedBehaviorLeader.observedSkipScore || 0) <= opts.skipDominatedColdStartOverrideMaxObservedSkip &&
    (observedBehaviorLeader.intentEvidence || 0) >= opts.skipDominatedColdStartOverrideMinIntentEvidence &&
    (observedBehaviorLeader.effectiveDestinationProbability || 0) >= opts.skipDominatedColdStartOverrideMinEffectiveProbability &&
    Math.abs(
      (coldStartPredictedDefault.effectiveDestinationProbability || 0) -
      (observedBehaviorLeader.effectiveDestinationProbability || 0)
    ) <= opts.skipDominatedColdStartOverrideMaxLeadGap &&
    (coldStartPredictedDefault.observedBehaviorStrength || 0) <= opts.skipDominatedColdStartDefaultMaxObservedBehaviorStrength &&
    (coldStartPredictedDefault.observedSkipScore || 0) >= opts.skipDominatedColdStartDefaultMinObservedSkip
  );
  const predictedDefault = highFuelObservedDefaultOverride
    ? learnedPredictedDefault
    : routeSupportedColdStartDefaultOverride
    ? routeObservedLeader
    : nearTieObservedDefaultOverride
    ? observedBehaviorLeader
    : skipDominatedColdStartDefaultOverride
    ? observedBehaviorLeader
    : (learnedHistoryStrength < 0.20)
    ? coldStartPredictedDefault
    : learnedPredictedDefault;
  const runnerUp = rankedByDestination[1] || null;
  const leadMargin = predictedDefault && runnerUp
    ? predictedDefault.effectiveDestinationProbability - runnerUp.effectiveDestinationProbability
    : (predictedDefault ? predictedDefault.effectiveDestinationProbability : 0);
  const predictedDefaultNetCostAdvantage = predictedDefault && runnerUp
    ? Math.max(0, (Number(runnerUp.netStationCost) || Number.POSITIVE_INFINITY) - (Number(predictedDefault.netStationCost) || Number.POSITIVE_INFINITY))
    : 0;
  const predictedDefaultVisibleSavings = predictedDefault
    ? computeCandidateVisibleSavings(predictedDefault)
    : 0;
  const predictedDefaultEstimatedSavings = predictedDefault
    ? computeCandidateEstimatedSavings(predictedDefault)
    : 0;
  const historyStrength = predictedDefault
    ? Math.max(
      predictedDefault.contextualHistoryScore || 0,
      predictedDefault.timePatternScore || 0,
      (predictedDefault.genericHistoryScore || 0) * (0.22 + ((predictedDefault.historyContextMatch || 0) * 0.78))
    )
    : 0;
  const timePatternStrength = predictedDefault
    ? (predictedDefault.timePatternScore || 0)
    : 0;
  const tripFuelIntentThreshold = computeTripFuelIntentThreshold(opts, urgency, historyStrength, isHighwayCruise);
  const predictedBrandAffinity = clamp(predictedDefault?.brandAffinity || 0, 0, 1);
  const profileValueSeekingScore = computeProfileValueSeekingScore(profile, stations);
  const opportunisticFillScore = computeOpportunisticFillScore(profile, fuelState);
  const singleRoutineCandidate = scored.length === 1 ? scored[0] : null;
  const singleCandidateRoutineFallbackAllowed = Boolean(
    singleRoutineCandidate &&
    totalHistoryVisits >= opts.singleCandidateRoutineMinHistoryVisits &&
    predictedDefault?.station?.stationId === singleRoutineCandidate.station?.stationId &&
    (
      (singleRoutineCandidate.contextualObservedConversionRate || 0) >= opts.singleCandidateRoutineMinContextualObservedConversionRate ||
      (singleRoutineCandidate.observedConversionRate || 0) >= opts.singleCandidateRoutineMinObservedConversionRate
    ) &&
    (singleRoutineCandidate.visitShare || 0) >= opts.singleCandidateRoutineMinVisitShare &&
    (singleRoutineCandidate.observedSkipScore || 0) <= opts.singleCandidateRoutineMaxObservedSkip
  );
  const lowSpecificityColdStart = Boolean(
    predictedDefault &&
    historyStrength < 0.20 &&
    timePatternStrength < 0.20 &&
    fuelNeedScore < 0.88 &&
    !isHighwayCruise
  );
  const speculativeUrbanHistoryMode = Boolean(
    predictedDefault &&
    !isHighwayCruise &&
    historyStrength >= 0.45 &&
    timePatternStrength < 0.20 &&
    predictedDefault.alongTrack > opts.maxSpeculativeDistanceMeters &&
    fuelNeedScore < 0.55
  );
  const predictedDefaultPathScore = clamp(Number(predictedDefault?.physicalFeatures?.pathScore) || 0, 0, 1);
  const predictedDefaultCaptureScore = clamp(Number(predictedDefault?.physicalFeatures?.captureScore) || 0, 0, 1);
  const predictedDefaultTurnInCommitmentScore = predictedDefault
    ? computeTurnInCommitmentScore(predictedDefault)
    : 0;
  const historyRecoveryMinFuelNeed = isHighwayCruise
    ? opts.historyRecoveryMinHighwayFuelNeed
    : opts.historyRecoveryMinFuelNeed;
  const historyRecoveryTripIntentFloor = Math.max(
    0.18,
    tripFuelIntentThreshold - (isHighwayCruise ? opts.historyRecoveryTripIntentBuffer : (opts.historyRecoveryTripIntentBuffer * 0.5))
  );
  const historyRecoveryMaxDistanceMeters = isHighwayCruise
    ? opts.historyRecoveryHighwayMaxDistanceMeters
    : opts.historyRecoveryCityMaxDistanceMeters;
  const historyRecoveryConfidence = predictedDefault
    ? clamp(
      (predictedDefault.effectiveDestinationProbability * 0.20) +
      ((predictedDefault.intentEvidence || 0) * 0.24) +
      (historyStrength * 0.22) +
      ((predictedDefault.valueScore || 0) * 0.12) +
      (fuelNeedScore * 0.10) +
      (predictedDefaultPathScore * 0.05) +
      (predictedDefaultCaptureScore * 0.03) +
      (predictedDefaultTurnInCommitmentScore * 0.02) +
      ((intentLeader?.station?.stationId === predictedDefault.station?.stationId) ? 0.04 : 0) +
      ((valueLeader?.station?.stationId === predictedDefault.station?.stationId) ? 0.02 : 0),
      0,
      1
    )
    : 0;
  const historyRecoveryEligible = Boolean(
    opts.enableHistoryRecoveryProposals &&
    predictedDefault &&
    !speculativeUrbanHistoryMode &&
    historyStrength >= opts.historyRecoveryMinHistoryStrength &&
    totalHistoryVisits >= opts.historyRecoveryMinTotalVisits &&
    (predictedDefault.visitShare || 0) >= opts.historyRecoveryMinVisitShare &&
    (predictedDefault.observedSkipScore || 0) <= opts.historyRecoveryMaxObservedSkip &&
    predictedDefault.alongTrack >= effectiveMinTriggerDistanceMeters &&
    predictedDefault.alongTrack <= historyRecoveryMaxDistanceMeters &&
    predictedDefault.effectiveDestinationProbability >= opts.historyRecoveryMinProbability &&
    (predictedDefault.intentEvidence || 0) >= opts.historyRecoveryMinIntentEvidence &&
    (predictedDefault.valueScore || 0) >= opts.historyRecoveryMinValueScore &&
    predictedDefaultPathScore >= opts.historyRecoveryMinPathScore &&
    fuelNeedScore >= historyRecoveryMinFuelNeed &&
    tripFuelIntentScore >= historyRecoveryTripIntentFloor
  );
  const predictedDefaultObservedBehaviorEdge = predictedDefault
    ? Math.max(
      0,
      (predictedDefault.observedBehaviorStrength || 0) - (
        rankedByObservedBehavior.find(candidate =>
          candidate.station?.stationId !== predictedDefault.station?.stationId
        )?.observedBehaviorStrength || 0
      )
    )
    : 0;

  function rankCandidate(candidates, candidate, key) {
    if (!candidate || !Array.isArray(candidates) || candidates.length === 0) return null;
    const sorted = [...candidates].sort((left, right) => {
      const leftValue = Number(left?.[key]) || 0;
      const rightValue = Number(right?.[key]) || 0;
      return rightValue - leftValue;
    });
    const index = sorted.findIndex(entry => entry.station?.stationId === candidate.station?.stationId);
    return index >= 0 ? index + 1 : null;
  }

  function computeLeaderMargin(sortedCandidates, candidate, key) {
    if (!candidate || !Array.isArray(sortedCandidates) || sortedCandidates.length === 0) return 0;
    const leaderValue = Number(sortedCandidates[0]?.[key]) || 0;
    const candidateValue = Number(candidate?.[key]) || 0;
    return leaderValue - candidateValue;
  }

  function buildDecisionSnapshot(selectedCandidate = null, recommendation = null) {
    const rankedByIntentScore = [...scored].sort((left, right) =>
      (right.intentEvidence || 0) - (left.intentEvidence || 0) ||
      (right.valueScore || 0) - (left.valueScore || 0)
    );
    const rankedByValueScore = [...scored].sort((left, right) =>
      (right.valueScore || 0) - (left.valueScore || 0) ||
      (right.intentEvidence || 0) - (left.intentEvidence || 0)
    );
    const routeSampleIndex = Number.isInteger(opts.routeSampleIndex)
      ? opts.routeSampleIndex
      : null;
    const routeSampleCount = Number.isInteger(opts.routeSampleCount)
      ? opts.routeSampleCount
      : null;
    const routeProgress = Number.isFinite(Number(opts.routeProgress))
      ? Number(opts.routeProgress)
      : (
        routeSampleIndex != null &&
        routeSampleCount != null &&
        routeSampleCount > 1
          ? routeSampleIndex / (routeSampleCount - 1)
          : null
      );

    return {
      routeId: opts.routeId || null,
      routeSampleIndex,
      routeSampleCount,
      routeProgress,
      timestampMs: nowMs,
      historyVisitCount: Array.isArray(profile?.visitHistory)
        ? profile.visitHistory.reduce((sum, entry) => sum + (Number(entry?.visitCount) || 0), 0)
        : 0,
      predictedDefaultStationId: predictedDefault?.station?.stationId || null,
      intentLeaderStationId: intentLeader?.station?.stationId || null,
      valueLeaderStationId: valueLeader?.station?.stationId || null,
      candidateCount: scored.length,
      tripFuelIntentScore,
      tripFuelIntentThreshold,
      tripFuelIntentSurplus: tripFuelIntentScore - tripFuelIntentThreshold,
      historyStrength,
      timePatternStrength,
      leadMargin,
      urgency,
      fuelNeedScore,
      tripDistanceMeters,
      tripDemandPressure,
      isHighwayCruise,
      lowSpecificityColdStart,
      speculativeUrbanHistoryMode,
      historyRecoveryEligible,
      historyRecoveryConfidence,
      estimatedRemainingMiles: fuelState?.estimatedRemainingMiles ?? null,
      avgIntervalMiles: fuelState?.avgIntervalMiles ?? null,
      profileHistoryConcentration: computeProfileHistoryConcentration(profile),
      recommendation: recommendation
        ? {
          stationId: recommendation.stationId,
          type: recommendation.type,
          confidence: recommendation.confidence,
          forwardDistance: recommendation.forwardDistance,
        }
        : null,
      candidates: scored.map(candidate => {
        const physicalFeatures = candidate.physicalFeatures || {};
        return {
          stationId: candidate.station?.stationId || null,
          brand: candidate.station?.brand || null,
          alongTrack: candidate.alongTrack,
          crossTrack: candidate.crossTrack,
          signedCrossTrack: candidate.signedCrossTrack,
          effectivePrice: candidate.effectiveStationPrice ?? null,
          accessPenaltyPrice: candidate.accessPenaltyPrice || 0,
          netStationCost: candidate.netStationCost || 0,
          priceLeader: Boolean(candidate.priceLeader),
          visiblePriceGapToCheapest: candidate.visiblePriceGapToCheapest || 0,
          visiblePriceGapToSecondCheapest: candidate.visiblePriceGapToSecondCheapest || 0,
          visiblePriceOpportunity: candidate.visiblePriceOpportunity || 0,
          visibleMarketPriceSpread: candidate.visibleMarketPriceSpread || 0,
          coldStartScore: candidate.coldStartScore || 0,
          valueScore: candidate.valueScore || 0,
          intentEvidence: candidate.intentEvidence || 0,
          physicalIntentScore: candidate.physicalIntentScore || 0,
          destinationProbability: candidate.destinationProbability || 0,
          effectiveDestinationProbability: candidate.effectiveDestinationProbability || 0,
          historyStrength: candidate.historyStrength || 0,
          genericHistoryScore: candidate.genericHistoryScore || 0,
          contextualHistoryScore: candidate.contextualHistoryScore || 0,
          historyContextMatch: candidate.historyContextMatch || 0,
          visitShare: candidate.visitShare || 0,
          routeHabitShare: candidate.routeHabitShare || 0,
          routeObservedConversionRate: candidate.routeObservedConversionRate || 0,
          routeObservedExposureShare: candidate.routeObservedExposureShare || 0,
          routeObservedSkipScore: candidate.routeObservedSkipScore || 0,
          routeObservedReliability: candidate.routeObservedReliability || 0,
          routeObservedExposureCount: candidate.routeObservedExposureCount || 0,
          routeObservedSupport: candidate.routeObservedSupport || 0,
          observedConversionRate: candidate.observedConversionRate || 0,
          contextualObservedConversionRate: candidate.contextualObservedConversionRate || 0,
          exposureContextMatch: candidate.exposureContextMatch || 0,
          observedSkipScore: candidate.observedSkipScore || 0,
          brandAffinity: candidate.brandAffinity || 0,
          pathScore: Number(physicalFeatures.pathScore) || 0,
          captureScore: Number(physicalFeatures.captureScore) || 0,
          approachScore: Number(physicalFeatures.approachScore) || 0,
          decelScore: Number(physicalFeatures.decelScore) || 0,
          turnInCommitmentScore: computeTurnInCommitmentScore(candidate),
          valueRank: rankCandidate(rankedByValueScore, candidate, 'valueScore'),
          intentRank: rankCandidate(rankedByIntentScore, candidate, 'intentEvidence'),
          destinationRank: rankCandidate(rankedByDestination, candidate, 'effectiveDestinationProbability'),
          destinationMarginToLeader: computeLeaderMargin(rankedByDestination, candidate, 'effectiveDestinationProbability'),
          intentMarginToLeader: computeLeaderMargin(rankedByIntentScore, candidate, 'intentEvidence'),
          valueMarginToLeader: computeLeaderMargin(rankedByValueScore, candidate, 'valueScore'),
          observedBehaviorStrength: candidate.observedBehaviorStrength || 0,
          observedBehaviorRank: rankCandidate(rankedByObservedBehavior, candidate, 'observedBehaviorStrength'),
          observedBehaviorMarginToLeader: computeLeaderMargin(rankedByObservedBehavior, candidate, 'observedBehaviorStrength'),
          predictedDefaultAligned: Boolean(
            predictedDefault?.station?.stationId &&
            predictedDefault.station.stationId === candidate.station?.stationId
          ),
          predictedDefaultGap: predictedDefault
            ? ((predictedDefault.effectiveDestinationProbability || 0) - (candidate.effectiveDestinationProbability || 0))
            : 0,
          intentLeaderAligned: Boolean(
            intentLeader?.station?.stationId &&
            intentLeader.station.stationId === candidate.station?.stationId
          ),
          valueLeaderAligned: Boolean(
            valueLeader?.station?.stationId &&
            valueLeader.station.stationId === candidate.station?.stationId
          ),
          selected: Boolean(
            selectedCandidate?.station?.stationId &&
            selectedCandidate.station.stationId === candidate.station?.stationId
          ),
        };
      }),
    };
  }

  function buildMlFeatureEnvelope(candidate, recommendation) {
    if (!candidate) {
      return {
        candidateCount: scored.length,
        tripFuelIntentScore,
        tripFuelIntentThreshold,
        historyStrength,
        timePatternStrength,
        leadMargin,
        urgency,
        fuelNeedScore,
        tripDistanceMeters,
        tripDemandPressure,
        isHighwayCruise,
        lowSpecificityColdStart,
        speculativeUrbanHistoryMode,
        historyRecoveryEligible,
        historyRecoveryConfidence,
        estimatedRemainingMiles: fuelState?.estimatedRemainingMiles ?? null,
        avgIntervalMiles: fuelState?.avgIntervalMiles ?? null,
        intervalUtilization: fuelState?.avgIntervalMiles
          ? clamp((fuelState?.milesSinceLastFill || 0) / Math.max(1, fuelState.avgIntervalMiles), 0, 2)
          : null,
        profileHistoryConcentration: computeProfileHistoryConcentration(profile),
        profileStationCount: Array.isArray(profile?.visitHistory) ? profile.visitHistory.length : 0,
        profileValueSeekingScore,
        opportunisticFillScore,
      };
    }

    const physicalFeatures = candidate.physicalFeatures || {};
    const bestByValue = [...scored].sort((left, right) => (right.valueScore || 0) - (left.valueScore || 0))[0] || null;
    const bestByIntent = [...scored].sort((left, right) => (right.intentEvidence || 0) - (left.intentEvidence || 0))[0] || null;
    const cheapestByNet = [...scored].sort((left, right) => (left.netStationCost || 0) - (right.netStationCost || 0))[0] || null;

    return {
      candidateCount: scored.length,
      candidateAlongTrack: candidate.alongTrack,
      candidateCrossTrack: candidate.crossTrack,
      candidateSignedCrossTrack: candidate.signedCrossTrack,
      candidateEffectivePrice: candidate.effectiveStationPrice ?? null,
      candidateAccessPenaltyPrice: candidate.accessPenaltyPrice || 0,
      candidateNetStationCost: candidate.netStationCost || 0,
      candidateNetCostDeltaFromBest: Math.max(0, (candidate.netStationCost || 0) - (cheapestByNet?.netStationCost || 0)),
      candidatePriceLeader: Boolean(candidate.priceLeader),
      candidateVisiblePriceGapToCheapest: candidate.visiblePriceGapToCheapest || 0,
      candidateVisiblePriceGapToSecondCheapest: candidate.visiblePriceGapToSecondCheapest || 0,
      candidateVisiblePriceOpportunity: candidate.visiblePriceOpportunity || 0,
      candidateVisibleMarketPriceSpread: candidate.visibleMarketPriceSpread || 0,
      candidateColdStartScore: candidate.coldStartScore || 0,
      candidateValueScore: candidate.valueScore || 0,
      candidateIntentEvidence: candidate.intentEvidence || 0,
      candidatePhysicalIntentScore: candidate.physicalIntentScore || 0,
      candidateDestinationProbability: candidate.destinationProbability || 0,
      candidateEffectiveDestinationProbability: candidate.effectiveDestinationProbability || 0,
      candidateHistoryStrength: candidate.historyStrength || 0,
      candidateGenericHistoryScore: candidate.genericHistoryScore || 0,
      candidateContextualHistoryScore: candidate.contextualHistoryScore || 0,
      candidateHistoryContextMatch: candidate.historyContextMatch || 0,
      candidateVisitShare: candidate.visitShare || 0,
      candidateRouteHabitShare: candidate.routeHabitShare || 0,
      candidateRouteObservedConversionRate: candidate.routeObservedConversionRate || 0,
      candidateRouteObservedExposureShare: candidate.routeObservedExposureShare || 0,
      candidateRouteObservedSkipScore: candidate.routeObservedSkipScore || 0,
      candidateRouteObservedReliability: candidate.routeObservedReliability || 0,
      candidateRouteObservedSupport: candidate.routeObservedSupport || 0,
      candidateObservedConversionRate: candidate.observedConversionRate || 0,
      candidateContextualObservedConversionRate: candidate.contextualObservedConversionRate || 0,
      candidateExposureContextMatch: candidate.exposureContextMatch || 0,
      candidateObservedSkipScore: candidate.observedSkipScore || 0,
      candidateObservedBehaviorStrength: candidate.observedBehaviorStrength || 0,
      candidateBrandAffinity: candidate.brandAffinity || 0,
      candidatePathScore: Number(physicalFeatures.pathScore) || 0,
      candidateCaptureScore: Number(physicalFeatures.captureScore) || 0,
      candidateApproachScore: Number(physicalFeatures.approachScore) || 0,
      candidateDecelScore: Number(physicalFeatures.decelScore) || 0,
      candidateTurnInCommitmentScore: computeTurnInCommitmentScore(candidate),
      candidateDistanceMeters: Number(physicalFeatures.distanceMeters) || null,
      candidateValueRank: rankCandidate(scored, candidate, 'valueScore'),
      candidateIntentRank: rankCandidate(scored, candidate, 'intentEvidence'),
      candidateDestinationRank: rankCandidate(scored, candidate, 'effectiveDestinationProbability'),
      predictedDefaultStationId: predictedDefault?.station?.stationId || null,
      predictedDefaultSameStation: Boolean(predictedDefault?.station?.stationId && predictedDefault.station.stationId === candidate.station?.stationId),
      predictedDefaultIntentEvidence: predictedDefault?.intentEvidence || 0,
      predictedDefaultValueScore: predictedDefault?.valueScore || 0,
      predictedDefaultAlongTrack: predictedDefault?.alongTrack || null,
      predictedDefaultContextualHistoryScore: predictedDefault?.contextualHistoryScore || 0,
      predictedDefaultHistoryContextMatch: predictedDefault?.historyContextMatch || 0,
      predictedDefaultRouteHabitShare: predictedDefault?.routeHabitShare || 0,
      predictedDefaultRouteObservedConversionRate: predictedDefault?.routeObservedConversionRate || 0,
      predictedDefaultRouteObservedSkipScore: predictedDefault?.routeObservedSkipScore || 0,
      predictedDefaultRouteObservedSupport: predictedDefault?.routeObservedSupport || 0,
      predictedDefaultObservedConversionRate: predictedDefault?.observedConversionRate || 0,
      predictedDefaultContextualObservedConversionRate: predictedDefault?.contextualObservedConversionRate || 0,
      bestByIntentSameStation: Boolean(bestByIntent?.station?.stationId && bestByIntent.station.stationId === candidate.station?.stationId),
      bestByValueSameStation: Boolean(bestByValue?.station?.stationId && bestByValue.station.stationId === candidate.station?.stationId),
      tripFuelIntentScore,
      tripFuelIntentThreshold,
      tripFuelIntentSurplus: tripFuelIntentScore - tripFuelIntentThreshold,
      historyStrength,
      timePatternStrength,
      leadMargin,
      urgency,
      fuelNeedScore,
      tripDistanceMeters,
      tripDemandPressure,
      isHighwayCruise,
      lowSpecificityColdStart,
      speculativeUrbanHistoryMode,
      historyRecoveryEligible,
      historyRecoveryConfidence,
      effectiveProjectionDistance,
      effectiveMinTriggerDistanceMeters,
      estimatedRemainingMiles: fuelState?.estimatedRemainingMiles ?? null,
      avgIntervalMiles: fuelState?.avgIntervalMiles ?? null,
      intervalUtilization: fuelState?.avgIntervalMiles
        ? clamp((fuelState?.milesSinceLastFill || 0) / Math.max(1, fuelState.avgIntervalMiles), 0, 2)
        : null,
      profileHistoryConcentration: computeProfileHistoryConcentration(profile),
      profileStationCount: Array.isArray(profile?.visitHistory) ? profile.visitHistory.length : 0,
      profileValueSeekingScore,
      opportunisticFillScore,
      recommendationConfidence: recommendation?.confidence || 0,
    };
  }

  function finalizeRecommendation(recommendation, candidate = null) {
    if (!recommendation) return null;
    const relaxedMinTriggerDistance = (
      recommendation.reason === 'Predicted stop (observed corridor capture)' ||
      recommendation.reason === 'Predicted stop (high-fuel corridor recovery)' ||
      recommendation.reason === 'Predicted stop (late observed corridor recovery)'
    )
      ? Math.max(1100, effectiveMinTriggerDistanceMeters - 400)
      : (
        typeof recommendation.reason === 'string' && recommendation.reason.startsWith('High-value stop ahead')
          ? Math.max(1200, effectiveMinTriggerDistanceMeters - 300)
          : effectiveMinTriggerDistanceMeters
      );
    if ((recommendation.forwardDistance || 0) < relaxedMinTriggerDistance) return null;
    return {
      ...recommendation,
      fuelNeedScore,
      mlFeatures: buildMlFeatureEnvelope(candidate, recommendation),
      decisionSnapshot: buildDecisionSnapshot(candidate, recommendation),
      presentation: buildPresentationPlan(window, recommendation, candidate, opts),
    };
  }

  const baseDecisionSnapshot = buildDecisionSnapshot();
  if (typeof opts.onDecisionSnapshot === 'function') {
    opts.onDecisionSnapshot(baseDecisionSnapshot);
  }
  function suppressRecommendation(reason, candidate = null, extra = {}) {
    if (typeof opts.onRecommendationSuppressed === 'function') {
      opts.onRecommendationSuppressed({
        reason,
        routeId: opts.routeId || null,
        routeSampleIndex: Number.isInteger(opts.routeSampleIndex) ? opts.routeSampleIndex : null,
        routeSampleCount: Number.isInteger(opts.routeSampleCount) ? opts.routeSampleCount : null,
        routeProgress: Number.isFinite(Number(opts.routeProgress)) ? Number(opts.routeProgress) : null,
        candidateStationId: candidate?.station?.stationId || null,
        predictedDefaultStationId: predictedDefault?.station?.stationId || null,
        decisionSnapshot: baseDecisionSnapshot,
        ...extra,
      });
    }
    return null;
  }

  // If we have a strong predicted default AND there's a cheaper one on the
  // same corridor that's not too much of a detour, recommend the cheaper one.
  if (predictedDefault && predictedDefault.effectiveDestinationProbability >= opts.cheaperAlternativeMinProbability) {
    if (speculativeUrbanHistoryMode) {
      return null;
    }
    const defaultPrice = Number.isFinite(Number(predictedDefault.station?.effectivePrice))
      ? Number(predictedDefault.station.effectivePrice)
      : predictedDefault.station.price;
    if (typeof defaultPrice === 'number') {
      const cheaperAlternatives = scored.filter(c =>
        typeof c.station.price === 'number' &&
        c.station.stationId !== predictedDefault.station.stationId &&
        (defaultPrice - (
          Number.isFinite(Number(c.station?.effectivePrice))
            ? Number(c.station.effectivePrice)
            : (Number(c.station.price) + (c.accessPenaltyPrice || 0))
        )) >= opts.minPriceSavingsPerGal &&
        c.alongTrack <= predictedDefault.alongTrack + Math.max(1500, effectiveProjectionDistance * 0.5) &&
        c.crossTrack <= opts.corridorHalfWidthMeters * 0.9   // clearly on-corridor
      );
      if (cheaperAlternatives.length > 0) {
        // Pick the best net-value station after subtracting maneuver friction
        // from the headline price win.
        cheaperAlternatives.sort((a, b) => {
          const ap = a.station.price + (a.accessPenaltyPrice || 0) + a.crossTrack / 7000;
          const bp = b.station.price + (b.accessPenaltyPrice || 0) + b.crossTrack / 7000;
          return ap - bp;
        });
        const best = cheaperAlternatives[0];
        const bestEffectivePrice = Number.isFinite(Number(best.station?.effectivePrice))
          ? Number(best.station.effectivePrice)
          : Number(best.station.price) + (best.accessPenaltyPrice || 0);
        const rawSavings = Number(predictedDefault.station.price) - Number(best.station.price);
        const netSavings = defaultPrice - bestEffectivePrice;
        if (netSavings < opts.minPriceSavingsPerGal) {
          return null;
        }
        const intentEvidence = Math.max(best.intentEvidence || 0, best.physicalIntentScore || 0);
        const speculativeSuppression = (
          urgency < 0.82 &&
          best.alongTrack > opts.maxSpeculativeDistanceMeters &&
          intentEvidence < 0.58
        );
        if (
          tripFuelIntentScore < tripFuelIntentThreshold ||
          (
            speculativeSuppression &&
            tripFuelIntentScore < (tripFuelIntentThreshold + 0.08)
          )
        ) {
          return null;
        }
        const historyNeedsConfirmation = (
          fuelNeedScore < opts.fuelNeedMediumThreshold &&
          historyStrength >= 0.20 &&
          predictedDefault.intentEvidence < Math.max(0.46, (intentLeader?.intentEvidence || 0) - 0.08) &&
          best.intentEvidence < Math.max(0.42, (intentLeader?.intentEvidence || 0) - 0.04) &&
          urgency < 0.88
        );
        if (historyNeedsConfirmation) {
          return null;
        }
        const weakSpecificityHistory = (
          historyStrength >= 0.35 &&
          timePatternStrength < 0.20 &&
          fuelNeedScore < 0.88
        );
        if (weakSpecificityHistory) {
          const mediumFuelNeed = fuelNeedScore >= opts.fuelNeedMediumThreshold;
          const weakSpecificityUrbanHistory = !isHighwayCruise && historyStrength >= 0.45;
          if (
            best.alongTrack > opts.weakPatternHistoryMaxDistanceMeters ||
            tripFuelIntentScore < (tripFuelIntentThreshold + opts.weakPatternHistoryIntentBuffer - (mediumFuelNeed ? opts.lowSpecificityFuelNeedBuffer : 0)) ||
            Math.max(predictedDefault.intentEvidence, fuelNeedScore) < (mediumFuelNeed ? opts.weakPatternHistoryMinIntentEvidence - 0.06 : opts.weakPatternHistoryMinIntentEvidence) ||
            best.intentEvidence < Math.max(0.42, (mediumFuelNeed ? opts.weakPatternHistoryMinIntentEvidence - 0.08 : opts.weakPatternHistoryMinIntentEvidence - 0.02)) ||
            (
              weakSpecificityUrbanHistory && (
                fuelNeedScore < 0.55 ||
                tripFuelIntentScore < (tripFuelIntentThreshold + 0.10) ||
                Math.max(predictedDefault.intentEvidence, best.intentEvidence) < 0.60
              )
            )
          ) {
            return null;
          }
        }
        const urgencyFactor = clamp(urgency / 0.6 + 0.3, 0.3, 1.0);
        const savingsFactor = clamp(netSavings / 0.5, 0.3, 1.0);
        const pathFactor = clamp(1 - best.crossTrack / opts.corridorHalfWidthMeters, 0, 1);
        const intentFactor = clamp(predictedDefault.effectiveDestinationProbability, opts.cheaperAlternativeMinProbability, 1.0);
        const earlyFactor = clamp(best.alongTrack / effectiveProjectionDistance, 0, 1);
        const accessFactor = clamp(1 - (best.accessPenaltyPrice || 0) / Math.max(0.01, opts.uTurnLikePenaltyPeak), 0, 1);
        const liveIntentFactor = clamp(best.intentEvidence, 0, 1);
        const confidence = clamp(
          urgencyFactor * 0.22 +
          savingsFactor * 0.28 +
          pathFactor * 0.15 +
          intentFactor * 0.14 +
          liveIntentFactor * 0.16 +
          earlyFactor * 0.05 +
          accessFactor * 0.08,
          0, 1
        );

        if (confidence >= opts.triggerThreshold) {
          return finalizeRecommendation({
            stationId: best.station.stationId,
            type: 'cheaper_alternative',
            confidence,
            reason: `$${netSavings.toFixed(2)}/gal net cheaper than ${predictedDefault.station.brand || predictedDefault.station.stationId}, ${Math.round(best.alongTrack)}m ahead`,
            forwardDistance: best.alongTrack,
            predictedDefault: predictedDefault.station.stationId,
            savings: netSavings,
            rawSavings,
            accessPenaltyPrice: best.accessPenaltyPrice || 0,
            detourExtraMeters: Math.max(0, best.alongTrack - predictedDefault.alongTrack),
            defaultProbability: predictedDefault.effectiveDestinationProbability,
            stationSide: (best.signedCrossTrack || 0) > 0 ? 'left' : 'right',
          }, best);
        }
      }
    }
  }

  const shouldSuppressDefaultForCheaperOption = Boolean(
    predictedDefault &&
    typeof predictedDefault.station?.price === 'number' &&
    scored.some(candidate =>
      candidate.station.stationId !== predictedDefault.station.stationId &&
      typeof candidate.station?.price === 'number' &&
      ((
        (Number.isFinite(Number(predictedDefault.station?.effectivePrice))
          ? Number(predictedDefault.station.effectivePrice)
          : Number(predictedDefault.station.price)) -
        (Number.isFinite(Number(candidate.station?.effectivePrice))
          ? Number(candidate.station.effectivePrice)
          : (Number(candidate.station.price) + (candidate.accessPenaltyPrice || 0)))
      )) >= opts.minPriceSavingsPerGal &&
      candidate.crossTrack <= opts.corridorHalfWidthMeters * 0.95 &&
      candidate.alongTrack >= effectiveMinTriggerDistanceMeters &&
      !(
        (candidate.observedSkipScore || 0) > 0.48 &&
        (candidate.observedBehaviorStrength || 0) < 0.08 &&
        (candidate.intentEvidence || 0) < 0.50
      )
    )
  );
  if (scored.length === 1) {
    const onlyCandidate = scored[0];
    const singleCandidateRouteHabitSupported = (onlyCandidate.routeHabitShare || 0) >= opts.routeHabitMinShare;
    const singleCandidateRouteHabitFallbackDriven = Boolean(
      singleCandidateRouteHabitSupported &&
      (onlyCandidate.visitShare || 0) < opts.strongObservedRoutineMinVisitShare &&
      (onlyCandidate.contextualObservedConversionRate || 0) < opts.strongObservedRoutineMinContextualObservedConversionRate
    );
    const singleCandidateRouteHabitFallbackProbabilityFloor = (
      singleCandidateRouteHabitFallbackDriven &&
      onlyCandidate.alongTrack > opts.routeHabitFallbackLongDistanceMeters
    )
      ? opts.routeHabitFallbackLongDistanceMinProbability
      : opts.routeHabitFallbackMinProbability;
    const brandHabitFallbackDriven = Boolean(
      (onlyCandidate.routeHabitShare || 0) >= opts.routeHabitObservedRoutineMinShare &&
      (onlyCandidate.brandAffinity || 0) >= opts.brandHabitFallbackMinBrandAffinity &&
      (onlyCandidate.visitShare || 0) < opts.brandHabitFallbackMinVisitShare &&
      (onlyCandidate.contextualObservedConversionRate || 0) < opts.brandHabitFallbackMaxContextualObservedConversionRate
    );
    const longDistanceLowNeedRoutine = Boolean(
      onlyCandidate.alongTrack > opts.lowNeedLongDistanceRoutineMeters &&
      fuelNeedScore < opts.lowNeedLongDistanceRoutineMinFuelNeed &&
      timePatternStrength < opts.strongObservedRoutineMinTimePatternStrength
    );
    const singleCandidateRoutineProbabilityFloor = Math.max(
      singleCandidateRouteHabitFallbackProbabilityFloor,
      brandHabitFallbackDriven ? opts.brandHabitFallbackMinProbability : 0,
      longDistanceLowNeedRoutine ? opts.lowNeedLongDistanceRoutineMinProbability : 0,
    );
    const singleCandidateRoutineMinProbability = singleCandidateRouteHabitSupported
      ? Math.max(0.18, opts.singleCandidateRoutineMinProbability - 0.04)
      : opts.singleCandidateRoutineMinProbability;
    const anchoredSingleCandidateRoutineMinProbability = singleCandidateRouteHabitSupported
      ? Math.max(0.12, opts.anchoredSingleCandidateRoutineMinProbability - 0.02)
      : opts.anchoredSingleCandidateRoutineMinProbability;
    const singleCandidateRoutineConfidence = clamp(
      (tripFuelIntentScore * 0.34) +
      ((onlyCandidate.intentEvidence || 0) * 0.24) +
      ((onlyCandidate.contextualObservedConversionRate || 0) * 0.16) +
      ((onlyCandidate.observedConversionRate || 0) * 0.10) +
      ((onlyCandidate.visitShare || 0) * 0.08) +
      ((onlyCandidate.routeHabitShare || 0) * 0.10) +
      (clamp(1 - (onlyCandidate.observedSkipScore || 0), 0, 1) * 0.08) +
      (clamp(1 - onlyCandidate.crossTrack / opts.corridorHalfWidthMeters, 0, 1) * 0.08),
      0,
      1
    );
    const singleCandidateRoutineEligible = (
      totalHistoryVisits >= opts.singleCandidateRoutineMinHistoryVisits &&
      predictedDefault?.station?.stationId === onlyCandidate.station?.stationId &&
      (predictedDefault?.effectiveDestinationProbability || 0) >= singleCandidateRoutineMinProbability &&
      onlyCandidate.alongTrack >= effectiveMinTriggerDistanceMeters &&
      onlyCandidate.alongTrack <= opts.singleCandidateRoutineMaxDistanceMeters &&
      tripFuelIntentScore >= (tripFuelIntentThreshold + opts.singleCandidateRoutineMinTripFuelIntentBuffer) &&
      (onlyCandidate.intentEvidence || 0) >= opts.singleCandidateRoutineMinIntentEvidence &&
      (
        (onlyCandidate.contextualObservedConversionRate || 0) >= opts.singleCandidateRoutineMinContextualObservedConversionRate ||
        (onlyCandidate.observedConversionRate || 0) >= opts.singleCandidateRoutineMinObservedConversionRate
      ) &&
      (
        (onlyCandidate.visitShare || 0) >= opts.singleCandidateRoutineMinVisitShare ||
        singleCandidateRouteHabitSupported
      ) &&
      (onlyCandidate.observedSkipScore || 0) <= opts.singleCandidateRoutineMaxObservedSkip &&
      (
        timePatternStrength >= opts.singleCandidateRoutineMinTimePatternStrength ||
        (onlyCandidate.contextualHistoryScore || 0) >= opts.singleCandidateRoutineMinTimePatternStrength ||
        singleCandidateRouteHabitSupported
      ) &&
      (
        !singleCandidateRouteHabitFallbackDriven ||
        (predictedDefault?.effectiveDestinationProbability || 0) >= singleCandidateRoutineProbabilityFloor
      ) &&
      singleCandidateRoutineConfidence >= Math.max(opts.triggerThreshold, opts.singleCandidateRoutineMinConfidence)
    );
    const anchoredSingleCandidateRoutineEligible = (
      !isHighwayCruise &&
      totalHistoryVisits >= opts.anchoredSingleCandidateRoutineMinHistoryVisits &&
      predictedDefault?.station?.stationId === onlyCandidate.station?.stationId &&
      (predictedDefault?.effectiveDestinationProbability || 0) >= anchoredSingleCandidateRoutineMinProbability &&
      onlyCandidate.alongTrack >= effectiveMinTriggerDistanceMeters &&
      onlyCandidate.alongTrack <= opts.anchoredSingleCandidateRoutineMaxDistanceMeters &&
      tripFuelIntentScore >= (tripFuelIntentThreshold + opts.anchoredSingleCandidateRoutineMinTripFuelIntentBuffer) &&
      fuelNeedScore >= opts.anchoredSingleCandidateRoutineMinFuelNeed &&
      (onlyCandidate.intentEvidence || 0) >= opts.anchoredSingleCandidateRoutineMinIntentEvidence &&
      (
        (onlyCandidate.contextualObservedConversionRate || 0) >= opts.anchoredSingleCandidateRoutineMinContextualObservedConversionRate ||
        (onlyCandidate.observedConversionRate || 0) >= opts.anchoredSingleCandidateRoutineMinObservedConversionRate
      ) &&
      (
        (onlyCandidate.visitShare || 0) >= opts.anchoredSingleCandidateRoutineMinVisitShare ||
        singleCandidateRouteHabitSupported
      ) &&
      (onlyCandidate.observedSkipScore || 0) <= opts.anchoredSingleCandidateRoutineMaxObservedSkip &&
      (
        timePatternStrength >= opts.anchoredSingleCandidateRoutineMinTimePatternStrength ||
        (onlyCandidate.contextualHistoryScore || 0) >= opts.anchoredSingleCandidateRoutineMinTimePatternStrength ||
        singleCandidateRouteHabitSupported
      ) &&
      (
        !singleCandidateRouteHabitFallbackDriven ||
        (predictedDefault?.effectiveDestinationProbability || 0) >= singleCandidateRoutineProbabilityFloor
      ) &&
      singleCandidateRoutineConfidence >= Math.max(opts.anchoredSingleCandidateRoutineMinConfidence, opts.triggerThreshold)
    );
    const timedRoutineRecoveryConfidence = clamp(
      singleCandidateRoutineConfidence +
      (historyStrength * 0.10) +
      (timePatternStrength * 0.10) +
      ((onlyCandidate.routeHabitShare || 0) * 0.08) +
      (fuelNeedScore * 0.05),
      0,
      1
    );
    const timedRoutineRecoveryEligible = (
      !isHighwayCruise &&
      totalHistoryVisits >= opts.timedRoutineRecoveryMinHistoryVisits &&
      predictedDefault?.station?.stationId === onlyCandidate.station?.stationId &&
      onlyCandidate.alongTrack >= effectiveMinTriggerDistanceMeters &&
      onlyCandidate.alongTrack <= opts.timedRoutineRecoveryMaxDistanceMeters &&
      historyStrength >= opts.timedRoutineRecoveryMinHistoryStrength &&
      (
        timePatternStrength >= opts.timedRoutineRecoveryMinTimePatternStrength ||
        singleCandidateRouteHabitSupported
      ) &&
      fuelNeedScore >= opts.timedRoutineRecoveryMinFuelNeed &&
      tripDemandPressure >= opts.timedRoutineRecoveryMinTripDemandPressure &&
      (predictedDefault?.effectiveDestinationProbability || 0) >= opts.timedRoutineRecoveryMinProbability &&
      (onlyCandidate.intentEvidence || 0) >= opts.timedRoutineRecoveryMinIntentEvidence &&
      (
        (onlyCandidate.contextualObservedConversionRate || 0) >= opts.timedRoutineRecoveryMinContextualObservedConversionRate ||
        (onlyCandidate.observedConversionRate || 0) >= opts.timedRoutineRecoveryMinObservedConversionRate
      ) &&
      (onlyCandidate.visitShare || 0) >= opts.timedRoutineRecoveryMinVisitShare &&
      (onlyCandidate.observedSkipScore || 0) <= opts.timedRoutineRecoveryMaxObservedSkip &&
      (
        !singleCandidateRouteHabitFallbackDriven ||
        (predictedDefault?.effectiveDestinationProbability || 0) >= singleCandidateRoutineProbabilityFloor
      ) &&
      timedRoutineRecoveryConfidence >= opts.timedRoutineRecoveryMinConfidence
    );
    if (singleCandidateRoutineEligible) {
      return finalizeRecommendation({
        stationId: onlyCandidate.station.stationId,
        type: 'predicted_stop',
        confidence: singleCandidateRoutineConfidence,
        reason: `Routine stop ahead (${Math.round(singleCandidateRoutineConfidence * 100)}% confidence, ${Math.round(onlyCandidate.alongTrack)}m out)`,
        forwardDistance: onlyCandidate.alongTrack,
        predictedDefault: onlyCandidate.station.stationId,
        savings: computeCandidateEstimatedSavings(onlyCandidate),
      }, onlyCandidate);
    }
    if (anchoredSingleCandidateRoutineEligible) {
      return finalizeRecommendation({
        stationId: onlyCandidate.station.stationId,
        type: 'predicted_stop',
        confidence: singleCandidateRoutineConfidence,
        reason: `Anchored routine stop ahead (${Math.round(singleCandidateRoutineConfidence * 100)}% confidence, ${Math.round(onlyCandidate.alongTrack)}m out)`,
        forwardDistance: onlyCandidate.alongTrack,
        predictedDefault: onlyCandidate.station.stationId,
        savings: computeCandidateEstimatedSavings(onlyCandidate),
      }, onlyCandidate);
    }
    if (timedRoutineRecoveryEligible) {
      return finalizeRecommendation({
        stationId: onlyCandidate.station.stationId,
        type: 'predicted_stop',
        confidence: timedRoutineRecoveryConfidence,
        reason: `Timed routine stop ahead (${Math.round(timedRoutineRecoveryConfidence * 100)}% confidence, ${Math.round(onlyCandidate.alongTrack)}m out)`,
        forwardDistance: onlyCandidate.alongTrack,
        predictedDefault: onlyCandidate.station.stationId,
        savings: computeCandidateEstimatedSavings(onlyCandidate),
      }, onlyCandidate);
    }
  }

  // Fall-through: predicted-stop mode. If we have a high-probability default
  // station ahead and no better alternative, still surface the info so the
  // driver knows the app is tracking them — this is the "confirm the plan"
  // notification.
  if (predictedDefault && !shouldSuppressDefaultForCheaperOption) {
    const allowUrgentHighwayFallback = (
      isHighwayCruise &&
      urgency >= opts.urgencyOnlyThreshold &&
      fuelNeedScore >= opts.fuelNeedHighThreshold
    );
    if (speculativeUrbanHistoryMode) {
      return suppressRecommendation('predicted_stop_speculative_urban_history', predictedDefault);
    }
    const strongObservedRoutineLiveIntentAssist = Boolean(
      !isHighwayCruise &&
      scored.length === 1 &&
      totalHistoryVisits >= opts.strongObservedRoutineMinHistoryVisits &&
      fuelNeedScore >= opts.strongObservedRoutineMinFuelNeed &&
      (
        (predictedDefault.visitShare || 0) >= opts.strongObservedRoutineMinVisitShare ||
        (predictedDefault.routeHabitShare || 0) >= opts.routeHabitObservedRoutineMinShare
      ) &&
      (predictedDefault.observedSkipScore || 0) <= opts.strongObservedRoutineMaxObservedSkip &&
      (
        (predictedDefault.contextualObservedConversionRate || 0) >= opts.strongObservedRoutineMinContextualObservedConversionRate ||
        (predictedDefault.observedConversionRate || 0) >= opts.strongObservedRoutineMinObservedConversionRate
      ) &&
      (
        timePatternStrength >= opts.strongObservedRoutineMinTimePatternStrength ||
        (predictedDefault.routeHabitShare || 0) >= opts.routeHabitObservedRoutineMinShare
      )
    );
    const minimumTripFuelIntentScore = strongObservedRoutineLiveIntentAssist
      ? Math.max(
        0,
        tripFuelIntentThreshold - opts.strongObservedRoutineLiveIntentBuffer
      )
      : tripFuelIntentThreshold;
    const insufficientLiveIntent = (
      tripFuelIntentScore < minimumTripFuelIntentScore ||
      (
        urgency < 0.82 &&
        predictedDefault.alongTrack > opts.maxSpeculativeDistanceMeters &&
        predictedDefault.intentEvidence < 0.54 &&
        tripFuelIntentScore < (
          strongObservedRoutineLiveIntentAssist
            ? Math.max(0, tripFuelIntentThreshold - (opts.strongObservedRoutineLiveIntentBuffer * 0.5))
            : (tripFuelIntentThreshold + 0.08)
        )
      )
    );
    if (insufficientLiveIntent) {
      return suppressRecommendation('predicted_stop_insufficient_live_intent', predictedDefault);
    }
    const historyNeedsConfirmation = (
      fuelNeedScore < opts.fuelNeedMediumThreshold &&
      historyStrength >= 0.20 &&
      predictedDefault.intentEvidence < Math.max(
        historyStrength >= 0.45 ? 0.50 : 0.44,
        (intentLeader?.intentEvidence || 0) - (historyStrength >= 0.45 ? 0.04 : 0.06)
      ) &&
      predictedDefault.valueScore < (historyStrength >= 0.45 ? 0.52 : 0.42) &&
      urgency < 0.88
    );
    const routeHabitHistoryConfirmationOverride = Boolean(
      predictedDefault &&
      scored.length <= opts.routeHabitHistoryConfirmationOverrideMaxCandidateCount &&
      (predictedDefault.routeHabitShare || 0) >= opts.routeHabitHistoryConfirmationOverrideMinRouteHabitShare &&
      (predictedDefault.visitShare || 0) >= opts.routeHabitHistoryConfirmationOverrideMinVisitShare &&
      (predictedDefault.contextualObservedConversionRate || 0) >= opts.routeHabitHistoryConfirmationOverrideMinContextualObservedConversionRate &&
      (predictedDefault.intentEvidence || 0) >= opts.routeHabitHistoryConfirmationOverrideMinIntentEvidence &&
      tripFuelIntentScore >= opts.routeHabitHistoryConfirmationOverrideMinTripFuelIntentScore &&
      (predictedDefault.effectiveDestinationProbability || 0) >= opts.routeHabitHistoryConfirmationOverrideMinEffectiveProbability &&
      (predictedDefault.observedSkipScore || 0) <= opts.routeHabitHistoryConfirmationOverrideMaxObservedSkip
    );
    const routeHabitLowNeedConfirmationOverride = Boolean(
      predictedDefault &&
      scored.length <= opts.routeHabitHistoryConfirmationOverrideMaxCandidateCount &&
      (predictedDefault.routeHabitShare || 0) >= opts.routeHabitLowNeedConfirmationOverrideMinRouteHabitShare &&
      (predictedDefault.visitShare || 0) >= opts.routeHabitLowNeedConfirmationOverrideMinVisitShare &&
      (predictedDefault.contextualObservedConversionRate || 0) >= opts.routeHabitLowNeedConfirmationOverrideMinContextualObservedConversionRate &&
      tripFuelIntentScore >= opts.routeHabitLowNeedConfirmationOverrideMinTripFuelIntentScore &&
      fuelNeedScore <= opts.routeHabitLowNeedConfirmationOverrideMaxFuelNeed &&
      (predictedDefault.effectiveDestinationProbability || 0) >= opts.routeHabitLowNeedConfirmationOverrideMinEffectiveProbability &&
      (predictedDefault.observedSkipScore || 0) <= opts.routeHabitLowNeedConfirmationOverrideMaxObservedSkip
    );
    if (
      historyNeedsConfirmation &&
      !routeHabitHistoryConfirmationOverride &&
      !routeHabitLowNeedConfirmationOverride
    ) {
      return suppressRecommendation('predicted_stop_history_needs_confirmation', predictedDefault);
    }
    const weakSpecificityHistory = (
      historyStrength >= 0.35 &&
      timePatternStrength < 0.20 &&
      fuelNeedScore < 0.88
    );
    const speculativeWeakHistoryCityGuard = (
      !isHighwayCruise &&
      historyStrength >= 0.45 &&
      timePatternStrength < 0.20 &&
      predictedDefault.alongTrack > opts.strongSpeculativeDistanceMeters &&
      fuelNeedScore < opts.turnInCommitmentHistoryAssistFuelNeed
    );
    if (speculativeWeakHistoryCityGuard) {
      return suppressRecommendation('predicted_stop_speculative_weak_history_city_guard', predictedDefault);
    }
    if (weakSpecificityHistory) {
      const mediumFuelNeed = fuelNeedScore >= opts.fuelNeedMediumThreshold;
      const weakSpecificityUrbanHistory = !isHighwayCruise && historyStrength >= 0.45;
      if (
        predictedDefault.alongTrack > opts.weakPatternHistoryMaxDistanceMeters ||
        tripFuelIntentScore < (tripFuelIntentThreshold + opts.weakPatternHistoryIntentBuffer - (mediumFuelNeed ? opts.lowSpecificityFuelNeedBuffer : 0)) ||
        Math.max(predictedDefault.intentEvidence, fuelNeedScore) < (mediumFuelNeed ? opts.weakPatternHistoryMinIntentEvidence - 0.06 : opts.weakPatternHistoryMinIntentEvidence) ||
        (
          weakSpecificityUrbanHistory && (
            fuelNeedScore < 0.55 ||
            tripFuelIntentScore < (tripFuelIntentThreshold + 0.10) ||
            predictedDefault.intentEvidence < 0.60
          )
        )
      ) {
        return suppressRecommendation('predicted_stop_weak_specificity_history_guard', predictedDefault);
      }
    }
    const diffuseHistoryDominatedCandidate = (
      historyStrength >= 0.20 &&
      fuelNeedScore < 0.30 &&
      (predictedDefault.visitShare || 0) < 0.08 &&
      computeProfileHistoryConcentration(profile) < 0.34 &&
      (predictedDefault.valueScore || 0) < 0.30 &&
      !predictedDefault.station?.routeApproach?.isOnRoute &&
      leadMargin < 0.10 &&
      predictedDefault.alongTrack <= Math.min(4500, effectiveProjectionDistance * 0.45)
    );
    if (diffuseHistoryDominatedCandidate) {
      return suppressRecommendation('predicted_stop_diffuse_history_dominated', predictedDefault);
    }
    const strongObservedPatternCandidate = (
      totalHistoryVisits >= opts.observedPatternMinHistoryVisits &&
      (predictedDefault.observedBehaviorStrength || 0) >= (opts.observedPatternMinObservedBehaviorStrength + 0.02) &&
      (
        (predictedDefault.contextualObservedConversionRate || 0) >= opts.observedPatternMinContextualObservedConversionRate ||
        (predictedDefault.observedConversionRate || 0) >= opts.observedPatternMinObservedConversionRate
      ) &&
      (predictedDefault.visitShare || 0) >= opts.observedPatternMinVisitShare &&
      (predictedDefault.observedSkipScore || 0) <= Math.min(0.44, opts.observedPatternMaxObservedSkip) &&
      predictedDefaultObservedBehaviorEdge >= Math.max(0.06, opts.observedPatternMinBehaviorEdge) &&
      (predictedDefault.intentEvidence || 0) >= opts.observedPatternMinIntentEvidence &&
      tripFuelIntentScore >= (tripFuelIntentThreshold + Math.max(0.01, opts.observedPatternMinTripFuelIntentBuffer - 0.01))
    );
    const smallCandidateObservedRoutineEligible = Boolean(
      predictedDefault &&
      scored.length > 0 &&
      scored.length <= opts.smallCandidateObservedRoutineMaxCandidateCount &&
      totalHistoryVisits >= opts.smallCandidateObservedRoutineMinHistoryVisits &&
      predictedDefault.alongTrack >= effectiveMinTriggerDistanceMeters &&
      predictedDefault.alongTrack <= opts.smallCandidateObservedRoutineMaxDistanceMeters &&
      (predictedDefault.effectiveDestinationProbability || 0) >= opts.smallCandidateObservedRoutineMinProbability &&
      tripFuelIntentScore >= (tripFuelIntentThreshold + opts.smallCandidateObservedRoutineMinTripFuelIntentBuffer) &&
      (predictedDefault.intentEvidence || 0) >= opts.smallCandidateObservedRoutineMinIntentEvidence &&
      (
        (predictedDefault.contextualObservedConversionRate || 0) >= opts.smallCandidateObservedRoutineMinContextualObservedConversionRate ||
        (predictedDefault.observedConversionRate || 0) >= opts.smallCandidateObservedRoutineMinObservedConversionRate
      ) &&
      (
        (predictedDefault.observedBehaviorStrength || 0) >= opts.smallCandidateObservedRoutineMinObservedBehaviorStrength ||
        (predictedDefault.routeHabitShare || 0) >= opts.routeHabitObservedRoutineMinShare
      ) &&
      (
        (predictedDefault.visitShare || 0) >= opts.smallCandidateObservedRoutineMinVisitShare ||
        (predictedDefault.routeHabitShare || 0) >= opts.routeHabitObservedRoutineMinShare
      ) &&
      (predictedDefault.observedSkipScore || 0) <= opts.smallCandidateObservedRoutineMaxObservedSkip &&
      (
        scored.length === 1 ||
        leadMargin >= opts.smallCandidateObservedRoutineMinLeadMargin
      ) &&
      fuelNeedScore >= opts.smallCandidateObservedRoutineMinFuelNeed &&
      !shouldSuppressDefaultForCheaperOption
    );
    const routeHabitObservedFallbackDriven = Boolean(
      predictedDefault &&
      (predictedDefault.routeHabitShare || 0) >= opts.routeHabitObservedRoutineMinShare &&
      (predictedDefault.visitShare || 0) < opts.strongObservedRoutineMinVisitShare &&
      (predictedDefault.contextualObservedConversionRate || 0) < opts.strongObservedRoutineMinContextualObservedConversionRate
    );
    const routeHabitObservedFallbackProbabilityFloor = (
      routeHabitObservedFallbackDriven &&
      predictedDefault?.alongTrack > opts.routeHabitFallbackLongDistanceMeters
    )
      ? opts.routeHabitFallbackLongDistanceMinProbability
      : opts.routeHabitFallbackMinProbability;
    const effectiveSmallCandidateObservedRoutineEligible = Boolean(
      smallCandidateObservedRoutineEligible &&
      (
        !routeHabitObservedFallbackDriven ||
        (predictedDefault.effectiveDestinationProbability || 0) >= routeHabitObservedFallbackProbabilityFloor
      ) &&
      (
        (predictedDefault.routeHabitShare || 0) > opts.weakObservedRoutineMaxRouteHabitShare ||
        (predictedDefault.observedBehaviorStrength || 0) > opts.weakObservedRoutineMaxObservedBehaviorStrength ||
        (predictedDefault.effectiveDestinationProbability || 0) >= opts.weakObservedRoutineMinProbability
      )
    );
    const smallCandidateObservedRoutineConfidence = smallCandidateObservedRoutineEligible
      ? clamp(
        (tripFuelIntentScore * 0.24) +
        ((predictedDefault.intentEvidence || 0) * 0.18) +
        ((predictedDefault.observedBehaviorStrength || 0) * 0.15) +
        ((predictedDefault.contextualObservedConversionRate || 0) * 0.12) +
        ((predictedDefault.observedConversionRate || 0) * 0.10) +
        ((predictedDefault.visitShare || 0) * 0.10) +
        ((predictedDefault.routeHabitShare || 0) * 0.08) +
        (clamp(1 - (predictedDefault.observedSkipScore || 0), 0, 1) * 0.07) +
        (clamp(leadMargin / Math.max(opts.smallCandidateObservedRoutineMinLeadMargin, 0.01), 0, 1) * 0.08) +
        (clamp(predictedDefault.alongTrack / effectiveProjectionDistance, 0, 1) * 0.02) +
        (fuelNeedScore * 0.04),
        0,
        1
      )
      : 0;
    const strongObservedRoutineEligible = Boolean(
      !isHighwayCruise &&
      predictedDefault &&
      scored.length === 1 &&
      totalHistoryVisits >= opts.strongObservedRoutineMinHistoryVisits &&
      predictedDefault.alongTrack >= effectiveMinTriggerDistanceMeters &&
      predictedDefault.alongTrack <= opts.strongObservedRoutineMaxDistanceMeters &&
      fuelNeedScore >= opts.strongObservedRoutineMinFuelNeed &&
      (tripFuelIntentScore - tripFuelIntentThreshold) >= opts.strongObservedRoutineMinTripFuelIntentSurplus &&
      (predictedDefault.intentEvidence || 0) >= opts.strongObservedRoutineMinIntentEvidence &&
      (predictedDefault.effectiveDestinationProbability || 0) >= opts.strongObservedRoutineMinProbability &&
      (
        (predictedDefault.contextualObservedConversionRate || 0) >= opts.strongObservedRoutineMinContextualObservedConversionRate ||
        (predictedDefault.observedConversionRate || 0) >= opts.strongObservedRoutineMinObservedConversionRate
      ) &&
      (
        (predictedDefault.visitShare || 0) >= opts.strongObservedRoutineMinVisitShare ||
        (predictedDefault.routeHabitShare || 0) >= opts.routeHabitObservedRoutineMinShare
      ) &&
      (predictedDefault.observedSkipScore || 0) <= opts.strongObservedRoutineMaxObservedSkip &&
      (
        timePatternStrength >= opts.strongObservedRoutineMinTimePatternStrength ||
        (predictedDefault.routeHabitShare || 0) >= opts.routeHabitObservedRoutineMinShare
      ) &&
      (
        !routeHabitObservedFallbackDriven ||
        (predictedDefault.effectiveDestinationProbability || 0) >= routeHabitObservedFallbackProbabilityFloor
      ) &&
      !shouldSuppressDefaultForCheaperOption
    );
    const strongObservedRoutineConfidence = strongObservedRoutineEligible
      ? clamp(
        (tripFuelIntentScore * 0.24) +
        ((predictedDefault.intentEvidence || 0) * 0.18) +
        ((predictedDefault.contextualObservedConversionRate || 0) * 0.18) +
        ((predictedDefault.observedConversionRate || 0) * 0.08) +
        ((predictedDefault.visitShare || 0) * 0.10) +
        ((predictedDefault.routeHabitShare || 0) * 0.08) +
        (clamp(1 - (predictedDefault.observedSkipScore || 0), 0, 1) * 0.10) +
        (Math.max(timePatternStrength, predictedDefault.routeHabitShare || 0) * 0.08) +
        (fuelNeedScore * 0.04),
        0,
        1
      )
      : 0;
    const supportedLowSpecificityCandidate = Boolean(
      lowSpecificityColdStart &&
      predictedDefault &&
      scored.length > 0 &&
      scored.length <= opts.supportedLowSpecificityMaxCandidateCount &&
      predictedDefault.alongTrack >= effectiveMinTriggerDistanceMeters &&
      predictedDefault.alongTrack <= (
        totalHistoryVisits === 0
          ? Math.min(opts.supportedLowSpecificityMaxDistanceMeters, 3500)
          : opts.supportedLowSpecificityMaxDistanceMeters
      ) &&
      fuelNeedScore >= opts.supportedLowSpecificityMinFuelNeed &&
      (tripFuelIntentScore - tripFuelIntentThreshold) >= (
        totalHistoryVisits === 0
          ? Math.max(opts.supportedLowSpecificityMinTripFuelIntentSurplus, 0.12)
          : opts.supportedLowSpecificityMinTripFuelIntentSurplus
      ) &&
      (predictedDefault.intentEvidence || 0) >= opts.supportedLowSpecificityMinIntentEvidence &&
      (predictedDefault.effectiveDestinationProbability || 0) >= (
        totalHistoryVisits === 0
          ? Math.max(opts.supportedLowSpecificityMinEffectiveProbability, 0.18)
          : opts.supportedLowSpecificityMinEffectiveProbability
      ) &&
      leadMargin >= (
        totalHistoryVisits === 0
          ? Math.max(opts.supportedLowSpecificityMinLeadMargin, 0.18)
          : opts.supportedLowSpecificityMinLeadMargin
      ) &&
      (predictedDefault.observedSkipScore || 0) <= opts.supportedLowSpecificityMaxObservedSkip &&
      predictedDefaultEstimatedSavings >= opts.supportedLowSpecificityMinVisibleSavings
    );
    const highFuelObservedLowSpecificityCandidate = Boolean(
      lowSpecificityColdStart &&
      predictedDefault &&
      scored.length > 0 &&
      scored.length <= opts.highFuelObservedLowSpecificityMaxCandidateCount &&
      totalHistoryVisits >= opts.highFuelObservedLowSpecificityMinHistoryVisits &&
      predictedDefault.alongTrack <= opts.highFuelObservedLowSpecificityMaxDistanceMeters &&
      fuelNeedScore >= opts.highFuelObservedLowSpecificityMinFuelNeed &&
      tripFuelIntentScore >= opts.highFuelObservedLowSpecificityMinTripFuelIntentScore &&
      (predictedDefault.intentEvidence || 0) >= opts.highFuelObservedLowSpecificityMinIntentEvidence &&
      (predictedDefault.effectiveDestinationProbability || 0) >= opts.highFuelObservedLowSpecificityMinEffectiveProbability &&
      (
        (predictedDefault.contextualObservedConversionRate || 0) >= opts.highFuelObservedLowSpecificityMinContextualObservedConversionRate ||
        (predictedDefault.observedConversionRate || 0) >= opts.highFuelObservedLowSpecificityMinObservedConversionRate
      ) &&
      (predictedDefault.visitShare || 0) >= opts.highFuelObservedLowSpecificityMinVisitShare &&
      (predictedDefault.observedSkipScore || 0) <= opts.highFuelObservedLowSpecificityMaxObservedSkip &&
      !shouldSuppressDefaultForCheaperOption
    );
    const relaxedValueDrivenMinTriggerDistance = Math.max(1200, effectiveMinTriggerDistanceMeters - 300);
    const relaxedObservedCorridorMinTriggerDistance = Math.max(1100, effectiveMinTriggerDistanceMeters - 400);
    const valueDrivenLowSpecificityCandidate = Boolean(
      lowSpecificityColdStart &&
      predictedDefault &&
      scored.length > 0 &&
      scored.length <= opts.valueDrivenLowSpecificityMaxCandidateCount &&
      predictedDefault.alongTrack >= relaxedValueDrivenMinTriggerDistance &&
      predictedDefault.alongTrack <= opts.valueDrivenLowSpecificityMaxDistanceMeters &&
      fuelNeedScore >= opts.valueDrivenLowSpecificityMinFuelNeed &&
      tripFuelIntentScore >= opts.valueDrivenLowSpecificityMinTripFuelIntentScore &&
      (predictedDefault.intentEvidence || 0) >= opts.valueDrivenLowSpecificityMinIntentEvidence &&
      (predictedDefault.effectiveDestinationProbability || 0) >= opts.valueDrivenLowSpecificityMinEffectiveProbability &&
      (predictedDefault.observedSkipScore || 0) <= opts.valueDrivenLowSpecificityMaxObservedSkip &&
      (
        predictedDefaultNetCostAdvantage >= opts.valueDrivenLowSpecificityMinNetCostAdvantage ||
        predictedDefaultVisibleSavings >= opts.valueDrivenLowSpecificityMinNetSavings
      ) &&
      (
        (predictedDefault.valueScore || 0) >= opts.valueDrivenLowSpecificityMinValueScore ||
        predictedDefaultVisibleSavings >= opts.minPriceSavingsPerGal
      ) &&
      !shouldSuppressDefaultForCheaperOption
    );
    const highFuelCorridorRecoveryCandidate = Boolean(
      predictedDefault &&
      totalHistoryVisits >= opts.highFuelCorridorRecoveryMinHistoryVisits &&
      scored.length > 0 &&
      scored.length <= opts.highFuelCorridorRecoveryMaxCandidateCount &&
      predictedDefault.alongTrack >= relaxedObservedCorridorMinTriggerDistance &&
      predictedDefault.alongTrack <= opts.highFuelCorridorRecoveryMaxDistanceMeters &&
      fuelNeedScore >= opts.highFuelCorridorRecoveryMinFuelNeed &&
      tripFuelIntentScore >= opts.highFuelCorridorRecoveryMinTripFuelIntentScore &&
      (predictedDefault.intentEvidence || 0) >= opts.highFuelCorridorRecoveryMinIntentEvidence &&
      (predictedDefault.effectiveDestinationProbability || 0) >= opts.highFuelCorridorRecoveryMinEffectiveProbability &&
      (predictedDefault.observedSkipScore || 0) <= opts.highFuelCorridorRecoveryMaxObservedSkip &&
      (
        (predictedDefault.contextualObservedConversionRate || 0) >= opts.highFuelCorridorRecoveryMinContextualObservedConversionRate ||
        (predictedDefault.observedConversionRate || 0) >= opts.highFuelCorridorRecoveryMinObservedConversionRate ||
        (predictedDefault.visitShare || 0) >= opts.highFuelCorridorRecoveryMinVisitShare ||
        (predictedDefault.routeHabitShare || 0) >= opts.highFuelCorridorRecoveryMinRouteHabitShare
      ) &&
      predictedDefaultEstimatedSavings >= opts.highFuelCorridorRecoveryMinVisibleSavings &&
      !shouldSuppressDefaultForCheaperOption
    );
  const observedCorridorCaptureCandidate = Boolean(
      predictedDefault &&
      totalHistoryVisits >= opts.observedCorridorCaptureMinHistoryVisits &&
      scored.length > 0 &&
      scored.length <= opts.observedCorridorCaptureMaxCandidateCount &&
      predictedDefault.alongTrack >= relaxedObservedCorridorMinTriggerDistance &&
      predictedDefault.alongTrack <= opts.observedCorridorCaptureMaxDistanceMeters &&
      tripFuelIntentScore >= opts.observedCorridorCaptureMinTripFuelIntentScore &&
      (predictedDefault.intentEvidence || 0) >= opts.observedCorridorCaptureMinIntentEvidence &&
      (predictedDefault.effectiveDestinationProbability || 0) >= opts.observedCorridorCaptureMinEffectiveProbability &&
      (
        (predictedDefault.contextualObservedConversionRate || 0) >= opts.observedCorridorCaptureMinContextualObservedConversionRate ||
        (predictedDefault.observedConversionRate || 0) >= opts.observedCorridorCaptureMinObservedConversionRate
      ) &&
      (predictedDefault.visitShare || 0) >= opts.observedCorridorCaptureMinVisitShare &&
      (predictedDefault.observedSkipScore || 0) <= opts.observedCorridorCaptureMaxObservedSkip &&
      predictedDefaultEstimatedSavings >= opts.observedCorridorCaptureMinVisibleSavings &&
      !shouldSuppressDefaultForCheaperOption
    );
  const lateObservedCorridorRecoveryCandidate = Boolean(
    opts.enableLateObservedCorridorRecovery &&
    predictedDefault &&
    totalHistoryVisits >= opts.lateObservedCorridorRecoveryMinHistoryVisits &&
    scored.length > 0 &&
    scored.length <= opts.lateObservedCorridorRecoveryMaxCandidateCount &&
    predictedDefault.alongTrack >= effectiveMinTriggerDistanceMeters &&
    predictedDefault.alongTrack <= opts.lateObservedCorridorRecoveryMaxDistanceMeters &&
    fuelNeedScore >= opts.lateObservedCorridorRecoveryMinFuelNeed &&
    (tripFuelIntentScore - tripFuelIntentThreshold) >= opts.lateObservedCorridorRecoveryMinTripFuelIntentSurplus &&
    (predictedDefault.intentEvidence || 0) >= opts.lateObservedCorridorRecoveryMinIntentEvidence &&
    (predictedDefault.effectiveDestinationProbability || 0) >= opts.lateObservedCorridorRecoveryMinEffectiveProbability &&
    (
      (predictedDefault.contextualObservedConversionRate || 0) >= opts.lateObservedCorridorRecoveryMinContextualObservedConversionRate ||
      (predictedDefault.observedConversionRate || 0) >= opts.lateObservedCorridorRecoveryMinObservedConversionRate
    ) &&
    (
      (predictedDefault.visitShare || 0) >= opts.lateObservedCorridorRecoveryMinVisitShare ||
      (predictedDefault.routeHabitShare || 0) >= opts.lateObservedCorridorRecoveryMinRouteHabitShare
    ) &&
    (predictedDefault.observedSkipScore || 0) <= opts.lateObservedCorridorRecoveryMaxObservedSkip &&
    predictedDefaultEstimatedSavings >= opts.lateObservedCorridorRecoveryMinVisibleSavings &&
    !shouldSuppressDefaultForCheaperOption
  );
  const routeHabitLowNeedRecoveryCandidate = Boolean(
      !lowSpecificityColdStart &&
      !isHighwayCruise &&
      predictedDefault &&
      scored.length >= opts.routeHabitLowNeedRecoveryMinCandidateCount &&
      scored.length <= opts.routeHabitLowNeedRecoveryMaxCandidateCount &&
      (predictedDefault.routeHabitShare || 0) >= opts.routeHabitLowNeedRecoveryMinRouteHabitShare &&
      (predictedDefault.visitShare || 0) >= opts.routeHabitLowNeedRecoveryMinVisitShare &&
      (predictedDefault.contextualObservedConversionRate || 0) >= opts.routeHabitLowNeedRecoveryMinContextualObservedConversionRate &&
      tripFuelIntentScore >= opts.routeHabitLowNeedRecoveryMinTripFuelIntentScore &&
      fuelNeedScore <= opts.routeHabitLowNeedRecoveryMaxFuelNeed &&
      (predictedDefault.effectiveDestinationProbability || 0) >= opts.routeHabitLowNeedRecoveryMinEffectiveProbability &&
      (predictedDefault.observedSkipScore || 0) <= opts.routeHabitLowNeedRecoveryMaxObservedSkip &&
      !shouldSuppressDefaultForCheaperOption
    );
  const stableLearnedCorridorCandidate = Boolean(
      !lowSpecificityColdStart &&
      !isHighwayCruise &&
      predictedDefault &&
      scored.length === 1 &&
      historyStrength >= 0.20 &&
      totalHistoryVisits >= opts.stableLearnedCorridorMinHistoryVisits &&
      predictedDefault.alongTrack >= Math.max(1200, effectiveMinTriggerDistanceMeters - 250) &&
      predictedDefault.alongTrack <= opts.stableLearnedCorridorMaxDistanceMeters &&
      fuelNeedScore >= opts.stableLearnedCorridorMinFuelNeed &&
      (tripFuelIntentScore - tripFuelIntentThreshold) >= opts.stableLearnedCorridorMinTripFuelIntentSurplus &&
      (predictedDefault.intentEvidence || 0) >= opts.stableLearnedCorridorMinIntentEvidence &&
      (predictedDefault.effectiveDestinationProbability || 0) >= opts.stableLearnedCorridorMinEffectiveProbability &&
      (predictedDefault.visitShare || 0) >= opts.stableLearnedCorridorMinVisitShare &&
      (predictedDefault.routeHabitShare || 0) >= opts.stableLearnedCorridorMinRouteHabitShare &&
      (predictedDefault.observedBehaviorStrength || 0) >= opts.stableLearnedCorridorMinObservedBehaviorStrength &&
      (
        (predictedDefault.contextualObservedConversionRate || 0) >= opts.stableLearnedCorridorMinContextualObservedConversionRate ||
        (predictedDefault.observedConversionRate || 0) >= opts.stableLearnedCorridorMinObservedConversionRate
      ) &&
      (predictedDefault.observedSkipScore || 0) <= opts.stableLearnedCorridorMaxObservedSkip &&
      !shouldSuppressDefaultForCheaperOption
    );
    const minimumProbability = strongObservedRoutineEligible
      ? opts.strongObservedRoutineMinProbability
      : effectiveSmallCandidateObservedRoutineEligible
      ? opts.smallCandidateObservedRoutineMinProbability
      : stableLearnedCorridorCandidate
      ? opts.stableLearnedCorridorMinEffectiveProbability
      : routeHabitLowNeedRecoveryCandidate
      ? opts.routeHabitLowNeedRecoveryMinEffectiveProbability
      : skipDominatedColdStartDefaultOverride
      ? opts.skipDominatedColdStartSupportedMinProbability
      : highFuelObservedLowSpecificityCandidate
      ? opts.highFuelObservedLowSpecificityMinEffectiveProbability
      : valueDrivenLowSpecificityCandidate
      ? opts.valueDrivenLowSpecificityMinEffectiveProbability
      : highFuelCorridorRecoveryCandidate
      ? opts.highFuelCorridorRecoveryMinEffectiveProbability
      : observedCorridorCaptureCandidate
      ? opts.observedCorridorCaptureMinEffectiveProbability
      : lateObservedCorridorRecoveryCandidate
      ? opts.lateObservedCorridorRecoveryMinEffectiveProbability
      : supportedLowSpecificityCandidate
      ? opts.supportedLowSpecificityMinEffectiveProbability
      : strongObservedPatternCandidate
      ? 0.26
      : historyStrength >= 0.20
      ? Math.max(0.52, opts.triggerThreshold - 0.04)
      : opts.coldStartThreshold;
    if (
      isHighwayCruise &&
      historyStrength < 0.20 &&
      scored.length < 2 &&
      predictedDefault.alongTrack > 6000
    ) {
      return null;
    }
    const dominanceFactor = clamp(leadMargin / Math.max(opts.coldStartLeadMargin, 0.01), 0, 1);
    const pathFactor = clamp(1 - predictedDefault.crossTrack / opts.corridorHalfWidthMeters, 0, 1);
    const urgencyFactor = clamp(urgency / 0.65, 0, 1);
    const earlyFactor = clamp(predictedDefault.alongTrack / effectiveProjectionDistance, 0, 1);
    const liveIntentFactor = clamp(predictedDefault.intentEvidence, 0, 1);
    const confidence = clamp(
      predictedDefault.effectiveDestinationProbability * 0.24 +
      predictedDefault.coldStartScore * 0.18 +
      pathFactor * 0.14 +
      dominanceFactor * 0.10 +
      liveIntentFactor * 0.24 +
      urgencyFactor * 0.06 +
      earlyFactor * 0.04,
      0,
      1
    );
    const effectivePredictedStopConfidence = strongObservedRoutineEligible
      ? Math.max(confidence, strongObservedRoutineConfidence)
      : effectiveSmallCandidateObservedRoutineEligible
      ? Math.max(confidence, smallCandidateObservedRoutineConfidence)
      : confidence;
    if (lowSpecificityColdStart) {
      const coldStartBrandValueSignal = (
        predictedBrandAffinity >= 0.45 &&
        (predictedDefault.valueScore || 0) >= opts.lowSpecificityColdStartBrandValueFloor
      );
      const mediumFuelNeed = fuelNeedScore >= opts.fuelNeedMediumThreshold;
      const lowSpecificityBlocked = (
        ((!coldStartBrandValueSignal && !mediumFuelNeed) && !singleCandidateRoutineFallbackAllowed) ||
        predictedDefault.alongTrack > opts.lowSpecificityColdStartMaxDistanceMeters ||
        tripFuelIntentScore < (tripFuelIntentThreshold + opts.lowSpecificityColdStartIntentBuffer - (mediumFuelNeed ? opts.lowSpecificityFuelNeedBuffer : 0)) ||
        Math.max(predictedDefault.intentEvidence, fuelNeedScore) < (mediumFuelNeed ? opts.lowSpecificityColdStartMinIntentEvidence - 0.06 : opts.lowSpecificityColdStartMinIntentEvidence) ||
        (
          effectivePredictedStopConfidence < Math.max(
            strongObservedRoutineEligible
              ? opts.strongObservedRoutineMinConfidence
              : effectiveSmallCandidateObservedRoutineEligible
              ? opts.smallCandidateObservedRoutineMinConfidence
              : supportedLowSpecificityCandidate
              ? opts.supportedLowSpecificityMinConfidence
              : strongObservedPatternCandidate
              ? Math.max(opts.observedPatternMinConfidence, opts.triggerThreshold - 0.04)
              : opts.triggerThreshold,
            opts.lowSpecificityColdStartMinConfidence
          ) &&
          !singleCandidateRoutineFallbackAllowed
        )
      );
      if (
        lowSpecificityBlocked &&
        !strongObservedPatternCandidate &&
        !strongObservedRoutineEligible &&
        !effectiveSmallCandidateObservedRoutineEligible &&
        !highFuelObservedLowSpecificityCandidate &&
        !valueDrivenLowSpecificityCandidate &&
        !lateObservedCorridorRecoveryCandidate &&
        !supportedLowSpecificityCandidate
      ) {
        return suppressRecommendation('predicted_stop_low_specificity_blocked', predictedDefault, {
          strongObservedPatternCandidate,
          strongObservedRoutineEligible,
          smallCandidateObservedRoutineEligible: effectiveSmallCandidateObservedRoutineEligible,
          highFuelObservedLowSpecificityCandidate,
          valueDrivenLowSpecificityCandidate,
          lateObservedCorridorRecoveryCandidate,
          supportedLowSpecificityCandidate,
        });
      }
    }
    const confidenceFloor = strongObservedRoutineEligible
      ? opts.strongObservedRoutineMinConfidence
      : effectiveSmallCandidateObservedRoutineEligible
      ? opts.smallCandidateObservedRoutineMinConfidence
      : stableLearnedCorridorCandidate
      ? opts.stableLearnedCorridorMinConfidence
      : routeHabitLowNeedRecoveryCandidate
      ? opts.routeHabitLowNeedRecoveryMinConfidence
      : skipDominatedColdStartDefaultOverride
      ? opts.skipDominatedColdStartSupportedMinConfidence
      : highFuelObservedLowSpecificityCandidate
      ? opts.highFuelObservedLowSpecificityMinConfidence
      : valueDrivenLowSpecificityCandidate
      ? opts.valueDrivenLowSpecificityMinConfidence
      : highFuelCorridorRecoveryCandidate
      ? opts.highFuelCorridorRecoveryMinConfidence
      : observedCorridorCaptureCandidate
      ? opts.observedCorridorCaptureMinConfidence
      : lateObservedCorridorRecoveryCandidate
      ? opts.lateObservedCorridorRecoveryMinConfidence
      : supportedLowSpecificityCandidate
      ? opts.supportedLowSpecificityMinConfidence
      : strongObservedPatternCandidate
      ? Math.max(opts.observedPatternMinConfidence, opts.triggerThreshold - 0.04)
      : opts.triggerThreshold;
    const learnedPredictedStop = Boolean(
      historyStrength >= 0.20 ||
      strongObservedPatternCandidate ||
      strongObservedRoutineEligible ||
      effectiveSmallCandidateObservedRoutineEligible ||
      routeHabitLowNeedRecoveryCandidate ||
      highFuelObservedLowSpecificityCandidate ||
      valueDrivenLowSpecificityCandidate ||
      highFuelCorridorRecoveryCandidate ||
      observedCorridorCaptureCandidate ||
      lateObservedCorridorRecoveryCandidate ||
      (predictedDefault.routeHabitShare || 0) >= opts.routeHabitObservedRoutineMinShare
    );
    const valueDrivenRoadtripColdStartGuard = Boolean(
      opts.enableValueDrivenRoadtripColdStartGuard &&
      valueDrivenLowSpecificityCandidate &&
      totalHistoryVisits >= opts.valueDrivenRoadtripColdStartGuardMinHistoryVisits &&
      scored.length > 0 &&
      scored.length <= opts.valueDrivenRoadtripColdStartMaxCandidateCount &&
      tripDemandPressure >= opts.valueDrivenRoadtripColdStartMinTripDemandPressure &&
      (predictedDefault.alongTrack || 0) >= opts.valueDrivenRoadtripColdStartMinAlongTrack &&
      Math.max(
        predictedDefault.visitShare || 0,
        predictedDefault.routeHabitShare || 0,
        predictedDefault.routeObservedSupport || 0,
        predictedDefault.observedBehaviorStrength || 0,
        predictedDefault.contextualObservedConversionRate || 0,
        predictedDefault.observedConversionRate || 0
      ) <= opts.valueDrivenRoadtripColdStartMaxLearnedSupport &&
      (predictedDefault.observedSkipScore || 0) >= opts.valueDrivenRoadtripColdStartMinObservedSkip
    );
    if (valueDrivenRoadtripColdStartGuard) {
      return suppressRecommendation('predicted_stop_value_driven_roadtrip_guard', predictedDefault);
    }
    if (predictedDefault.effectiveDestinationProbability >= minimumProbability && effectivePredictedStopConfidence >= confidenceFloor) {
      return finalizeRecommendation({
        stationId: predictedDefault.station.stationId,
        type: learnedPredictedStop ? 'predicted_stop' : 'cold_start_best_value',
        confidence: effectivePredictedStopConfidence,
        reason: strongObservedRoutineEligible
          ? `Observed strong routine stop ahead (${Math.round(effectivePredictedStopConfidence * 100)}% confidence)`
          : effectiveSmallCandidateObservedRoutineEligible
          ? `Observed routine stop ahead (${Math.round(effectivePredictedStopConfidence * 100)}% confidence)`
          : stableLearnedCorridorCandidate
          ? `Predicted stop (stable corridor match)`
          : routeHabitLowNeedRecoveryCandidate
          ? `Predicted stop (${Math.round(predictedDefault.effectiveDestinationProbability * 100)}% match)`
          : highFuelObservedLowSpecificityCandidate
          ? `Predicted stop (${Math.round(predictedDefault.effectiveDestinationProbability * 100)}% match)`
          : highFuelCorridorRecoveryCandidate
          ? `Predicted stop (high-fuel corridor recovery)`
          : observedCorridorCaptureCandidate
          ? `Predicted stop (observed corridor capture)`
          : lateObservedCorridorRecoveryCandidate
          ? `Predicted stop (late observed corridor recovery)`
          : valueDrivenLowSpecificityCandidate
          ? `High-value stop ahead (${Math.round(effectivePredictedStopConfidence * 100)}% confidence, ${Math.round(predictedDefault.alongTrack)}m out)`
          : supportedLowSpecificityCandidate
          ? `Viable stop ahead (${Math.round(effectivePredictedStopConfidence * 100)}% confidence, ${Math.round(predictedDefault.alongTrack)}m out)`
          : historyStrength >= 0.20
          ? `Predicted stop (${Math.round(predictedDefault.effectiveDestinationProbability * 100)}% match)`
          : `Best stop ahead (${Math.round(predictedDefault.effectiveDestinationProbability * 100)}% fit, ${Math.round(predictedDefault.alongTrack)}m out)`,
        forwardDistance: predictedDefault.alongTrack,
        predictedDefault: predictedDefault.station.stationId,
        savings: computeCandidateEstimatedSavings(predictedDefault),
      }, predictedDefault);
    }
    if (!allowUrgentHighwayFallback) {
      return suppressRecommendation('predicted_stop_below_probability_or_confidence', predictedDefault, {
        minimumProbability,
        confidenceFloor,
        effectivePredictedStopConfidence,
        effectiveDestinationProbability: predictedDefault.effectiveDestinationProbability,
        strongObservedPatternCandidate,
        strongObservedRoutineEligible,
        smallCandidateObservedRoutineEligible: effectiveSmallCandidateObservedRoutineEligible,
        stableLearnedCorridorCandidate,
        routeHabitLowNeedRecoveryCandidate,
        highFuelObservedLowSpecificityCandidate,
        valueDrivenLowSpecificityCandidate,
        highFuelCorridorRecoveryCandidate,
        observedCorridorCaptureCandidate,
        lateObservedCorridorRecoveryCandidate,
        supportedLowSpecificityCandidate,
      });
    }
    if (typeof opts.onRecommendationSuppressed === 'function') {
      opts.onRecommendationSuppressed({
        reason: 'predicted_stop_highway_fallback_to_urgent',
        candidateStationId: predictedDefault?.station?.stationId || null,
        predictedDefaultStationId: predictedDefault?.station?.stationId || null,
        decisionSnapshot: baseDecisionSnapshot,
        minimumProbability,
        confidenceFloor,
        effectivePredictedStopConfidence,
        effectiveDestinationProbability: predictedDefault.effectiveDestinationProbability,
      });
    }
  }

  if (
    historyRecoveryEligible &&
    predictedDefault &&
    !shouldSuppressDefaultForCheaperOption &&
    historyRecoveryConfidence >= Math.max(opts.historyRecoveryMinConfidence, opts.triggerThreshold - 0.18)
  ) {
    return finalizeRecommendation({
      stationId: predictedDefault.station.stationId,
      type: 'history_recovery_stop',
      confidence: historyRecoveryConfidence,
      reason: `History-backed stop ahead (${Math.round(historyRecoveryConfidence * 100)}% confidence)`,
      forwardDistance: predictedDefault.alongTrack,
      predictedDefault: predictedDefault.station.stationId,
      savings: computeCandidateEstimatedSavings(predictedDefault),
    }, predictedDefault);
  }

  const weakContextualHistoryMode = Boolean(
    predictedDefault &&
    historyStrength >= 0.20 &&
    historyStrength < 0.38 &&
    timePatternStrength < 0.20 &&
    (predictedDefault.historyContextMatch || 0) < 0.38 &&
    profileValueSeekingScore >= 0.40
  );

  if ((historyStrength < 0.20 || weakContextualHistoryMode) && scored.length >= 2) {
    const coldStartRanked = [...scored]
      .filter(candidate => candidate.alongTrack >= effectiveMinTriggerDistanceMeters)
      .map(candidate => {
        const pathFit = clamp(1 - candidate.crossTrack / opts.corridorHalfWidthMeters, 0, 1);
        return {
          ...candidate,
          coldStartChoiceScore: clamp(
            (candidate.coldStartScore * 0.46) +
            ((candidate.valueScore || 0) * 0.24) +
            ((candidate.intentEvidence || 0) * 0.20) +
            (pathFit * 0.10),
            0,
            1
          ),
        };
      })
      .sort((a, b) => b.coldStartChoiceScore - a.coldStartChoiceScore);
    const bestColdStart = coldStartRanked[0] || null;
    const nextColdStart = coldStartRanked[1] || null;
      if (bestColdStart) {
      const bestColdStartLowSpecificity = (
        timePatternStrength < 0.20 &&
        fuelNeedScore < 0.88 &&
        !isHighwayCruise
      );
      const coldStartLead = bestColdStart.coldStartChoiceScore - (nextColdStart?.coldStartChoiceScore || 0);
      const coldStartNetAdvantage = nextColdStart
        ? Math.max(0, (nextColdStart.netStationCost || 0) - (bestColdStart.netStationCost || 0))
        : 0;
      const coldStartConfidence = clamp(
        (bestColdStart.coldStartScore * 0.30) +
        ((bestColdStart.intentEvidence || 0) * 0.24) +
        ((bestColdStart.valueScore || 0) * 0.20) +
        (clamp(coldStartLead / 0.10, 0, 1) * 0.16) +
        (clamp(coldStartNetAdvantage / 0.20, 0, 1) * 0.10),
        0,
        1
      );
      const coldStartLeadFloor = weakContextualHistoryMode
        ? Math.max(0.02, opts.minColdStartBranchLead - 0.03)
        : Math.max(opts.coldStartLeadMargin, opts.minColdStartBranchLead);
      const coldStartValueEdgeFloor = weakContextualHistoryMode
        ? Math.max(0.10, opts.minColdStartBranchValueEdge - 0.05)
        : opts.minColdStartBranchValueEdge;
      const historyObservedNegative = (
        totalHistoryVisits > 0 &&
        (bestColdStart.observedSkipScore || 0) >= 0.22 &&
        (bestColdStart.contextualObservedConversionRate || 0) <= 0.22
      );
      const coldStartEligible = (
        tripFuelIntentScore >= Math.max(
          isHighwayCruise ? opts.minColdStartBranchTripFuelIntentHighway : opts.minColdStartBranchTripFuelIntent,
          weakContextualHistoryMode ? (tripFuelIntentThreshold - 0.04) : tripFuelIntentThreshold
        ) &&
        bestColdStart.coldStartScore >= opts.coldStartThreshold &&
        coldStartLead >= coldStartLeadFloor &&
        (
          coldStartNetAdvantage >= opts.minPriceSavingsPerGal ||
          (bestColdStart.valueScore || 0) >= ((nextColdStart?.valueScore || 0) + coldStartValueEdgeFloor)
        ) &&
        coldStartConfidence >= (weakContextualHistoryMode ? (opts.triggerThreshold - 0.04) : opts.triggerThreshold)
      );
      if (
        historyStrength < 0.20 &&
        !isHighwayCruise &&
        fuelNeedScore < 0.80 &&
        tripDemandPressure < 0.14
      ) {
        return null;
      }
      if (historyObservedNegative) {
        if (
          fuelNeedScore < 0.88 ||
          tripFuelIntentScore < (tripFuelIntentThreshold + 0.16) ||
          coldStartNetAdvantage < Math.max(0.14, opts.minPriceSavingsPerGal + 0.04) ||
          coldStartConfidence < (opts.triggerThreshold + 0.08)
        ) {
          return null;
        }
      }
      if (bestColdStartLowSpecificity) {
        const coldStartBrandValueSignal = (
          (bestColdStart.brandAffinity || 0) >= 0.45 &&
          (bestColdStart.valueScore || 0) >= opts.lowSpecificityColdStartBrandValueFloor
        );
        const mediumFuelNeed = fuelNeedScore >= opts.fuelNeedMediumThreshold;
        if (
          (!coldStartBrandValueSignal && !mediumFuelNeed) ||
          bestColdStart.alongTrack > opts.lowSpecificityColdStartMaxDistanceMeters ||
          tripDemandPressure < 0.18 ||
          tripFuelIntentScore < (tripFuelIntentThreshold + opts.lowSpecificityColdStartIntentBuffer - (mediumFuelNeed ? opts.lowSpecificityFuelNeedBuffer : 0)) ||
          Math.max(bestColdStart.intentEvidence || 0, fuelNeedScore) < (mediumFuelNeed ? opts.lowSpecificityColdStartMinIntentEvidence - 0.06 : opts.lowSpecificityColdStartMinIntentEvidence) ||
          coldStartConfidence < Math.max(opts.triggerThreshold, opts.lowSpecificityColdStartMinConfidence)
        ) {
          return null;
        }
      }
      if (coldStartEligible) {
        return finalizeRecommendation({
          stationId: bestColdStart.station.stationId,
          type: 'cold_start_best_value',
          confidence: coldStartConfidence,
          reason: `Best stop ahead (${Math.round(bestColdStart.coldStartChoiceScore * 100)}% fit, ${Math.round(bestColdStart.alongTrack)}m out)`,
          forwardDistance: bestColdStart.alongTrack,
          predictedDefault: bestColdStart.station.stationId,
          savings: computeCandidateEstimatedSavings(bestColdStart),
        }, bestColdStart);
      }
    }
  }

  const bestByValue = [...scored].sort((left, right) =>
    (right.valueScore || 0) - (left.valueScore || 0) ||
    (right.intentEvidence || 0) - (left.intentEvidence || 0)
  )[0] || null;
  const runnerUpByValue = [...scored].sort((left, right) =>
    (right.valueScore || 0) - (left.valueScore || 0) ||
    (right.intentEvidence || 0) - (left.intentEvidence || 0)
  )[1] || null;
  if (bestByValue && bestByValue.alongTrack >= effectiveMinTriggerDistanceMeters) {
    const valueEdge = (bestByValue.valueScore || 0) - (runnerUpByValue?.valueScore || 0);
    const netCostAdvantage = runnerUpByValue
      ? Math.max(0, (runnerUpByValue.netStationCost || 0) - (bestByValue.netStationCost || 0))
      : 0;
    const contextualHistorySupport = Math.max(
      bestByValue.contextualHistoryScore || 0,
      bestByValue.historyContextMatch || 0
    );
    const profileAlignedValueSupport = Math.max(
      bestByValue.brandAffinity || 0,
      profileValueSeekingScore
    );
    const opportunisticIntentSupport = clamp(
      (tripFuelIntentScore * 0.34) +
      ((bestByValue.intentEvidence || 0) * 0.24) +
      ((bestByValue.valueScore || 0) * 0.20) +
      (profileAlignedValueSupport * 0.14) +
      (contextualHistorySupport * 0.08),
      0,
      1
    );
    const opportunisticValueEligible = (
      fuelNeedScore < opts.fuelNeedHighThreshold &&
      Math.max(profileValueSeekingScore, opportunisticFillScore, bestByValue.brandAffinity || 0) >= 0.45 &&
      (bestByValue.valueScore || 0) >= 0.72 &&
      valueEdge >= 0.12 &&
      netCostAdvantage >= Math.max(0.08, opts.minPriceSavingsPerGal) &&
      bestByValue.alongTrack <= (isHighwayCruise ? 11_000 : 6_500) &&
      tripFuelIntentScore >= Math.max(0.30, tripFuelIntentThreshold - 0.08) &&
      (bestByValue.intentEvidence || 0) >= 0.48 &&
      (
        historyStrength < 0.20 ||
        contextualHistorySupport >= 0.18 ||
        (bestByValue.brandAffinity || 0) >= 0.45
      ) &&
      opportunisticIntentSupport >= Math.max(opts.triggerThreshold - 0.08, 0.44)
    );
    if (opportunisticValueEligible) {
      return finalizeRecommendation({
        stationId: bestByValue.station.stationId,
        type: 'predicted_stop',
        confidence: opportunisticIntentSupport,
        reason: `High-value stop ahead (${Math.round(opportunisticIntentSupport * 100)}% confidence, ${Math.round(bestByValue.alongTrack)}m out)`,
        forwardDistance: bestByValue.alongTrack,
        predictedDefault: bestByValue.station.stationId,
        savings: netCostAdvantage,
        accessPenaltyPrice: bestByValue.accessPenaltyPrice || 0,
        stationSide: (bestByValue.signedCrossTrack || 0) > 0 ? 'left' : 'right',
      }, bestByValue);
    }
  }

  if (scored.length === 1) {
    const onlyCandidate = scored[0];
    const captureScore = clamp(Number(onlyCandidate?.physicalFeatures?.captureScore) || 0, 0, 1);
    const singleCandidateConfidence = clamp(
      (onlyCandidate.physicalIntentScore * 0.40) +
      (captureScore * 0.22) +
      ((onlyCandidate.intentEvidence || 0) * 0.18) +
      (fuelNeedScore * 0.12) +
      ((onlyCandidate.valueScore || 0) * 0.08),
      0,
      1
    );
    if (
      fuelNeedScore >= opts.fuelNeedMediumThreshold &&
      onlyCandidate.alongTrack >= effectiveMinTriggerDistanceMeters &&
      onlyCandidate.alongTrack <= opts.singleCandidateTurnInMaxDistanceMeters &&
      onlyCandidate.physicalIntentScore >= opts.singleCandidateTurnInMinPhysicalIntent &&
      captureScore >= opts.singleCandidateTurnInMinCapture &&
      singleCandidateConfidence >= Math.max(opts.triggerThreshold, opts.singleCandidateTurnInMinConfidence)
    ) {
      return finalizeRecommendation({
        stationId: onlyCandidate.station.stationId,
        type: historyStrength >= 0.20 ? 'predicted_stop' : 'cold_start_best_value',
        confidence: singleCandidateConfidence,
        reason: `Likely turn-in stop (${Math.round(singleCandidateConfidence * 100)}% confidence, ${Math.round(onlyCandidate.alongTrack)}m out)`,
        forwardDistance: onlyCandidate.alongTrack,
        predictedDefault: onlyCandidate.station.stationId,
        savings: computeCandidateEstimatedSavings(onlyCandidate),
      }, onlyCandidate);
    }
  }

  const rankedByTurnInCommitment = [...scored]
    .map(candidate => ({
      ...candidate,
      turnInCommitmentScore: computeTurnInCommitmentScore(candidate),
    }))
    .sort((a, b) =>
      (b.turnInCommitmentScore || 0) - (a.turnInCommitmentScore || 0) ||
      (b.physicalIntentScore || 0) - (a.physicalIntentScore || 0)
    );
  const turnInLeader = rankedByTurnInCommitment[0] || null;
  const turnInRunnerUp = rankedByTurnInCommitment[1] || null;
  if (turnInLeader) {
    const turnInCapture = clamp(Number(turnInLeader?.physicalFeatures?.captureScore) || 0, 0, 1);
    const turnInApproach = clamp(Number(turnInLeader?.physicalFeatures?.approachScore) || 0, 0, 1);
    const turnInPath = clamp(Number(turnInLeader?.physicalFeatures?.pathScore) || 0, 0, 1);
    const turnInDecel = clamp(Number(turnInLeader?.physicalFeatures?.decelScore) || 0, 0, 1);
    const turnInDominance = clamp(
      (turnInLeader.turnInCommitmentScore || 0) - (turnInRunnerUp?.turnInCommitmentScore || 0),
      0,
      1
    );
    const historyStrengthSupport = Math.max(
      historyStrength,
      Number(turnInLeader.historyStrength) || 0
    );
    const historyOrNeedSupportsTurnIn = (
      fuelNeedScore >= opts.turnInCommitmentMinFuelNeed ||
      (
        fuelNeedScore >= opts.turnInCommitmentHistoryAssistFuelNeed &&
        historyStrengthSupport >= opts.turnInCommitmentMinHistoryStrength
      )
    );
    const turnInValueFloor = isHighwayCruise
      ? opts.turnInCommitmentMinValueScoreHighway
      : opts.turnInCommitmentMinValueScoreCity;
    if (
      historyOrNeedSupportsTurnIn &&
      turnInLeader.alongTrack >= effectiveMinTriggerDistanceMeters &&
      turnInLeader.alongTrack <= opts.turnInCommitmentMaxDistanceMeters &&
      turnInLeader.crossTrack <= opts.turnInCommitmentMaxCrossTrackMeters &&
      turnInLeader.physicalIntentScore >= opts.turnInCommitmentMinPhysicalIntent &&
      turnInLeader.turnInCommitmentScore >= opts.turnInCommitmentMinScore &&
      turnInApproach >= opts.turnInCommitmentMinApproach &&
      turnInPath >= opts.turnInCommitmentMinPath &&
      turnInDominance >= opts.turnInCommitmentMinDominance &&
      (turnInLeader.valueScore || 0) >= turnInValueFloor &&
      (
        isHighwayCruise
          ? turnInDecel >= opts.turnInCommitmentMinDecel
          : turnInCapture >= opts.turnInCommitmentMinCapture
      )
    ) {
      const commitmentConfidence = clamp(
        (turnInLeader.turnInCommitmentScore * 0.62) +
        (Math.max(fuelNeedScore, turnInLeader.historyStrength || 0) * 0.18) +
        (turnInDominance * 0.12) +
        ((turnInLeader.valueScore || 0) * 0.08),
        0,
        1
      );
      if (commitmentConfidence >= opts.triggerThreshold) {
        return finalizeRecommendation({
          stationId: turnInLeader.station.stationId,
          type: 'turn_in_commitment',
          confidence: commitmentConfidence,
          reason: `Likely committed turn-in (${Math.round(commitmentConfidence * 100)}% confidence, ${Math.round(turnInLeader.alongTrack)}m out)`,
          forwardDistance: turnInLeader.alongTrack,
          predictedDefault: turnInLeader.station.stationId,
          savings: computeCandidateEstimatedSavings(turnInLeader),
        }, turnInLeader);
      }
    }
  }

  // Urgent-any mode: tank is near-empty, any station on the corridor is good.
  if (urgency >= opts.urgencyOnlyThreshold && isHighwayCruise) {
    // In urgent highway mode we still want the best viable value on-route,
    // not simply the very first station encountered.
    const sorted = [...scored].sort((a, b) => {
      const pa = Number.isFinite(Number(a.netStationCost))
        ? Number(a.netStationCost)
        : ((a.station.price || 99) + (a.alongTrack / 50000));
      const pb = Number.isFinite(Number(b.netStationCost))
        ? Number(b.netStationCost)
        : ((b.station.price || 99) + (b.alongTrack / 50000));
      return pa - pb || (a.alongTrack - b.alongTrack);
    });
    const pick = sorted[0];
    const urgentCityGuard = (
      !isHighwayCruise &&
      (
        urgency < 0.9 ||
        pick?.coldStartScore < Math.max(0.62, opts.coldStartThreshold + 0.10) ||
        leadMargin < Math.max(0.08, opts.coldStartLeadMargin)
      )
    );
    if (pick && !urgentCityGuard && (isHighwayCruise || pick.coldStartScore >= opts.coldStartThreshold - 0.08)) {
      const confidence = clamp(
        0.25 +
        (urgency * 0.42) +
        (pick.coldStartScore * 0.18) +
        (isHighwayCruise ? 0.10 : 0),
        0,
        1
      );
      if (confidence >= opts.triggerThreshold) {
        return finalizeRecommendation({
          stationId: pick.station.stationId,
          type: 'urgent_any',
          confidence,
          reason: `Low fuel — station ${Math.round(pick.alongTrack)}m ahead`,
          forwardDistance: pick.alongTrack,
          savings: 0,
        }, pick);
      }
    }
  }

  return null;
}

module.exports = { recommend };
