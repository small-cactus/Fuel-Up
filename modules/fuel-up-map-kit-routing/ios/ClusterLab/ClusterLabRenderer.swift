import MapKit

struct ClusterLabStation: Equatable {
  let id: String
  let latitude: Double
  let longitude: Double
  let price: Double
  let comparisonPrice: Double
  let highlightE85: Bool
  let name: String
  let isRecommended: Bool
  var coordinate: CLLocationCoordinate2D { .init(latitude: latitude, longitude: longitude) }
  var mapPoint: MKMapPoint { MKMapPoint(coordinate) }

  init?(_ value: [String: Any]) {
    guard let id = value["id"] as? String, !id.isEmpty,
          let latitude = value["latitude"] as? Double, let longitude = value["longitude"] as? Double,
          latitude.isFinite, longitude.isFinite,
          CLLocationCoordinate2DIsValid(.init(latitude: latitude, longitude: longitude)) else { return nil }
    let reported = value["price"] as? Double
    let availableE85 = value["fuelType"] as? String == "e85" && value["offersE85"] as? Bool == true
    guard (reported.map { $0.isFinite && $0 > 0 } ?? false) || availableE85 else { return nil }
    // Infinity is an internal ordering sentinel only, never a displayed price.
    let price = reported.flatMap { $0.isFinite && $0 > 0 ? $0 : nil } ?? .infinity
    self.id = id; self.latitude = latitude; self.longitude = longitude; self.price = price
    highlightE85 = value["highlightE85"] as? Bool ?? false
    comparisonPrice = value.keys.contains("comparisonPrice") ?
      (value["comparisonPrice"] as? Double).flatMap { $0.isFinite && $0 > 0 ? $0 : nil } ?? .infinity : price
    name = value["name"] as? String ?? "Gas station"
    isRecommended = value["isRecommended"] as? Bool ?? false
  }
}

private struct LabProjectionKey: Hashable {
  let x: Double
  let y: Double
  init(_ point: MKMapPoint) { x = point.x; y = point.y }
}

private struct LabPendingRelease {
  let parent: String
  let direction: LabVector
  let speed: CGFloat
  let mass: CGFloat
  let startedAt: Double
}

private final class LabStationMotion {
  let station: ClusterLabStation
  var owner: String
  var point: MKMapPoint
  var offset: CGFloat = 0
  var width: CGFloat = 84
  var priceMix: CGFloat = 1
  var count = 1
  var settled = false
  var pill: ClusterLabPill?
  var startPoint: MKMapPoint
  var startOffset: CGFloat = 0
  var startWidth: CGFloat = 84
  var startMix: CGFloat = 1
  var elapsed: Double = 0
  var duration: Double = 0.16
  var travel: CGFloat = 0
  var launchSpeed: CGFloat = 0
  var startedAt: Double = 0
  var curveStartedAt: Double = 0
  var reaction = LabSpringBody()
  var displayedReaction = LabVector.zero
  var displayedReactionVelocity = LabVector.zero
  var impactApplied = false
  var contactCatch: LabContactCatch?
  var glassParent: String?
  var pendingRelease: LabPendingRelease?
  var countCopy = false
  var copyTintOwner: String?
  var revealStartedAt: Double?
  var quiet = false
  var clearance: CGFloat = 0
  var startClearance: CGFloat = 0
  var clearanceProgress: CGFloat = 1

  func begin(duration: Double, travel: CGFloat, speed: CGFloat, restarting: Bool = false) {
    startClearance = clearance
    startPoint = point; startOffset = offset; startWidth = width; startMix = priceMix
    elapsed = 0; self.duration = duration; self.travel = travel; launchSpeed = speed
    curveStartedAt = CACurrentMediaTime()
    // A new trajectory starts from the current visible pose. Never carry a
    // delayed clock into a reversal or a camera-end retiming.
    contactCatch = nil
    if !restarting { startedAt = curveStartedAt; impactApplied = false; pendingRelease = nil; glassParent = nil }
  }

  init(_ station: ClusterLabStation) {
    self.station = station; owner = station.id; point = station.mapPoint; startPoint = station.mapPoint
  }
}

final class ClusterLabRenderer {
  private var overviewTransition = false
  private var canonicalOverview = false
  private var panLayout: ClusterLabPanLayout?
  private var appliedPanTranslation = CGPoint.zero
  private var projectedPoints: [String: CGPoint] = [:]
  private var contactOffsets: [String: CGFloat] = [:]
  private(set) var reusedPanLayout = false

  func panTranslation(map: MKMapView) -> CGPoint? {
    reusedPanLayout = false
    #if DEBUG
    ClusterLabPanLayout.lastFailure = "no-snapshot"
    if ProcessInfo.processInfo.environment["FUELUP_MAP_DISABLE_PAN_REUSE"] == "1" { return nil }
    #endif
    guard !recording, let panLayout else { return nil }
    let dot = map.showsUserLocation && map.userLocation.location != nil ?
      map.convert(map.userLocation.coordinate, toPointTo: map) : nil
    let delta = panLayout.translation(points: projectedPoints, owners: owners, contacts: contactOffsets,
      dot: dot, map: map, selected: emphasis.selectedId, dark: dark)
    reusedPanLayout = delta != nil
    if let delta { appliedPanTranslation = delta }
    return delta
  }

  private func materializePanTranslation() {
    guard appliedPanTranslation != .zero else { return }
    for pill in motions.values.compactMap(\.pill) + Array(badges.values) {
      pill.view.center.x += appliedPanTranslation.x
      pill.view.center.y += appliedPanTranslation.y
    }
    appliedPanTranslation = .zero
    panLayout = nil
  }

  #if DEBUG
  // Fresh geographic projections independently check cached layout positions;
  // hierarchy error additionally includes MapKit's annotation placement timing.
  func panErrors(map: MKMapView, translation: CGPoint) -> (geometry: CGFloat, screen: CGFloat) {
    var geometry: CGFloat = 0, screen: CGFloat = 0
    let padding = ClusterLabGeometry.containerPadding
    func check(_ pill: ClusterLabPill, _ motion: LabStationMotion, extra: CGFloat = 0) {
      var expected = map.convert(motion.point.coordinate, toPointTo: map)
      expected.x += motion.offset + motion.displayedReaction.x + extra
      expected.y += motion.displayedReaction.y + motion.clearance
      let local = CGPoint(x: pill.view.frame.midX - padding + translation.x,
                          y: pill.view.frame.midY - padding + translation.y)
      let actual = pill.view.convert(CGPoint(x: pill.view.bounds.midX, y: pill.view.bounds.midY), to: map)
      geometry = max(geometry, hypot(local.x - expected.x, local.y - expected.y))
      screen = max(screen, hypot(actual.x - expected.x, actual.y - expected.y))
    }
    for motion in motions.values { if let pill = motion.pill { check(pill, motion) } }
    for (id, badge) in badges {
      if let owner = motions[id] { check(badge, owner, extra: renderedBadgeOffsets[id] ?? ClusterLabGeometry.badgeOffset) }
    }
    return (geometry, screen)
  }
  #endif

  func beginOverview() {
    panLayout = nil
    overviewTransition = true
    canonicalOverview = true
    for motion in motions.values where !motion.settled {
      motion.quiet = true
      motion.begin(duration: min(0.12, motion.duration), travel: motion.travel,
                   speed: motion.launchSpeed, restarting: true)
    }
  }

  func endOverview() { panLayout = nil; overviewTransition = false; canonicalOverview = false }
  let emphasis = ClusterLabEmphasis()
  private let glassGroups = ClusterLabGlassGroups()
  var container: UIView { glassGroups.root }
  private var motions: [String: LabStationMotion] = [:]
  private var badges: [String: ClusterLabPill] = [:]
  private var stationsByID: [String: ClusterLabStation] = [:]
  private var idlePills: [String: ClusterLabPill] = [:]
  private var idlePillOrder: [String] = []
  private var memoryObserver: NSObjectProtocol?

  private func clearIdlePills() { idlePills.removeAll(); idlePillOrder.removeAll() }

  #if DEBUG
  var validIdlePills: Bool {
    let active = motions.values.compactMap(\.pill) + Array(badges.values)
    let activeIDs = Set(active.map { ObjectIdentifier($0.view) })
    return activeIDs.count == active.count && idlePills.count <= 64 &&
      idlePillOrder.count == idlePills.count && Set(idlePillOrder) == Set(idlePills.keys) &&
      idlePills.values.allSatisfy { pill in
        pill.view.superview == nil && !activeIDs.contains(ObjectIdentifier(pill.view)) &&
          stationsByID[pill.stationID].map(pill.matches) == true
      }
  }

  static func verifyPillReuse() -> Bool {
    let renderer = ClusterLabRenderer()
    func station(_ id: Int, price: Double = 3, name: String = "Station", yellow: Bool = false) -> ClusterLabStation {
      ClusterLabStation(["id": "test-\(id)", "latitude": 28.0, "longitude": -82.0,
        "price": price, "name": name, "highlightE85": yellow])!
    }
    let stations = (0..<70).map { station($0) }
    renderer.setStations(stations)
    for s in stations { renderer.retire(renderer.acquirePill(s)) }
    guard renderer.validIdlePills, renderer.idlePills.count == 64,
          renderer.idlePills["test-0"] == nil, let old = renderer.idlePills["test-69"] else { return false }
    old.view.transform = CGAffineTransform(translationX: 0, y: 20)
    old.view.accessibilityTraits = [.selected]
    let reused = renderer.acquirePill(stations[69])
    guard reused === old, reused.view.transform == .identity,
          reused.view.accessibilityTraits.isEmpty else { return false }
    renderer.retire(reused)
    let changed = station(69, price: 4, name: "Changed", yellow: true)
    renderer.setStations([changed])
    renderer.retire(old) // A late retirement must not reintroduce stale content.
    let fresh = renderer.acquirePill(changed)
    guard fresh !== old, fresh.matches(changed), renderer.idlePills.isEmpty else { return false }
    renderer.retire(fresh)
    renderer.setStations([])
    renderer.retire(fresh)
    renderer.setStations([changed])
    guard renderer.acquirePill(changed) !== fresh else { return false }
    renderer.retire(renderer.acquirePill(changed))
    renderer.clearIdlePills()
    return renderer.validIdlePills && renderer.idlePills.isEmpty
  }
  #endif

  private func retire(_ pill: ClusterLabPill?) {
    guard let pill else { return }
    pill.view.layer.removeAllAnimations()
    pill.view.transform = .identity
    pill.view.alpha = 1
    pill.view.removeFromSuperview()
    guard let station = stationsByID[pill.stationID], pill.matches(station) else { return }
    idlePills[pill.stationID] = pill
    idlePillOrder.removeAll { $0 == pill.stationID }
    idlePillOrder.append(pill.stationID)
    while idlePillOrder.count > 64 { idlePills.removeValue(forKey: idlePillOrder.removeFirst()) }
  }

  private func acquirePill(_ station: ClusterLabStation) -> ClusterLabPill {
    idlePillOrder.removeAll { $0 == station.id }
    if let pill = idlePills.removeValue(forKey: station.id), pill.matches(station) {
      pill.view.layer.removeAllAnimations()
      pill.view.transform = .identity
      pill.view.alpha = 1
      pill.view.accessibilityTraits = []
      return pill
    }
    return ClusterLabPill(stationID: station.id, price: station.price, name: station.name, highlightE85: station.highlightE85)
  }

  /// Stage every currently visible chip gently recessed in depth (Apple Lock → Home
  /// unlock principle: subtle 0.86→1.0 optical rise + restrained radial float, never
  /// oversized or slammed across the viewport).
  func prepareUnlockChipCascade(in referenceView: UIView) {
    guard !UIAccessibility.isReduceMotionEnabled, referenceView.bounds.width > 0, referenceView.bounds.height > 0 else { return }
    let viewportCenter = CGPoint(x: referenceView.bounds.midX, y: referenceView.bounds.midY)
    let maxRadius = max(hypot(viewportCenter.x, viewportCenter.y), 1)
    let activePills = motions.values.compactMap(\.pill) + Array(badges.values)
    UIView.performWithoutAnimation {
      for pill in activePills {
        let p = pill.view.convert(CGPoint(x: pill.view.bounds.midX, y: pill.view.bounds.midY), to: referenceView)
        let dx = p.x - viewportCenter.x
        let dy = p.y - viewportCenter.y
        let dist = hypot(dx, dy)
        let normDist = min(1, dist / maxRadius)
        // Subtle inward offset toward center so chips gently blossom outward in
        // lockstep with the radial clear wave rather than colliding against it.
        let drift = 6 + 12 * normDist
        let ux = dist > 1 ? dx / dist : 0
        let uy = dist > 1 ? dy / dist : 0
        let scale: CGFloat = 0.87 - 0.04 * normDist
        pill.view.transform = CGAffineTransform(translationX: -ux * drift, y: -uy * drift).scaledBy(x: scale, y: scale)
        pill.view.alpha = 0
      }
    }
  }

  /// Bloom staged chips effortlessly into their exact map coordinates using Apple's
  /// WWDC23 smooth perceptual-duration spring, radially staggered behind the blur wave.
  func playUnlockChipCascade(in referenceView: UIView) {
    let activePills = motions.values.compactMap(\.pill) + Array(badges.values)
    guard !UIAccessibility.isReduceMotionEnabled, referenceView.bounds.width > 0, referenceView.bounds.height > 0 else {
      for pill in activePills {
        pill.view.transform = .identity
        pill.view.alpha = 1
      }
      return
    }
    let viewportCenter = CGPoint(x: referenceView.bounds.midX, y: referenceView.bounds.midY)
    let maxRadius = max(hypot(viewportCenter.x, viewportCenter.y), 1)
    for pill in activePills {
      let p = pill.view.convert(CGPoint(x: pill.view.bounds.midX, y: pill.view.bounds.midY), to: referenceView)
      let normDist = min(1, hypot(p.x - viewportCenter.x, p.y - viewportCenter.y) / maxRadius)
      // Center chips bloom first as the optical center clears; outer chips follow
      // smoothly behind the expanding radial blur wave.
      let delay = TimeInterval(0.20 * normDist)
      if #available(iOS 17.0, *) {
        let timing = UISpringTimingParameters(duration: 0.66, bounce: 0.04)
        let animator = UIViewPropertyAnimator(duration: 0, timingParameters: timing)
        animator.isUserInteractionEnabled = true
        animator.addAnimations {
          pill.view.transform = .identity
        }
        animator.startAnimation(afterDelay: delay)
      } else {
        UIView.animate(
          withDuration: 0.66,
          delay: delay,
          usingSpringWithDamping: 0.94,
          initialSpringVelocity: 0.0,
          options: [.allowUserInteraction, .beginFromCurrentState]
        ) {
          pill.view.transform = .identity
        }
      }
      UIView.animate(
        withDuration: 0.34,
        delay: delay,
        options: [.curveEaseOut, .allowUserInteraction, .beginFromCurrentState]
      ) {
        pill.view.alpha = 1
      }
    }
  }

  /// Immediately restore all pills to resting pose (e.g. if interrupted or dismissed early).
  func finishUnlockChipCascadeIfNeeded() {
    let activePills = motions.values.compactMap(\.pill) + Array(badges.values)
    for pill in activePills where pill.view.alpha < 1 || pill.view.transform != .identity {
      pill.view.layer.removeAllAnimations()
      pill.view.transform = .identity
      pill.view.alpha = 1
    }
  }
  private var owners: [String: String] = [:]
  private var badgeOffsetTargets: [String: CGFloat] = [:]
  private var badgeOffsetCarries: [String: (delta: CGFloat, startedAt: Double)] = [:]
  private var renderedBadgeOffsets: [String: CGFloat] = [:]
  private var markets: [String: LabMarketAssessment] = [:]
  private(set) var stations: [ClusterLabStation] = []
  private(set) var events: [[String: Any]] = []
  private(set) var frameSamples: [[String: Any]] = []
  var recording = false
  var dark = false
  var onFocus: ((String) -> Bool)?
  var clusterOwners: [String: String] { owners }
  private(set) var cheapestStationID: String?
  private(set) var recommendedStationID: String?

  func station(at point: CGPoint, in source: UIView) -> String? {
    hitPill(at: point, in: source)?.id
  }

  func largeContentItem(at point: CGPoint, in source: UIView) -> UILargeContentViewerItem? {
    hitPill(at: point, in: source)?.pill.largeContentItem
  }

  private func hitPill(at point: CGPoint, in source: UIView) -> (id: String, pill: ClusterLabPill)? {
    guard !container.isHidden else { return nil }
    let point = source.convert(point, to: container)
    let candidates = motions.compactMap { id, motion in motion.pill.map { (id, $0) } } +
      badges.map { ($0.key, $0.value) }
    return candidates.filter { $0.1.view.frame.insetBy(dx: -2, dy: -6).contains(point) }.min {
      let first = $0.1.view.frame, second = $1.1.view.frame
      let a = (first.contains(point) ? 0.0 : 1000.0) + hypot(point.x - first.midX, point.y - first.midY)
      let b = (second.contains(point) ? 0.0 : 1000.0) + hypot(point.x - second.midX, point.y - second.midY)
      return a == b ? $0.0 < $1.0 : a < b
    }
  }

  private func addFocusAction(_ pill: ClusterLabPill, id: String) {
    pill.view.accessibilityCustomActions = [UIAccessibilityCustomAction(name: "Focus station") { [weak self] _ in
      self?.onFocus?(id) ?? false
    }]
  }
  private var cameraStarted: Double?
  private var previousProjection: [String: CGPoint] = [:]
  private var projectionTime: Double = 0
  private var cameraSpeed: CGFloat = 0
  // The first camera can be an animated fit or an early card selection.
  // Those paths also need the compact initial layout, not a merge animation.
  private var needsInitialLayout = true
  private let locationClearance = ClusterLabLocationClearance()

  func prepareForCameraFit() {
    panLayout = nil
    overviewTransition = false
    canonicalOverview = true
    emphasis.reset()
    for motion in motions.values { retire(motion.pill) }
    for badge in badges.values { retire(badge) }
    motions.removeAll(); badges.removeAll(); owners.removeAll()
    badgeOffsetTargets.removeAll(); badgeOffsetCarries.removeAll(); renderedBadgeOffsets.removeAll()
    previousProjection.removeAll(); projectionTime = 0; cameraSpeed = 0; cameraStarted = nil
    needsInitialLayout = true
    locationClearance.reset()
  }

  func cameraBegan() { cameraStarted = CACurrentMediaTime(); cameraSpeed = 0 }

  func cameraEnded() {
    overviewTransition = false
    cameraStarted = nil
    // Finish alongside the camera's final settling frames. Snapshot the current
    // pose when shortening a flight, so interruptions never jump to a new curve.
    // Use the base duration here: the longer return must not be restarted/cut short.
    for motion in motions.values where !motion.settled && motion.duration - motion.elapsed > 0.08 {
      motion.begin(duration: 0.08, travel: motion.travel, speed: motion.launchSpeed, restarting: true)
    }
  }

  init() {
    container.isUserInteractionEnabled = false
    memoryObserver = NotificationCenter.default.addObserver(forName: UIApplication.didReceiveMemoryWarningNotification,
      object: nil, queue: .main) { [weak self] _ in self?.clearIdlePills() }
  }

  deinit { if let memoryObserver { NotificationCenter.default.removeObserver(memoryObserver) } }

  func setStations(_ next: [ClusterLabStation]) {
    let snapshot = next.sorted { $0.comparisonPrice == $1.comparisonPrice ? $0.id < $1.id : $0.comparisonPrice < $1.comparisonPrice }
    guard snapshot != stations else { return }
    panLayout = nil
    clearIdlePills()
    stationsByID = Dictionary(uniqueKeysWithValues: snapshot.map { ($0.id, $0) })
    // Keep the full search's identity-to-color table, independent of the culled
    // views and current cluster owners. Only new station data can replace it.
    markets = ClusterLabMarket.assess(snapshot.map {
      LabMarketQuote(id: $0.id, latitude: $0.latitude, longitude: $0.longitude, price: $0.comparisonPrice)
    })
    cheapestStationID = markets.values.first?.cheapestStationID
    // The ranked JS snapshot is authoritative, including preference adjustments
    // and availability-only E85. Legacy probe fixtures retain raw-price fallback.
    recommendedStationID = snapshot.first(where: \.isRecommended)?.id ?? cheapestStationID
    for station in snapshot {
      var assessment = markets[station.id] ?? .unknown
      assessment.recommendedStationID = recommendedStationID
      markets[station.id] = assessment
    }
    // A data refresh may change price/order; no stale price is retained in a
    // reused pill. Camera state belongs to the map and is left untouched.
    let changed = Set(next.filter { station in motions[station.id]?.station != station }.map(\.id))
    for station in next where changed.contains(station.id) {
      // Existing count bubbles survive refreshes. Keep their material in sync
      // when E85 availability or the user's toggle changes.
      badges[station.id]?.adoptCluster(stationID: station.id, price: station.price,
                                     name: station.name, highlightE85: station.highlightE85)
    }
    for id in Array(motions.keys) where changed.contains(id) || !next.contains(where: { $0.id == id }) {
      motions.removeValue(forKey: id)?.pill?.view.removeFromSuperview()
    }
    if let id = emphasis.selectedId, !snapshot.contains(where: { $0.id == id }) { emphasis.select(nil) }
    stations = snapshot
  }

  private func project(_ point: MKMapPoint, map: MKMapView) -> CGPoint {
    let point = map.convert(point.coordinate, toPointTo: map)
    return CGPoint(x: point.x + ClusterLabGeometry.containerPadding,
                   y: point.y + ClusterLabGeometry.containerPadding)
  }

  private func badgeOffset(for owner: String, at time: Double) -> CGFloat {
    var offset = badgeOffsetTargets[owner] ?? ClusterLabGeometry.badgeOffset
    if let carry = badgeOffsetCarries[owner] {
      // Preserve count position at membership changes; ordinary zooming tracks
      // the map directly. This short correction has no additional rebound.
      let t = min(1, max(0, (time - carry.startedAt) / 0.08))
      let smooth = t * t * t * (t * (t * 6 - 15) + 10)
      offset += carry.delta * (1 - smooth)
    }
    let extra = 42 * (emphasis.scale(for: owner, priceMix: 1) - 1)
    return min(ClusterLabGeometry.badgeOffset + ClusterLabGeometry.maximumBadgeStretch,
               max(ClusterLabGeometry.badgeOffset, offset)) + extra
  }

  private func makePill(_ motion: LabStationMotion) -> ClusterLabPill {
    let pill = acquirePill(motion.station)
    addFocusAction(pill, id: motion.station.id)
    motion.pill = pill
    return pill
  }

  private func tintOwner(for id: String) -> String {
    var current = id
    var visited = Set<String>()
    // Include outward-moving duplicates while the native glass neck remains.
    // Following the parent also handles a cluster merging into another cluster.
    while visited.insert(current).inserted, let motion = motions[current] {
      let parent = motion.owner != current ? motion.owner : motion.glassParent
      guard let parent, motions[parent] != nil else { break }
      current = parent
    }
    return current
  }

  private func event(_ type: String, id: String, delta: CGFloat = 0, duration: Double = 0, details: [String: Any] = [:]) {
    if recording {
      var entry: [String: Any] = ["type": type, "id": id, "delta": delta, "duration": duration, "time": CACurrentMediaTime()]
      entry.merge(details) { _, value in value }
      events.append(entry)
    }
  }

  func resetRecording() { events.removeAll(keepingCapacity: true); frameSamples.removeAll(keepingCapacity: true) }

  // Reconcile only on actual camera/data/layout changes. Spatial hashing avoids
  // all-pairs collision checks, and offscreen quotes never allocate native views.
  func reconcile(map: MKMapView) {
    let visible = map.bounds.insetBy(dx: -ClusterLabGeometry.overscan, dy: -ClusterLabGeometry.overscan)
    let candidates = stations.compactMap { station -> LabProjectedStation? in
      let point = map.convert(station.coordinate, toPointTo: map)
      guard point.x.isFinite, point.y.isFinite, visible.contains(point) else { return nil }
      return LabProjectedStation(id: station.id, price: station.comparisonPrice, point: point, isRecommended: station.id == recommendedStationID, highlightE85: station.highlightE85)
    }
    let now = CACurrentMediaTime()
    let interval = now - projectionTime
    if interval > 0.004 && interval < 0.25 {
      let speed = candidates.compactMap { candidate -> CGFloat? in
        guard let old = previousProjection[candidate.id] else { return nil }
        return hypot(candidate.point.x - old.x, candidate.point.y - old.y) / interval
      }.max() ?? 0
      cameraSpeed = cameraSpeed * 0.3 + speed * 0.7
    }
    if interval > 0.004 {
      previousProjection = Dictionary(uniqueKeysWithValues: candidates.map { ($0.id, $0.point) })
      projectionTime = now
    }
    let contactFrames = Dictionary(uniqueKeysWithValues: candidates.map {
      ($0.id, ClusterLabGeometry.pillFrame(at: $0.point, selected: $0.id == emphasis.selectedId))
    })
    let dot = map.showsUserLocation && map.userLocation.location != nil ?
      map.convert(map.userLocation.coordinate, toPointTo: map) : nil
    let contactOffsets = ClusterLabLocationClearance.targets(frames: contactFrames, dot: dot,
      bounds: map.bounds.inset(by: map.safeAreaInsets).insetBy(dx: 15, dy: 15))
    self.contactOffsets = contactOffsets
    projectedPoints = Dictionary(uniqueKeysWithValues: candidates.map { ($0.id, $0.point) })
    let nextOwners = ClusterLabGeometry.owners(candidates, previous: canonicalOverview ? [:] : owners,
                                              selectedId: emphasis.selectedId, displayOffsets: contactOffsets)
    let nextMasses = Dictionary(grouping: nextOwners.keys, by: { nextOwners[$0]! }).mapValues(\.count)
    let positions = Dictionary(uniqueKeysWithValues: candidates.map { ($0.id, $0.point) })
    var nextBadgeOffsets: [String: CGFloat] = [:]
    for candidate in candidates {
      guard let owner = nextOwners[candidate.id], owner != candidate.id,
            let center = positions[owner] else { continue }
      let stretch = ClusterLabGeometry.badgeStretch(separation:
        CGPoint(x: candidate.point.x - center.x, y: candidate.point.y - center.y))
      nextBadgeOffsets[owner] = max(nextBadgeOffsets[owner] ?? ClusterLabGeometry.badgeOffset,
                                   ClusterLabGeometry.badgeOffset + stretch)
    }
    // Transition constructors read the last displayed badge/pill centers. When
    // leaving native transport, first restore those viewport coordinates in the
    // same commit, before spawning a split duplicate or calculating its travel.
    if panLayout == nil || nextOwners != owners { materializePanTranslation() }
    let changedGroups = Set(Set(nextOwners.keys).union(owners.keys).filter { nextOwners[$0] != owners[$0] }
      .flatMap { [nextOwners[$0], owners[$0]].compactMap { $0 } })
    for owner in changedGroups {
      if let previous = renderedBadgeOffsets[owner], let target = nextBadgeOffsets[owner] {
        let extra = 42 * (emphasis.scale(for: owner, priceMix: 1) - 1)
        badgeOffsetCarries[owner] = (previous - target - extra, now)
      }
    }
    badgeOffsetTargets = nextBadgeOffsets
    badgeOffsetCarries = badgeOffsetCarries.filter { nextBadgeOffsets[$0.key] != nil && now - $0.value.startedAt < 0.08 }
    if needsInitialLayout {
      needsInitialLayout = false
      let byId = Dictionary(uniqueKeysWithValues: stations.map { ($0.id, $0) })
      for station in stations {
        guard let ownerId = nextOwners[station.id], let owner = byId[ownerId] else { continue }
        let motion = LabStationMotion(station)
        motion.owner = ownerId; motion.point = owner.mapPoint; motion.settled = true
        motions[station.id] = motion
        if ownerId == station.id { _ = makePill(motion) }
        else if badges[ownerId] == nil {
          let badge = acquirePill(owner)
          addFocusAction(badge, id: ownerId)
          badges[ownerId] = badge
        }
      }
      owners = nextOwners
      return
    }
    var releases: [(child: String, parent: String, direction: LabVector, speed: CGFloat)] = []
    let previousCounts = Dictionary(grouping: motions.values.filter { $0.settled && $0.owner != $0.station.id }, by: \.owner)
      .mapValues(\.count)
    for id in Array(motions.keys) where nextOwners[id] == nil {
      retire(motions.removeValue(forKey: id)?.pill)
    }
    for station in stations where nextOwners[station.id] != nil {
      let motion = motions[station.id] ?? LabStationMotion(station)
      motions[station.id] = motion
      let nextOwner = nextOwners[station.id]!
      if motion.owner != nextOwner {
        let oldOwnerId = motion.owner
        let wasConnected = oldOwnerId != station.id && (motion.settled || motion.impactApplied)
        if motion.pill != nil {
          // A reversal inherits the pose/velocity actually displayed, including
          // its former cluster's recoil. It never jumps back to a bare map pin.
          motion.reaction = LabSpringBody(offset: motion.displayedReaction, velocity: motion.displayedReactionVelocity)
        }
        if motion.settled, motion.pill == nil, let oldOwner = motions[motion.owner] {
          // Split: create a 1:1 duplicate at the existing +n before changing it.
          motion.reaction = oldOwner.reaction
          motion.point = oldOwner.station.mapPoint
          motion.offset = renderedBadgeOffsets[motion.owner] ?? ClusterLabGeometry.badgeOffset
          if let badge = badges[motion.owner] {
            // Duplicate the stretched count exactly where it is rendered.
            // Remove the shared recoil before converting its base to MapKit.
            let center = CGPoint(x: badge.view.center.x - oldOwner.reaction.offset.x,
                                 y: badge.view.center.y - oldOwner.reaction.offset.y)
            let viewportPoint = CGPoint(x: center.x - ClusterLabGeometry.containerPadding,
                                        y: center.y - ClusterLabGeometry.containerPadding)
            motion.point = MKMapPoint(map.convert(viewportPoint, toCoordinateFrom: map))
            motion.offset = 0
          }
          motion.width = ClusterLabGeometry.badgeWidth
          motion.priceMix = 0
          motion.countCopy = true; motion.copyTintOwner = motion.owner; motion.revealStartedAt = nil
          motion.count = max(1, previousCounts[motion.owner] ?? 1)
          let pill = makePill(motion)
          motion.clearance = oldOwner.clearance
          pill.view.transform = CGAffineTransform(translationX: 0, y: motion.clearance)
          var center = project(motion.point, map: map)
          center.x += motion.offset + motion.reaction.offset.x
          center.y += motion.reaction.offset.y
          pill.render(center: center, width: motion.width, priceMix: 0,
                      count: motion.count, market: markets[station.id] ?? .unknown, dark: dark)
          let source = badges[motion.owner]?.view.center ?? center
          let sourceFrame = badges[motion.owner]?.view.frame ?? pill.view.frame
          event("split-spawn", id: station.id, delta: hypot(pill.view.center.x - source.x, pill.view.center.y - source.y),
                details: ["renderedDelta": hypot(pill.view.frame.midX - sourceFrame.midX, pill.view.frame.midY - sourceFrame.midY)])
        }
        let destination = stationsByID[nextOwner]!.mapPoint
        let start = project(motion.point, map: map)
        let end = project(destination, map: map)
        let nextOffset = nextOwner == station.id ? 0 : badgeOffset(for: nextOwner, at: now)
        let travel = hypot(end.x + nextOffset - start.x - motion.offset, end.y - start.y)
        let duration = ClusterLabGeometry.duration(distance: travel, speed: cameraSpeed,
          movementDuration: cameraStarted.map { now - $0 } ?? 0.16)
        if wasConnected && nextOwners[oldOwnerId] != nextOwner {
          let direction = LabVector(x: end.x + nextOffset - start.x - motion.offset,
                                    y: end.y - start.y)
          releases.append((station.id, oldOwnerId, direction * (1 / max(1, direction.length)),
                           min(900, 360 + cameraSpeed * 0.35 + travel * 1.5)))
        }
        motion.begin(duration: duration, travel: travel, speed: cameraSpeed)
        motion.quiet = overviewTransition
        motion.owner = nextOwner
        if nextOwner != station.id { motion.countCopy = false; motion.copyTintOwner = nil; motion.revealStartedAt = nil }
        motion.settled = false
        if nextOwner != station.id { event("merge-start", id: station.id) }
      }
      if !motion.settled && motion.pill == nil { _ = makePill(motion) }
    }
    for release in releases {
      guard motions[release.parent] != nil, let child = motions[release.child] else { continue }
      let mass = CGFloat(nextMasses[release.parent] ?? 1)
      child.glassParent = release.parent
      child.pendingRelease = LabPendingRelease(parent: release.parent, direction: release.direction,
        speed: release.speed, mass: mass, startedAt: now)
      event("split-stretch", id: release.child, details: ["owner": release.parent])
    }
    owners = nextOwners
  }

  #if DEBUG
  private(set) var projectionRequests = 0
  private(set) var projectionConversions = 0
  #endif

  @discardableResult
  func render(map: MKMapView, deltaTime: Double) -> Bool {
    materializePanTranslation()
    reusedPanLayout = false
    panLayout = nil
    // Many merged children share their owner's point. Cache exact projections
    // only for this synchronous render; never reuse across camera/layout frames.
    var projections: [LabProjectionKey: CGPoint] = [:]
    #if DEBUG
    projectionRequests = 0
    projectionConversions = 0
    #endif
    func project(_ point: MKMapPoint, map: MKMapView) -> CGPoint {
      #if DEBUG
      projectionRequests += 1
      #endif
      let key = LabProjectionKey(point)
      if let existing = projections[key] { return existing }
      let projected = self.project(point, map: map)
      projections[key] = projected
      #if DEBUG
      projectionConversions += 1
      #endif
      return projected
    }
    var animating = false
    var samples: [[String: Any]] = []
    var previousRenderedCenters: [ObjectIdentifier: CGPoint] = [:]
    if recording {
      for pill in motions.values.compactMap(\.pill) + Array(badges.values) where pill.view.superview != nil {
        previousRenderedCenters[ObjectIdentifier(pill.view)] = CGPoint(x: pill.view.frame.midX, y: pill.view.frame.midY)
      }
    }
    let reducedMotion = UIAccessibility.isReduceMotionEnabled
    let now = CACurrentMediaTime()
    if reducedMotion { badgeOffsetCarries.removeAll() }
    badgeOffsetCarries = badgeOffsetCarries.filter { now - $0.value.startedAt < 0.08 }
    let emphasisMoving = emphasis.advance(deltaTime, reducedMotion: reducedMotion)
    renderedBadgeOffsets = Dictionary(uniqueKeysWithValues: badgeOffsetTargets.keys.map {
      ($0, badgeOffset(for: $0, at: now))
    })
    animating = emphasisMoving || !badgeOffsetCarries.isEmpty
    for motion in motions.values {
      if reducedMotion { motion.pendingRelease = nil }
      if motion.owner == motion.station.id || !motion.settled {
        motion.reaction.advance(deltaTime, reducedMotion: reducedMotion)
      } else { motion.reaction = LabSpringBody() }
    }
    var connectedMasses = Dictionary(grouping: motions.values.filter {
      $0.owner != $0.station.id && ($0.settled || $0.impactApplied)
    }, by: \.owner).mapValues { $0.count + 1 }
    // One main-thread transaction updates positions, glass sizes, text, and
    // handoffs together. No asynchronous animation completions can race a pinch.
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    // A newly independent price can receive a child while still settling from
    // its own split. Update parents first so counts target their live pose.
    let renderOrder = motions.keys.sorted {
      let a = motions[$0]!.owner == $0, b = motions[$1]!.owner == $1
      return a == b ? $0 < $1 : a
    }
    for id in renderOrder {
      guard let motion = motions[id], let owner = motions[motion.owner] else { continue }
      let merged = motion.owner != id
      let targetPoint = merged ? owner.point : motion.station.mapPoint
      let targetOffset = merged ? (renderedBadgeOffsets[motion.owner] ?? ClusterLabGeometry.badgeOffset) + owner.offset : 0
      let targetWidth = merged ? ClusterLabGeometry.badgeWidth : 84
      let targetMix: CGFloat = merged ? 0 : 1
      if motion.settled {
        motion.point = targetPoint; motion.offset = targetOffset
      }
      var point = project(motion.point, map: map)
      point.x += motion.offset
      let previousRenderedPoint = point
      var target = project(targetPoint, map: map)
      target.x += targetOffset
      let distance = hypot(point.x - target.x, point.y - target.y)
      let error = max(distance, max(abs(targetWidth - motion.width), abs(targetMix - motion.priceMix) * 32))
      if deltaTime > 0 { motion.elapsed = max(0, CACurrentMediaTime() - motion.curveStartedAt) }
      var start = motion.settled ? target : project(motion.startPoint, map: map)
      if !motion.settled { start.x += motion.startOffset }
      let projectedTravel = hypot(target.x - start.x, target.y - start.y)
      let contactDelay = !motion.settled && merged && !reducedMotion && !motion.quiet ?
        (motion.contactCatch?.delay(at: motion.elapsed) ?? 0) : 0
      let quietTime = CGFloat(min(1, max(0, motion.elapsed / max(motion.duration, 0.001))))
      let quietProgress = quietTime * quietTime * quietTime * (quietTime * (quietTime * 6 - 15) + 10)
      let unresistedProgress = motion.settled ? 1 : motion.quiet ? quietProgress : ClusterLabGeometry.progress(
        elapsed: motion.elapsed, duration: motion.duration, distance: projectedTravel, speed: motion.launchSpeed)
      let delayedProgress = motion.settled ? 1 : motion.quiet ? quietProgress : ClusterLabGeometry.progress(
        elapsed: motion.elapsed - contactDelay, duration: motion.duration, distance: projectedTravel, speed: motion.launchSpeed)
      let progress = LabContactCatch.resistedProgress(unresisted: unresistedProgress,
        delayed: delayedProgress, distance: projectedTravel)
      motion.clearanceProgress = min(1, max(0, progress))
      motion.point = MKMapPoint(x: motion.startPoint.x + (targetPoint.x - motion.startPoint.x) * progress,
                               y: motion.startPoint.y + (targetPoint.y - motion.startPoint.y) * progress)
      motion.offset = motion.startOffset + (targetOffset - motion.startOffset) * progress
      motion.width = motion.startWidth + (targetWidth - motion.startWidth) * progress
      motion.priceMix = min(1, max(0, motion.startMix + (targetMix - motion.startMix) * progress))
      let completion = motion.quiet ? motion.duration : ClusterLabGeometry.completionDuration(for: motion.duration)
      // Consolidate the count at the first arrival. Its parent's shared spring
      // already carries the impact; overlapping count surfaces need not wait
      // for a second, independent rebound before their exact handoff.
      let reached = progress >= 1
      let arrived = motion.settled || (merged && reached) || motion.elapsed >= completion || (motion.startedAt == 0 && error < 0.001) || reducedMotion
      if arrived {
        motion.point = targetPoint; motion.offset = targetOffset
        motion.width = targetWidth; motion.priceMix = targetMix
      } else { animating = true }
      if !merged && motion.countCopy {
        // A departing +N must not turn red while still sitting on the green
        // accumulator. Reveal its own price/tint at the first home crossing,
        // after ending the temporary glass-family carry. Rebound continues.
        if motion.revealStartedAt == nil && (reached || arrived) {
          motion.glassParent = nil
          motion.revealStartedAt = now
        }
        let reveal = CGFloat(min(1, max(0, (now - (motion.revealStartedAt ?? now)) / 0.04)))
        motion.priceMix = reveal * reveal * (3 - 2 * reveal)
        if reveal >= 1 { motion.countCopy = false; motion.copyTintOwner = nil; motion.revealStartedAt = nil }
        else { animating = true }
      }
      if !merged && reached { motion.glassParent = nil }
      point = project(motion.point, map: map)
      point.x += motion.offset
      if merged && !motion.settled && !motion.impactApplied && deltaTime > 0 && progress >= 0.25 && !reducedMotion && !motion.quiet {
        // The impact happens on contact, not after the travelling pill vanishes.
        let contactX = abs(point.x + motion.reaction.offset.x - target.x - owner.reaction.offset.x)
        let contactY = abs(point.y + motion.reaction.offset.y - target.y - owner.reaction.offset.y)
        if contactX <= (motion.width + ClusterLabGeometry.badgeWidth) / 2 + ClusterLabGeometry.impactSpacing &&
           contactY <= ClusterLabGeometry.pillSize.height + ClusterLabGeometry.impactSpacing {
          motion.contactCatch = LabContactCatch(elapsed: motion.elapsed, outwardDuration: motion.duration * 0.68)
          if let contact = motion.contactCatch, contact.duration > 0 {
            event("contact-catch", id: id, duration: contact.duration,
                  details: ["owner": motion.owner])
          }
          let incoming = (LabVector(x: point.x - previousRenderedPoint.x, y: point.y - previousRenderedPoint.y) *
            (1 / CGFloat(deltaTime)) + motion.reaction.velocity).limited(to: 1200)
          let mass = CGFloat(connectedMasses[motion.owner] ?? 1)
          connectedMasses[motion.owner] = Int(mass) + 1
          let shared = ClusterLabDynamics.mergedVelocity(target: owner.reaction.velocity,
            incoming: incoming * ClusterLabDynamics.connectionVelocityRetention, targetMass: mass)
          // Both connected surfaces inherit the same impact velocity. Native
          // glass continues to merge them inside their shared native container.
          let common = motion.reaction.limitedVelocity(owner.reaction.limitedVelocity(shared))
          owner.reaction.velocity = common
          motion.reaction.velocity = common
          motion.impactApplied = true
          event("merge-impulse", id: id, delta: common.length,
                details: ["owner": motion.owner, "targetMass": mass,
                          "incomingX": incoming.x, "incomingY": incoming.y,
                          "sharedX": common.x, "sharedY": common.y])
        }
      }
      let carry = merged ? min(1, max(0, progress)) : 0
      let reaction = motion.reaction.offset * (1 - carry) + owner.reaction.offset * carry
      motion.displayedReaction = reaction
      motion.displayedReactionVelocity = motion.reaction.velocity * (1 - carry) + owner.reaction.velocity * carry
      let basePoint = point
      point.x += reaction.x; point.y += reaction.y
      if let pill = motion.pill {
        // Detached cached geometry was not visible on the previous frame.
        // Existing on-screen objects retain the full continuity measurement.
        let previousCenter = pill.view.superview == nil ? point : pill.view.center
        pill.view.accessibilityTraits = emphasis.selectedId == id && motion.priceMix > 0.5 ? [.selected] : []
        pill.render(center: point, width: motion.width, priceMix: motion.priceMix, count: motion.count,
                    market: nil, dark: dark, scale: emphasis.scale(for: id, priceMix: motion.priceMix))
        if arrived && merged { pill.view.transform = CGAffineTransform(translationX: 0, y: owner.clearance) }
        if recording {
          let marketId = tintOwner(for: id)
          // Compare the actual view with the original trajectory in the same
          // map projection, so the probe proves visible resistance at contact.
          let unresistedMapPoint = MKMapPoint(
            x: motion.startPoint.x + (targetPoint.x - motion.startPoint.x) * unresistedProgress,
            y: motion.startPoint.y + (targetPoint.y - motion.startPoint.y) * unresistedProgress)
          var unresisted = project(unresistedMapPoint, map: map)
          unresisted.x += motion.startOffset + (targetOffset - motion.startOffset) * unresistedProgress
          samples.append(["id": id, "x": pill.view.center.x, "y": pill.view.center.y,
                          "width": pill.view.bounds.width, "height": pill.view.bounds.height, "priceMix": motion.priceMix,
                          "tintScore": pill.tintScore, "tintUpdates": pill.tintUpdateCount,
                          "materialTint": pill.materialTint,
                          "tintOwner": marketId, "clusterOwner": motion.owner,
                          "releaseParent": motion.pendingRelease?.parent ?? "",
                          "quiet": motion.quiet, "progress": progress, "countCopy": motion.countCopy,
                          "copyParent": motion.copyTintOwner ?? "", "revealingPrice": motion.revealStartedAt != nil,
                          "rebound": max(0, ((basePoint.x - target.x) * (target.x - start.x) +
                            (basePoint.y - target.y) * (target.y - start.y)) / max(projectedTravel, 0.001)),
                          "reactionX": reaction.x, "reactionY": reaction.y,
                          "contactDelay": contactDelay,
                          "unresistedX": unresisted.x, "unresistedY": unresisted.y,
                          "homeX": target.x, "homeY": target.y, "baseX": basePoint.x, "baseY": basePoint.y,
                          "primary": !merged,
                          "role": merged ? "merge" : (motion.settled ? "price" : "split"),
                          "step": hypot(pill.view.center.x - previousCenter.x, pill.view.center.y - previousCenter.y),
                          "contained": container.bounds.contains(pill.view.frame)])
        }
      }
      if arrived && !motion.settled {
        motion.settled = true
        let handoffDelta = hypot(point.x - target.x - reaction.x, point.y - target.y - reaction.y)
        let duration = motion.startedAt == 0 ? 0 : CACurrentMediaTime() - motion.startedAt
        if merged { event("merge-arrive", id: id, delta: handoffDelta, duration: duration) }
        else { event("split-handoff", id: id, delta: handoffDelta, duration: duration) }
      }
    }

    let joined = Dictionary(grouping: motions.values.filter { $0.settled && $0.owner != $0.station.id }, by: \.owner)
    for ownerId in Array(badges.keys) where joined[ownerId] == nil {
      retire(badges.removeValue(forKey: ownerId))
    }
    for (ownerId, members) in joined {
      guard let owner = motions[ownerId] else { continue }
      let badge: ClusterLabPill
      if let existing = badges[ownerId] { badge = existing }
      else if let first = members.filter({ $0.pill != nil }).min(by: {
        $0.station.price == $1.station.price ? $0.station.id < $1.station.id : $0.station.price < $1.station.price
      }), let pill = first.pill {
        // The first arriving mover becomes the accumulator in place. The effect
        // view never remounts and no duplicate glass surface flashes underneath.
        badge = pill; first.pill = nil; badges[ownerId] = badge
        badge.adoptCluster(stationID: ownerId, price: owner.station.price, name: owner.station.name, highlightE85: owner.station.highlightE85)
        addFocusAction(badge, id: ownerId)
      } else { continue }
      var center = owner.pill?.view.center ?? project(owner.point, map: map)
      let attachmentOffset = renderedBadgeOffsets[ownerId] ?? ClusterLabGeometry.badgeOffset
      center.x += attachmentOffset
      badge.render(center: center, width: 44, priceMix: 0, count: members.count, market: nil, dark: dark)
      for member in members where member.pill != nil {
        let moverCenter = member.pill!.view.center
        let handoffDelta = hypot(moverCenter.x - badge.view.center.x, moverCenter.y - badge.view.center.y)
        // Match the accumulator's content as well as its geometry in this same
        // transaction before releasing the temporary native effect view.
        member.pill?.render(center: moverCenter, width: 44, priceMix: 0, count: members.count, market: nil, dark: dark)
        member.pill?.view.transform = badge.view.transform
        let renderedDelta = hypot(member.pill!.view.frame.midX - badge.view.frame.midX,
                                  member.pill!.view.frame.midY - badge.view.frame.midY)
        let retired = member.pill; member.pill = nil
        retire(retired)
        event("merge-handoff", id: member.station.id, delta: handoffDelta, details: ["renderedDelta": renderedDelta])
      }
      if recording {
        samples.append(["id": "badge:\(ownerId)", "x": badge.view.center.x, "y": badge.view.center.y,
                        "width": badge.view.bounds.width, "count": members.count, "role": "badge",
                        "attachmentOffset": attachmentOffset, "priceMix": 0,
                        "tintScore": badge.tintScore, "tintUpdates": badge.tintUpdateCount,
                        "materialTint": badge.materialTint,
                        "tintOwner": tintOwner(for: ownerId), "clusterOwner": ownerId, "releaseParent": "",
                        "reactionX": owner.reaction.offset.x, "reactionY": owner.reaction.offset.y,
                        "contained": container.bounds.contains(badge.view.frame)])
      }
    }
    // First let the existing native glass surfaces pull apart. Apply the same
    // balanced recoil only after visible edge separation, not at membership
    // change while the two copies still occupy the exact same position.
    if deltaTime > 0 {
      for id in motions.keys.sorted() {
        guard let child = motions[id], let release = child.pendingRelease else { continue }
        guard !reducedMotion, let parent = motions[release.parent],
              let childView = child.pill?.view, let parentView = parent.pill?.view else {
          child.pendingRelease = nil
          continue
        }
        var gap = ClusterLabGeometry.capsuleGap(childView.frame, parentView.frame)
        if let badge = badges[release.parent] {
          gap = min(gap, ClusterLabGeometry.capsuleGap(childView.frame, badge.view.frame))
        }
        let age = CACurrentMediaTime() - release.startedAt
        if recording, let index = samples.firstIndex(where: { $0["id"] as? String == id }) {
          samples[index]["stretchGap"] = gap
          samples[index]["stretchAge"] = age
        }
        let reachedHome = child.settled || child.revealStartedAt != nil
        guard (gap >= ClusterLabGeometry.glassSpacing * 0.75 && age >= 0.025) || reachedHome else { continue }
        if child.quiet { child.pendingRelease = nil; continue }
        let before = parent.reaction.velocity * release.mass + child.reaction.velocity
        let oldParentVelocity = parent.reaction.velocity, oldChildVelocity = child.reaction.velocity
        _ = ClusterLabDynamics.release(parent: &parent.reaction, child: &child.reaction,
          direction: release.direction, speed: release.speed, remainingMass: release.mass)
        parent.displayedReactionVelocity = parent.displayedReactionVelocity + parent.reaction.velocity - oldParentVelocity
        child.displayedReactionVelocity = child.displayedReactionVelocity + child.reaction.velocity - oldChildVelocity
        let after = parent.reaction.velocity * release.mass + child.reaction.velocity
        event("split-impulse", id: id, delta: (after - before).length,
          details: ["owner": release.parent, "remainingMass": release.mass,
                    "gap": gap, "stretchDuration": age, "arrived": reachedHome])
        child.pendingRelease = nil
      }
    }
    animating = animating || motions.values.contains {
      $0.pendingRelease != nil || (($0.owner == $0.station.id || !$0.settled) && $0.reaction.isMoving)
    }
    var renderedPills: [String: ClusterLabPill] = [:]
    for (id, motion) in motions { if let pill = motion.pill { renderedPills[id] = pill } }
    for (id, badge) in badges { renderedPills["badge:\(id)"] = badge }
    let renderedViews = renderedPills.mapValues(\.view)
    // MapKit's annotation-visibility flag can lag a camera jump by a frame.
    // Use the known geographic fix immediately; distant projected dots cannot
    // overlap a visible pill. This keeps first-frame clearance deterministic.
    let dot: CGPoint? = map.showsUserLocation && map.userLocation.location != nil ?
      project(MKMapPoint(map.userLocation.coordinate), map: map) : nil
    var groupFrames: [String: CGRect] = [:]
    for (id, motion) in motions where motion.owner == id {
      guard let pill = motion.pill else { continue }
      // Untransformed frames keep avoidance separate from map projection and
      // the approved springs. Never feed the previous nudge back into its solve.
      var frame = CGRect(x: pill.view.center.x - pill.view.bounds.width / 2,
                         y: pill.view.center.y - pill.view.bounds.height / 2,
                         width: pill.view.bounds.width, height: pill.view.bounds.height)
      if let badge = badges[id] {
        frame = frame.union(CGRect(x: badge.view.center.x - 22, y: badge.view.center.y - 16, width: 44, height: 32))
      }
      groupFrames[id] = frame
    }
    let safeBounds = map.bounds.inset(by: map.safeAreaInsets).insetBy(dx: 15, dy: 15)
      .offsetBy(dx: ClusterLabGeometry.containerPadding, dy: ClusterLabGeometry.containerPadding)
    let clearance = locationClearance.update(frames: groupFrames, dot: dot, bounds: safeBounds,
                                             deltaTime: deltaTime, reducedMotion: reducedMotion)
    animating = animating || clearance.moving
    for motion in motions.values {
      let target = clearance.offsets[motion.owner] ?? 0
      motion.clearance = motion.settled || reducedMotion ? target :
        motion.startClearance + (target - motion.startClearance) * motion.clearanceProgress
      let transform = CGAffineTransform(translationX: 0, y: motion.clearance)
      if let view = motion.pill?.view, view.transform != transform { view.transform = transform }
    }
    for (id, badge) in badges {
      let transform = CGAffineTransform(translationX: 0, y: motions[id]?.clearance ?? 0)
      if badge.view.transform != transform { badge.view.transform = transform }
    }
    // A departing duplicate stays in its original glass family through the
    // native neck's remaining reach, independently of the recoil trigger.
    for motion in motions.values where motion.glassParent != nil {
      guard let parentId = motion.glassParent, let child = motion.pill?.view,
            let parent = motions[parentId]?.pill?.view else {
        motion.glassParent = nil; continue
      }
      let gap = min(ClusterLabGeometry.capsuleGap(child.frame, parent.frame),
                    badges[parentId].map { ClusterLabGeometry.capsuleGap(child.frame, $0.view.frame) } ?? .infinity)
      if gap > ClusterLabGeometry.glassSpacing && motion.pendingRelease == nil { motion.glassParent = nil }
    }
    let logicalTints = Dictionary(uniqueKeysWithValues: renderedPills.keys.map { key in
      (key, tintOwner(for: key.hasPrefix("badge:") ? String(key.dropFirst(6)) : key))
    })
    // Prewarm effects from primary map anchors, but never let a count edge or
    // displacement create a visible bridge between independent logical parents.
    // Actual membership commits at the same capsule contact as native glass.
    let familyFrames = Dictionary(uniqueKeysWithValues: Set(logicalTints.values).compactMap { id -> (String, CGRect)? in
      guard let motion = motions[id] else { return nil }
      let center = project(motion.station.mapPoint, map: map)
      let size = motion.pill?.view.bounds.size ?? ClusterLabGeometry.pillSize
      return (id, CGRect(x: center.x - size.width / 2, y: center.y - size.height / 2,
                         width: size.width, height: size.height))
    })
    let footprints = Dictionary(grouping: renderedViews.keys, by: { logicalTints[$0]! })
      .mapValues { $0.compactMap { renderedViews[$0]?.frame } }
    let previews = ClusterLabGlassGrouping.previews(anchors: familyFrames.map {
      LabGlassItem(id: $0.key, frame: $0.value)
    }, footprints: footprints)
    // Tint is locked to the station identity stored on the native pill. A
    // moving +N copy never borrows the parent's winning ID. Only the attached
    // accumulator represents its parent (bound when created or adopted).
    for pill in renderedPills.values { pill.applyMarket(markets[pill.stationID] ?? .unknown) }
    let anchors = Dictionary(uniqueKeysWithValues: stations.enumerated().compactMap { rank, station -> (String, Int)? in
      guard let motion = motions[station.id], motion.owner == station.id, motion.settled else { return nil }
      return (station.id, stations.count - rank)
    })
    let families = logicalTints.mapValues { previews[$0] ?? $0 }
    let highlightedFamilies = Set(renderedPills.compactMap { id, pill in
      pill.tintScore > 0 && !pill.highlightE85 ? families[id] : nil
    })
    let connections = glassGroups.update(renderedViews, families: families, anchors: anchors,
                                         highlightedFamilies: highlightedFamilies,
                                         yellowIDs: Set(renderedPills.filter { $0.value.highlightE85 }.keys),
                                         recordConnections: recording)
    for pill in renderedPills.values {
      pill.didAssignGlassContainer(highlighted: glassGroups.containsHighlight(pill.view),
                                   market: markets[pill.stationID] ?? .unknown)
    }
    if recording {
      // Handoffs are recorded as events; frame samples describe surviving views.
      samples.removeAll { renderedViews[$0["id"] as? String ?? ""] == nil }
      for index in samples.indices {
        if let id = samples[index]["id"] as? String, let view = renderedViews[id] {
          if let pill = renderedPills[id], let connection = connections[id] {
            samples[index]["logicalTintOwner"] = logicalTints[id]
            samples[index]["glassConnection"] = connection
            samples[index]["tintOwner"] = pill.stationID
            if let family = logicalTints[id], let anchor = familyFrames[family] {
              samples[index]["glassFamily"] = previews[family] ?? family
              samples[index]["familyAnchor"] = ["x": anchor.midX, "y": anchor.midY,
                "width": anchor.width, "height": anchor.height]
            }
            samples[index]["tintScore"] = pill.tintScore
            samples[index]["tintUpdates"] = pill.tintUpdateCount
            samples[index]["materialReassertions"] = pill.materialReassertions
            samples[index]["glassHighlightDomain"] = glassGroups.containsHighlight(view)
            samples[index]["materialTint"] = pill.materialTint
          }
          samples[index]["glassGroup"] = glassGroups.group(of: view)
          samples[index]["glassLayer"] = glassGroups.paintLayer(of: view)
          samples[index]["glassReparents"] = glassGroups.reparents(of: view)
          samples[index]["nativeLayoutError"] = max(
            abs(ClusterLabGlass.content(of: view).bounds.width - view.bounds.width),
            abs(ClusterLabGlass.content(of: view).bounds.height - view.bounds.height))
          samples[index]["clearanceY"] = view.transform.ty
          samples[index]["x"] = view.frame.midX
          samples[index]["y"] = view.frame.midY
          if let previous = previousRenderedCenters[ObjectIdentifier(view)] {
            samples[index]["step"] = hypot(view.frame.midX - previous.x, view.frame.midY - previous.y)
          }
          samples[index]["contained"] = container.bounds.contains(view.frame)
        }
      }
    }
    CATransaction.commit()
    if recording {
      frameSamples.append(["time": CACurrentMediaTime(), "views": samples,
                           "viewCount": glassGroups.pillCount, "glassGroupCount": glassGroups.groupCount,
                           "glassMaterialResets": glassGroups.materialResetCount,
                           "stationCount": motions.count, "animating": animating, "owners": owners,
                           "selectedId": emphasis.selectedId ?? "",
                           "cheapestStationID": cheapestStationID ?? "",
                           "recommendedStationID": recommendedStationID ?? "",
                           "userLocation": dot.map { ["x": $0.x, "y": $0.y] } ?? [:]])
    }
    if !animating, !recording, map.camera.pitch == 0, projectedPoints.count >= 3,
       motions.values.allSatisfy({ $0.settled && $0.glassParent == nil }) {
      let padding = ClusterLabGeometry.containerPadding
      panLayout = ClusterLabPanLayout(points: projectedPoints, owners: owners, contacts: contactOffsets,
        groupFrames: groupFrames.mapValues { $0.offsetBy(dx: -padding, dy: -padding) },
        // The clearance solver retains sub-0.05pt target changes. Snapshot
        // its raw targets separately from the intentionally retained pose.
        clearanceTargets: ClusterLabLocationClearance.targets(frames: groupFrames, dot: dot, bounds: safeBounds),
        dot: dot.map { CGPoint(x: $0.x - padding, y: $0.y - padding) }, bounds: map.bounds,
        safeBounds: safeBounds.offsetBy(dx: -padding, dy: -padding), mapSize: map.visibleMapRect.size, heading: map.camera.heading,
        selected: emphasis.selectedId, dark: dark, reducedMotion: reducedMotion)
    }
    return animating
  }
}
