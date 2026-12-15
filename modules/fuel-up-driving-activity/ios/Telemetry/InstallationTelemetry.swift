import Foundation
import UIKit
import CoreLocation

// First-party product events have their own identity/outbox, independent of the
// optional driving study. Only explicitly instrumented, allowlisted fields enter.
@MainActor final class InstallationTelemetry: NSObject, CLLocationManagerDelegate {
  static let shared = InstallationTelemetry()
  private static let sessionActiveKey = "installation.sessionActive"
  private static let maxNonCriticalPerMinute = 120
  private static let maxTotalPerMinute = 200
  private static let criticalKinds: Set<String> = [
    "app_launch", "app_foreground", "app_background", "lineup_snapshot",
    "onboarding_complete", "price_alert_opened", "client_error", "nav_handoff", "go_return_bounce",
    "review_prompt_requested", "review_prompt_vetoed", "review_settings_tap"
  ]
  private static let deviceHealthKinds: Set<String> = [
    "app_launch", "app_foreground", "home_load_timing", "cluster_perf_sample"
  ]

  private var store: DrivingResearchStore?
  private var identity: InstallationIdentity?
  var installationId: String? { identity?.id }
  var currentSessionId: String { session }
  private var uploader: InstallationTelemetryUpload?
  private var observer: NSObjectProtocol?
  private var lifecycleObservers: [NSObjectProtocol] = []
  private let location = CLLocationManager()
  private var session = UUID().uuidString.lowercased()
  private var screen = "launch"
  private var segment = UUID().uuidString.lowercased()
  private var screenStarted: TimeInterval?
  private var active = false
  private var heartbeat: Task<Void, Never>?
  private var permissionSignature: Data?
  private var permissionCheck: Task<Void, Never>?
  private var pendingPermissionReason: String?
  private var pendingPermissionScreen: String?
  private var recentEventTimestamps: [TimeInterval] = []
  private var droppedRateLimitedCount = 0
  private var droppedPolicyCount = 0
  private var previousSessionWasUnclean = false
  private let defaults = UserDefaults.standard

  func start() {
    guard store == nil else { return }
    do {
      let directory = try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask,
        appropriateFor: nil, create: true).appendingPathComponent("InstallationTelemetry", isDirectory: true)
      identity = try InstallationIdentity.load()
      store = try DrivingResearchStore(directory: directory)
      uploader = InstallationTelemetryUpload(store: store!, identity: identity!, directory: directory)
      location.delegate = self
      observer = NotificationCenter.default.addObserver(forName: Notification.Name("FuelUpInstallationTelemetry"), object: nil, queue: .main) { [weak self] note in
        guard let info = note.userInfo, let kind = info["kind"] as? String, let fields = info["fields"] as? [String: Any] else { return }
        Task { @MainActor in self?.track(kind, fields) }
      }
      // Clear active-session marker on resign-active and termination so normal iOS app-switcher
      // force-quits and background wakeups (silent pushes / syncs) never register as crashes.
      lifecycleObservers = [
        NotificationCenter.default.addObserver(forName: UIApplication.willResignActiveNotification, object: nil, queue: .main) { [weak self] _ in
          Task { @MainActor in self?.markSessionInactive() }
        },
        NotificationCenter.default.addObserver(forName: UIApplication.willTerminateNotification, object: nil, queue: .main) { [weak self] _ in
          Task { @MainActor in self?.markSessionInactive() }
        },
        NotificationCenter.default.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
          Task { @MainActor in self?.markSessionActiveIfForeground() }
        },
      ]
      let hadPreviousUncleanSession = defaults.bool(forKey: Self.sessionActiveKey)
      previousSessionWasUnclean = hadPreviousUncleanSession
      // Only mark active when genuinely entering foreground; background launches stay false.
      defaults.set(false, forKey: Self.sessionActiveKey)
      record("app_launch", ["reason": "process_start", "previousSessionCleanExit": !hadPreviousUncleanSession])
      if UIApplication.shared.applicationState == .active { foreground() }
      checkPermissions(reason: "launch")
    } catch { /* Retry initialization next foreground; never block onboarding. */ }
  }
  func flushForBackgroundPush() {
    start()
    uploader?.flush()
  }
  func flushNow() {
    start()
    uploader?.flush()
  }
  func updatePreferencesSnapshot(_ raw: [String: Any]) {
    InstallationProfile.updateLatestPreferences(raw)
  }
  func diagnostics() -> [String: Any] {
    let counts = (try? store?.counts()) ?? (pending: 0, total: 0)
    let recent = (try? store?.events(pending: false, limit: 25)) ?? []
    return [
      "installationId": identity?.id ?? "",
      "sessionId": session,
      "pending": counts.pending,
      "total": counts.total,
      "droppedRateLimited": droppedRateLimitedCount,
      "droppedPolicy": droppedPolicyCount,
      "uploadAttempts": uploader?.uploadAttempts ?? 0,
      "uploadSuccesses": uploader?.uploadSuccesses ?? 0,
      "uploadFailures": uploader?.uploadFailures ?? 0,
      "lastBatchEventCount": uploader?.lastBatchEventCount ?? 0,
      "debounceSeconds": InstallationTelemetryUpload.defaultDebounceSeconds,
      "previousSessionUnclean": previousSessionWasUnclean,
      "recentKinds": recent.map(\.kind),
    ]
  }
  func drainForSync() async -> Bool {
    start()
    guard let store, let uploader else { return false }
    let deadline = ProcessInfo.processInfo.systemUptime + 20
    // Allow the asynchronous permission snapshot created on cold launch to join
    // the outbox before observing it as empty. Keep retry/backoff policy intact.
    do { try await Task.sleep(for: .milliseconds(250)) } catch { return false }
    while !Task.isCancelled && ProcessInfo.processInfo.systemUptime < deadline {
      uploader.flush()
      guard let counts = try? store.counts() else { return false }
      if counts.pending == 0 { return true }
      do { try await Task.sleep(for: .milliseconds(200)) } catch { return false }
    }
    return false
  }
  func foreground() {
    if store == nil { start() }
    guard store != nil, !active else { checkPermissions(reason: "active"); return }
    active = true; session = UUID().uuidString.lowercased()
    segment = UUID().uuidString.lowercased()
    defaults.set(true, forKey: Self.sessionActiveKey)
    record("app_foreground", [:]); screenStarted = ProcessInfo.processInfo.systemUptime
    record("screen_view", [:]); checkPermissions(reason: "foreground")
    heartbeat?.cancel()
    heartbeat = Task { [weak self] in
      while !Task.isCancelled {
        do { try await Task.sleep(nanoseconds: 30_000_000_000) } catch { return }
        guard let self, self.active else { return }
        // Cumulative observed dwell; analysts take max per screen segment, not sum.
        self.record("screen_heartbeat", self.duration())
      }
    }
    uploader?.schedule()
  }
  private func markSessionInactive() {
    defaults.set(false, forKey: Self.sessionActiveKey)
  }
  private func markSessionActiveIfForeground() {
    if active && UIApplication.shared.applicationState == .active {
      defaults.set(true, forKey: Self.sessionActiveKey)
    }
  }
  func background() {
    defaults.set(false, forKey: Self.sessionActiveKey)
    guard active else { return }
    record("screen_exit", duration()); screenStarted = nil
    record("app_background", [:]); active = false; heartbeat?.cancel(); heartbeat = nil
    uploader?.flush()
  }
  func setScreen(_ name: String) {
    let next = String(name.prefix(80))
    guard next != screen else { return }
    if active { record("screen_exit", duration()) }
    let previous = screen; screen = next; segment = UUID().uuidString.lowercased()
    screenStarted = active ? ProcessInfo.processInfo.systemUptime : nil
    if active { record("screen_view", ["previousScreen": previous]) }
  }
  func track(_ kind: String, _ fields: [String: Any]) {
    if store == nil { start() }
    if kind == "screen_view", let name = fields["screen"] as? String { setScreen(name); return }
    if kind == "onboarding_step", let step = fields["step"] as? Int { setScreen("onboarding/\(step)") }
    record(kind, fields)
    if kind == "permission_request" {
      pendingPermissionReason = fields["permission"] as? String
      pendingPermissionScreen = screen
    }
    if kind == "permission_request" || kind == "research_consent" { checkPermissions(reason: kind) }
  }
  func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) { checkPermissions(reason: "location_change") }
  func checkPermissions(reason: String) {
    permissionCheck?.cancel()
    let atScreen = pendingPermissionScreen ?? screen
    let request = pendingPermissionReason
    permissionCheck = Task { [weak self] in
      let values = await InstallationProfile.permissions()
      guard let self, !Task.isCancelled else { return }
      let signature = try? JSONSerialization.data(withJSONObject: values, options: .sortedKeys)
      if signature != self.permissionSignature {
        self.permissionSignature = signature
        var fields = values; fields["reason"] = reason; fields["screen"] = atScreen
        if let request { fields["permission"] = request }
        self.record("permission_snapshot", fields)
        self.pendingPermissionReason = nil; self.pendingPermissionScreen = nil
      }
    }
  }
  private func duration() -> [String: Any] {
    guard let started = screenStarted else { return [:] }
    return ["durationSeconds": max(0, ProcessInfo.processInfo.systemUptime - started), "durationIsObserved": true]
  }
  private func allowsRateLimit(for kind: String, action: String?) -> Bool {
    let now = ProcessInfo.processInfo.systemUptime
    recentEventTimestamps.removeAll { now - $0 > 60 }
    let isCritical = Self.criticalKinds.contains(kind) || (kind == "ui_action" && action == "station_go")
    let limit = isCritical ? Self.maxTotalPerMinute : Self.maxNonCriticalPerMinute
    guard recentEventTimestamps.count < limit else {
      droppedRateLimitedCount += 1
      return false
    }
    recentEventTimestamps.append(now)
    return true
  }
  private func record(_ kind: String, _ fields: [String: Any]) {
    guard let store else { return }
    let action = fields["action"] as? String
    guard allowsRateLimit(for: kind, action: action) else { return }
    var payload = fields
    payload["schemaVersion"] = 2; payload["sessionId"] = session; payload["screenSegmentId"] = segment
    payload["build"] = Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? ""
    if payload["screen"] == nil { payload["screen"] = screen }
    if Self.deviceHealthKinds.contains(kind) {
      if payload["lowPowerMode"] == nil { payload["lowPowerMode"] = ProcessInfo.processInfo.isLowPowerModeEnabled }
      if payload["thermalState"] == nil { payload["thermalState"] = InstallationProfile.thermalStateLabel() }
    }
    // Truncate overlong string values cleanly instead of dropping the entire event.
    for (k, v) in payload {
      if let s = v as? String, s.count > 240 { payload[k] = String(s.prefix(240)) }
    }
    // All payloads are small structured facts, never full provider/UI objects.
    guard InstallationEventPolicy.accepts(kind, payload), JSONSerialization.isValidJSONObject(payload),
          let encoded = try? JSONSerialization.data(withJSONObject: payload),
          encoded.count <= InstallationEventPolicy.maxEncodedBytes else {
      droppedPolicyCount += 1
      return
    }
    let urgent = kind == "lineup_snapshot" || kind == "onboarding_complete" || kind == "price_alert_opened" ||
      (kind == "ui_action" && action == "station_go")
    if let event = try? ResearchEvent(kind: kind, payload: payload) {
      store.appendAsync(event)
      uploader?.schedule(urgent: urgent)
    }
  }
  func handleBackgroundSession(_ identifier: String, completion: @escaping () -> Void) -> Bool {
    guard identifier == InstallationTelemetryUpload.identifier else { return false }
    if store == nil { start() }
    guard let uploader else { completion(); return true }
    uploader.completion = completion
    return true
  }
}
