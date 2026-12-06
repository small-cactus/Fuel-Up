import Foundation
import UIKit

@MainActor final class InstallationTelemetryUpload: NSObject, URLSessionDataDelegate {
  static let identifier = "com.anthonyh.fuelup.installation-upload"
  // Batch bursts over 15s (or flush early at >= 25 pending events, on app_background,
  // or after a 0.6s coalesce window on critical events like station_go) to avoid R2 write amplification.
  static let defaultDebounceSeconds: TimeInterval = 15
  static let urgentDebounceSeconds: TimeInterval = 0.6
  static let immediateFlushPendingThreshold = 25

  private let store: DrivingResearchStore
  private let identity: InstallationIdentity
  private let file: URL
  private var session: URLSession!
  private var ready = false
  private var busy = false
  private var responseData = Data()
  private var scheduled: Task<Void, Never>?
  private var scheduledUrgent = false
  private var retryAt = Date.distantPast
  private var failures = 0
  private(set) var uploadAttempts = 0
  private(set) var uploadSuccesses = 0
  private(set) var uploadFailures = 0
  private(set) var lastBatchEventCount = 0
  private(set) var lastUploadAt: TimeInterval = 0
  var completion: (() -> Void)?

  init(store: DrivingResearchStore, identity: InstallationIdentity, directory: URL) {
    self.store = store; self.identity = identity; file = directory.appendingPathComponent("upload.json")
    super.init()
    let config = URLSessionConfiguration.background(withIdentifier: Self.identifier)
    config.isDiscretionary = false; config.sessionSendsLaunchEvents = true
    config.allowsCellularAccess = true; config.allowsExpensiveNetworkAccess = true
    config.allowsConstrainedNetworkAccess = true; config.waitsForConnectivity = true
    config.timeoutIntervalForRequest = 30; config.timeoutIntervalForResource = 24 * 3600
    session = URLSession(configuration: config, delegate: self, delegateQueue: .main)
    session.getAllTasks { [weak self] tasks in
      Task { @MainActor in
        guard let self else { return }
        self.busy = !tasks.isEmpty; self.ready = true
        if !self.busy { self.schedule() }
      }
    }
  }
  func schedule(urgent: Bool = false) {
    if let counts = try? store.counts(), counts.pending >= Self.immediateFlushPendingThreshold {
      scheduled?.cancel(); scheduled = nil; scheduledUrgent = false
      flush()
      return
    }
    if scheduled != nil {
      guard urgent && !scheduledUrgent else { return }
      scheduled?.cancel(); scheduled = nil
    }
    scheduledUrgent = urgent
    let delay = urgent ? Self.urgentDebounceSeconds : Self.defaultDebounceSeconds
    scheduled = Task { [weak self] in
      do { try await Task.sleep(nanoseconds: UInt64(delay * 1_000_000_000)) } catch { return }
      self?.scheduled = nil; self?.scheduledUrgent = false; self?.flush()
    }
  }
  func flush() {
    guard ready, !busy else { return }
    if retryAt > Date() {
      guard scheduled == nil, UIApplication.shared.applicationState == .active else { return }
      let delay = retryAt.timeIntervalSinceNow
      scheduledUrgent = false
      scheduled = Task { [weak self] in
        do { try await Task.sleep(nanoseconds: UInt64(max(1, delay) * 1_000_000_000)) } catch { return }
        self?.scheduled = nil; self?.flush()
      }
      return
    }
    do {
      var events = try store.events(pending: true, limit: 50)
      guard !events.isEmpty else { return }
      let profile = InstallationProfile.snapshot()
      // Cap serialized batch payload <= 280 KB so a batch of large events can never hit 413 TOO_LARGE.
      var encodedBody = Data()
      while !events.isEmpty {
        let values = try JSONSerialization.jsonObject(with: JSONEncoder().encode(events))
        let body: [String: Any] = ["installationId": identity.id, "profile": profile, "events": values]
        let candidate = try JSONSerialization.data(withJSONObject: body)
        if candidate.count <= 280_000 || events.count == 1 {
          encodedBody = candidate
          break
        }
        events = Array(events.prefix(max(1, events.count / 2)))
      }
      try encodedBody.write(to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
      var request = URLRequest(url: URL(string: "https://fuel-up-api-alpha.antmannacho.workers.dev/functions/v1/installation-telemetry")!)
      request.httpMethod = "POST"; request.setValue("application/json", forHTTPHeaderField: "Content-Type")
      request.setValue(identity.token, forHTTPHeaderField: "x-installation-token")
      request.allowsCellularAccess = true
      busy = true; responseData = Data()
      uploadAttempts += 1
      lastBatchEventCount = events.count
      session.uploadTask(with: request, fromFile: file).resume()
    } catch { retry() }
  }
  private func retry(retryAfterSeconds: TimeInterval? = nil) {
    uploadFailures += 1
    failures = min(failures + 1, 8)
    let backoff = min(3600, pow(2, Double(failures)) * 5)
    retryAt = Date().addingTimeInterval(max(backoff, retryAfterSeconds ?? 0))
    schedule()
  }
  nonisolated func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
    Task { @MainActor in if self.responseData.count + data.count <= 32000 { self.responseData.append(data) } }
  }
  nonisolated func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    Task { @MainActor in
      self.busy = false
      let httpResponse = task.response as? HTTPURLResponse
      let status = httpResponse?.statusCode ?? 0
      let retryAfter = httpResponse?.value(forHTTPHeaderField: "Retry-After").flatMap(TimeInterval.init)
      do {
        guard error == nil, status == 200,
          let result = try JSONSerialization.jsonObject(with: self.responseData) as? [String: Any],
          let ids = result["ids"] as? [String], !ids.isEmpty,
          let sent = try JSONSerialization.jsonObject(with: Data(contentsOf: self.file)) as? [String: Any],
          let events = sent["events"] as? [[String: Any]],
          Set(ids) == Set(events.compactMap { $0["id"] as? String }) else { throw URLError(.badServerResponse) }
        try self.store.acknowledge(ids); try? FileManager.default.removeItem(at: self.file)
        self.uploadSuccesses += 1
        self.lastUploadAt = Date().timeIntervalSince1970
        self.failures = 0; self.retryAt = .distantPast
        if let counts = try? self.store.counts(), counts.pending > 0 {
          self.schedule(urgent: counts.pending >= Self.immediateFlushPendingThreshold)
        }
      } catch { self.retry(retryAfterSeconds: status == 429 ? max(30, retryAfter ?? 30) : retryAfter) }
    }
  }
  nonisolated func urlSessionDidFinishEvents(forBackgroundURLSession session: URLSession) {
    Task { @MainActor in let complete = self.completion; self.completion = nil; complete?() }
  }
}
