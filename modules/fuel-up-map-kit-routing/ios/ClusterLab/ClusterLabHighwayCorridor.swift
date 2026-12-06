import CoreLocation
import Foundation
import MapKit
import OSLog

private let highwayLog = Logger(subsystem: "com.anthonyh.fuelup", category: "HighwayCorridor")

struct HighwayCorridorSnapshot {
  let active: Bool
  let roadName: String
  let direction: String
  let speedMph: Double
  let courseDegrees: Double
  let corridorLengthMiles: Double
  let confidence: Double
  let fullCoordinates: [CLLocationCoordinate2D]
  let simplifiedCoordinates: [[Double]]

  func eventPayload() -> [String: Any] {
    [
      "active": active,
      "roadName": roadName,
      "direction": direction,
      "speedMph": (speedMph * 10).rounded() / 10,
      "courseDegrees": courseDegrees.rounded(),
      "corridorLengthMiles": (corridorLengthMiles * 10).rounded() / 10,
      "confidence": (confidence * 100).rounded() / 100,
      "polyline": simplifiedCoordinates,
    ]
  }
}

// Identifies when the user is cruising on an interstate or limited-access highway
// and unlikely to turn off immediately, then projects a road-following curved
// MapKit polyline ahead along that highway.
final class ClusterLabHighwayCorridor {
  private struct Sample {
    let coordinate: CLLocationCoordinate2D
    let speedMps: Double
    let courseDeg: Double?
    let timestamp: TimeInterval
  }

  private let enterSpeedMps = 17.5        // ~39 mph sustained to trigger highway check
  private let highSpeedFallbackMps = 25.0 // ~56 mph fallback if geocoder/steps omit road label
  private let sustainSpeedMps = 10.5      // ~23.5 mph hysteresis while locked on highway
  private let stopSpeedMps = 5.5          // ~12.3 mph considered stopped/off-highway if sustained
  private let maxTurnRateDegPerSec = 11.0
  private let maxWindowTurnDeg = 48.0
  private let minStraightAheadMeters = 3_200.0 // ~2.0 mi without turning off the highway
  private let offCorridorExitMeters = 260.0
  private let reprojectRemainingFraction = 0.58

  private var samples: [Sample] = []
  private var isLocked = false
  private var lockedRoadName: String = ""
  private var lockedCoordinates: [CLLocationCoordinate2D] = []
  private var lockedTotalMeters: Double = 0
  private var lastProjectionAt: TimeInterval = 0
  private var lastGeocodeAt: TimeInterval = 0
  private var lastGeocodedHighwayName: String?
  private var lastGeocodedLocation: CLLocation?
  private var lastEmitCoordinate: CLLocationCoordinate2D?
  private var lastEmittedActive = false
  private var lastEmittedRoadName = ""
  private var offCorridorSince: TimeInterval?
  private var slowSince: TimeInterval?
  private var inFlightProjection = false
  private var inFlightGeocode = false
  private let geocoder = CLGeocoder()

  var onOverlayUpdate: (([CLLocationCoordinate2D]?) -> Void)?
  var onStateChange: (([String: Any]) -> Void)?

  var isActive: Bool { isLocked && lockedCoordinates.count >= 2 }
  var aheadCoordinates: [CLLocationCoordinate2D] { trimmedAhead }
  private var trimmedAhead: [CLLocationCoordinate2D] = []

  func nearestCoordinate(to point: CLLocationCoordinate2D) -> CLLocationCoordinate2D? {
    let coords = trimmedAhead.count >= 2 ? trimmedAhead : lockedCoordinates
    guard coords.count >= 2 else { return nil }
    return snapToPolyline(point, polyline: coords).projected
  }

  func reset() {
    samples.removeAll()
    deactivate(emit: isLocked || lastEmittedActive)
  }

  func ingest(_ location: CLLocation) {
    guard CLLocationCoordinate2DIsValid(location.coordinate),
          location.horizontalAccuracy >= 0,
          location.horizontalAccuracy <= 80 else { return }

    let now = location.timestamp.timeIntervalSince1970
    if let last = samples.last, now <= last.timestamp + 0.15 { return }

    let derived = deriveKinematics(for: location, now: now)
    samples.append(Sample(coordinate: location.coordinate, speedMps: derived.speedMps,
                          courseDeg: derived.courseDeg, timestamp: now))
    samples.removeAll { now - $0.timestamp > 16.0 }

    let smoothedSpeed = computeSmoothedSpeed()
    let currentCourse = derived.courseDeg ?? samples.last(where: { $0.courseDeg != nil })?.courseDeg
    let steady = isHeadingSteady(now: now)

    if isLocked {
      updateLockedCorridor(location: location, speedMps: smoothedSpeed, courseDeg: currentCourse, steady: steady, now: now)
      return
    }

    let recentFast = samples.filter { now - $0.timestamp <= 8.0 && $0.speedMps >= enterSpeedMps }
    guard smoothedSpeed >= enterSpeedMps, recentFast.count >= 2, steady, let course = currentCourse else {
      return
    }

    maybeRefreshRoadName(location: location, now: now)
    if !inFlightProjection && now - lastProjectionAt >= 5.0 {
      highwayLog.notice("Probing highway corridor speedMph=\((smoothedSpeed * 2.2369).rounded(), privacy: .public) course=\(course.rounded(), privacy: .public) geocoded=\(self.lastGeocodedHighwayName ?? "none", privacy: .public)")
      projectCorridor(from: location.coordinate, courseDeg: course, speedMps: smoothedSpeed, now: now)
    }
  }

  private func updateLockedCorridor(location: CLLocation, speedMps: Double, courseDeg: Double?, steady: Bool, now: TimeInterval) {
    let snap = snapToPolyline(location.coordinate, polyline: lockedCoordinates)

    if snap.lateralMeters > offCorridorExitMeters {
      if offCorridorSince == nil { offCorridorSince = now }
      if now - (offCorridorSince ?? now) >= 4.0 {
        highwayLog.notice("Deactivating corridor: off-corridor \(Int(snap.lateralMeters), privacy: .public)m")
        deactivate(emit: true)
        return
      }
    } else {
      offCorridorSince = nil
    }

    if speedMps < stopSpeedMps {
      if slowSince == nil { slowSince = now }
      if now - (slowSince ?? now) >= 20.0 {
        highwayLog.notice("Deactivating corridor: slow speed for 20s")
        deactivate(emit: true)
        return
      }
    } else if speedMps >= sustainSpeedMps {
      slowSince = nil
    }

    if let course = courseDeg, let tangent = snap.tangentDegrees,
       angularDifference(course, tangent) > 78.0, snap.lateralMeters > 70.0 {
      highwayLog.notice("Deactivating corridor: heading diverged")
      deactivate(emit: true)
      return
    }

    trimmedAhead = sliceAhead(from: snap, polyline: lockedCoordinates)
    onOverlayUpdate?(trimmedAhead)

    let remainingMeters = max(0, lockedTotalMeters - snap.alongMeters)
    let targetMeters = targetCorridorLengthMeters(speedMps: speedMps)
    if !inFlightProjection, steady, let course = courseDeg, speedMps >= sustainSpeedMps,
       (remainingMeters < targetMeters * reprojectRemainingFraction || snap.lateralMeters > 120.0),
       now - lastProjectionAt >= 10.0 {
      maybeRefreshRoadName(location: location, now: now)
      projectCorridor(from: location.coordinate, courseDeg: course, speedMps: speedMps, now: now)
    }

    let movedSinceEmit = lastEmitCoordinate.map { Self.distanceMeters($0, location.coordinate) } ?? .infinity
    if movedSinceEmit >= 800.0, let course = courseDeg {
      emitCurrentSnapshot(origin: location.coordinate, speedMps: speedMps, courseDeg: course, confidence: 0.94)
    }
  }

  private func deactivate(emit: Bool) {
    isLocked = false
    lockedRoadName = ""
    lockedCoordinates = []
    lockedTotalMeters = 0
    trimmedAhead = []
    offCorridorSince = nil
    slowSince = nil
    lastEmitCoordinate = nil
    onOverlayUpdate?(nil)
    if emit && lastEmittedActive {
      lastEmittedActive = false
      lastEmittedRoadName = ""
      onStateChange?([
        "active": false,
        "roadName": "",
        "direction": "",
        "speedMph": 0,
        "courseDegrees": 0,
        "corridorLengthMiles": 0,
        "confidence": 0,
        "polyline": [],
      ])
    }
  }

  private func maybeRefreshRoadName(location: CLLocation, now: TimeInterval) {
    guard !inFlightGeocode, now - lastGeocodeAt >= 10.0 else { return }
    if let prev = lastGeocodedLocation, location.distance(from: prev) < 350.0 { return }
    inFlightGeocode = true
    lastGeocodeAt = now
    lastGeocodedLocation = location
    geocoder.reverseGeocodeLocation(location) { [weak self] placemarks, _ in
      DispatchQueue.main.async {
        guard let self else { return }
        self.inFlightGeocode = false
        guard let placemark = placemarks?.first else { return }
        let candidates = [placemark.thoroughfare, placemark.name, placemark.subThoroughfare].compactMap { $0 }
        for candidate in candidates {
          if let parsed = Self.extractHighwayLabel(from: candidate) {
            self.lastGeocodedHighwayName = parsed
            if self.isLocked && (self.lockedRoadName.isEmpty || self.lockedRoadName == "Highway") {
              self.lockedRoadName = parsed
              if let last = self.samples.last, let course = last.courseDeg {
                self.emitCurrentSnapshot(origin: last.coordinate, speedMps: self.computeSmoothedSpeed(),
                                         courseDeg: course, confidence: 0.95)
              }
            }
            return
          }
        }
      }
    }
  }

  // Fan-probe along the current tangent and +/-22 deg so curving interstates (e.g. I-280, US-101)
  // always produce a long, uninterrupted highway-following MapKit route.
  private func projectCorridor(from origin: CLLocationCoordinate2D, courseDeg: Double, speedMps: Double, now: TimeInterval) {
    inFlightProjection = true
    lastProjectionAt = now

    let targetMeters = targetCorridorLengthMeters(speedMps: speedMps)
    let probeMeters = min(26_000.0, max(18_000.0, targetMeters * 1.1))
    // Slight forward + right-side lane nudge helps MapKit snap to the correct carriageway on divided freeways.
    let forwardOrigin = Self.projectCoordinate(from: origin, bearingDegrees: courseDeg, distanceMeters: 25.0)
    let rightLaneOrigin = Self.projectCoordinate(from: forwardOrigin, bearingDegrees: (courseDeg + 90.0).truncatingRemainder(dividingBy: 360.0), distanceMeters: 10.0)

    let bearingOffsets: [Double] = [0.0, 22.0, -22.0]
    let group = DispatchGroup()
    var collectedRoutes: [MKRoute] = []

    for offset in bearingOffsets {
      let bearing = (courseDeg + offset + 360.0).truncatingRemainder(dividingBy: 360.0)
      let target = Self.projectCoordinate(from: origin, bearingDegrees: bearing, distanceMeters: probeMeters)
      group.enter()
      requestDirections(from: rightLaneOrigin, to: target) { routes in
        collectedRoutes.append(contentsOf: routes)
        group.leave()
      }
    }

    group.notify(queue: .main) { [weak self] in
      guard let self else { return }
      if let best = self.selectHighwayRoute(from: collectedRoutes, origin: origin, courseDeg: courseDeg, speedMps: speedMps) {
        self.inFlightProjection = false
        highwayLog.notice("Locked highway corridor road=\(best.roadName, privacy: .public) miles=\((best.totalMeters / 1609.344), format: .fixed(precision: 1), privacy: .public) pts=\(best.coordinates.count, privacy: .public)")
        self.commitProjectedRoute(best, origin: origin, courseDeg: courseDeg, speedMps: speedMps)
        return
      }

      // Secondary wider/shorter fan for tight freeway curves (+/-38 deg at 10 mi from raw origin).
      let retryGroup = DispatchGroup()
      var retryRoutes: [MKRoute] = []
      for offset in [0.0, 38.0, -38.0] {
        let bearing = (courseDeg + offset + 360.0).truncatingRemainder(dividingBy: 360.0)
        let target = Self.projectCoordinate(from: origin, bearingDegrees: bearing, distanceMeters: 16_000.0)
        retryGroup.enter()
        self.requestDirections(from: origin, to: target) { routes in
          retryRoutes.append(contentsOf: routes)
          retryGroup.leave()
        }
      }
      retryGroup.notify(queue: .main) { [weak self] in
        guard let self else { return }
        self.inFlightProjection = false
        if let best = self.selectHighwayRoute(from: retryRoutes, origin: origin, courseDeg: courseDeg, speedMps: speedMps) {
          highwayLog.notice("Locked highway corridor (retry) road=\(best.roadName, privacy: .public) miles=\((best.totalMeters / 1609.344), format: .fixed(precision: 1), privacy: .public)")
          self.commitProjectedRoute(best, origin: origin, courseDeg: courseDeg, speedMps: speedMps)
        } else {
          highwayLog.notice("No qualifying highway route found from \(collectedRoutes.count + retryRoutes.count, privacy: .public) candidates")
        }
      }
    }
  }

  private func requestDirections(from origin: CLLocationCoordinate2D, to destination: CLLocationCoordinate2D,
                                 completion: @escaping ([MKRoute]) -> Void) {
    let request = MKDirections.Request()
    request.source = MKMapItem(placemark: MKPlacemark(coordinate: origin))
    request.destination = MKMapItem(placemark: MKPlacemark(coordinate: destination))
    request.transportType = .automobile
    request.requestsAlternateRoutes = true
    MKDirections(request: request).calculate { response, _ in
      DispatchQueue.main.async {
        completion(response?.routes ?? [])
      }
    }
  }

  private struct CandidateCorridor {
    let roadName: String
    let coordinates: [CLLocationCoordinate2D]
    let totalMeters: Double
    let confidence: Double
  }

  private func selectHighwayRoute(from routes: [MKRoute], origin: CLLocationCoordinate2D,
                                  courseDeg: Double, speedMps: Double) -> CandidateCorridor? {
    let targetLength = targetCorridorLengthMeters(speedMps: speedMps)
    var best: CandidateCorridor?

    for route in routes {
      let allCoords = Self.extractCoordinates(from: route.polyline)
      guard allCoords.count >= 2 else { continue }

      // Reject routes that snapped to the opposing highway direction or immediately double back.
      let initialBearing = Self.initialRouteBearing(allCoords, minMeters: 160.0)
      if let initialBearing, angularDifference(courseDeg, initialBearing) > 55.0 { continue }

      // Walk route steps to identify the highway and trim cleanly before the first exit onto surface streets.
      // Prefer the driver's current geocoded road or earliest highway step over route.name (which may cite a later road).
      var detectedHighway: String? = lastGeocodedHighwayName
      var firstOffRampAt: Double?
      var cumulative = 0.0
      var immediateTurnOff = false

      for step in route.steps {
        let instr = step.instructions.trimmingCharacters(in: .whitespacesAndNewlines)
        let lower = instr.lowercased()
        let stepHighway = Self.extractHighwayLabel(from: instr)
        if let stepHighway {
          if detectedHighway == nil { detectedHighway = stepHighway }
        }

        let isExitOrTurnOff =
          lower.contains("exit") || lower.contains("turn left") || lower.contains("turn right") ||
          lower.contains("make a u-turn") || lower.contains("take ramp")

        if isExitOrTurnOff {
          // Ignore tiny initial ramp-merge artifacts within the first 250m if we're merging ONTO the highway.
          let isMergingOntoSameHighway = (stepHighway != nil && (detectedHighway == nil || stepHighway == detectedHighway)) ||
            lower.contains("merge") || lower.contains("keep")
          if !isMergingOntoSameHighway {
            if cumulative < minStraightAheadMeters {
              // Only reject if we didn't just start on a short merge (< 350m) that enters a highway.
              if cumulative >= 350.0 || stepHighway == nil {
                immediateTurnOff = true
                break
              }
            } else {
              firstOffRampAt = cumulative
              break
            }
          }
        }

        cumulative += step.distance
        if cumulative >= targetLength { break }
      }

      if immediateTurnOff { continue }

      if detectedHighway == nil, let routeLabel = Self.extractHighwayLabel(from: route.name) {
        detectedHighway = routeLabel
      }

      let isVerifiedHighway = (detectedHighway != nil) ||
        (speedMps >= highSpeedFallbackMps && cumulative >= minStraightAheadMeters)
      guard isVerifiedHighway else { continue }

      let trimMeters = min(targetLength, firstOffRampAt ?? cumulative)
      guard trimMeters >= minStraightAheadMeters else { continue }

      let trimmed = Self.trimPolyline(allCoords, maxMeters: trimMeters)
      guard trimmed.count >= 2 else { continue }

      let name = detectedHighway ?? "Highway"
      let conf = detectedHighway != nil ? 0.95 : 0.78
      let candidate = CandidateCorridor(roadName: name, coordinates: trimmed, totalMeters: trimMeters, confidence: conf)
      if best == nil ||
         candidate.totalMeters > best!.totalMeters + 1_500.0 ||
         (abs(candidate.totalMeters - best!.totalMeters) <= 1_500.0 && candidate.confidence > best!.confidence) {
        best = candidate
      }
    }
    return best
  }

  private func commitProjectedRoute(_ candidate: CandidateCorridor, origin: CLLocationCoordinate2D,
                                    courseDeg: Double, speedMps: Double) {
    isLocked = true
    lockedRoadName = candidate.roadName
    lockedCoordinates = candidate.coordinates
    lockedTotalMeters = candidate.totalMeters
    offCorridorSince = nil
    slowSince = nil

    let snap = snapToPolyline(origin, polyline: lockedCoordinates)
    trimmedAhead = sliceAhead(from: snap, polyline: lockedCoordinates)
    onOverlayUpdate?(trimmedAhead)
    emitCurrentSnapshot(origin: origin, speedMps: speedMps, courseDeg: courseDeg, confidence: candidate.confidence)
  }

  private func emitCurrentSnapshot(origin: CLLocationCoordinate2D, speedMps: Double, courseDeg: Double, confidence: Double) {
    let dir = Self.cardinalDirection(from: courseDeg)
    let displayRoad = lockedRoadName.isEmpty ? "Highway" :
      (Self.hasCardinalSuffix(lockedRoadName) ? lockedRoadName : "\(lockedRoadName) \(dir)")
    let coords = trimmedAhead.count >= 2 ? trimmedAhead : lockedCoordinates
    let lengthMiles = Self.polylineLengthMeters(coords) / 1609.344
    let simplified = Self.simplifyForTransport(coords, maxPoints: 40)

    let snapshot = HighwayCorridorSnapshot(
      active: true,
      roadName: displayRoad,
      direction: dir,
      speedMph: speedMps * 2.23693629,
      courseDegrees: courseDeg,
      corridorLengthMiles: lengthMiles,
      confidence: confidence,
      fullCoordinates: coords,
      simplifiedCoordinates: simplified
    )
    lastEmitCoordinate = origin
    lastEmittedActive = true
    lastEmittedRoadName = displayRoad
    onStateChange?(snapshot.eventPayload())
  }

  // MARK: - Kinematics & Geometry Helpers

  private func deriveKinematics(for location: CLLocation, now: TimeInterval) -> (speedMps: Double, courseDeg: Double?) {
    var speed = location.speed > 0.5 ? location.speed : 0
    var course: Double? = location.course >= 0 ? location.course : nil

    if let previous = samples.last {
      let dt = max(0.15, now - previous.timestamp)
      let dist = Self.distanceMeters(previous.coordinate, location.coordinate)
      let displacementSpeed = dist / dt
      // Simulator GPX drives and occasional CoreLocation ticks can report speed <= 0 while moving.
      if speed <= 0.5 && displacementSpeed >= 2.0 && displacementSpeed <= 60.0 {
        speed = displacementSpeed
      }
      if course == nil {
        // Find the most recent sample at least 15m behind so bearing is clean and noise-free.
        if let anchor = samples.reversed().first(where: { Self.distanceMeters($0.coordinate, location.coordinate) >= 15.0 }) {
          course = Self.bearingDegrees(from: anchor.coordinate, to: location.coordinate)
        }
      }
    }
    return (speed, course)
  }

  private func computeSmoothedSpeed() -> Double {
    let recent = samples.suffix(4).map(\.speedMps).sorted()
    guard !recent.isEmpty else { return 0 }
    return recent[recent.count / 2]
  }

  private func isHeadingSteady(now: TimeInterval) -> Bool {
    let recent = samples.filter { now - $0.timestamp <= 6.5 && $0.courseDeg != nil }
    guard recent.count >= 2 else { return true }
    var cumulativeTurn = 0.0
    for i in 1..<recent.count {
      guard let c0 = recent[i - 1].courseDeg, let c1 = recent[i].courseDeg else { continue }
      let dt = max(0.25, recent[i].timestamp - recent[i - 1].timestamp)
      let delta = angularDifference(c0, c1)
      if delta / dt > maxTurnRateDegPerSec { return false }
      cumulativeTurn += delta
    }
    return cumulativeTurn <= maxWindowTurnDeg
  }

  private func targetCorridorLengthMeters(speedMps: Double) -> Double {
    let speedMph = speedMps * 2.23693629
    // ~15 minutes of highway driving ahead, bounded to [10, 18] miles.
    let targetMiles = min(18.0, max(10.0, speedMph * 0.25))
    return targetMiles * 1609.344
  }

  private struct SnapResult {
    let segmentIndex: Int
    let projected: CLLocationCoordinate2D
    let alongMeters: Double
    let lateralMeters: Double
    let tangentDegrees: Double?
  }

  private func snapToPolyline(_ point: CLLocationCoordinate2D, polyline: [CLLocationCoordinate2D]) -> SnapResult {
    guard polyline.count >= 2 else {
      return SnapResult(segmentIndex: 0, projected: point, alongMeters: 0, lateralMeters: .infinity, tangentDegrees: nil)
    }
    let cosLat = max(0.1, cos(point.latitude * .pi / 180.0))
    var bestDist = Double.infinity
    var bestIdx = 0
    var bestAlong = 0.0
    var bestProj = polyline[0]
    var bestTangent: Double?
    var acc = 0.0

    for i in 0..<(polyline.count - 1) {
      let a = polyline[i]
      let b = polyline[i + 1]
      let segLen = Self.distanceMeters(a, b)
      let ax = (a.longitude - point.longitude) * 111_320.0 * cosLat
      let ay = (a.latitude - point.latitude) * 111_320.0
      let bx = (b.longitude - point.longitude) * 111_320.0 * cosLat
      let by = (b.latitude - point.latitude) * 111_320.0
      let dx = bx - ax, dy = by - ay
      let lenSq = dx * dx + dy * dy
      let t = lenSq > 1e-6 ? max(0, min(1, -(ax * dx + ay * dy) / lenSq)) : 0
      let px = ax + t * dx
      let py = ay + t * dy
      let dist = hypot(px, py)
      if dist < bestDist {
        bestDist = dist
        bestIdx = i
        bestAlong = acc + t * segLen
        bestProj = CLLocationCoordinate2D(
          latitude: a.latitude + (b.latitude - a.latitude) * t,
          longitude: a.longitude + (b.longitude - a.longitude) * t
        )
        bestTangent = segLen > 2.0 ? Self.bearingDegrees(from: a, to: b) : nil
      }
      acc += segLen
    }
    return SnapResult(segmentIndex: bestIdx, projected: bestProj, alongMeters: bestAlong,
                      lateralMeters: bestDist, tangentDegrees: bestTangent)
  }

  private func sliceAhead(from snap: SnapResult, polyline: [CLLocationCoordinate2D]) -> [CLLocationCoordinate2D] {
    guard polyline.count >= 2 else { return polyline }
    var out: [CLLocationCoordinate2D] = [snap.projected]
    let nextIdx = min(polyline.count - 1, snap.segmentIndex + 1)
    for i in nextIdx..<polyline.count {
      out.append(polyline[i])
    }
    return out
  }

  private func angularDifference(_ a: Double, _ b: Double) -> Double {
    let diff = abs(a - b).truncatingRemainder(dividingBy: 360.0)
    return diff > 180.0 ? 360.0 - diff : diff
  }

  // MARK: - Static Road & Polyline Utilities

  static func extractHighwayLabel(from text: String) -> String? {
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return nil }
    let patterns: [(String, (NSTextCheckingResult, NSString) -> String)] = [
      (#"\b(?:Interstate|I)[\s\-]+(\d{1,3}[A-Z]?)\b"#, { m, s in "I-\(s.substring(with: m.range(at: 1)))" }),
      (#"\b(?:US|U\.S\.)[\s\-]+(?:Hwy|Highway|Route|Rte)?\s*(\d{1,3}[A-Z]?)\b"#, { m, s in "US-\(s.substring(with: m.range(at: 1)))" }),
      (#"\b(?:SR|CA|FL|TX|NY|PA|IL|OH|GA|NC|VA|WA|CO|AZ|NV|NJ|MA|MI|MN|OR|TN|KY|IN|MO|WI|UT|ID)[\s\-]+(\d{1,3}[A-Z]?)\b"#, { m, s in s.substring(with: m.range).replacingOccurrences(of: " ", with: "-") }),
      (#"\b(?:State\s+Route|Highway|Hwy|Route)\s+(\d{1,3}[A-Z]?)\b"#, { m, s in "Hwy \(s.substring(with: m.range(at: 1)))" }),
      (#"\b([A-Za-z0-9\s\-]{2,28}\b(?:Freeway|Fwy|Expressway|Expy|Parkway|Pkwy|Turnpike|Tpke|Tollway|Beltway|Loop\s+\d+))\b"#, { m, s in s.substring(with: m.range(at: 1)).trimmingCharacters(in: .whitespaces) }),
    ]
    let ns = trimmed as NSString
    let fullRange = NSRange(location: 0, length: ns.length)
    for (pattern, formatter) in patterns {
      if let regex = try? NSRegularExpression(pattern: pattern, options: [.caseInsensitive]),
         let match = regex.firstMatch(in: trimmed, options: [], range: fullRange) {
        return formatter(match, ns)
      }
    }
    return nil
  }

  static func cardinalDirection(from bearing: Double) -> String {
    let norm = ((bearing.truncatingRemainder(dividingBy: 360.0)) + 360.0).truncatingRemainder(dividingBy: 360.0)
    switch norm {
    case 315..<360, 0..<45: return "N"
    case 45..<135: return "E"
    case 135..<225: return "S"
    default: return "W"
    }
  }

  private static func hasCardinalSuffix(_ name: String) -> Bool {
    name.hasSuffix(" N") || name.hasSuffix(" S") || name.hasSuffix(" E") || name.hasSuffix(" W") ||
      name.lowercased().contains("north") || name.lowercased().contains("south") ||
      name.lowercased().contains("east") || name.lowercased().contains("west")
  }

  static func distanceMeters(_ a: CLLocationCoordinate2D, _ b: CLLocationCoordinate2D) -> Double {
    CLLocation(latitude: a.latitude, longitude: a.longitude)
      .distance(from: CLLocation(latitude: b.latitude, longitude: b.longitude))
  }

  static func bearingDegrees(from a: CLLocationCoordinate2D, to b: CLLocationCoordinate2D) -> Double {
    let lat1 = a.latitude * .pi / 180.0
    let lat2 = b.latitude * .pi / 180.0
    let dLon = (b.longitude - a.longitude) * .pi / 180.0
    let y = sin(dLon) * cos(lat2)
    let x = cos(lat1) * sin(lat2) - sin(lat1) * cos(lat2) * cos(dLon)
    let deg = atan2(y, x) * 180.0 / .pi
    return (deg + 360.0).truncatingRemainder(dividingBy: 360.0)
  }

  static func projectCoordinate(from origin: CLLocationCoordinate2D, bearingDegrees: Double, distanceMeters: Double) -> CLLocationCoordinate2D {
    let earthRadius = 6_371_000.0
    let angular = distanceMeters / earthRadius
    let brng = bearingDegrees * .pi / 180.0
    let lat1 = origin.latitude * .pi / 180.0
    let lon1 = origin.longitude * .pi / 180.0
    let lat2 = asin(sin(lat1) * cos(angular) + cos(lat1) * sin(angular) * cos(brng))
    let lon2 = lon1 + atan2(sin(brng) * sin(angular) * cos(lat1), cos(angular) - sin(lat1) * sin(lat2))
    return CLLocationCoordinate2D(latitude: lat2 * 180.0 / .pi, longitude: lon2 * 180.0 / .pi)
  }

  static func extractCoordinates(from polyline: MKPolyline) -> [CLLocationCoordinate2D] {
    let count = polyline.pointCount
    guard count > 0 else { return [] }
    var coords = [CLLocationCoordinate2D](repeating: kCLLocationCoordinate2DInvalid, count: count)
    polyline.getCoordinates(&coords, range: NSRange(location: 0, length: count))
    return coords.filter(CLLocationCoordinate2DIsValid)
  }

  private static func initialRouteBearing(_ coords: [CLLocationCoordinate2D], minMeters: Double) -> Double? {
    guard let first = coords.first else { return nil }
    var acc = 0.0
    for i in 1..<coords.count {
      acc += distanceMeters(coords[i - 1], coords[i])
      if acc >= minMeters {
        return bearingDegrees(from: first, to: coords[i])
      }
    }
    return coords.count >= 2 ? bearingDegrees(from: first, to: coords.last!) : nil
  }

  static func polylineLengthMeters(_ coords: [CLLocationCoordinate2D]) -> Double {
    guard coords.count >= 2 else { return 0 }
    var total = 0.0
    for i in 1..<coords.count { total += distanceMeters(coords[i - 1], coords[i]) }
    return total
  }

  private static func trimPolyline(_ coords: [CLLocationCoordinate2D], maxMeters: Double) -> [CLLocationCoordinate2D] {
    guard coords.count >= 2 else { return coords }
    var out: [CLLocationCoordinate2D] = [coords[0]]
    var acc = 0.0
    for i in 1..<coords.count {
      let seg = distanceMeters(coords[i - 1], coords[i])
      if acc + seg >= maxMeters {
        let ratio = seg > 0 ? max(0, min(1, (maxMeters - acc) / seg)) : 0
        out.append(CLLocationCoordinate2D(
          latitude: coords[i - 1].latitude + (coords[i].latitude - coords[i - 1].latitude) * ratio,
          longitude: coords[i - 1].longitude + (coords[i].longitude - coords[i - 1].longitude) * ratio
        ))
        break
      }
      out.append(coords[i])
      acc += seg
    }
    return out
  }

  static func simplifyForTransport(_ coords: [CLLocationCoordinate2D], maxPoints: Int) -> [[Double]] {
    guard coords.count > maxPoints, maxPoints >= 2 else {
      return coords.map { [($0.latitude * 100_000).rounded() / 100_000, ($0.longitude * 100_000).rounded() / 100_000] }
    }
    let step = Double(coords.count - 1) / Double(maxPoints - 1)
    var out: [[Double]] = []
    out.reserveCapacity(maxPoints)
    for i in 0..<maxPoints {
      let idx = min(coords.count - 1, Int((Double(i) * step).rounded()))
      let c = coords[idx]
      out.append([(c.latitude * 100_000).rounded() / 100_000, (c.longitude * 100_000).rounded() / 100_000])
    }
    return out
  }
}

// Evaluates top highway corridor station candidates via native MKDirections to extract
// real exit labels (e.g. "Exit 11 · De Anza Blvd"), exact distance to the exit ramp,
// detour minutes, and backtrack/reachability checks (catching passed exits or median traps).
enum ClusterLabHighwayAccessInspector {
  static func inspect(origin: CLLocationCoordinate2D, speedMph: Double, stations: [[String: Any]]) async -> [[String: Any]] {
    let capped = Array(stations.prefix(4))
    let safeSpeed = max(35.0, min(85.0, speedMph))

    // Run 2-at-a-time rather than a 6-way burst to stay friendly with Apple MapKit's directions throttle.
    var results: [[String: Any]] = []
    var index = 0
    while index < capped.count {
      let chunk = Array(capped[index..<min(capped.count, index + 2)])
      index += 2
      let chunkResults = await withTaskGroup(of: [String: Any]?.self) { group in
        for station in chunk {
          guard let id = station["id"] as? String,
                let lat = station["latitude"] as? CLLocationDegrees,
                let lon = station["longitude"] as? CLLocationDegrees else { continue }
          let alongMiles = station["alongMiles"] as? Double ?? 0
          let offRouteMiles = station["offRouteMiles"] as? Double ?? 0
          group.addTask {
            await evaluateOne(id: id, origin: origin, destination: CLLocationCoordinate2D(latitude: lat, longitude: lon),
                              alongMiles: alongMiles, offRouteMiles: offRouteMiles, speedMph: safeSpeed)
          }
        }
        var out: [[String: Any]] = []
        for await item in group {
          if let item { out.append(item) }
        }
        return out
      }
      results.append(contentsOf: chunkResults)
    }
    return results
  }

  private static func evaluateOne(id: String, origin: CLLocationCoordinate2D, destination: CLLocationCoordinate2D,
                                  alongMiles: Double, offRouteMiles: Double, speedMph: Double) async -> [String: Any]? {
    let request = MKDirections.Request()
    request.source = MKMapItem(placemark: MKPlacemark(coordinate: origin))
    request.destination = MKMapItem(placemark: MKPlacemark(coordinate: destination))
    request.transportType = .automobile
    request.requestsAlternateRoutes = false

    let route: MKRoute? = await withCheckedContinuation { cont in
      MKDirections(request: request).calculate { response, _ in
        cont.resume(returning: response?.routes.first)
      }
    }
    guard let route else { return nil }

    let routeMiles = route.distance / 1609.344
    let expectedStraightSeconds = (alongMiles / speedMph) * 3600.0
    let detourMinutes = max(0, Int(((route.expectedTravelTime - expectedStraightSeconds) / 60.0).rounded()))
    let backtrackMiles = max(0.0, routeMiles - (alongMiles + offRouteMiles))

    var exitLabel: String?
    var exitDistanceMiles: Double?
    var hasUTurn = false
    var cumulativeMeters = 0.0

    for step in route.steps {
      let instr = step.instructions.trimmingCharacters(in: .whitespacesAndNewlines)
      let lower = instr.lowercased()
      if lower.contains("u-turn") { hasUTurn = true }
      if exitLabel == nil && (lower.contains("exit") || lower.contains("ramp") || lower.contains("keep right")) {
        if let parsed = parseExitLabel(from: instr) {
          exitLabel = parsed
          exitDistanceMiles = cumulativeMeters / 1609.344
        }
      }
      cumulativeMeters += step.distance
    }
    highwayLog.notice("Access inspect id=\(id, privacy: .public) routeMi=\(routeMiles, format: .fixed(precision: 1), privacy: .public) detourMin=\(detourMinutes, privacy: .public) exit=\(exitLabel ?? "none", privacy: .public) steps=\(route.steps.count, privacy: .public)")

    let minLead = max(0.55, (speedMph * 35.0) / 3600.0)
    let effectiveExitDist = exitDistanceMiles ?? alongMiles
    let reachability: String
    if hasUTurn || backtrackMiles > 1.35 || effectiveExitDist < 0.2 {
      reachability = "passed"
    } else if effectiveExitDist < minLead {
      reachability = "approaching"
    } else {
      reachability = "reachable"
    }

    var payload: [String: Any] = [
      "id": id,
      "routeDistanceMiles": (routeMiles * 100).rounded() / 100,
      "expectedTravelTimeSeconds": Int(route.expectedTravelTime.rounded()),
      "detourMinutes": detourMinutes,
      "backtrackMiles": (backtrackMiles * 100).rounded() / 100,
      "reachability": reachability,
      "hasUTurn": hasUTurn,
    ]
    if let exitLabel { payload["exitLabel"] = exitLabel }
    if let exitDistanceMiles { payload["exitDistanceMiles"] = (exitDistanceMiles * 100).rounded() / 100 }
    return payload
  }

  static func parseExitLabel(from instruction: String) -> String? {
    let trimmed = instruction.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return nil }
    let ns = trimmed as NSString
    let full = NSRange(location: 0, length: ns.length)

    if let rx = try? NSRegularExpression(pattern: #"\bexit\s+([0-9]+[A-Z]?)\b(?:(?:\s*[:,\-]\s*|\s+.*?\b(?:toward|onto|for)\s+)([^,.]+))?"#, options: [.caseInsensitive]),
       let m = rx.firstMatch(in: trimmed, range: full) {
      let num = ns.substring(with: m.range(at: 1))
      if m.range(at: 2).location != NSNotFound {
        let road = ns.substring(with: m.range(at: 2)).trimmingCharacters(in: .whitespacesAndNewlines)
        if !road.isEmpty { return "Exit \(num) · \(road)" }
      }
      return "Exit \(num)"
    }
    if let rx = try? NSRegularExpression(pattern: #"\b(?:take\s+the\s+exit\s+(?:onto|toward|for)\s+|take\s+the\s+|exit\s+(?:onto|toward|for)\s+)([^,.]+?)(?:\s+exit)?$"#, options: [.caseInsensitive]),
       let m = rx.firstMatch(in: trimmed, range: full) {
      let road = ns.substring(with: m.range(at: 1)).trimmingCharacters(in: .whitespacesAndNewlines)
      if !road.isEmpty && road.count <= 36 { return "Exit · \(road)" }
    }
    if trimmed.lowercased().contains("exit") && trimmed.count <= 36 {
      return trimmed
    }
    return nil
  }
}
