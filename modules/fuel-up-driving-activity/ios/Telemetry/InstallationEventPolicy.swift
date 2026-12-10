import Foundation

enum InstallationEventPolicy {
  static let maxEncodedBytes = 8192
  static let kinds: Set<String> = [
    "app_launch","app_foreground","app_background","screen_view","screen_exit","screen_heartbeat",
    "onboarding_step","onboarding_step_exit","onboarding_action","onboarding_complete","onboarding_error",
    "permission_request","permission_snapshot","research_consent","ui_action","preferences_changed",
    "lineup_snapshot","go_return_bounce","search_empty_state","search_coverage_summary",
    "home_load_timing","api_fetch_summary","refresh_outcome","client_error","cluster_perf_sample",
    "nav_handoff","first_session_summary","price_alert_opened","price_alerts_changed","price_watch_sync",
    "trends_action","preferences_detail","prices_sheet_event","experiment_exposure",
    "review_prompt_signal","review_prompt_vetoed","review_prompt_requested","review_settings_tap"
  ]
  // Exact GPS coordinates and PII keys are never allowlisted in baseline product telemetry.
  static let keys: Set<String> = [
    "schemaVersion","sessionId","screenSegmentId","build","screen","previousScreen","durationSeconds","durationIsObserved","observedAt",
    "step","previousStep","action","phase","permission","status","previousStatus","location","precise","motion","notifications",
    "alertSetting","soundSetting","backgroundRefresh","locationServicesEnabled","researchEnabled","researchConsented",
    "stationId","fuelGrade","displayedRank","surface","gesture","skippedPreferences","errorCode","radiusMiles","requiresE85",
    "selectedBrandCount","membershipCount","clientOccurredAt","reason","lowPowerMode","thermalState",
    // Ranking, pricing, freshness, and choice metrics
    "totalCandidates","price","distanceMiles","priceAgeMinutes","paymentType","isRecommended","isCheapest","isClosest",
    "isPreferredBrand","isMembershipStation","deltaCentsVsCheapest","deltaMilesVsClosest","priceSpreadCents",
    "lineup","msFromStationsLoadedToGo","uniqueStationsViewed","maxRankViewed","selectionPath",
    "switchedStation","prevRank","nextRank","secondsSinceGo","activeBrandFilterCount",
    // Map, zoom, pan, cluster UX & perf
    "altitudeMetersStart","altitudeMetersEnd","altitudeRatio","zoomDirection","panDeltaMeters",
    "viewportCenterDistanceFromUserMiles","exceededSearchRadius","msSinceLastProgrammaticCamera","priorCameraMode",
    "wasCluster","clusterSize","didFocusZoom","usedHardZoomFloor","focusedAltitudeMeters",
    "fromRank","fromAltitudeMeters","toAltitudeMeters","msInFocusedView",
    "maxFrameDeltaPt","droppedFrames","stationCount","reconcileDurationMs",
    // Launch, network, reliability & coverage
    "launchType","msToLocationFix","locationSource","msToCachedStations","msToFreshStations","msToMapReveal","msToFirstInteraction",
    "endpoint","cacheTier","durationMs","statusCode","timedOut","retried","networkType","pricedCount","staleDroppedCount",
    "cachedAgeMinutes","visibleStationCount","hadErrorBanner","pricesChangedCount","succeeded","stage","recoverable",
    "previousSessionCleanExit","medianPriceAgeMinutes","p90PriceAgeMinutes","pctPricedWithinRadius",
    "staleExcludedCount","duplicateGradeSuppressedCount","membershipStationsShown","membershipStationsExcluded","cashFallbackCount",
    // Navigation handoff & coarse driving context
    "requestedApp","launchedApp","fallbackUsed","speedBucket","headingDeltaBucket",
    // Onboarding, alerts, Trends, Settings & experiments
    "defaultRadiusMiles","finalRadiusMiles","didAdjustRadius","alertsAccepted","locationStatus","locationPrecise",
    "direction","brandSearchCount","msOnboardingToFirstStations","didSelectStation","didTapGo","didVisitTrends","didChangeSettings",
    "priceDropId","dropCents","minutesSinceAlertSent","stationStillAvailable","priceStillMatches",
    "enabled","osPermissionStatus","openedSystemSettings","watchedStationCount","product",
    "scope","source","hasHistory","trendDirection","fromGrade","toGrade","fromRadius",
    "addedCount","removedCount","totalBrands","usedSearch","totalMemberships","addedIds","removedIds",
    "dwellMs","confirmed","experiments","experimentId","variant","previousAppVersion",
    // Review prompt eligibility, vetoes, triggers & ratio analytics
    "triggerTier","reviewScore","scoreDelta","signalType","vetoReasons","distinctDays",
    "attemptNumber","hoursSinceInstall","configVersion","loadMs","appVersion","requested","eligible"
  ]
  static let lineupItemKeys: Set<String> = [
    "rank","price","distanceMiles","priceAgeMinutes","paymentType","isPreferredBrand","isMembership","isChosen","isRecommended"
  ]
  static let stringArrayKeys: Set<String> = ["experiments","addedIds","removedIds","vetoReasons"]

  static func accepts(_ kind: String, _ payload: [String: Any]) -> Bool {
    guard kinds.contains(kind) else { return false }
    return payload.allSatisfy { key, value in
      guard keys.contains(key) else { return false }
      if let string = value as? String { return string.count <= 240 }
      if let number = value as? NSNumber { return number.doubleValue.isFinite }
      if value is NSNull { return true }
      if key == "lineup", let items = value as? [[String: Any]] {
        guard items.count <= 8 else { return false }
        return items.allSatisfy { item in
          item.allSatisfy { subKey, subVal in
            guard lineupItemKeys.contains(subKey) else { return false }
            if let s = subVal as? String { return s.count <= 40 }
            if let n = subVal as? NSNumber { return n.doubleValue.isFinite }
            return subVal is NSNull
          }
        }
      }
      if stringArrayKeys.contains(key), let items = value as? [String] {
        return items.count <= 16 && items.allSatisfy { $0.count <= 64 }
      }
      return false
    }
  }
}
