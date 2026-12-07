import MapKit

// A single map-level recognizer keeps the glass carrier noninteractive and
// leaves native pan/pinch/rotate gestures in control. No button overlays.
final class ClusterLabFocusInteraction: NSObject, UIGestureRecognizerDelegate, UILargeContentViewerInteractionDelegate {
  private weak var view: ClusterLabMapView?

  init(view: ClusterLabMapView) {
    self.view = view
    super.init()
    let tap = UITapGestureRecognizer(target: self, action: #selector(tapped(_:)))
    tap.delegate = self
    tap.cancelsTouchesInView = false
    // Focus on finger-up; waiting for a possible second tap adds the system's
    // double-tap timeout before any calculation or camera movement can begin.
    let magnifier = UILargeContentViewerInteraction(delegate: self)
    view.map.addInteraction(magnifier)
    tap.require(toFail: magnifier.gestureRecognizerForExclusionRelationship)
    view.map.addGestureRecognizer(tap)
    view.renderer.onFocus = { [weak view] id in view?.selectStation(id) ?? false }
  }

  func largeContentViewerInteraction(_ interaction: UILargeContentViewerInteraction,
                                     itemAt point: CGPoint) -> UILargeContentViewerItem? {
    guard let view else { return nil }
    return view.renderer.largeContentItem(at: point, in: view.map)
  }

  func largeContentViewerInteraction(_ interaction: UILargeContentViewerInteraction,
                                     didEndOn item: UILargeContentViewerItem?, at point: CGPoint) {
    guard item != nil, let view,
          let id = view.renderer.station(at: point, in: view.map) else { return }
    view.selectStation(id)
  }

  func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
    guard let view else { return false }
    return view.renderer.station(at: touch.location(in: view.map), in: view.map) != nil
  }

  func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer,
                         shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer) -> Bool { true }

  @objc private func tapped(_ tap: UITapGestureRecognizer) {
    guard tap.state == .ended, let view,
          let id = view.renderer.station(at: tap.location(in: view.map), in: view.map) else { return }
    view.selectStation(id)
  }
}

extension ClusterLabMapView {
  @discardableResult
  func focusStation(_ id: String) -> Bool {
    guard bounds.width > 0, bounds.height > 0,
          let station = renderer.stations.first(where: { $0.id == id }) else { return false }
    let points = renderer.stations.map { LabProjectedStation(id: $0.id, price: $0.comparisonPrice,
      point: map.convert($0.coordinate, toPointTo: map), isRecommended: $0.isRecommended, highlightE85: $0.highlightE85) }
    // MapKit observes its current camera: mutating it applies the destination
    // immediately. Configure an independent copy so setCamera can animate
    // from the existing viewport to the calculated destination.
    guard let camera = map.camera.copy() as? MKMapCamera else { return false }
    let latitudeScale = MKMetersPerMapPointAtLatitude(station.latitude) /
      MKMetersPerMapPointAtLatitude(camera.centerCoordinate.latitude)
    let distance = camera.centerCoordinateDistance * latitudeScale
    guard distance.isFinite, distance > 0 else { return false }
    let zoomRangeMin = map.cameraZoomRange?.minCenterCoordinateDistance ?? 0
    let dot = map.userLocation.location.map { map.convert($0.coordinate, toPointTo: map) }
    let ownerId = renderer.clusterOwners[id]
    let clusterSize = ownerId.map { owner in renderer.clusterOwners.values.filter { $0 == owner }.count } ?? 1
    let wasCluster = clusterSize > 1
    var usedHardZoomFloor = false
    let targetDistance: CLLocationDistance
    // Unified focus algorithm for BOTH real station taps and the live map probe:
    // 1. Prefer the comfortable 6 km floor when the station is already isolated there.
    // 2. Fall back to the 3.5 km floor when closer zoom isolates it.
    // 3. For very dense stations that still overlap at 3.5 km, zoom to the exact
    //    isolation scale (down to minimumDistance) so tapping a dense station always isolates it.
    let preferredFloor = max(ClusterLabZoomPolicy.focusPreferredMinDistance, zoomRangeMin)
    let hardFloor = max(ClusterLabZoomPolicy.focusHardMinDistance, zoomRangeMin)
    let minimumDistance = max(20, zoomRangeMin)
    guard let preferredPlan = ClusterLabFocus.plan(id: id, stations: points, previous: renderer.clusterOwners,
      dot: dot, bounds: fitBounds, maximumScale: max(1, distance / preferredFloor)) else { return false }
    if preferredPlan.isolated {
      if distance < hardFloor {
        // Relax back out to the comfortable single-station view if previously over-zoomed.
        targetDistance = preferredFloor
      } else {
        targetDistance = min(camera.centerCoordinateDistance, max(preferredFloor, distance / preferredPlan.scale))
      }
    } else {
      usedHardZoomFloor = true
      guard let tightPlan = ClusterLabFocus.plan(id: id, stations: points, previous: renderer.clusterOwners,
        dot: dot, bounds: fitBounds, maximumScale: max(1, distance / hardFloor)) else { return false }
      if tightPlan.isolated {
        let solvedDistance = max(hardFloor, distance / tightPlan.scale)
        targetDistance = distance < hardFloor ? hardFloor : min(camera.centerCoordinateDistance, solvedDistance)
      } else {
        guard let isolationPlan = ClusterLabFocus.plan(id: id, stations: points, previous: renderer.clusterOwners,
          dot: dot, bounds: fitBounds, maximumScale: max(1, distance / minimumDistance)) else { return false }
        targetDistance = min(camera.centerCoordinateDistance, max(minimumDistance, distance / isolationPlan.scale))
      }
    }
    let effectiveScale = distance / targetDistance
    let didFocusZoom = abs(targetDistance - camera.centerCoordinateDistance) > 25
    // Center the station in the unobscured map, above the React card. Project
    // that offset back through the existing heading before the native zoom.
    let point = map.convert(station.coordinate, toPointTo: map)
    let cameraCenter = map.convert(camera.centerCoordinate, toPointTo: map)
    camera.centerCoordinate = map.convert(CGPoint(
      x: point.x + (cameraCenter.x - fitBounds.midX) / effectiveScale,
      y: point.y + (cameraCenter.y - fitBounds.midY) / effectiveScale), toCoordinateFrom: map)
    camera.centerCoordinateDistance = targetDistance
    // Existing physical split/merge animation follows MapKit's actual movement.
    // No custom camera tween, intermediate camera probes, or gesture blocking.
    didFocusStation(id, metrics: [
      "wasCluster": wasCluster,
      "clusterSize": clusterSize,
      "didFocusZoom": didFocusZoom,
      "usedHardZoomFloor": usedHardZoomFloor,
      "focusedAltitudeMeters": targetDistance.rounded(),
    ])
    map.setCamera(camera, animated: !UIAccessibility.isReduceMotionEnabled)
    refresh()
    return true
  }
}
