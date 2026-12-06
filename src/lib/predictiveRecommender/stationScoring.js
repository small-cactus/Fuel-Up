const {
  computeHistoryScore,
  computeContextualHistoryScore,
  computeHistoryContextMatch,
  computeTimePatternScore,
} = require('../userFuelingProfile.js');
const {
  computeRouteHabitShareForKeys,
  computeRouteStationObservedMetricsForKeys,
} = require('../routeHabit.js');
const { DEFAULT_OPTIONS } = require('./options.js');
const { smoothstep, clamp } = require('./math.js');
const { isPeakTrafficTime } = require('./tripContext.js');

function computeAccessPenaltyPrice(candidate, opts, nowMs, isHighwayCruise) {
  if (!candidate) return 0;
  const routeApproachPenalty = Number(candidate?.station?.routeApproach?.maneuverPenaltyPrice);
  if (Number.isFinite(routeApproachPenalty)) {
    return Math.max(0, routeApproachPenalty);
  }
  const peakTraffic = isPeakTrafficTime(nowMs);
  const isLeftSide = Number(candidate.signedCrossTrack) > 0;
  const crossTrack = Math.abs(Number(candidate.crossTrack) || 0);
  const alongTrack = Number(candidate.alongTrack) || 0;

  let penalty = 0;
  if (isLeftSide) {
    penalty += peakTraffic ? opts.leftTurnPenaltyPeak : opts.leftTurnPenaltyOffPeak;
    if (peakTraffic && alongTrack <= 2600) penalty += opts.nearLeftTurnPenaltyPeak;
    if (peakTraffic && crossTrack >= 170) penalty += opts.medianCrossPenaltyPeak;
    if (peakTraffic && alongTrack <= 1700 && crossTrack >= 120) penalty += opts.uTurnLikePenaltyPeak;
  } else {
    penalty -= opts.accessBonusRightSide;
  }

  if (isHighwayCruise && crossTrack >= 140) {
    penalty += opts.highwayExitPenalty;
  }

  return Math.max(0, penalty);
}

function computeNetStationCost(candidate, opts, isHighwayCruise) {
  const stationBasePrice = Number.isFinite(Number(candidate?.station?.effectivePrice))
    ? Number(candidate.station.effectivePrice)
    : Number(candidate?.station?.price);
  if (!candidate || !candidate.station || !Number.isFinite(stationBasePrice)) {
    return Number.POSITIVE_INFINITY;
  }
  const alongTrackDivisor = isHighwayCruise ? 400000 : 50000;
  const crossTrackDivisor = isHighwayCruise ? 15000 : 7000;
  return stationBasePrice +
    ((candidate.alongTrack || 0) / alongTrackDivisor) +
    ((candidate.crossTrack || 0) / crossTrackDivisor);
}

function computeBrandAffinity(station, profile) {
  if (!profile || !station?.brand || !profile.preferredBrands || profile.preferredBrands.length === 0) {
    return 0;
  }
  const stationBrand = String(station.brand || '').toLowerCase();
  const matched = profile.preferredBrands.some(brand => stationBrand.includes(String(brand).toLowerCase()));
  if (!matched) return 0;
  return clamp(0.55 + ((profile.brandLoyalty || 0) * 0.45), 0, 1);
}

function computeProfileValueSeekingScore(profile, stationCatalog = []) {
  if (!profile) return 0;
  const preferredBrands = Array.isArray(profile.preferredBrands) ? profile.preferredBrands : [];
  const catalogByStationId = new Map(
    (stationCatalog || [])
      .filter(station => station?.stationId)
      .map(station => [station.stationId, station])
  );
  const pricedCatalog = [...catalogByStationId.values()]
    .map(station => Number(station?.price))
    .filter(price => Number.isFinite(price))
    .sort((left, right) => left - right);

  let weightedCheapVisitShare = 0;
  let totalVisits = 0;
  for (const entry of profile.visitHistory || []) {
    const visitCount = Number(entry?.visitCount) || 0;
    if (visitCount <= 0) continue;
    totalVisits += visitCount;
    const station = catalogByStationId.get(entry.stationId);
    const price = Number(station?.price);
    if (!Number.isFinite(price) || pricedCatalog.length <= 1) continue;
    const cheaperCount = pricedCatalog.filter(value => value < price).length;
    const cheapness = clamp(1 - (cheaperCount / (pricedCatalog.length - 1)), 0, 1);
    weightedCheapVisitShare += visitCount * cheapness;
  }

  const preferredCheapBrandShare = preferredBrands.length
    ? preferredBrands.filter(brand => {
      const normalizedBrand = String(brand || '').toLowerCase();
      return [...catalogByStationId.values()].some(station => {
        const stationBrand = String(station?.brand || '').toLowerCase();
        const price = Number(station?.price);
        if (!stationBrand.includes(normalizedBrand) || !Number.isFinite(price) || pricedCatalog.length <= 1) {
          return false;
        }
        const cheaperCount = pricedCatalog.filter(value => value < price).length;
        const cheapness = clamp(1 - (cheaperCount / (pricedCatalog.length - 1)), 0, 1);
        return cheapness >= 0.6;
      });
    }).length / preferredBrands.length
    : 0;

  const weightedCheapness = totalVisits > 0 ? (weightedCheapVisitShare / totalVisits) : 0;
  return clamp((weightedCheapness * 0.72) + (preferredCheapBrandShare * 0.28), 0, 1);
}

function computeOpportunisticFillScore(profile, fuelState) {
  const intervalUtilization = fuelState?.avgIntervalMiles
    ? clamp((fuelState?.milesSinceLastFill || 0) / Math.max(1, fuelState.avgIntervalMiles), 0, 2)
    : null;
  const earlyFillBias = intervalUtilization == null
    ? 0
    : clamp(1 - (intervalUtilization / 0.75), 0, 1);
  const fillCount = Array.isArray(profile?.fillUpHistory) ? profile.fillUpHistory.length : 0;
  const fillHistoryConfidence = smoothstep(1, 4, fillCount);
  return clamp((earlyFillBias * 0.55) + (fillHistoryConfidence * 0.15), 0, 1);
}

function computePriceRank(station, stationPool) {
  const prices = (stationPool || [])
    .map(entry => Number(entry?.price))
    .filter(price => Number.isFinite(price))
    .sort((a, b) => a - b);
  if (prices.length === 0 || !Number.isFinite(Number(station?.price))) return 0.5;
  const price = Number(station.price);
  const cheaperCount = prices.filter(value => value < price).length;
  if (prices.length === 1) return 0.5;
  return clamp(1 - (cheaperCount / (prices.length - 1)), 0, 1);
}

function computeColdStartScore(candidate, corridorCandidates, profile, allStations, urgency, projectionDistanceMeters, opts) {
  if (!candidate) return 0;
  const station = candidate.station;
  const corridorStations = (corridorCandidates || []).map(entry => entry.station);
  const globalStations = allStations && allStations.length > 0 ? allStations : corridorStations;
  const pathFit = clamp(1 - (candidate.crossTrack / opts.corridorHalfWidthMeters), 0, 1);
  const brandAffinity = computeBrandAffinity(station, profile);
  const corridorPriceRank = computePriceRank(station, corridorStations);
  const globalPriceRank = computePriceRank(station, globalStations);
  const urgencyBoost = clamp(urgency / 0.75, 0, 1);
  const accessFit = clamp(1 - (candidate.accessPenaltyPrice || 0) / Math.max(0.01, opts.uTurnLikePenaltyPeak), 0, 1);
  const distanceFit = candidate.alongTrack >= opts.minTriggerDistanceMeters
    ? 1 - smoothstep(projectionDistanceMeters * 0.82, projectionDistanceMeters, candidate.alongTrack)
    : 0;

  return clamp(
    (pathFit * 0.20) +
    (corridorPriceRank * 0.14) +
    (globalPriceRank * 0.24) +
    (brandAffinity * 0.20) +
    (accessFit * 0.12) +
    (urgencyBoost * 0.06) +
    (distanceFit * 0.04),
    0,
    1
  );
}

function computeIntentEvidence(candidate, opts, urgency, historyStrength, isHighwayCruise) {
  const physicalIntentScore = clamp(Number(candidate?.physicalIntentScore) || 0, 0, 1);
  const decelSignal = clamp(Number(candidate?.physicalFeatures?.decelScore) || 0, 0, 1);
  const pathSignal = clamp(Number(candidate?.physicalFeatures?.pathScore) || 0, 0, 1);
  const approachSignal = clamp(Number(candidate?.physicalFeatures?.approachScore) || 0, 0, 1);
  const captureSignal = clamp(Number(candidate?.physicalFeatures?.captureScore) || 0, 0, 1);
  const crossTrackFit = clamp(1 - ((Number(candidate?.crossTrack) || 0) / opts.corridorHalfWidthMeters), 0, 1);
  const observedConversionRate = clamp(Number(candidate?.observedConversionRate) || 0, 0, 1);
  const contextualObservedConversionRate = clamp(Number(candidate?.contextualObservedConversionRate) || 0, 0, 1);
  const observedSkipScore = clamp(Number(candidate?.observedSkipScore) || 0, 0, 1);
  const closeDistanceEdge = isHighwayCruise ? opts.strongSpeculativeDistanceMeters + 1500 : opts.strongSpeculativeDistanceMeters;
  const farDistanceEdge = isHighwayCruise ? opts.maxSpeculativeDistanceMeters + 1500 : opts.maxSpeculativeDistanceMeters;
  const distanceSignal = 1 - smoothstep(
    closeDistanceEdge,
    farDistanceEdge,
    Number(candidate?.alongTrack) || 0
  );
  const urgencySignal = clamp(urgency / 0.95, 0, 1);

  return clamp(
    (physicalIntentScore * 0.26) +
    (captureSignal * 0.17) +
    (decelSignal * 0.14) +
    (approachSignal * 0.11) +
    (pathSignal * 0.08) +
    (crossTrackFit * 0.08) +
    (distanceSignal * 0.08) +
    (urgencySignal * 0.04) +
    (Math.min(historyStrength, 0.6) * 0.02) +
    (contextualObservedConversionRate * 0.10) +
    (observedConversionRate * 0.04) -
    (observedSkipScore * 0.14),
    0,
    1
  );
}

function computeObservedBehaviorStrength(candidate) {
  const observedConversionRate = clamp(Number(candidate?.observedConversionRate) || 0, 0, 1);
  const contextualObservedConversionRate = clamp(Number(candidate?.contextualObservedConversionRate) || 0, 0, 1);
  const visitShare = clamp(Number(candidate?.visitShare) || 0, 0, 1);
  const historyContextMatch = clamp(Number(candidate?.historyContextMatch) || 0, 0, 1);
  const exposureContextMatch = clamp(Number(candidate?.exposureContextMatch) || 0, 0, 1);
  const observedSkipScore = clamp(Number(candidate?.observedSkipScore) || 0, 0, 1);
  return clamp(
    (contextualObservedConversionRate * 0.42) +
    (observedConversionRate * 0.18) +
    (visitShare * 0.16) +
    (historyContextMatch * 0.10) +
    (exposureContextMatch * 0.08) +
    (clamp(1 - observedSkipScore, 0, 1) * 0.06) -
    (observedSkipScore * 0.16),
    0,
    1
  );
}

function computeHistoryReliability(candidate) {
  const observedConversionRate = clamp(Number(candidate?.observedConversionRate) || 0, 0, 1);
  const contextualObservedConversionRate = clamp(Number(candidate?.contextualObservedConversionRate) || 0, 0, 1);
  const exposureContextMatch = clamp(Number(candidate?.exposureContextMatch) || 0, 0, 1);
  const observedSkipScore = clamp(Number(candidate?.observedSkipScore) || 0, 0, 1);
  const hasObservedBehavior = (
    observedConversionRate > 0 ||
    contextualObservedConversionRate > 0 ||
    exposureContextMatch > 0 ||
    observedSkipScore > 0
  );
  if (!hasObservedBehavior) {
    return 1;
  }
  return clamp(
    0.32 +
    (contextualObservedConversionRate * 0.48) +
    (observedConversionRate * 0.20) -
    (observedSkipScore * 0.28),
    0.18,
    1
  );
}

function computeTripFuelIntentScore(scoredCandidates, opts, urgency, isHighwayCruise) {
  if (!Array.isArray(scoredCandidates) || scoredCandidates.length === 0) {
    return 0;
  }

  const rankedByIntent = [...scoredCandidates].sort((a, b) =>
    (b.intentEvidence || 0) - (a.intentEvidence || 0)
  );
  const best = rankedByIntent[0] || null;
  const runnerUp = rankedByIntent[1] || null;
  if (!best) {
    return 0;
  }

  const separation = clamp(
    (best.intentEvidence || 0) - (runnerUp?.intentEvidence || 0),
    0,
    1
  );
  const distanceSignal = 1 - smoothstep(
    isHighwayCruise ? opts.maxSpeculativeDistanceMeters + 2000 : opts.maxSpeculativeDistanceMeters,
    isHighwayCruise ? opts.maxProjectionDistanceMeters : opts.maxProjectionDistanceMeters * 0.9,
    Number(best.alongTrack) || 0
  );

  return clamp(
    ((best.intentEvidence || 0) * 0.44) +
    ((best.physicalIntentScore || 0) * 0.18) +
    (clamp(Number(best?.physicalFeatures?.captureScore) || 0, 0, 1) * 0.10) +
    (clamp(Number(best?.physicalFeatures?.approachScore) || 0, 0, 1) * 0.12) +
    (clamp(Number(best?.physicalFeatures?.pathScore) || 0, 0, 1) * 0.08) +
    (clamp(Number(best?.physicalFeatures?.decelScore) || 0, 0, 1) * 0.06) +
    (separation * 0.04) +
    (distanceSignal * 0.02) +
    (clamp(urgency / 0.9, 0, 1) * 0.02) +
    ((isHighwayCruise && urgency >= 0.65) ? 0.05 : 0),
    0,
    1
  );
}

function computeTripFuelIntentThreshold(opts, urgency, historyStrength, isHighwayCruise) {
  const baseThreshold = historyStrength >= 0.2
    ? opts.minTripFuelIntentWithHistory
    : opts.minTripFuelIntentColdStart;
  return clamp(
    baseThreshold - (clamp(urgency, 0, 1) * 0.10) - (isHighwayCruise ? 0.03 : 0),
    0.2,
    0.55
  );
}

function computeTurnInCommitmentScore(candidate) {
  if (!candidate) return 0;
  const physicalIntentScore = clamp(Number(candidate?.physicalIntentScore) || 0, 0, 1);
  const captureScore = clamp(Number(candidate?.physicalFeatures?.captureScore) || 0, 0, 1);
  const approachScore = clamp(Number(candidate?.physicalFeatures?.approachScore) || 0, 0, 1);
  const pathScore = clamp(Number(candidate?.physicalFeatures?.pathScore) || 0, 0, 1);
  const decelScore = clamp(Number(candidate?.physicalFeatures?.decelScore) || 0, 0, 1);
  return clamp(
    (physicalIntentScore * 0.44) +
    (captureScore * 0.18) +
    (approachScore * 0.18) +
    (pathScore * 0.12) +
    (decelScore * 0.08),
    0,
    1
  );
}

function getRouteHabitKeys(station = {}) {
  const simulationKeys = station?.simulationRouteContext?.routeHabitKeys;
  if (Array.isArray(simulationKeys) && simulationKeys.length > 0) {
    return simulationKeys.map(key => String(key || '').trim()).filter(Boolean);
  }
  const routeApproachKeys = station?.routeApproach?.routeHabitKeys;
  if (Array.isArray(routeApproachKeys) && routeApproachKeys.length > 0) {
    return routeApproachKeys.map(key => String(key || '').trim()).filter(Boolean);
  }
  return [];
}

function computeRouteStationHabitShare(profile, station, nowMs) {
  return computeRouteHabitShareForKeys(
    profile?.routeStationHabits,
    getRouteHabitKeys(station),
    station?.stationId,
    nowMs,
  );
}

function computeRouteStationObservedMetrics(profile, station, nowMs) {
  return computeRouteStationObservedMetricsForKeys(
    profile?.routeStationHabits,
    profile?.routeStationExposures,
    getRouteHabitKeys(station),
    station?.stationId,
    nowMs,
  );
}

function computeRouteObservedSupport(candidate = {}) {
  const conversionRate = clamp(Number(candidate?.routeObservedConversionRate) || 0, 0, 1);
  const reliability = clamp(Number(candidate?.routeObservedReliability) || 0, 0, 1);
  const skipScore = clamp(Number(candidate?.routeObservedSkipScore) || 0, 0, 1);
  return clamp(
    conversionRate * (0.55 + (reliability * 0.45)) * clamp(1 - skipScore, 0, 1),
    0,
    1
  );
}

function getCandidateDisplayedPrice(candidate) {
  const effectivePrice = Number(candidate?.station?.effectivePrice ?? candidate?.effectivePrice);
  if (Number.isFinite(effectivePrice) && effectivePrice > 0) {
    return effectivePrice;
  }
  const stationPrice = Number(candidate?.station?.price ?? candidate?.price);
  if (Number.isFinite(stationPrice) && stationPrice > 0) {
    return stationPrice;
  }
  return null;
}

/**
 * Score a candidate station's likelihood of being the user's intended stop.
 * Returns a "destinationProbability" (0-1) that reflects how likely this
 * specific station is the user's normal choice given their history, time of
 * day, brand loyalty, etc. This is independent of physics (physics is handled
 * by the base engine).
 */
function scoreDestinationLikelihood(station, profile, nowMs, context = {}) {
  if (!profile) return 0;
  const historyScore = context.candidate
    ? (Number(context.candidate.genericHistoryScore) || 0)
    : computeHistoryScore(station, profile, nowMs);
  const contextualHistoryScore = context.candidate
    ? (Number(context.candidate.contextualHistoryScore) || 0)
    : computeContextualHistoryScore(station, profile, nowMs, context.historyContext || {});
  const historyContextMatch = context.candidate
    ? (Number(context.candidate.historyContextMatch) || 0)
    : computeHistoryContextMatch(station, profile, nowMs, context.historyContext || {});
  const timePatternScore = context.candidate
    ? (Number(context.candidate.timePatternScore) || 0)
    : computeTimePatternScore(station, profile, nowMs);
  const routeHabitShare = context.candidate
    ? clamp(Number(context.candidate.routeHabitShare) || 0, 0, 1)
    : computeRouteStationHabitShare(profile, station, nowMs);
  const brandAffinity = computeBrandAffinity(station, profile);
  const observedBehaviorStrength = context.candidate
    ? computeObservedBehaviorStrength(context.candidate)
    : 0;
  const observedConversionRate = context.candidate
    ? clamp(Number(context.candidate.observedConversionRate) || 0, 0, 1)
    : 0;
  const contextualObservedConversionRate = context.candidate
    ? clamp(Number(context.candidate.contextualObservedConversionRate) || 0, 0, 1)
    : 0;
  const observedSkipScore = context.candidate
    ? clamp(Number(context.candidate.observedSkipScore) || 0, 0, 1)
    : 0;
  const observedSkipPenalty = clamp(
    observedSkipScore -
    (contextualObservedConversionRate * 0.75) -
    (observedConversionRate * 0.50) -
    ((context.candidate ? clamp(Number(context.candidate.visitShare) || 0, 0, 1) : 0) * 0.12),
    0,
    1
  );
  const coldStartScore = context.candidate
    ? computeColdStartScore(
      context.candidate,
      context.corridorCandidates || [],
      profile,
      context.allStations || [],
      context.urgency || 0,
      context.projectionDistanceMeters || DEFAULT_OPTIONS.projectionDistanceMeters,
      context.options || DEFAULT_OPTIONS
    )
    : brandAffinity * 0.35;
  const historicalStrength = Math.max(
    contextualHistoryScore,
    timePatternScore,
    historyScore * (0.22 + (historyContextMatch * 0.78)),
    routeHabitShare * (0.34 + (historyContextMatch * 0.40))
  );
  const learnedStrength = Math.max(historicalStrength, observedBehaviorStrength);
  const learnedIntent = clamp(
    (historicalStrength * 0.44) +
    (observedBehaviorStrength * 0.30) +
    (contextualHistoryScore * 0.10) +
    (routeHabitShare * 0.12) +
    (brandAffinity * 0.10) +
    (historyContextMatch * 0.04) +
    (contextualObservedConversionRate * 0.06) +
    (observedConversionRate * 0.02) -
    (observedSkipPenalty * 0.18),
    0,
    1
  );
  const adjustedColdStartScore = clamp(
    coldStartScore +
    (routeHabitShare * 0.04) +
    (contextualObservedConversionRate * 0.06) +
    (observedConversionRate * 0.04) -
    (observedSkipPenalty * 0.28),
    0,
    1
  );

  if (learnedStrength >= 0.20) {
    return clamp((learnedIntent * 0.76) + (adjustedColdStartScore * 0.24), 0, 1);
  }
  if (learnedStrength >= 0.12) {
    return clamp((learnedIntent * 0.60) + (adjustedColdStartScore * 0.40), 0, 1);
  }
  return clamp((adjustedColdStartScore * 0.74) + (learnedIntent * 0.26), 0, 1);
}

module.exports = {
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
};
