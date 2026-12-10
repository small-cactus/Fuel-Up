import SwiftUI
import CoreLocation
import UserNotifications

struct OnboardingBrand: Identifiable, Equatable {
  let id: String
  let label: String
  let count: Int
  init?(_ value: [String: Any]) {
    guard let id = value["id"] as? String, let label = value["label"] as? String else { return nil }
    self.id = id; self.label = label; count = value["count"] as? Int ?? 0
  }
}

// Draft choices live in Swift throughout navigation. Only completion persists them.
final class OnboardingModel: NSObject, ObservableObject, CLLocationManagerDelegate {
  static let pageCount = 5
  static let standardDefaultRadius = 10.0
  static let wideFuelDefaultRadius = 12.0
  static func defaultRadius(for fuel: String, requiresE85: Bool) -> Double {
    (fuel == "diesel" || fuel == "e85" || requiresE85) ? wideFuelDefaultRadius : standardDefaultRadius
  }
  @Published var requestingAlerts = false
  @Published var alertsDenied = false
  private var skipBrands = false
  private var priceAlertsEnabled = false
  private var radiusCustomized = false
  private var densityDefaultRadius: Double?
  var hasCustomizedRadius: Bool { radiusCustomized }
  private var stepEnteredAt = ProcessInfo.processInfo.systemUptime
  private var brandSearchCount = 0
  let mapPresentation = OnboardingMapPresentation()
  @Published var step = 0 {
    didSet {
      guard tracksLocation, step != oldValue else { return }
      let now = ProcessInfo.processInfo.systemUptime
      let dwell = max(0, ((now - stepEnteredAt) * 100).rounded() / 100)
      stepEnteredAt = now
      var exitFields: [String: Any] = [
        "step": oldValue,
        "durationSeconds": dwell,
        "direction": step > oldValue ? "forward" : "back",
      ]
      if oldValue == 3 { exitFields["brandSearchCount"] = brandSearchCount }
      OnboardingTelemetry.emit("onboarding_step_exit", exitFields)
      OnboardingTelemetry.emit("onboarding_step", ["step": step, "previousStep": oldValue])
    }
  }
  @Published var settledStep = 0
  @Published var approachingPriceAlerts = false
  @Published var searchFocused = false
  @Published var footerHeight: CGFloat = 134
  @Published var radius = OnboardingModel.standardDefaultRadius
  @Published var adjustingRadius = false
  @Published var fuel = "regular"
  @Published var requiresE85 = false
  @Published var memberships = Set<String>()
  @Published var favorites = Set<String>()
  @Published var coordinate: CLLocationCoordinate2D?
  @Published var permission: CLAuthorizationStatus = .notDetermined
  var stations: [OnboardingStation] = []
  @Published var brands: [OnboardingBrand] = []
  @Published var membershipOptions: [OnboardingBrand] = []
  @Published var loading = false
  @Published var membershipLoading = false
  @Published var error: String?
  @Published var membershipError: String?
  @Published var locationError: String?
  @Published var completing = false
  @Published var saveError: String?
  @Published var completingWithoutPreferences = false
  var emit: (([String: Any]) -> Void)?
  private let location = CLLocationManager()
  private let tracksLocation: Bool
  private var initialized = false
  private var initialMemberships = Set<String>()
  private var initialFavorites = Set<String>()
  private var lastEmittedChoicesKey: String?
  @Published var locationRequested = false
  @Published var showLocationSettingsAlert = false
  var locationReady: Bool { locationRequested && hasLocationAccess && coordinate != nil }

  init(tracksLocation: Bool = true) {
    self.tracksLocation = tracksLocation
    super.init()
    location.delegate = self
    location.desiredAccuracy = kCLLocationAccuracyHundredMeters
    location.distanceFilter = 250
  }
  deinit { location.stopUpdatingLocation() }

  func configure(_ value: [String: Any]) {
    guard !initialized else { return }
    initialized = true
    stepEnteredAt = ProcessInfo.processInfo.systemUptime
    brandSearchCount = 0
    if tracksLocation { OnboardingTelemetry.emit("onboarding_step", ["step": step]) }
    priceAlertsEnabled = value["priceAlertsEnabled"] as? Bool ?? false
    let grade = value["preferredOctane"] as? String ?? "regular"
    fuel = ["regular", "midgrade", "premium", "diesel", "e85"].contains(grade) ? grade : "regular"
    requiresE85 = value["requiresE85"] as? Bool ?? false
    radius = Self.defaultRadius(for: fuel, requiresE85: requiresE85)
    radiusCustomized = false
    densityDefaultRadius = nil
    memberships = Set(value["fuelMemberships"] as? [String] ?? [])
    favorites = Set(value["preferredBrands"] as? [String] ?? [])
    initialMemberships = memberships
    initialFavorites = favorites
    lastEmittedChoicesKey = "\(Int(radius.rounded()))|\(fuel)|\(requiresE85)|\(favorites.sorted().joined(separator: ","))|\(memberships.sorted().joined(separator: ","))"
  }
  func applyData(_ value: [String: Any]) {
    let nextBrands = (value["brands"] as? [[String: Any]] ?? []).compactMap(OnboardingBrand.init)
    let nextMemberships = (value["memberships"] as? [[String: Any]] ?? []).compactMap(OnboardingBrand.init)
    let nextLoading = value["loading"] as? Bool ?? false
    let nextMembershipLoading = value["membershipLoading"] as? Bool ?? false
    let nextError = value["error"] as? String
    let nextMembershipError = value["membershipError"] as? String

    if brands != nextBrands { brands = nextBrands }
    if membershipOptions != nextMemberships { membershipOptions = nextMemberships }
    if loading != nextLoading { loading = nextLoading }
    if membershipLoading != nextMembershipLoading { membershipLoading = nextMembershipLoading }
    if error != nextError { error = nextError }
    if membershipError != nextMembershipError { membershipError = nextMembershipError }

    if !nextBrands.isEmpty || !nextMemberships.isEmpty {
      OnboardingAssets.preheatBrands(nextMemberships.map(\.id) + nextBrands.map(\.id))
    }

    if let recommended = value["recommendedRadiusMiles"] as? Double, recommended.isFinite {
      let clamped = min(15.0, max(2.0, recommended.rounded()))
      densityDefaultRadius = clamped
      if !radiusCustomized && abs(radius - clamped) >= 0.5 {
        radius = clamped
        emit?(["type": "choices", "choices": choices])
      }
    }
  }
  var hasLocationAccess: Bool { permission == .authorizedAlways || permission == .authorizedWhenInUse }
  var locationBlocked: Bool { permission == .denied || permission == .restricted }
  var choices: [String: Any] {
    ["searchRadiusMiles": radius.rounded(), "preferredOctane": fuel, "requiresE85": requiresE85,
     "preferredBrands": favorites.sorted(), "fuelMemberships": memberships.sorted()]
  }
  func updateFuelSelection(fuel nextFuel: String? = nil, requiresE85 nextRequiresE85: Bool? = nil) {
    if let nextFuel { fuel = nextFuel }
    if let nextRequiresE85 { requiresE85 = nextRequiresE85 }
    densityDefaultRadius = nil
    if !radiusCustomized {
      radius = Self.defaultRadius(for: fuel, requiresE85: requiresE85)
    }
    changed()
  }
  func setManualRadius(_ value: Double) {
    radiusCustomized = true
    radius = value
  }
  func recordBrandSearch() {
    brandSearchCount += 1
  }
  func changed() {
    let key = "\(Int(radius.rounded()))|\(fuel)|\(requiresE85)|\(favorites.sorted().joined(separator: ","))|\(memberships.sorted().joined(separator: ","))"
    guard key != lastEmittedChoicesKey else { return }
    lastEmittedChoicesKey = key
    OnboardingTelemetry.emit("preferences_changed", ["step": step, "fuelGrade": fuel, "requiresE85": requiresE85,
      "radiusMiles": radius.rounded(), "selectedBrandCount": favorites.count, "membershipCount": memberships.count])
    emit?(["type": "choices", "choices": choices])
  }
  func requestLocation() {
    OnboardingTelemetry.emit("permission_request", ["permission": "location_when_in_use", "step": step, "status": permission.rawValue])
    locationRequested = true
    locationError = nil
    if hasLocationAccess { location.startUpdatingLocation(); location.requestLocation() }
    else if locationBlocked {
      showLocationSettingsAlert = true
    } else { location.requestWhenInUseAuthorization() }
  }
  func selectStep(_ target: Int) {
    guard !completing else { return }
    if tracksLocation { OnboardingTelemetry.emit("onboarding_action", ["action":"select_step", "step":min(Self.pageCount - 1,max(0,target)), "previousStep":step]) }
    let bounded = min(Self.pageCount - 1, max(0, target))
    if bounded == 3 { skipBrands = false }
    step = locationReady ? bounded : min(bounded, 1)
  }
  func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
    let previous = permission
    permission = manager.authorizationStatus
    if tracksLocation { OnboardingTelemetry.emit("permission_snapshot", ["permission": "location", "status": permission.rawValue, "previousStatus": previous.rawValue, "precise": manager.accuracyAuthorization == .fullAccuracy, "step": step]) }
    guard tracksLocation else { return }
    if hasLocationAccess {
      location.startUpdatingLocation()
    } else {
      location.stopUpdatingLocation(); coordinate = nil
      if step > 1 { selectStep(1) }
      if locationRequested && locationBlocked && step == 1 { showLocationSettingsAlert = true }
    }
  }
  func openLocationSettings() {
    OnboardingTelemetry.emit("onboarding_action", ["action": "open_location_settings", "step": step])
    if let url = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(url) }
  }
  func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
    guard let fix = locations.last, fix.horizontalAccuracy >= 0,
          abs(fix.timestamp.timeIntervalSinceNow) < 300 else { return }
    coordinate = fix.coordinate; locationError = nil
    emit?(["type": "location", "latitude": fix.coordinate.latitude, "longitude": fix.coordinate.longitude])
  }
  func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) {
    guard locationRequested, !locationReady else { return }
    locationError = "Your location isn’t available yet. Tap Continue to try again."
  }
  func leaveBrands(skipping: Bool) {
    skipBrands = skipping
    selectStep(Self.pageCount - 1)
  }

  @MainActor func refreshAlertPermission() async {
    alertsDenied = await UNUserNotificationCenter.current().notificationSettings().authorizationStatus == .denied
  }

  @MainActor func enablePriceAlerts() async {
    guard step == Self.pageCount - 1, !requestingAlerts, !completing else { return }
    requestingAlerts = true
    defer { requestingAlerts = false }
    let center = UNUserNotificationCenter.current()
    let status = await center.notificationSettings().authorizationStatus
    if status == .denied {
      OnboardingTelemetry.emit("price_alerts_changed", [
        "enabled": false, "surface": "onboarding", "osPermissionStatus": status.rawValue, "openedSystemSettings": true
      ])
      if let url = URL(string: UIApplication.openNotificationSettingsURLString) { await UIApplication.shared.open(url) }
      return
    }
    if status != .authorized {
      OnboardingTelemetry.emit("permission_request", ["permission": "notifications", "step": step])
      do { _ = try await center.requestAuthorization(options: [.alert, .sound]) }
      catch { saveError = "Couldn’t request notifications. Try again or choose Not now."; return }
    }
    let result = await center.notificationSettings().authorizationStatus
    OnboardingTelemetry.emit("permission_snapshot", ["notifications": result.rawValue, "reason": "price_alerts_result", "step": step])
    priceAlertsEnabled = result == .authorized
    OnboardingTelemetry.emit("price_alerts_changed", [
      "enabled": priceAlertsEnabled, "surface": "onboarding", "osPermissionStatus": result.rawValue, "openedSystemSettings": false
    ])
    finish(skippingPreferences: skipBrands)
  }

  func skipPriceAlerts() {
    OnboardingTelemetry.emit("onboarding_action", ["action": "skip_price_alerts", "step": step])
    OnboardingTelemetry.emit("price_alerts_changed", [
      "enabled": false, "surface": "onboarding", "openedSystemSettings": false
    ])
    finish(skippingPreferences: skipBrands)
  }

  func finish(skippingPreferences: Bool = false) {
    guard !completing, locationReady else { return }
    let dwell = max(0, ((ProcessInfo.processInfo.systemUptime - stepEnteredAt) * 100).rounded() / 100)
    OnboardingTelemetry.emit("onboarding_step_exit", ["step": step, "durationSeconds": dwell, "direction": "forward"])
    let defaultRadius = densityDefaultRadius ?? Self.defaultRadius(for: fuel, requiresE85: requiresE85)
    OnboardingTelemetry.emit("onboarding_action", [
      "action": "finish", "step": step, "skippedPreferences": skippingPreferences,
      "defaultRadiusMiles": defaultRadius, "finalRadiusMiles": radius.rounded(),
      "didAdjustRadius": radiusCustomized, "alertsAccepted": priceAlertsEnabled,
      "locationStatus": permission.rawValue, "locationPrecise": location.accuracyAuthorization == .fullAccuracy,
      "fuelGrade": fuel, "requiresE85": requiresE85,
      "selectedBrandCount": skippingPreferences ? initialFavorites.count : favorites.count,
      "membershipCount": skippingPreferences ? initialMemberships.count : memberships.count,
      "brandSearchCount": brandSearchCount,
    ])
    completing = true
    completingWithoutPreferences = skippingPreferences
    saveError = nil
    var savedChoices = choices
    savedChoices["defaultRadiusMiles"] = defaultRadius
    savedChoices["didAdjustRadius"] = radiusCustomized
    savedChoices["priceAlertsEnabled"] = priceAlertsEnabled
    if skippingPreferences {
      // Skip discards only this optional page's edits. Preserve any preferences
      // already saved before onboarding, plus the current fuel/location choices.
      savedChoices["fuelMemberships"] = initialMemberships.sorted()
      savedChoices["preferredBrands"] = initialFavorites.sorted()
    }
    emit?(["type": "complete", "choices": savedChoices])
  }
}
