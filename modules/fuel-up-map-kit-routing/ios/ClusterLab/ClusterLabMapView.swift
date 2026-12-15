import ExpoModulesCore
import MapKit

final class ClusterLabMapView: ExpoView, MKMapViewDelegate {
  let map = MKMapView()
  let renderer = ClusterLabRenderer()
  let onMapReady = EventDispatcher()
  let onResearchMapInteraction = EventDispatcher()
  private var researchInteraction: ClusterLabResearchInteraction?
  private var reportedMapReady = false
  private var contentReady = false
  private var hasRenderedMap = false
  private var hasPresentedStations = false
  private var revealed = false
  let onStationSelect = EventDispatcher()
  let onOverviewChange = EventDispatcher()
  let onHighwayCorridorChange = EventDispatcher()
  private let highwayCorridor = ClusterLabHighwayCorridor()
  private var highwayModeEnabled = true
  private var highwayPolylineOverlay: MKPolyline?
  private var highwayConnectorOverlay: MKPolyline?
  private var lastCorridorOverlayCoords: [CLLocationCoordinate2D] = []
  private var lastHighwayActive = false
  private var highwayRefitPending = false
  private var highwayDisplayMiles: Double = 0
  private var lastHighwayHeadingUpdateAt: CFTimeInterval = 0
  private var overview = true
  private var overviewDestination: MKMapCamera?
  private var fittedOverview: (stations: [ClusterLabStation], bounds: CGRect, location: CGPoint?, camera: MKMapCamera)?
  private var overlayBottomInset: CGFloat = 0
  private var focusedStationId: String?
  private lazy var mapAnchor = ClusterLabMapAnchor(container: renderer.container)
  private var focusInteraction: ClusterLabFocusInteraction?
  private var frameClock: ClusterLabFrameClock?
  private var lastTimestamp: CFTimeInterval = 0
  private var needsReconcile = true
  private var cameraMoving = false
  private var animationMoving = false
  private var active = false
  private var origin: CLLocationCoordinate2D?
  private var latestOriginValue: [String: Double]?
  private var observers: [NSObjectProtocol] = []
  private var pendingProbe: String?
  private var lastProbe: String?
  private var latestStations: [ClusterLabStation] = []
  private var needsCameraFit = true
  private var animateDeferredFit = false
  private var fittedSize = CGSize.zero
  private var fittedInsets = UIEdgeInsets.zero
  private var isFittingCamera = false
  private var mapStyle: String?
  private var lastProgrammaticCameraAt: CFTimeInterval = 0
  private var lastCameraMode = "initial_overview"
  private var focusedStartedAt: CFTimeInterval = 0
  private var lastFocusMetrics: [String: Any] = [:]
  private var perfSampleLastEmittedAt: CFTimeInterval = 0
  private var perfWindowMaxElapsed: CFTimeInterval = 0
  private var perfWindowDroppedFrames = 0
  private var perfWindowReconcileMaxMs: Double = 0
  var probe: ClusterLabProbe?
  #if DEBUG
  private let launchProbe = ClusterLabLaunchProbe()
  private let performanceProbe = ClusterLabPerformanceProbe()
  #endif

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    clipsToBounds = false
    map.delegate = self
    map.showsCompass = false
    map.showsScale = false
    map.showsUserLocation = false
    map.isPitchEnabled = false
    setMapStyle("muted")
    map.setRegion(MKCoordinateRegion(center: .init(latitude: 37.3346, longitude: -122.009),
                                    span: .init(latitudeDelta: 0.06, longitudeDelta: 0.06)), animated: false)
    addSubview(map)
    mapAnchor.attach(to: map)
    focusInteraction = ClusterLabFocusInteraction(view: self)
    highwayCorridor.onOverlayUpdate = { [weak self] coords in
      self?.updateHighwayOverlay(coords)
    }
    highwayCorridor.onStateChange = { [weak self] payload in
      guard let self, self.probe == nil else { return }
      let isActive = (payload["active"] as? Bool) ?? false
      if isActive != self.lastHighwayActive {
        self.lastHighwayActive = isActive
        if !isActive { self.clearHighwayConnector() }
        if self.overview && !self.cameraMoving && self.focusedStationId == nil {
          self.highwayRefitPending = true
          // Frame the blue highway corridor immediately even before corridor stations finish fetching.
          self.needsCameraFit = true
          self.animateDeferredFit = true
          self.refresh()
        }
      } else if isActive && self.highwayModeEnabled && self.overview && !self.cameraMoving && self.focusedStationId == nil {
        // Keep the moving user dot & ahead blue corridor framed when cruising in overview.
        if let coord = self.framingLocation {
          let pt = self.map.convert(coord, toPointTo: self.map)
          if !self.fitBounds.insetBy(dx: 28, dy: 28).contains(pt) {
            self.needsCameraFit = true
            self.animateDeferredFit = true
            self.refresh()
          }
        }
      }
      self.onHighwayCorridorChange(payload)
    }
    researchInteraction = ClusterLabResearchInteraction(map: map, contextProvider: { [weak self] in
      guard let self else { return [:] }
      var ctx: [String: Any] = ["priorCameraMode": self.lastCameraMode]
      if self.lastProgrammaticCameraAt > 0 {
        ctx["msSinceLastProgrammaticCamera"] = max(0, Int(((CACurrentMediaTime() - self.lastProgrammaticCameraAt) * 1000).rounded()))
      }
      if let user = self.framingLocation {
        let meters = CLLocation(latitude: user.latitude, longitude: user.longitude)
          .distance(from: CLLocation(latitude: self.map.region.center.latitude, longitude: self.map.region.center.longitude))
        ctx["viewportCenterDistanceFromUserMiles"] = ((meters / 1609.344) * 100).rounded() / 100
      }
      return ctx
    }) { [weak self] fields in
      guard let self, self.active, self.probe == nil else { return }
      self.lastCameraMode = "manual"
      self.onResearchMapInteraction(fields)
    }
    observers.append(NotificationCenter.default.addObserver(forName: UIApplication.didEnterBackgroundNotification,
                                                            object: nil, queue: .main) { [weak self] _ in
      self?.probe?.cancel()
      self?.stopFrames()
    })
    observers.append(NotificationCenter.default.addObserver(forName: UIApplication.didBecomeActiveNotification,
                                                            object: nil, queue: .main) { [weak self] _ in self?.refresh() })
    for name in [UIAccessibility.reduceMotionStatusDidChangeNotification, UIAccessibility.reduceTransparencyStatusDidChangeNotification] {
      observers.append(NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in self?.refresh() })
    }
  }

  deinit {
    observers.forEach(NotificationCenter.default.removeObserver)
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    // Parent covers every visible pill and its offscreen approach. Extra space
    // includes the whole 84-point shell, refraction, and the +n displacement.
    map.frame = bounds
    researchInteraction?.attach()
    if bounds.size != fittedSize || safeAreaInsets != fittedInsets { needsCameraFit = true }
    mapAnchor.layout(map: map)
    refresh()
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    if window == nil { probe?.cancel(); stopFrames() } else { refresh() }
  }

  override func safeAreaInsetsDidChange() {
    super.safeAreaInsetsDidChange()
    needsCameraFit = true
    refresh()
  }

  func setStations(_ values: [[String: Any]]) {
    var seen = Set<String>()
    let next = values.compactMap(ClusterLabStation.init).filter { seen.insert($0.id).inserted }
    // Background price/location refreshes update pins without taking the camera
    // away from the user. Only the initial station presentation (or entering/exiting
    // highway corridor mode while in overview) needs a camera fit.
    if !hasPresentedStations && next != latestStations { needsCameraFit = true }
    if highwayRefitPending && overview && !cameraMoving && focusedStationId == nil && next != latestStations {
      highwayRefitPending = false
      needsCameraFit = true
      animateDeferredFit = true
    }
    latestStations = next
    guard probe == nil else { return }
    #if DEBUG
    guard !performanceProbe.ownsStations else { return }
    #endif
    renderer.setStations(latestStations)
    refresh()
  }

  func restoreStationsAfterProbe() { renderer.setStations(latestStations); needsCameraFit = true }

  func restoreOriginAfterProbe() {
    if let latestOriginValue { setOrigin(latestOriginValue) }
  }

  func setOrigin(_ value: [String: Double]) {
    guard let latitude = value["latitude"], let longitude = value["longitude"],
          CLLocationCoordinate2DIsValid(.init(latitude: latitude, longitude: longitude)) else { return }
    latestOriginValue = value
    guard probe == nil else { return }
    if let origin, abs(origin.latitude - latitude) < 0.00001 && abs(origin.longitude - longitude) < 0.00001 { return }
    let firstOrigin = origin == nil
    origin = .init(latitude: latitude, longitude: longitude)
    if !hasPresentedStations && !reportedMapReady { needsCameraFit = true }
    if firstOrigin && latestStations.isEmpty && !reportedMapReady {
      setRegion(.init(center: origin!, span: .init(latitudeDelta: 0.06, longitudeDelta: 0.06)),
                animated: revealed && !UIAccessibility.isReduceMotionEnabled)
    }
    refresh()
  }

  func setRegion(_ region: MKCoordinateRegion, animated: Bool) {
    if !animated { mapAnchor.prepareForCameraJump(to: region.center) }
    map.setRegion(region, animated: animated)
  }

  func setDark(_ value: Bool) {
    overrideUserInterfaceStyle = value ? .dark : .light
    renderer.dark = value
    if !lastCorridorOverlayCoords.isEmpty {
      updateHighwayOverlay(lastCorridorOverlayCoords)
    }
    if let focusedStationId {
      updateHighwayConnector(forStationId: focusedStationId)
    }
    refresh()
  }

  func setHighwayDisplayMiles(_ value: Double) {
    let normalized = value.isFinite && value > 0 ? value : 0
    let prev = highwayDisplayMiles
    highwayDisplayMiles = normalized
    highwayCorridor.setDisplayHorizonMiles(normalized > 0 ? normalized : nil)
    // When the adaptive density horizon changes significantly (e.g. urban 8 mi -> rural 18 mi)
    // while in overview, smoothly refit the Show All view to match the new corridor horizon.
    if highwayModeEnabled && highwayCorridor.isActive && overview && !cameraMoving && focusedStationId == nil {
      if prev <= 0 || abs(normalized - prev) >= max(2.0, prev * 0.25) {
        needsCameraFit = true
        animateDeferredFit = true
        refresh()
      }
    }
  }

  func setHighwayModeEnabled(_ value: Bool) {
    guard value != highwayModeEnabled else { return }
    highwayModeEnabled = value
    if value {
      if !lastCorridorOverlayCoords.isEmpty {
        updateHighwayOverlay(lastCorridorOverlayCoords)
      }
      if let focusedStationId {
        updateHighwayConnector(forStationId: focusedStationId)
      }
    } else {
      removeHighwayPolylineOverlay()
      clearHighwayConnector()
    }
    if overview && !cameraMoving && focusedStationId == nil {
      highwayRefitPending = true
      needsCameraFit = true
      animateDeferredFit = true
      refresh()
    }
  }

  func setMapStyle(_ value: String) {
    guard value != mapStyle else { return }
    mapStyle = value
    switch value {
    case "satellite":
      map.preferredConfiguration = MKImageryMapConfiguration(elevationStyle: .flat)
    case "hybrid":
      let config = MKHybridMapConfiguration(elevationStyle: .flat)
      config.pointOfInterestFilter = .excludingAll
      map.preferredConfiguration = config
    default:
      let config = MKStandardMapConfiguration(elevationStyle: .flat, emphasisStyle: value == "muted" ? .muted : .default)
      config.showsTraffic = value == "driving"
      config.pointOfInterestFilter = .excludingAll
      map.preferredConfiguration = config
    }
  }

  func setActive(_ value: Bool) {
    if value && !active { needsCameraFit = true; focusedStationId = nil; renderer.emphasis.reset() }
    if !value || needsCameraFit { renderer.container.isHidden = true }
    active = value
    map.showsUserLocation = value
    if active { refresh() } else {
      probe?.cancel()
      stopFrames()
      removeHighwayPolylineOverlay()
      clearHighwayConnector()
    }
  }

  func mapView(_ mapView: MKMapView, regionWillChangeAnimated animated: Bool) {
    if !isFittingCamera && !needsCameraFit && overviewDestination == nil {
      renderer.endOverview()
      setOverview(false)
    }
    cameraMoving = true
    if !reportedMapReady { hasRenderedMap = false }
    renderer.cameraBegan()
    refresh()
  }

  func mapViewDidFinishRenderingMap(_ mapView: MKMapView, fullyRendered: Bool) {
    if fullyRendered { hasRenderedMap = true }
    refresh()
  }

  func setContentReady(_ ready: Bool) {
    contentReady = ready
    refresh()
  }

  func setRevealed(_ value: Bool) { revealed = value }

  private func reportReadyIfNeeded() {
    guard !reportedMapReady, contentReady, origin != nil, hasRenderedMap,
          !cameraMoving, latestStations.isEmpty || (hasPresentedStations && !needsCameraFit) else { return }
    reportedMapReady = true
    onMapReady([:])
  }

  func mapViewDidChangeVisibleRegion(_ mapView: MKMapView) { refresh() }

  func mapView(_ mapView: MKMapView, viewFor annotation: MKAnnotation) -> MKAnnotationView? {
    annotation === mapAnchor.annotation ? mapAnchor.view : nil
  }

  func mapView(_ mapView: MKMapView, rendererFor overlay: MKOverlay) -> MKOverlayRenderer {
    if let polyline = overlay as? MKPolyline {
      let highwayRenderer = ClusterLabHighwayPolylineRenderer(overlay: polyline)
      highwayRenderer.isDarkTheme = renderer.dark
      highwayRenderer.isConnector = (polyline === highwayConnectorOverlay)
      return highwayRenderer
    }
    return MKOverlayRenderer(overlay: overlay)
  }

  func mapView(_ mapView: MKMapView, didAdd views: [MKAnnotationView]) {
    for view in views where view.annotation is MKUserLocation {
      view.zPriority = .max
      view.selectedZPriority = .max
    }
    refresh()
  }

  func mapView(_ mapView: MKMapView, didUpdate userLocation: MKUserLocation) {
    // The location dot moves independently after the initial presentation.
    // Explicit station selection and Show All remain the camera controls;
    // while cruising in Highway Mode overview, keep the map oriented heading-up.
    if active && probe == nil, let location = userLocation.location {
      highwayCorridor.ingest(location)
      if highwayModeEnabled && highwayCorridor.isActive && overview && !cameraMoving && focusedStationId == nil {
        let now = CACurrentMediaTime()
        if let targetHeading = highwayCorridor.headingDegrees,
           circularHeadingDelta(map.camera.heading, targetHeading) >= 6.0,
           now - lastHighwayHeadingUpdateAt >= 1.2 {
          needsCameraFit = true
          animateDeferredFit = true
        } else if let coordinate = framingLocation {
          let pt = map.convert(coordinate, toPointTo: map)
          if !fitBounds.insetBy(dx: 28, dy: 28).contains(pt) {
            needsCameraFit = true
            animateDeferredFit = true
          }
        }
      }
    }
    if !hasPresentedStations && !reportedMapReady && overview && !cameraMoving && probe == nil,
       let coordinate = framingLocation {
      let point = map.convert(coordinate, toPointTo: map)
      if !fitBounds.insetBy(dx: 16, dy: 16).contains(point) { needsCameraFit = true }
    }
    refresh()
  }

  private func circularHeadingDelta(_ a: CLLocationDirection, _ b: CLLocationDirection) -> Double {
    let diff = abs((a - b).truncatingRemainder(dividingBy: 360.0))
    return min(diff, 360.0 - diff)
  }

  private var framingLocation: CLLocationCoordinate2D? {
    if let location = map.userLocation.location, location.horizontalAccuracy >= 0,
       CLLocationCoordinate2DIsValid(location.coordinate) { return location.coordinate }
    return origin
  }
  func mapView(_ mapView: MKMapView, regionDidChangeAnimated animated: Bool) {
    if !isFittingCamera, let destination = overviewDestination {
      overviewDestination = nil
      let camera = map.camera
      let target = CLLocation(latitude: destination.centerCoordinate.latitude, longitude: destination.centerCoordinate.longitude)
      let actual = CLLocation(latitude: camera.centerCoordinate.latitude, longitude: camera.centerCoordinate.longitude)
      // A gesture may interrupt the overview flight. Only the completed target
      // counts as overview; otherwise keep the return action available.
      let positionTolerance = max(2.0, destination.centerCoordinateDistance * 0.001)
      if actual.distance(from: target) > positionTolerance ||
          abs(camera.centerCoordinateDistance / destination.centerCoordinateDistance - 1) > 0.005 ||
          circularHeadingDelta(camera.heading, destination.heading) > 0.25 {
        renderer.endOverview()
        setOverview(false)
      }
    }
    cameraMoving = false
    renderer.cameraEnded()
    refresh()
  }

  private var hasValidLayout: Bool {
    bounds.width > 0 && bounds.height > 0 && map.bounds.size == bounds.size &&
      renderer.container.bounds.size == bounds.insetBy(dx: -ClusterLabGeometry.containerPadding, dy: -ClusterLabGeometry.containerPadding).size
  }

  var fitBounds: CGRect {
    // Points are the native iOS layout unit. The 2pt allowance also protects the
    // requested 15pt empty margin from projection rounding and glass refraction.
    let usable = bounds.inset(by: UIEdgeInsets(top: safeAreaInsets.top + 17, left: safeAreaInsets.left + 17,
                                 bottom: max(safeAreaInsets.bottom + 17, min(overlayBottomInset, bounds.height - safeAreaInsets.top - 64)),
                                 right: safeAreaInsets.right + 17))
    return ClusterLabCameraFit.belowHeader(usable)
  }

  func setOverlayBottomInset(_ value: CGFloat) {
    guard value.isFinite, abs(value - overlayBottomInset) > 1 else { return }
    overlayBottomInset = max(0, value)
    if !hasPresentedStations || overviewDestination != nil || probe != nil { needsCameraFit = true }
    refresh()
  }

  func didFocusStation(_ id: String, metrics: [String: Any] = [:]) {
    renderer.endOverview()
    overviewDestination = nil
    setOverview(false)
    focusedStationId = id; needsCameraFit = false
    lastFocusMetrics = metrics
    let now = CACurrentMediaTime()
    lastProgrammaticCameraAt = now
    focusedStartedAt = now
    lastCameraMode = "station_focus"
    renderer.emphasis.select(id)
    updateHighwayConnector(forStationId: id)
  }

  func selectStation(_ id: String) -> Bool {
    guard focusStation(id) else { return false }
    var event = lastFocusMetrics
    event["id"] = id
    onStationSelect(event)
    return true
  }

  @discardableResult
  func showAll() -> Bool {
    let fromAltitude = map.camera.centerCoordinateDistance
    let now = CACurrentMediaTime()
    let msInFocus = focusedStartedAt > 0 ? max(0, Int(((now - focusedStartedAt) * 1000).rounded())) : 0
    renderer.beginOverview()
    focusedStationId = nil
    focusedStartedAt = 0
    renderer.emphasis.select(nil)
    clearHighwayConnector()
    let fitted = (highwayModeEnabled && highwayCorridor.isActive && !highwayCorridor.displayedCoordinates.isEmpty)
      ? fitHighwayCorridorCamera(stations: renderer.stations, animated: !UIAccessibility.isReduceMotionEnabled)
      : fitCamera(to: renderer.stations, animated: !UIAccessibility.isReduceMotionEnabled, mode: "show_all")
    if !fitted { needsCameraFit = true }
    let toAltitude = overviewDestination?.centerCoordinateDistance ?? map.camera.centerCoordinateDistance
    if probe == nil {
      onOverviewChange([
        "overview": true,
        "reason": "show_all",
        "fromAltitudeMeters": fromAltitude.rounded(),
        "toAltitudeMeters": toAltitude.rounded(),
        "msInFocusedView": msInFocus,
      ])
    }
    refresh()
    return fitted
  }

  private func setOverview(_ value: Bool) {
    guard overview != value else { return }
    overview = value
    if probe == nil { onOverviewChange(["overview": value]) }
  }

  @discardableResult
  func fitCamera(to stations: [ClusterLabStation], animated: Bool = false, mode: String = "initial_overview") -> Bool {
    guard !isFittingCamera, let first = stations.first else { return false }
    let world = MKMapRect.world.width
    let location = framingLocation.map(MKMapPoint.init)
    let locationKey = location.map { CGPoint(x: $0.x, y: $0.y) }
    let xs = (stations.map { $0.mapPoint.x } + (location.map { [$0.x] } ?? [])).sorted()
    // Unwrap the shortest longitude interval, including searches at ±180°.
    let gapIndex = xs.indices.max { a, b in
      let gapA = (a + 1 < xs.count ? xs[a + 1] : xs[0] + world) - xs[a]
      let gapB = (b + 1 < xs.count ? xs[b + 1] : xs[0] + world) - xs[b]
      return gapA < gapB
    }!
    let start = xs[(gapIndex + 1) % xs.count]
    let points = stations.map { station -> LabProjectedStation in
      let p = station.mapPoint
      return LabProjectedStation(id: station.id, price: station.comparisonPrice,
        point: CGPoint(x: p.x < start ? p.x + world : p.x, y: p.y), isRecommended: station.isRecommended, highlightE85: station.highlightE85)
    }
    let projectedLocation = location.map { CGPoint(x: $0.x < start ? $0.x + world : $0.x, y: $0.y) }
    let maximumScale = bounds.width / (250 * MKMapPointsPerMeterAtLatitude(first.latitude))
    guard let fit = ClusterLabCameraFit.rect(for: points, viewport: bounds.size,
                                             usable: fitBounds, maximumScale: maximumScale,
                                             userLocation: projectedLocation) else { return false }
    // MapKit fits into its layout margins. Convert that inner viewport from the
    // solved full-screen projection, so native safe areas aren't counted twice.
    let nativeViewport = map.bounds.inset(by: map.layoutMargins)
    let unitsPerPoint = fit.width / bounds.width
    let rect = MKMapRect(x: fit.minX + nativeViewport.minX * unitsPerPoint,
                         y: fit.minY + nativeViewport.minY * unitsPerPoint,
                         width: nativeViewport.width * unitsPerPoint,
                         height: nativeViewport.height * unitsPerPoint)
    isFittingCamera = true
    defer { isFittingCamera = false }
    #if DEBUG
    launchProbe.fit(animated: animated, visible: hasPresentedStations, contentReady: contentReady, inset: overlayBottomInset)
    #endif
    if animated, let saved = fittedOverview, saved.stations == stations, saved.bounds == fitBounds,
       saved.location == locationKey,
       let camera = saved.camera.copy() as? MKMapCamera {
      overviewDestination = camera.copy() as? MKMapCamera
      setOverview(true)
      map.setCamera(camera, animated: true)
      lastProgrammaticCameraAt = CACurrentMediaTime()
      lastCameraMode = mode
      fittedSize = bounds.size; fittedInsets = safeAreaInsets
      needsCameraFit = false; needsReconcile = true
      return true
    }
    if animated, let camera = map.camera.copy() as? MKMapCamera {
      // Measure MapKit's current scale, independent of heading. Solve the same
      // overview as initial layout, then let one native camera flight do the work.
      let center = map.convert(camera.centerCoordinate, toPointTo: map)
      let a = MKMapPoint(map.convert(center, toCoordinateFrom: map))
      let b = MKMapPoint(map.convert(CGPoint(x: center.x + 100, y: center.y), toCoordinateFrom: map))
      let dx = min(abs(b.x - a.x), world - abs(b.x - a.x))
      let currentUnitsPerPoint = hypot(dx, b.y - a.y) / 100
      guard currentUnitsPerPoint.isFinite, currentUnitsPerPoint > 0 else { return false }
      let target = MKMapPoint(x: fit.minX + center.x * unitsPerPoint,
                              y: fit.minY + center.y * unitsPerPoint).coordinate
      let latitudeScale = MKMetersPerMapPointAtLatitude(target.latitude) /
        MKMetersPerMapPointAtLatitude(camera.centerCoordinate.latitude)
      camera.centerCoordinateDistance *= unitsPerPoint / currentUnitsPerPoint * latitudeScale
      camera.centerCoordinate = target; camera.heading = 0; camera.pitch = 0
      overviewDestination = camera.copy() as? MKMapCamera
      fittedOverview = (stations, fitBounds, locationKey, camera.copy() as! MKMapCamera)
      setOverview(true)
      map.setCamera(camera, animated: true)
      lastProgrammaticCameraAt = CACurrentMediaTime()
      lastCameraMode = mode
      fittedSize = bounds.size; fittedInsets = safeAreaInsets
      needsCameraFit = false; needsReconcile = true
      return true
    }
    // Finish any prior focus flight before applying this initial/layout fit.
    let camera = map.camera.copy() as! MKMapCamera
    camera.heading = 0; camera.pitch = 0
    map.setCamera(camera, animated: false)
    mapAnchor.prepareForCameraJump(to: MKMapPoint(x: rect.midX, y: rect.midY).coordinate)
    map.setVisibleMapRect(rect, animated: false)
    fittedOverview = (stations, fitBounds, locationKey, map.camera.copy() as! MKMapCamera)
    lastProgrammaticCameraAt = CACurrentMediaTime()
    lastCameraMode = mode
    renderer.prepareForCameraFit()
    overviewDestination = nil
    setOverview(true)
    fittedSize = bounds.size; fittedInsets = safeAreaInsets
    needsCameraFit = false; needsReconcile = true; animationMoving = false
    return true
  }

  private func fitIfNeeded() {
    guard needsCameraFit, pendingProbe == nil else { return }
    guard probe != nil || contentReady else { return }
    // MapKit may expose the destination camera while its presentation is still
    // flying. Replacing that flight with another fit can jump to the destination.
    // Coalesce layout changes until the native flight ends, then animate any
    // remaining adjustment from the settled camera.
    if overviewDestination != nil { animateDeferredFit = true; return }
    let animateFit = (animateDeferredFit || (probe == nil && (hasPresentedStations || revealed))) &&
      !UIAccessibility.isReduceMotionEnabled
    animateDeferredFit = false
    if let probe {
      // Probe fixtures still receive real card/safe-area layout updates before
      // their camera sequence starts, just like the production station set.
      if probe.canRefitForLayoutChange { fitCamera(to: renderer.stations) }
      else if animateFit {
        fitCamera(to: renderer.stations, animated: true)
      }
    } else if let id = focusedStationId, latestStations.contains(where: { $0.id == id }) {
      focusStation(id)
    } else if highwayModeEnabled && highwayCorridor.isActive && !highwayCorridor.displayedCoordinates.isEmpty {
      fitHighwayCorridorCamera(stations: latestStations, animated: animateFit)
    } else {
      fitCamera(to: latestStations, animated: animateFit)
    }
  }

  func refresh() {
    guard !isFittingCamera, active, window != nil, hasValidLayout, UIApplication.shared.applicationState != .background else { return }
    needsReconcile = true
    startFrames()
    // Older UIKit has no late-commit observer. Keep its immediate delegate
    // update as a fallback; modern iOS coalesces all updates into one frame.
    if frameClock?.synchronizesWithCommit == false {
      fitIfNeeded()
      if !deferInitialOverlayIfNeeded() {
        mapAnchor.layout(map: map, translation: .zero)
        renderer.reconcile(map: map)
        needsReconcile = false
        animationMoving = renderer.render(map: map, deltaTime: 0)
        updatePresentation()
      }
    }
    startPendingProbe()
  }

  private func deferInitialOverlayIfNeeded() -> Bool {
    // Stations may arrive before the carousel reports its height. Building pills
    // against that provisional camera wastes native glass work and then retires
    // it at the initial fit. MapKit keeps loading; build only the settled layout.
    guard probe == nil, !hasPresentedStations,
          !contentReady || needsCameraFit || cameraMoving else { return false }
    // Empty results can become ready without a station fit. Keep readiness and
    // delegate callbacks alive, but don't spin a display loop awaiting JS/tiles.
    updatePresentation()
    frameClock?.requestContinuous(false)
    lastTimestamp = 0
    return true
  }

  private func startFrames() {
    if frameClock == nil {
      lastTimestamp = 0
      frameClock = ClusterLabFrameClock(view: map) { [weak self] time in self?.tick(time) }
    }
    frameClock?.requestContinuous(true)
  }

  private func stopFrames() {
    frameClock = nil; lastTimestamp = 0; cameraMoving = false
  }

  private func tick(_ time: CFTimeInterval) {
    guard active, window != nil, hasValidLayout, UIApplication.shared.applicationState != .background else { return }
    // Pause background cluster rendering while a bubble-reveal snapshot covers Home
    // (once Home has already signaled readiness) so it doesn't compete for GPU/CPU.
    if reportedMapReady && ClusterLabRevealGate.isRevealing { return }
    fitIfNeeded()
    guard !deferInitialOverlayIfNeeded() else { return }
    guard needsReconcile || cameraMoving || animationMoving || mapAnchor.needsPlacementUpdate || probe != nil else {
      frameClock?.requestContinuous(false)
      lastTimestamp = 0
      return
    }
    let elapsed = lastTimestamp == 0 ? 1.0 / Double(window?.screen.maximumFramesPerSecond ?? 60) : max(0, time - lastTimestamp)
    lastTimestamp = time
    probe?.tick(time: time)
    #if DEBUG
    let performanceStart = CACurrentMediaTime()
    #endif
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    defer { CATransaction.commit() }
    let reconcileStart = CACurrentMediaTime()
    if needsReconcile || cameraMoving {
      needsReconcile = false
      renderer.reconcile(map: map)
    }
    let reconcileMs = (CACurrentMediaTime() - reconcileStart) * 1000
    if probe == nil && (cameraMoving || animationMoving) {
      let targetFrame = 1.0 / Double(max(60, window?.screen.maximumFramesPerSecond ?? 60))
      perfWindowMaxElapsed = max(perfWindowMaxElapsed, elapsed)
      if elapsed > targetFrame * 1.75 { perfWindowDroppedFrames += 1 }
      perfWindowReconcileMaxMs = max(perfWindowReconcileMaxMs, reconcileMs)
    }
    #if DEBUG
    let reconcileEnd = CACurrentMediaTime()
    #endif
    let panTranslation = cameraMoving && !animationMoving && probe == nil ? renderer.panTranslation(map: map) : nil
    mapAnchor.layout(map: map, translation: panTranslation ?? .zero)
    if panTranslation == nil { animationMoving = renderer.render(map: map, deltaTime: elapsed) }
    #if DEBUG
    launchProbe.record(reconcile: reconcileEnd - performanceStart,
                       render: CACurrentMediaTime() - reconcileEnd,
                       contentReady: contentReady, needsFit: needsCameraFit)
    let panErrors = performanceProbe.isManualPan ? renderer.panErrors(map: map, translation: panTranslation ?? .zero) : (geometry: CGFloat(0), screen: CGFloat(0))
    performanceProbe.record(time: time, reconcile: reconcileEnd - performanceStart,
                            render: CACurrentMediaTime() - reconcileEnd,
                            projectionRequests: panTranslation == nil ? renderer.projectionRequests : 0,
                            projectionConversions: panTranslation == nil ? renderer.projectionConversions : 0, cameraMoving: cameraMoving,
                            panReused: panTranslation != nil,
                            panError: panErrors.screen, geometryError: panErrors.geometry)
    #endif
    updatePresentation()
    probe?.recordAnchor(mapAnchor.sample(map: map))
    let continuous = needsReconcile || cameraMoving || animationMoving || mapAnchor.needsPlacementUpdate || probe != nil
    frameClock?.requestContinuous(continuous)
    if !continuous {
      lastTimestamp = 0
      if probe == nil && perfWindowMaxElapsed > 0 {
        let now = CACurrentMediaTime()
        if now - perfSampleLastEmittedAt >= 30 {
          // Sampled lightweight real-device frame health (10% random, or always if droppedFrames >= 3).
          let shouldEmit = perfWindowDroppedFrames >= 3 || Int.random(in: 0..<10) == 0
          if shouldEmit {
            perfSampleLastEmittedAt = now
            OnboardingTelemetry.emit("cluster_perf_sample", [
              "droppedFrames": perfWindowDroppedFrames,
              "reconcileDurationMs": (perfWindowReconcileMaxMs * 10).rounded() / 10,
              "durationMs": Int((perfWindowMaxElapsed * 1000).rounded()),
              "stationCount": latestStations.count,
            ])
          }
        }
        perfWindowMaxElapsed = 0
        perfWindowDroppedFrames = 0
        perfWindowReconcileMaxMs = 0
      }
    }
  }

  var canPlayUnlockChipCascade: Bool {
    probe == nil && !UIAccessibility.isReduceMotionEnabled && hasPresentedStations && !renderer.container.isHidden
  }

  func prepareUnlockChipCascade() {
    guard canPlayUnlockChipCascade else { return }
    renderer.prepareUnlockChipCascade(in: self)
  }

  func playUnlockChipCascade() {
    guard probe == nil else { return }
    renderer.playUnlockChipCascade(in: self)
  }

  func finishUnlockChipCascadeIfNeeded() {
    renderer.finishUnlockChipCascadeIfNeeded()
  }

  private func updatePresentation() {
    // Once visible, keep chips attached throughout any deferred layout/refit.
    let ready = probe != nil || hasPresentedStations || (contentReady && !needsCameraFit && !cameraMoving)
    renderer.container.isHidden = !ready
    if ready && !latestStations.isEmpty { hasPresentedStations = true }
    reportReadyIfNeeded()
    #if DEBUG
    performanceProbe.startIfRequested(view: self, ready: reportedMapReady)
    launchProbe.sample(map: map, visible: ready, ready: reportedMapReady, count: latestStations.count, inset: overlayBottomInset,
                       contentReady: contentReady, needsFit: needsCameraFit)
    launchProbe.verifyCameraIfRequested(view: self, ready: reportedMapReady, inset: overlayBottomInset)
    #endif
  }

  @discardableResult
  private func fitHighwayCorridorCamera(stations: [ClusterLabStation], animated: Bool) -> Bool {
    guard !isFittingCamera, bounds.width > 0, bounds.height > 0 else { return false }
    let corridorCoords = highwayCorridor.displayedCoordinates
    guard corridorCoords.count >= 2 else { return fitCamera(to: stations, animated: animated) }

    // Heading-up framing for Highway Mode:
    // Always orients the map so the user's current travel direction points straight UP,
    // fitting the blue location dot, active forward corridor horizon, and displayed corridor
    // stations inside the unobscured Liquid Glass viewport.
    let targetHeading = highwayCorridor.headingDegrees ?? 0.0
    let theta = targetHeading * .pi / 180.0
    let cosT = cos(theta)
    let sinT = sin(theta)

    let anchor = framingLocation ?? corridorCoords[0]
    let metersPerDegLat = 111_320.0
    let metersPerDegLon = max(1_000.0, 111_320.0 * cos(anchor.latitude * .pi / 180.0))

    var minRight = Double.infinity
    var maxRight = -Double.infinity
    var minUp = Double.infinity
    var maxUp = -Double.infinity

    func includeCoordinate(_ coord: CLLocationCoordinate2D) {
      guard CLLocationCoordinate2DIsValid(coord) else { return }
      let dEast = (coord.longitude - anchor.longitude) * metersPerDegLon
      let dNorth = (coord.latitude - anchor.latitude) * metersPerDegLat
      let right = dEast * cosT - dNorth * sinT
      let up = dEast * sinT + dNorth * cosT
      if right < minRight { minRight = right }
      if right > maxRight { maxRight = right }
      if up < minUp { minUp = up }
      if up > maxUp { maxUp = up }
    }

    if let user = framingLocation { includeCoordinate(user) }
    let step = max(1, corridorCoords.count / 24)
    for i in stride(from: 0, to: corridorCoords.count, by: step) {
      includeCoordinate(corridorCoords[i])
    }
    if let last = corridorCoords.last { includeCoordinate(last) }
    for station in stations.prefix(16) {
      includeCoordinate(station.coordinate)
    }
    guard minRight.isFinite, maxRight.isFinite, minUp.isFinite, maxUp.isFinite else { return false }

    // Enforce a comfortable minimum span (~3.0 mi) so short/tight segments never over-zoom.
    let minSpanMeters = 4_800.0
    let spanRight = max(minSpanMeters, maxRight - minRight)
    let spanUp = max(minSpanMeters, maxUp - minUp)
    let midRight = (minRight + maxRight) * 0.5
    let midUp = (minUp + maxUp) * 0.5

    let insets = UIEdgeInsets(
      top: safeAreaInsets.top + 108,
      left: safeAreaInsets.left + 38,
      bottom: max(safeAreaInsets.bottom + 36, min(overlayBottomInset + 26, bounds.height - safeAreaInsets.top - 128)),
      right: safeAreaInsets.right + 38
    )
    let usableWidth = max(120.0, Double(bounds.width - insets.left - insets.right))
    let usableHeight = max(120.0, Double(bounds.height - insets.top - insets.bottom))
    let metersPerPoint = max(spanRight / usableWidth, spanUp / usableHeight)
    guard metersPerPoint.isFinite, metersPerPoint > 0 else { return false }

    // Shift camera target so the corridor midpoint sits at the center of the unobscured viewport
    // (above the bottom station card and below the top highway pill).
    let usableMidX = Double(insets.left) + usableWidth * 0.5
    let usableMidY = Double(insets.top) + usableHeight * 0.5
    let offsetRightPoints = Double(bounds.width) * 0.5 - usableMidX
    let offsetUpPoints = usableMidY - Double(bounds.height) * 0.5

    let camRight = midRight + offsetRightPoints * metersPerPoint
    let camUp = midUp + offsetUpPoints * metersPerPoint
    let camEast = camRight * cosT + camUp * sinT
    let camNorth = -camRight * sinT + camUp * cosT
    let targetCoord = CLLocationCoordinate2D(
      latitude: max(-85.0, min(85.0, anchor.latitude + camNorth / metersPerDegLat)),
      longitude: anchor.longitude + camEast / metersPerDegLon
    )
    guard CLLocationCoordinate2DIsValid(targetCoord) else { return false }

    // Convert desired screen scale (meters/pt) to MapKit centerCoordinateDistance independently
    // of current heading and latitude using the live map projection.
    let world = MKMapRect.world.width
    let curCam = map.camera
    let centerPt = map.convert(curCam.centerCoordinate, toPointTo: map)
    let pA = MKMapPoint(map.convert(centerPt, toCoordinateFrom: map))
    let pB = MKMapPoint(map.convert(CGPoint(x: centerPt.x + 100, y: centerPt.y), toCoordinateFrom: map))
    let dx = min(abs(pB.x - pA.x), world - abs(pB.x - pA.x))
    let currentMetersPerPoint = (hypot(dx, pB.y - pA.y) / 100.0) * MKMetersPerMapPointAtLatitude(curCam.centerCoordinate.latitude)
    let rawDistance: CLLocationDistance
    if currentMetersPerPoint.isFinite, currentMetersPerPoint > 0, curCam.centerCoordinateDistance.isFinite, curCam.centerCoordinateDistance > 0 {
      rawDistance = curCam.centerCoordinateDistance * (metersPerPoint / currentMetersPerPoint)
    } else {
      rawDistance = (metersPerPoint * Double(bounds.height)) / (2.0 * tan(15.0 * .pi / 180.0))
    }
    let minZoom = map.cameraZoomRange?.minCenterCoordinateDistance ?? 600.0
    let targetDistance = max(max(600.0, minZoom), min(180_000.0, rawDistance))

    let nextCamera = MKMapCamera(
      lookingAtCenter: targetCoord,
      fromDistance: targetDistance,
      pitch: 0,
      heading: targetHeading
    )

    isFittingCamera = true
    defer { isFittingCamera = false }
    if !animated {
      mapAnchor.prepareForCameraJump(to: targetCoord)
    }
    overviewDestination = animated ? (nextCamera.copy() as? MKMapCamera) : nil
    setOverview(true)
    map.setCamera(nextCamera, animated: animated)
    let now = CACurrentMediaTime()
    lastProgrammaticCameraAt = now
    lastHighwayHeadingUpdateAt = now
    lastCameraMode = "highway_corridor"
    fittedSize = bounds.size; fittedInsets = safeAreaInsets
    needsCameraFit = false; needsReconcile = true
    return true
  }

  private func updateHighwayOverlay(_ coords: [CLLocationCoordinate2D]?) {
    lastCorridorOverlayCoords = coords ?? []
    removeHighwayPolylineOverlay()
    guard probe == nil, highwayModeEnabled, let coords, coords.count >= 2 else { return }
    var mutable = coords
    let polyline = MKPolyline(coordinates: &mutable, count: mutable.count)
    highwayPolylineOverlay = polyline
    map.addOverlay(polyline, level: .aboveRoads)
  }

  private func removeHighwayPolylineOverlay() {
    if let existing = highwayPolylineOverlay {
      map.removeOverlay(existing)
      highwayPolylineOverlay = nil
    }
  }

  private func updateHighwayConnector(forStationId id: String) {
    clearHighwayConnector()
    guard probe == nil, highwayModeEnabled, highwayCorridor.isActive,
          let station = latestStations.first(where: { $0.id == id }) else { return }
    let stationCoord = CLLocationCoordinate2D(latitude: station.latitude, longitude: station.longitude)
    guard let anchor = highwayCorridor.nearestCoordinate(to: stationCoord) else { return }
    // Only draw an off-ramp connector when the station is noticeably off the highway centerline.
    guard ClusterLabHighwayCorridor.distanceMeters(anchor, stationCoord) >= 80 else { return }
    var pts = [anchor, stationCoord]
    let connector = MKPolyline(coordinates: &pts, count: pts.count)
    highwayConnectorOverlay = connector
    map.addOverlay(connector, level: .aboveRoads)
  }

  private func clearHighwayConnector() {
    if let existing = highwayConnectorOverlay {
      map.removeOverlay(existing)
      highwayConnectorOverlay = nil
    }
  }

  func requestProbe(_ token: String?) {
    #if DEBUG
    guard let token, !token.isEmpty, token != lastProbe else { return }
    pendingProbe = token
    startPendingProbe()
    #endif
  }

  private func startPendingProbe() {
    // Use the same readiness signal as the live map: the card must have
    // reported its height before the first-frame fixture is fitted/recorded.
    guard active, contentReady, window != nil, hasValidLayout, let token = pendingProbe, probe == nil else { return }
    pendingProbe = nil; lastProbe = token
    removeHighwayPolylineOverlay()
    clearHighwayConnector()
    probe = ClusterLabProbe(view: self, token: token)
    probe?.start()
    startFrames()
  }
}
