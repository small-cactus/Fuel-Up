import MapKit

// Observe existing recognizers; do not install gestures, replace delegates, or
// alter MapKit/cluster animation. Programmatic camera changes produce no events.
@MainActor final class ClusterLabResearchInteraction: NSObject {
  private weak var map: MKMapView?
  private let emit: ([String: Any]) -> Void
  private let contextProvider: () -> [String: Any]
  private let attached = NSHashTable<UIGestureRecognizer>.weakObjects()
  private var gestureStarts: [ObjectIdentifier: (altitude: CLLocationDistance, center: CLLocationCoordinate2D)] = [:]
  private var lastEmittedAt: CFTimeInterval = 0

  init(map: MKMapView,
       contextProvider: @escaping () -> [String: Any] = { [:] },
       emit: @escaping ([String: Any]) -> Void) {
    self.map = map; self.contextProvider = contextProvider; self.emit = emit
    super.init()
    attach()
  }
  deinit {
    for gesture in attached.allObjects { gesture.removeTarget(self, action: #selector(changed(_:))) }
  }
  func attach() {
    guard let map else { return }
    func walk(_ view: UIView) {
      for gesture in view.gestureRecognizers ?? [] where kind(gesture) != nil && !attached.contains(gesture) {
        attached.add(gesture); gesture.addTarget(self, action: #selector(changed(_:)))
      }
      for child in view.subviews { walk(child) }
    }
    walk(map)
  }
  private func kind(_ gesture: UIGestureRecognizer) -> String? {
    if gesture is UIPinchGestureRecognizer { return "pinch" }
    if gesture is UIPanGestureRecognizer { return "pan" }
    if gesture is UIRotationGestureRecognizer { return "rotate" }
    if let tap = gesture as? UITapGestureRecognizer, tap.numberOfTapsRequired > 1 { return "double_tap" }
    return nil
  }
  @objc private func changed(_ gesture: UIGestureRecognizer) {
    guard let map, let kind = kind(gesture) else { return }
    let key = ObjectIdentifier(gesture)
    if gesture.state == .began {
      gestureStarts[key] = (altitude: map.camera.centerCoordinateDistance, center: map.region.center)
      return
    }
    guard gesture.state == .ended || gesture.state == .cancelled else { return }
    let start = gestureStarts.removeValue(forKey: key)
    let now = CACurrentMediaTime()
    // Coalesce simultaneous pinch+pan completions within 120ms so one finger gesture produces one clean event.
    if kind == "pan" && now - lastEmittedAt < 0.12 { return }
    lastEmittedAt = now
    let region = map.region
    let endAltitude = map.camera.centerCoordinateDistance
    let startAltitude = start?.altitude ?? endAltitude
    let ratio = startAltitude > 0 && endAltitude.isFinite ? endAltitude / startAltitude : 1.0
    let zoomDirection = ratio > 1.04 ? "out" : ratio < 0.96 ? "in" : "flat"
    let panDeltaMeters: Double
    if let startCenter = start?.center {
      panDeltaMeters = CLLocation(latitude: startCenter.latitude, longitude: startCenter.longitude)
        .distance(from: CLLocation(latitude: region.center.latitude, longitude: region.center.longitude))
    } else {
      panDeltaMeters = 0
    }
    var payload = contextProvider()
    payload["surface"] = "home_map"
    payload["gesture"] = kind
    payload["phase"] = gesture.state == .cancelled ? "cancelled" : "ended"
    payload["altitudeMetersStart"] = startAltitude.rounded()
    payload["altitudeMetersEnd"] = endAltitude.rounded()
    payload["altitudeRatio"] = (ratio * 1000).rounded() / 1000
    payload["zoomDirection"] = zoomDirection
    payload["panDeltaMeters"] = panDeltaMeters.rounded()
    payload["viewport"] = [
      "latitude": region.center.latitude, "longitude": region.center.longitude,
      "latitudeDelta": region.span.latitudeDelta, "longitudeDelta": region.span.longitudeDelta,
      "heading": map.camera.heading, "distanceMeters": endAltitude
    ]
    emit(payload)
  }
}
