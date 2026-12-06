const { haversineDistanceMeters, calculateHeadingDegrees } = require('../../screens/onboarding/predictive/simulationMath.cjs');
const { smoothstep, clamp } = require('./math.js');

function mean(arr) {
  if (!arr.length) return 0;
  return arr.reduce((a, b) => a + b, 0) / arr.length;
}

function circularDeltaDegrees(a, b) {
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
  const delta = Math.abs(a - b) % 360;
  return delta > 180 ? 360 - delta : delta;
}

function sampleHeadingDegrees(previousSample, sample) {
  if (Number.isFinite(Number(sample?.heading))) {
    return Number(sample.heading);
  }
  if (!previousSample) {
    return null;
  }
  return calculateHeadingDegrees(
    { latitude: previousSample.latitude, longitude: previousSample.longitude },
    { latitude: sample.latitude, longitude: sample.longitude }
  );
}

function computeMeanSpeed(window) {
  return mean(
    (window || [])
      .map(sample => Number(sample?.speed))
      .filter(speed => Number.isFinite(speed) && speed >= 0)
  );
}

function computeTripDurationMs(window) {
  if (!Array.isArray(window) || window.length < 2) return 0;
  const firstTimestamp = Number(window[0]?.timestamp) || 0;
  const lastTimestamp = Number(window[window.length - 1]?.timestamp) || 0;
  return Math.max(0, lastTimestamp - firstTimestamp);
}

function countStopGoTransitions(window, thresholdMps) {
  let transitions = 0;
  let previousBucket = null;
  for (const sample of window || []) {
    const speed = Number(sample?.speed) || 0;
    const bucket = speed <= thresholdMps ? 'slow' : 'moving';
    if (previousBucket && bucket !== previousBucket) {
      transitions += 1;
    }
    previousBucket = bucket;
  }
  return transitions;
}

function computeRoadComplexity(window, opts) {
  const headings = [];
  for (let index = 1; index < (window || []).length; index += 1) {
    const previousSample = window[index - 1];
    const currentSample = window[index];
    const minSpeed = Math.min(
      Number(previousSample?.speed) || 0,
      Number(currentSample?.speed) || 0
    );
    const displacementMeters = haversineDistanceMeters(
      { latitude: previousSample.latitude, longitude: previousSample.longitude },
      { latitude: currentSample.latitude, longitude: currentSample.longitude }
    );
    if (minSpeed <= opts.glanceStopSpeedMps || displacementMeters < 8) {
      continue;
    }
    const heading = sampleHeadingDegrees(previousSample, currentSample);
    if (Number.isFinite(heading)) {
      headings.push(heading);
    }
  }
  const headingDeltas = [];
  for (let index = 1; index < headings.length; index += 1) {
    headingDeltas.push(circularDeltaDegrees(headings[index - 1], headings[index]));
  }
  const meanHeadingDelta = mean(headingDeltas);
  const stopGoTransitions = countStopGoTransitions(window, opts.gridlockTransitionThresholdMps);
  const meanSpeed = computeMeanSpeed(window);
  const speedSamples = (window || [])
    .map(sample => Number(sample?.speed))
    .filter(speed => Number.isFinite(speed) && speed >= 0);
  const speedVariance = speedSamples.length
    ? mean(speedSamples.map(speed => (speed - meanSpeed) ** 2))
    : 0;

  return {
    meanHeadingDelta,
    stopGoTransitions,
    meanSpeed,
    speedVariance,
    straightRoad: meanHeadingDelta <= opts.straightHeadingDeltaDegrees,
    complexRoad: meanHeadingDelta >= opts.complexHeadingDeltaDegrees,
    gridlock: meanSpeed <= opts.gridlockMeanSpeedMps && stopGoTransitions >= opts.gridlockMinTransitions,
  };
}

function inferTrafficPause(window, opts) {
  const recent = (window || []).slice(-opts.maxRecentAttentionSamples);
  const eventType = recent
    .map(sample => String(sample?.eventType || '').toLowerCase())
    .find(Boolean);
  const currentSpeed = Number(recent[recent.length - 1]?.speed) || 0;
  const stoppedSamples = recent.filter(sample => (Number(sample?.speed) || 0) <= opts.glanceStopSpeedMps).length;
  const movingSamples = recent.filter(sample => (Number(sample?.speed) || 0) > opts.glanceStopSpeedMps).length;
  const recentMovementBeforeStop = recent
    .slice(0, -2)
    .filter(sample => (Number(sample?.speed) || 0) > Math.max(opts.glanceStopSpeedMps, 3))
    .length;
  const likelyTrafficPause = (
    currentSpeed <= opts.glanceStopSpeedMps &&
    stoppedSamples >= 2 &&
    recentMovementBeforeStop >= 2
  );

  return {
    currentSpeed,
    stoppedSamples,
    movingSamples,
    eventType,
    likelyTrafficPause,
    stopLightLike: eventType === 'traffic_light' || likelyTrafficPause,
    stopSignLike: eventType === 'stop_sign',
  };
}

function buildPresentationPlan(window, recommendation, candidate, opts) {
  if (!recommendation) {
    return null;
  }
  const selectedDecisionCandidate = Array.isArray(recommendation?.decisionSnapshot?.candidates)
    ? recommendation.decisionSnapshot.candidates.find(decisionCandidate => decisionCandidate?.selected)
    : null;
  const strongObservedRoutinePresentationAssist = Boolean(
    recommendation.type === 'predicted_stop' &&
    selectedDecisionCandidate &&
    (selectedDecisionCandidate.visitShare || 0) >= opts.strongObservedRoutineMinVisitShare &&
    (selectedDecisionCandidate.observedSkipScore || 0) <= opts.strongObservedRoutineMaxObservedSkip &&
    (
      (selectedDecisionCandidate.contextualObservedConversionRate || 0) >= opts.strongObservedRoutineMinContextualObservedConversionRate ||
      (selectedDecisionCandidate.observedConversionRate || 0) >= opts.strongObservedRoutineMinObservedConversionRate
    ) &&
    (Number(recommendation?.mlFeatures?.timePatternStrength) || 0) >= opts.strongObservedRoutineMinTimePatternStrength
  );
  const tripDurationMs = computeTripDurationMs(window);
  const tripDurationSeconds = tripDurationMs / 1000;
  const recentWindow = (window || []).slice(-opts.maxRecentAttentionSamples);
  const complexity = computeRoadComplexity(recentWindow, opts);
  const trafficPause = inferTrafficPause(recentWindow, opts);
  const currentSpeedMps = trafficPause.currentSpeed;
  const timeToStationSeconds = (currentSpeedMps > 0.5 && Number.isFinite(Number(recommendation.forwardDistance)))
    ? Number(recommendation.forwardDistance) / currentSpeedMps
    : Number.POSITIVE_INFINITY;
  const upcomingDirections = Array.isArray(candidate?.station?.routeApproach?.nextStepDirections)
    ? candidate.station.routeApproach.nextStepDirections
    : [];
  const hardUpcomingManeuver = upcomingDirections.some(direction => (
    direction === 'left' ||
    direction === 'u-turn' ||
    direction === 'roundabout'
  ));
  const stopOpportunityScore = trafficPause.stopLightLike
    ? 1
    : (trafficPause.stopSignLike ? 0.82 : 0);
  const lowDemandCruise = (
    complexity.straightRoad &&
    !complexity.gridlock &&
    !hardUpcomingManeuver &&
    currentSpeedMps >= 9 &&
    currentSpeedMps <= 31
  );
  const tripReadinessScore = smoothstep(
    opts.minTripAwarenessSeconds,
    opts.preferredTripAwarenessSeconds,
    tripDurationSeconds
  );
  const leadScore = Number.isFinite(timeToStationSeconds)
    ? smoothstep(opts.minSurfaceLeadSeconds, opts.preferredSurfaceLeadSeconds, timeToStationSeconds)
    : 1;
  const noticeabilityScore = clamp(
    (tripReadinessScore * 0.30) +
    (stopOpportunityScore * 0.34) +
    ((lowDemandCruise ? 1 : 0) * 0.18) +
    (leadScore * 0.18) -
    ((complexity.gridlock ? 1 : 0) * 0.22) -
    ((hardUpcomingManeuver ? 1 : 0) * 0.20) -
    ((complexity.complexRoad ? 1 : 0) * 0.14),
    0,
    1
  );
  const anchoredRoutineStraightRoadWindow = Boolean(
    lowDemandCruise &&
    recommendation.type === 'predicted_stop' &&
    typeof recommendation.reason === 'string' &&
    recommendation.reason.startsWith('Anchored routine stop ahead') &&
    tripDurationSeconds >= opts.anchoredRoutineMinTripAwarenessSeconds &&
    (
      !Number.isFinite(timeToStationSeconds) ||
      timeToStationSeconds >= opts.preferredSurfaceLeadSeconds
    ) &&
    noticeabilityScore >= opts.anchoredRoutineStraightRoadMinNoticeability &&
    (recommendation.confidence || 0) >= opts.anchoredRoutineStraightRoadMinConfidence
  );

  let attentionState = 'high_demand_drive';
  if (trafficPause.stopLightLike) {
    attentionState = 'traffic_light_pause';
  } else if (trafficPause.stopSignLike) {
    attentionState = 'stop_sign_pause';
  } else if (complexity.gridlock) {
    attentionState = 'gridlock';
  } else if (lowDemandCruise) {
    attentionState = 'straight_road_glanceable';
  } else if (complexity.complexRoad || hardUpcomingManeuver) {
    attentionState = 'complex_maneuver';
  }

  const genericSurfaceWindow = (
    tripDurationSeconds >= opts.minTripAwarenessSeconds &&
    (
      (
        stopOpportunityScore >= 0.82 &&
        noticeabilityScore >= (
          strongObservedRoutinePresentationAssist
            ? opts.strongObservedRoutinePauseNoticeability
            : 0.5
        )
      ) ||
      (
        lowDemandCruise &&
        tripDurationSeconds >= opts.preferredTripAwarenessSeconds &&
        noticeabilityScore >= 0.62
      )
    )
  );
  const leadWindowSatisfied = (
    !Number.isFinite(timeToStationSeconds) ||
    timeToStationSeconds >= opts.minSurfaceLeadSeconds
  );
  const surfaceNow = (
    leadWindowSatisfied &&
    (
      genericSurfaceWindow ||
      anchoredRoutineStraightRoadWindow
    )
  );

  return {
    surfaceNow,
    preferredSurface: surfaceNow ? 'live_activity' : 'defer',
    attentionState,
    reason: surfaceNow
      ? (trafficPause.stopLightLike || trafficPause.stopSignLike
        ? 'pause_window'
        : anchoredRoutineStraightRoadWindow
        ? 'anchored_straight_road_window'
        : 'straight_road_window')
      : (
        complexity.gridlock ? 'gridlock_attention' :
        hardUpcomingManeuver ? 'upcoming_maneuver' :
        tripDurationSeconds < opts.minTripAwarenessSeconds ? 'trip_too_short' :
        'await_better_glance_window'
      ),
    noticeabilityScore,
    tripDurationSeconds,
    timeToStationSeconds: Number.isFinite(timeToStationSeconds) ? timeToStationSeconds : null,
    roadComplexity: {
      meanHeadingDelta: complexity.meanHeadingDelta,
      stopGoTransitions: complexity.stopGoTransitions,
      meanSpeed: complexity.meanSpeed,
      straightRoad: complexity.straightRoad,
      complexRoad: complexity.complexRoad,
      gridlock: complexity.gridlock,
      hardUpcomingManeuver,
    },
  };
}

function detectHighwayCruise(window, opts) {
  const speeds = (window || [])
    .map(sample => Number(sample?.speed))
    .filter(speed => Number.isFinite(speed) && speed >= 0);
  if (speeds.length < Math.max(4, opts.minWindowSize)) return false;
  return mean(speeds) >= opts.highwayMeanSpeedMps && Math.min(...speeds) >= opts.highwayMinSpeedMps;
}

function computeProjectionDistance(window, opts, urgency = 0) {
  const meanSpeed = computeMeanSpeed(window);
  return clamp(
    opts.projectionDistanceMeters + (meanSpeed * opts.projectionLookaheadSeconds) + (urgency * 1200),
    opts.projectionDistanceMeters,
    opts.maxProjectionDistanceMeters
  );
}

function isPeakTrafficTime(timestampMs) {
  const date = new Date(timestampMs || Date.now());
  const day = date.getDay();
  const hour = date.getHours();
  const isWeekday = day >= 1 && day <= 5;
  return isWeekday && ((hour >= 7 && hour < 10) || (hour >= 16 && hour < 19));
}

// Smooth the vehicle heading by taking oldest→newest vector of the window,
// but trimming stationary samples at both ends (stop signs, red lights).
function computeSmoothedHeading(window) {
  const moving = window.filter(s => (s.speed || 0) > 1.0);
  if (moving.length < 2) return null;
  const oldest = moving[0];
  const newest = moving[moving.length - 1];
  const dist = haversineDistanceMeters(
    { latitude: oldest.latitude, longitude: oldest.longitude },
    { latitude: newest.latitude, longitude: newest.longitude }
  );
  if (dist < 25) return null; // not enough displacement to call a heading
  return {
    heading: calculateHeadingDegrees(
      { latitude: oldest.latitude, longitude: oldest.longitude },
      { latitude: newest.latitude, longitude: newest.longitude }
    ),
    origin: { latitude: newest.latitude, longitude: newest.longitude },
    displacement: dist,
  };
}

// Project station onto the forward heading. Returns alongTrack (positive =
// ahead, negative = behind) and crossTrack (perpendicular offset). The signed
// cross-track is positive when the station sits left of travel and negative
// when it sits right of travel.
function projectStation(origin, heading, station) {
  const latRad = origin.latitude * Math.PI / 180;
  const mPerLat = 111320;
  const mPerLon = 111320 * Math.max(0.1, Math.cos(latRad));
  // Heading direction as unit vector in local flat-earth meters.
  const hRad = heading * Math.PI / 180;
  const ux = Math.sin(hRad);
  const uy = Math.cos(hRad);
  const sx = (station.longitude - origin.longitude) * mPerLon;
  const sy = (station.latitude - origin.latitude) * mPerLat;
  const alongTrack = sx * ux + sy * uy;
  const signedCrossTrack = sx * (-uy) + sy * ux;
  const crossTrack = Math.abs(signedCrossTrack);
  const distance = Math.hypot(sx, sy);
  return { alongTrack, crossTrack, signedCrossTrack, distance };
}

/**
 * Find all stations lying ahead of the vehicle within the forward projection
 * corridor. Returns ranked list sorted by forward distance (nearest first).
 */
function findCorridorCandidates(window, stations, opts) {
  const smoothed = computeSmoothedHeading(window);
  if (!smoothed) return [];
  const result = [];
  for (const station of stations) {
    const routeApproach = station?.routeApproach || null;
    const proj = routeApproach?.isOnRoute
      ? {
        alongTrack: Number(routeApproach.alongRouteDistanceMeters),
        crossTrack: Number(routeApproach.offsetFromRouteMeters),
        signedCrossTrack: routeApproach.sideOfRoad === 'left'
          ? Math.abs(Number(routeApproach.offsetFromRouteMeters))
          : -Math.abs(Number(routeApproach.offsetFromRouteMeters)),
        distance: Number(station?.distanceMiles || 0) * 1609.344,
      }
      : projectStation(smoothed.origin, smoothed.heading, station);
    if (!Number.isFinite(proj.alongTrack) || !Number.isFinite(proj.crossTrack)) continue;
    if (proj.alongTrack < opts.minAheadDistanceMeters) continue;
    if (proj.alongTrack > opts.projectionDistanceMeters) continue;
    if (proj.crossTrack > opts.corridorHalfWidthMeters) continue;
    result.push({
      station,
      alongTrack: proj.alongTrack,
      crossTrack: proj.crossTrack,
      signedCrossTrack: proj.signedCrossTrack,
      directDistance: proj.distance,
    });
  }
  result.sort((a, b) => a.alongTrack - b.alongTrack);
  return result;
}

module.exports = {
  computeMeanSpeed,
  computeTripDurationMs,
  computeRoadComplexity,
  inferTrafficPause,
  buildPresentationPlan,
  detectHighwayCruise,
  computeProjectionDistance,
  isPeakTrafficTime,
  computeSmoothedHeading,
  projectStation,
  findCorridorCandidates,
};
