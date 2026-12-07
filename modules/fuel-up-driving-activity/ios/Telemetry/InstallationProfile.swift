import UIKit
import CoreLocation
import CoreMotion
import UserNotifications
import Darwin

@MainActor enum InstallationProfile {
  private static let lastAppVersionKey = "installation.lastAppVersion"
  private static let previousAppVersionKey = "installation.previousAppVersion"
  private static let latestPreferencesKey = "installation.latestPreferences"
  private static let allowedPreferenceKeys: Set<String> = [
    "fuelGrade", "radiusMiles", "requiresE85", "navigationApp", "themeMode", "mapStyle", "satelliteView",
    "priceAlertsEnabled", "brandCount", "membershipCount", "hasCompletedOnboarding", "experiments"
  ]

  static func thermalStateLabel() -> String {
    switch ProcessInfo.processInfo.thermalState {
    case .nominal: return "nominal"
    case .fair: return "fair"
    case .serious: return "serious"
    case .critical: return "critical"
    @unknown default: return "unknown"
    }
  }

  static func updateLatestPreferences(_ raw: [String: Any]) {
    var clean: [String: Any] = [:]
    for (key, value) in raw where allowedPreferenceKeys.contains(key) {
      if let s = value as? String, s.count <= 64 { clean[key] = s }
      else if let n = value as? NSNumber, n.doubleValue.isFinite { clean[key] = n }
      else if let arr = value as? [String], arr.count <= 16, arr.allSatisfy({ $0.count <= 64 }) { clean[key] = arr }
    }
    guard JSONSerialization.isValidJSONObject(clean),
          let data = try? JSONSerialization.data(withJSONObject: clean, options: .sortedKeys) else { return }
    UserDefaults.standard.set(data, forKey: latestPreferencesKey)
  }

  static func latestPreferences() -> [String: Any] {
    guard let data = UserDefaults.standard.data(forKey: latestPreferencesKey),
          let dict = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return [:] }
    return dict
  }

  static func snapshot() -> [String: Any] {
    var system = utsname(); uname(&system)
    let model = withUnsafePointer(to: &system.machine) {
      $0.withMemoryRebound(to: CChar.self, capacity: 1) { String(cString: $0) }
    }
    let windowScene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first
    let screen = windowScene?.screen ?? UIScreen.main
    let style = windowScene?.traitCollection.userInterfaceStyle ?? UITraitCollection.current.userInterfaceStyle
    let appearance = style == .dark ? "dark" : "light"
    let firstKey = "installation.firstOpenedAt"
    if UserDefaults.standard.object(forKey: firstKey) == nil { UserDefaults.standard.set(Date().timeIntervalSince1970, forKey: firstKey) }
    let appVersion = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? ""
    if let last = UserDefaults.standard.string(forKey: lastAppVersionKey), !last.isEmpty, last != appVersion {
      UserDefaults.standard.set(last, forKey: previousAppVersionKey)
    }
    if !appVersion.isEmpty { UserDefaults.standard.set(appVersion, forKey: lastAppVersionKey) }
    let previousAppVersion = UserDefaults.standard.string(forKey: previousAppVersionKey) ?? ""
    #if targetEnvironment(simulator)
    let simulator = true
    #else
    let simulator = false
    #endif
    var result: [String: Any] = [
      "schemaVersion": 2, "telemetryVersion": 2, "deviceModel": model, "osVersion": UIDevice.current.systemVersion,
      "appVersion": appVersion,
      "build": Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "",
      "screenWidthPoints": screen.bounds.width, "screenHeightPoints": screen.bounds.height,
      "screenWidthPixels": screen.nativeBounds.width, "screenHeightPixels": screen.nativeBounds.height,
      "scale": screen.scale, "nativeScale": screen.nativeScale, "idiom": UIDevice.current.userInterfaceIdiom.rawValue,
      "contentSizeCategory": UIApplication.shared.preferredContentSizeCategory.rawValue,
      "locale": Locale.current.identifier, "timeZone": TimeZone.current.identifier,
      "firstOpenedAt": UserDefaults.standard.double(forKey: firstKey), "isSimulator": simulator,
      "appearance": appearance,
      "reduceTransparency": UIAccessibility.isReduceTransparencyEnabled,
      "reduceMotion": UIAccessibility.isReduceMotionEnabled,
      "increaseContrast": UIAccessibility.isDarkerSystemColorsEnabled,
      "voiceOverRunning": UIAccessibility.isVoiceOverRunning,
      "lowPowerMode": ProcessInfo.processInfo.isLowPowerModeEnabled,
      "thermalState": thermalStateLabel(),
    ]
    if !previousAppVersion.isEmpty { result["previousAppVersion"] = previousAppVersion }
    let prefs = latestPreferences()
    if !prefs.isEmpty { result["latestPreferences"] = prefs }
    return result
  }
  static func permissions() async -> [String: Any] {
    let location = CLLocationManager()
    let settings = await UNUserNotificationCenter.current().notificationSettings()
    return ["location": location.authorizationStatus.rawValue, "precise": location.accuracyAuthorization == .fullAccuracy,
      "locationServicesEnabled": CLLocationManager.locationServicesEnabled(),
      "motion": CMMotionActivityManager.authorizationStatus().rawValue, "notifications": settings.authorizationStatus.rawValue,
      "alertSetting": settings.alertSetting.rawValue, "soundSetting": settings.soundSetting.rawValue,
      "backgroundRefresh": UIApplication.shared.backgroundRefreshStatus.rawValue,
      "researchEnabled": UserDefaults.standard.bool(forKey: DrivingResearchCollector.enabledKey),
      "researchConsented": UserDefaults.standard.bool(forKey: DrivingResearchCollector.consentKey)]
  }
}
