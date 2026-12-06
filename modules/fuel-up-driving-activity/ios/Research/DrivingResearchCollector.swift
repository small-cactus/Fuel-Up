import Foundation
import CoreLocation
import CoreMotion
import UIKit
import Combine
import Network

@MainActor
final class DrivingResearchCollector: NSObject, ObservableObject, @preconcurrency CLLocationManagerDelegate {
  static let shared = DrivingResearchCollector()
  static let enabledKey="fuelup.driving-research.enabled.v1"
  nonisolated static let consentKey="fuelup.driving-research.consent.v1"
  @Published var enabled=UserDefaults.standard.bool(forKey:enabledKey)
  @Published var status="Not collecting"
  @Published var issue:String?
  @Published var pending=0
  @Published var total=0
  @Published var lastUpload:Date?=UserDefaults.standard.object(forKey:"research.lastUpload") as? Date
  @Published var lastFix:ResearchFix?
  @Published var motion="Unknown"
  @Published var stationCount=0
  @Published var fenceCount=0
  @Published var lastCatalog:Date?
  @Published var recent:[ResearchEvent]=[]
  @Published var visits:[ResearchVisit]=[]
  @Published var busy=false
  @Published var permissionRevision=0
  @Published var participant="Not enrolled"
  @Published var notificationPermission="Checking"
  @Published var visitLabels:[String:String]=[:]
  @Published var notifiedVisitIDs=Set<String>()
  @Published var departureTimes:[String:Double]=[:]
  @Published var confirmationVisit:ResearchVisit?
  private var promptedVisitIDs=Set<String>()
  @Published var uploadSchedule="Checking connection"
  let manager=CLLocationManager()
  let activity=CMMotionActivityManager()
  private let crossChecks=DrivingResearchCrossChecks()
  private let timingHistory=DrivingResearchTimingHistory()
  private let packetContext=DrivingResearchPacketContext()
  private let stepHistory=DrivingResearchStepHistory()
  private var store:DrivingResearchStore?
  private var mileage:DrivingResearchMileage?
  private var mileageNeedsBoundary=false
  private var lastMileageReport=Date.distantPast
  private var stationarySince:Double?
  private let transport=DrivingResearchTransport()
  private var identity:ResearchIdentity?
  private var stations:[ResearchStation]=[]
  private var detector=ResearchVisitDetector()
  private var stopEvidence=ResearchStopEvidence()
  private var lastMotionCheck=Date.distantPast
  private var lastDrive=Date.distantPast
  private var lastPersistedFix:Double=0
  private var lastMotionTimestamp:Double=0
  private var lastCatalogAttempt=Date.distantPast
  private var catalogCenter:ResearchFix?
  private var catalogBusy=false
  private var configured=false
  private var running=false
  private var lastMode=""
  private var sessionID=UUID().uuidString.lowercased()
  private var lastQualityErrorAt=Date.distantPast
  private var permissionSetup=false
  private var pendingMotionSetup=false
  private var motionRequestInFlight=false
  private var pendingLocationSetup=false
  private var locationSetupStarted=false
  private var notificationPermissionTask:Task<Void,Never>?
  private var checkedNotificationsOnOpen=false
  private var trackingFaults:[String:String]=[:]
  private let networkMonitor=NWPathMonitor()
  private var networkKnown=false
  private var networkAvailable=false
  private var wifiNetwork=false
  private var expensiveNetwork=true
  private var constrainedNetwork=false
  private var lastUploadAttempt=UserDefaults.standard.object(forKey:"research.lastUploadAttempt") as? Date

  private override init() {
    super.init(); manager.delegate=self
    manager.showsBackgroundLocationIndicator=false
    manager.activityType = .automotiveNavigation
    manager.allowsBackgroundLocationUpdates=true
  }
  var locationPermission:String {
    switch manager.authorizationStatus {
    case .authorizedAlways:return "Always"
    case .authorizedWhenInUse:return "While Using"
    case .denied:return "Denied"
    case .restricted:return "Restricted"
    default:return "Not requested"
    }
  }
  var precise:Bool {manager.accuracyAuthorization == .fullAccuracy}
  var motionPermission:String {
    guard CMMotionActivityManager.isActivityAvailable() else {return "Unavailable"}
    switch CMMotionActivityManager.authorizationStatus() {
    case .authorized:return "Allowed"
    case .denied:return "Denied"
    case .restricted:return "Restricted"
    default:return "Not requested"
    }
  }
  var ready:Bool {CLLocationManager.locationServicesEnabled() && manager.authorizationStatus == .authorizedAlways && precise && CMMotionActivityManager.authorizationStatus() == .authorized}
  var consented:Bool {UserDefaults.standard.bool(forKey:Self.consentKey)}

  func prepare() {
    guard !configured else {return}
    do {
      let folder=try FileManager.default.url(for:.applicationSupportDirectory,in:.userDomainMask,appropriateFor:nil,create:true).appendingPathComponent("DrivingResearch",isDirectory:true)
      store=try DrivingResearchStore(directory:folder)
      mileage=try DrivingResearchMileage(directory:folder)
      DrivingResearchSync.shared.configure(store!)
      DrivingResearchSync.shared.onChange = { [weak self] in self?.lastUpload=UserDefaults.standard.object(forKey:"research.lastUpload") as? Date;self?.refreshCounts() }
      if let data=UserDefaults.standard.data(forKey:"research.stations") {stations=(try? JSONDecoder().decode([ResearchStation].self,from:data)) ?? []}
      if let data=UserDefaults.standard.data(forKey:"research.catalogCenter") {catalogCenter=try? JSONDecoder().decode(ResearchFix.self,from:data)}
      lastCatalog=UserDefaults.standard.object(forKey:"research.lastCatalog") as? Date
      if consented && lastUploadAttempt == nil {
        lastUploadAttempt=Date();UserDefaults.standard.set(lastUploadAttempt,forKey:"research.lastUploadAttempt")
      }
      if let data=UserDefaults.standard.data(forKey:"research.visits") {visits=(try? JSONDecoder().decode([ResearchVisit].self,from:data)) ?? []}
      // Resume the same observed visit, but the detector marks gaps instead of
      // assuming the user remained there while the process was not running.
      if let data=UserDefaults.standard.data(forKey:"research.detector") {detector=(try? JSONDecoder().decode(ResearchVisitDetector.self,from:data)) ?? ResearchVisitDetector()}
      stationCount=stations.count;configured=true;refreshCounts();refreshConfirmations()
      networkMonitor.pathUpdateHandler = { [weak self] path in
        Task { @MainActor in
          guard let self else{return}
          self.networkKnown=true
          self.networkAvailable=path.status == .satisfied
          self.wifiNetwork=path.usesInterfaceType(.wifi)
          self.expensiveNetwork=path.isExpensive
          self.constrainedNetwork=path.isConstrained
          self.sync()
          if self.networkAvailable {DrivingResearchPushRegistration.shared.registerIfAllowed()}
        }
      }
      networkMonitor.start(queue:DispatchQueue(label:"fuelup.research.network"))
    } catch {issue=error.localizedDescription;status="Storage unavailable";setTrackingFault("storage","Fuel Up cannot save drive data. Open the app to check storage.")}
  }
  func resume(reason:String) {
    defer {checkTrackingHealth()}
    continueMotionSetup()
    continueLocationSetup()
    permissionRevision+=1
    Task {notificationPermission=await DrivingResearchNotifications.shared.permission();checkTrackingHealth()}
    guard enabled,consented else {return}
    prepare();guard configured else{return}
    do {identity=try ResearchIdentity.load();participant=identity!.id;trackingFaults.removeValue(forKey:"identity")}
    catch {issue=error.localizedDescription;stopSensors();setTrackingFault("identity","Fuel Up cannot access your research profile. Unlock and open the app to resume.");return}
    guard ready else {
      stopSensors();status="Paused — finish permissions"
      record("permission",["location":locationPermission,"precise":precise,"motion":motionPermission]);return
    }
    if mileageNeedsBoundary {
      do {try mileage?.boundary();mileageNeedsBoundary=false}
      catch {issue=error.localizedDescription;status="Paused — mileage storage needs attention";return}
    }
    packetContext.start()
    if !running {
      running=true;sessionID=UUID().uuidString.lowercased()
      guard record("lifecycle",[
        "reason":reason,"os":UIDevice.current.systemVersion,
        "version":Bundle.main.object(forInfoDictionaryKey:"CFBundleShortVersionString") as? String ?? "",
        "build":Bundle.main.object(forInfoDictionaryKey:"CFBundleVersion") as? String ?? "",
        "background":UIApplication.shared.applicationState != .active,
        "lowPowerMode":ProcessInfo.processInfo.isLowPowerModeEnabled,
        "backgroundRefreshStatus":UIApplication.shared.backgroundRefreshStatus.rawValue,
        "stepCountingAvailable":CMPedometer.isStepCountingAvailable(),
        "walkingDistanceAvailable":CMPedometer.isDistanceAvailable(),"crossCheckVersion":1
      ]) else{return}
      manager.startMonitoringSignificantLocationChanges()
      manager.startMonitoringVisits()
      manager.startUpdatingLocation()
      activity.startActivityUpdates(to:.main) { [weak self] value in
        guard let value else {return};Task { @MainActor in self?.handleMotion(value) }
      }
    }
    if let store {
      crossChecks.start(store:store) { [weak self] kind,fields in
        guard let self,self.enabled,self.consented,self.running,self.ready else{return false}
        var evidence=fields
        evidence["trackingContext"]=["lowPowerMode":ProcessInfo.processInfo.isLowPowerModeEnabled,"backgroundRefreshStatus":UIApplication.shared.backgroundRefreshStatus.rawValue,"sampledAt":Date().timeIntervalSince1970]
        return self.record(kind,evidence)
      }
    }
    timingHistory.start { [weak self] kind,fields in
      guard let self,self.enabled,self.consented,self.running,self.ready else{return false}
      return self.record(kind,fields)
    }
    stepHistory.start { [weak self] kind,fields in
      guard let self,self.enabled,self.consented,self.running,self.ready else{return false}
      return self.record(kind,fields)
    }
    if UIApplication.shared.applicationState == .active {recordAppForeground()}
    manager.requestLocation()
    applyMode();checkMotion();sync();DrivingResearchBackground.schedule()
  }
  func enable() async {
    guard !busy else {return};busy=true;defer{busy=false}
    prepare();guard configured else{return}
    do {
      let id=try ResearchIdentity.load();identity=id;participant=id.id
      _=try await transport.send("enroll",identity:id,fields:["consentVersion":1])
      UserDefaults.standard.set(true,forKey:Self.consentKey)
      enabled=true;UserDefaults.standard.set(true,forKey:Self.enabledKey)
      if lastUploadAttempt == nil {
        lastUploadAttempt=Date();UserDefaults.standard.set(lastUploadAttempt,forKey:"research.lastUploadAttempt")
      }
      InstallationTelemetry.shared.track("research_consent", ["action":"agree", "researchConsented":true])
      record("consent",["version":1,"enabled":true,"purpose":"driving-and-station-visit-research"])
      issue=nil;requestPermissions()
    } catch {issue="Could not enroll. Check your connection and try again."}
  }
  // One setup flow, entered from the research screen or consent action only.
  func requestPermissions() {
    guard UIApplication.shared.applicationState == .active,consented,!permissionSetup,!motionRequestInFlight else{return}
    permissionSetup=true
    locationSetupStarted=false
    checkTrackingHealth()
    status="Finish permissions, then collection starts automatically"
    Task {
      await requestStopNotifications()
      guard consented,permissionSetup else{return}
      pendingMotionSetup=true
      continueMotionSetup()
    }
  }
  private func continueMotionSetup() {
    guard pendingMotionSetup,UIApplication.shared.applicationState == .active else{return}
    pendingMotionSetup=false
    guard consented,permissionSetup else{return}
    requestMotion()
  }
  private func continueLocationSetup() {
    // Authorization alerts can leave the app inactive until their dismissal
    // completes. Foreground resume continues the sequence without another tap.
    guard pendingLocationSetup,UIApplication.shared.applicationState == .active else{return}
    pendingLocationSetup=false
    guard consented,permissionSetup else{return}
    locationSetupStarted=true
    switch manager.authorizationStatus {
    case .notDetermined:
      InstallationTelemetry.shared.track("permission_request", ["permission":"location_when_in_use"])
      manager.requestWhenInUseAuthorization()
    case .authorizedWhenInUse:
      InstallationTelemetry.shared.track("permission_request", ["permission":"location_always"])
      manager.requestAlwaysAuthorization()
      finishPermissionSetup()
    default:finishPermissionSetup()
    }
  }
  private func requestMotion() {
    if CMMotionActivityManager.isActivityAvailable(),CMMotionActivityManager.authorizationStatus() == .notDetermined {
      InstallationTelemetry.shared.track("permission_request", ["permission":"motion"])
      motionRequestInFlight=true
      activity.queryActivityStarting(from:Date().addingTimeInterval(-60),to:Date(),to:.main) { [weak self] _,_ in
        Task { @MainActor in
          guard let self else{return}
          self.motionRequestInFlight=false
          InstallationTelemetry.shared.checkPermissions(reason:"motion_result")
          guard self.consented,self.permissionSetup else{return}
          self.pendingLocationSetup=true
          self.continueLocationSetup()
        }
      }
    } else {pendingLocationSetup=true;continueLocationSetup()}
  }
  private func finishPermissionSetup() {
    permissionSetup=false;locationSetupStarted=false
    resume(reason:"permissions")
  }
  func pause() {
    permissionSetup=false;pendingLocationSetup=false;pendingMotionSetup=false;locationSetupStarted=false
    record("consent",["version":1,"enabled":false])
    InstallationTelemetry.shared.track("research_consent", ["action":"pause", "researchEnabled":false])
    enabled=false;UserDefaults.standard.set(false,forKey:Self.enabledKey)
    timingHistory.stop(resetBoundary:true)
    trackingFaults.removeAll();checkTrackingHealth()
    DrivingResearchNotifications.shared.cancelAll()
    stopSensors();DrivingResearchSync.shared.pause();status="Paused"
    if let visit=detector.active {record("visit_gap",visitPayload(visit))}
    detector=ResearchVisitDetector();saveDetector()
  }
  private func stopSensors() {
    stopEvidence=ResearchStopEvidence()
    if running {
      mileageNeedsBoundary=true
      // Persist the break so a process restart cannot bridge paused collection.
      do {try mileage?.boundary()} catch {issue=error.localizedDescription}
    }
    packetContext.stop()
    stepHistory.stop(resetBoundary:true)
    timingHistory.stop(resetBoundary:true)
    crossChecks.stop()
    manager.stopMonitoringVisits()
    manager.stopUpdatingLocation();manager.stopMonitoringSignificantLocationChanges();activity.stopActivityUpdates()
    for region in manager.monitoredRegions where region.identifier.hasPrefix("research:") {manager.stopMonitoring(for:region)}
    running=false;fenceCount=0;lastMode=""
  }
  func deleteData() async {
    guard !busy else { return }
    busy = true
    defer { busy = false }
    pause()
    do {
      if consented {
        // A temporarily locked Keychain must not look like confirmed deletion.
        let id = try identity ?? ResearchIdentity.load()
        _ = try await transport.send("delete", identity: id)
      }
      try mileage?.erase()
      try store?.erase()
      try DrivingResearchTestNotifications.shared.erase()
      try ResearchIdentity.erase()
      DrivingResearchSync.shared.erase()
      crossChecks.erase()
      for key in [
        Self.consentKey, "research.visits", "research.stations", "research.catalogCenter",
        "research.lastCatalog", "research.detector", "research.lastUpload", "research.lastUploadAttempt",
      ] { UserDefaults.standard.removeObject(forKey: key) }
      DrivingResearchPushRegistration.shared.erase()
      identity = nil
      participant = "Not enrolled"
      visits = []
      visitLabels = [:]
      notifiedVisitIDs = []
      departureTimes = [:]
      promptedVisitIDs = []
      confirmationVisit = nil
      stations = []
      stationCount = 0
      lastUpload = nil
      lastUploadAttempt = nil
      issue = nil
      refreshCounts()
      catalogCenter = nil
      lastCatalog = nil
      lastFix = nil
      motion = "Unknown"
      lastDrive = .distantPast
      status = "Research data deleted"
    } catch {
      issue =
        "Deletion did not finish. Collection is paused; reconnect and try again. Local data is retained until deletion succeeds."
    }
  }
  private func applyMode() {
    let near=lastFix.map {fix in stations.contains {fix.distance(to:$0)<350}} ?? false
    let drive=ResearchDrivingMode.active(now:Date().timeIntervalSince1970,lastDrive:lastDrive.timeIntervalSince1970,stationarySince:stationarySince)
    let observingStop=detector.active.map { Date().timeIntervalSince1970 - $0.startedAt < 1200 } ?? false
    let mode=near && drive || observingStop ? "station" : drive ? "driving" : "monitoring"
    guard mode != lastMode else{return};lastMode=mode
    manager.desiredAccuracy = mode == "monitoring" ? kCLLocationAccuracyHundredMeters : kCLLocationAccuracyBest
    manager.distanceFilter = mode == "station" ? kCLDistanceFilterNone : mode == "driving" ? 15 : 150
    manager.pausesLocationUpdatesAutomatically = mode == "monitoring"
    manager.showsBackgroundLocationIndicator=false
    status=mode == "station" ? "Observing a possible station stop" : mode == "driving" ? "Recording drive" : "Ready — waiting for a drive"
    record("diagnostic",["mode":mode,"desiredAccuracy":manager.desiredAccuracy,"distanceFilter":manager.distanceFilter])
  }
  func locationManagerDidChangeAuthorization(_ manager:CLLocationManager) {
    permissionRevision+=1
    if permissionSetup,locationSetupStarted,notificationPermissionTask == nil,!pendingMotionSetup,!motionRequestInFlight,manager.authorizationStatus != .notDetermined {
      pendingLocationSetup=true
      continueLocationSetup()
    }
    if configured {resume(reason:"authorization_changed")}
  }
  func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
    guard enabled else { return }
    guard ready else {
      stopSensors()
      status = "Paused — finish permissions"
      checkTrackingHealth()
      return
    }
    if locations.contains(where: { $0.horizontalAccuracy >= 0 && abs($0.timestamp.timeIntervalSinceNow) < 60 }
    ) {
      clearTrackingFault("location")
      clearTrackingFault("location_paused")
    }
    let now = Date().timeIntervalSince1970
    let samples = locations.sorted(by: { $0.timestamp < $1.timestamp }).map { location in
      (
        location,
        ResearchFix(
          timestamp: location.timestamp.timeIntervalSince1970, receivedAt: now,
          latitude: location.coordinate.latitude, longitude: location.coordinate.longitude,
          accuracy: location.horizontalAccuracy, speed: location.speed, course: location.course,
          speedAccuracy: location.speedAccuracy,
          simulated: location.sourceInformation?.isSimulatedBySoftware ?? false,
          accessory: location.sourceInformation?.isProducedByAccessory ?? false)
      )
    }
    // Process the entire batch BEFORE five/30-second event sampling. The durable
    // counter accepts delayed samples without relaxing the live detector rules.
    do { try mileage?.process(samples.map { $0.1 }) } catch {
      issue = error.localizedDescription
      stopSensors()
      status = "Paused — mileage storage needs attention"
      return
    }
    if Date().timeIntervalSince(lastMileageReport) >= 30 {
      guard record("diagnostic", ["mileageCheckpoint": true]) else { return }
      lastMileageReport = Date()
    }
    for (location, fix) in samples {
      if fix.timestamp <= (lastFix?.timestamp ?? 0) { continue }
      lastFix = fix
      if fix.rejection == nil, fix.speed >= 2.5 {
        lastDrive = Date(timeIntervalSince1970: fix.timestamp)
        stationarySince = nil
      }
      let minimumInterval = lastMode == "monitoring" ? 30.0 : 5.0
      if fix.timestamp - lastPersistedFix >= minimumInterval {
        lastPersistedFix = fix.timestamp
        var payload =
          (try? JSONSerialization.jsonObject(with: JSONEncoder().encode(fix))) as? [String: Any] ?? [:]
        payload["quality"] = fix.rejection ?? "accepted"
        payload["mode"] = lastMode
        if location.verticalAccuracy.isFinite, location.verticalAccuracy >= 0 {
          payload["altitudeMeters"] = location.altitude
          payload["verticalAccuracyMeters"] = location.verticalAccuracy
        }
        if location.courseAccuracy.isFinite, location.courseAccuracy >= 0 {
          payload["courseAccuracy"] = location.courseAccuracy
        }
        record("location", payload)
      }
      let changes = detector.process(fix, stations: stations)
      for (kind, visit) in changes {
        var evidence = visitPayload(visit)
        if kind == "visit_departure" { evidence["departedAt"] = fix.timestamp }
        record(kind, evidence)
        if kind == "visit_candidate" || kind == "visit_departure" || kind == "visit_gap" {
          visits.removeAll { $0.id == visit.id }
          visits.insert(visit, at: 0)
          visits = Array(visits.prefix(30))
          UserDefaults.standard.set(try? JSONEncoder().encode(visits), forKey: "research.visits")
        }
      }
      // Reevaluate deferred notifications on every fix, including after the
      // one-shot candidate event. Departures/gaps cannot bypass this gate.
      if let decision = stopEvidence.process(fix, visit: detector.active, now: now),
        let visit = detector.active,
        !promptedVisitIDs.contains(visit.id), visitLabels[visit.id] == nil
      {
        if stopEvidence.shouldRecord(decision) {
          guard
            record(
              "diagnostic",
              [
                "visitId": visit.id, "stationId": visit.station.id,
                "stopPromptEvidence": decision.payload,
              ])
          else { return }
        }
        if decision.eligible { prompt(visit) }
      }
      if !changes.isEmpty { refreshConfirmations() }
      if changes.contains(where: { $0.0 == "visit_departure" || $0.0 == "visit_gap" }) { crossChecks.drain() }
      saveDetector()
      if now - fix.timestamp < 30, fix.accuracy >= 0, fix.accuracy < 150, !fix.simulated {
        refreshStations(around: fix)
        refreshFences(around: fix)
      }
    }
    applyMode()
    checkMotion()
    sync()
  }
  private func handleMotion(_ value:CMMotionActivity) {
    guard enabled else{return}
    let timestamp=value.startDate.timeIntervalSince1970
    guard timestamp>lastMotionTimestamp else{return};lastMotionTimestamp=timestamp
    motion=value.automotive ? "Automotive" : value.walking ? "Walking" : value.stationary ? "Stationary" : "Other / uncertain"
    record("motion",["timestamp":timestamp,"automotive":value.automotive,"stationary":value.stationary,"walking":value.walking,"running":value.running,"cycling":value.cycling,"unknown":value.unknown,"confidence":value.confidence.rawValue])
    if value.confidence != .low,Date().timeIntervalSince(value.startDate)>=0,Date().timeIntervalSince(value.startDate)<180 {
      if value.stationary {if stationarySince == nil {stationarySince=timestamp}}
      else if value.automotive {lastDrive=Date(timeIntervalSince1970:timestamp);stationarySince=nil}
    }
    applyMode()
  }
  private func checkMotion() {
    timingHistory.drain()
    stepHistory.drain()
    guard Date().timeIntervalSince(lastMotionCheck)>30 else{return};lastMotionCheck=Date()
    checkTrackingHealth()
    activity.queryActivityStarting(from:Date().addingTimeInterval(-180),to:Date(),to:.main) { [weak self] values,error in
      Task { @MainActor in
        guard let self,self.enabled else{return}
        if error != nil {self.setTrackingFault("motion","Motion data is unavailable. Open Driving Research to check Motion & Fitness access.")}
        else {self.clearTrackingFault("motion")}
        for value in values ?? [] {self.handleMotion(value)}
      }
    }
  }
  private func visitPayload(_ visit:ResearchVisit)->[String:Any] {
    ["visitId":visit.id,"stationId":visit.station.id,"stationName":visit.station.name,"startedAt":visit.startedAt,"lastInsideAt":visit.lastInsideAt,"samples":visit.samples,"candidate":visit.candidate,"ambiguousStationIds":visit.ambiguousIDs,"fuelPurchaseConfirmed":false]
  }
  private func saveDetector() {UserDefaults.standard.set(try? JSONEncoder().encode(detector),forKey:"research.detector")}
  func requestStopNotifications() async {
    defer{checkTrackingHealth();DrivingResearchPushRegistration.shared.registerIfAllowed()}
    if let task=notificationPermissionTask {await task.value;return}
    guard consented,UIApplication.shared.applicationState == .active else{return}
    let task=Task { @MainActor in
      let notifications=DrivingResearchNotifications.shared
      notificationPermission=await notifications.permission()
      guard consented,UIApplication.shared.applicationState == .active else{return}
      if ["Not requested", "Quiet delivery"].contains(notificationPermission) {
        InstallationTelemetry.shared.track("permission_request", ["permission":"notifications"])
        _=await notifications.requestPermission()
        InstallationTelemetry.shared.checkPermissions(reason:"notifications_result")
        notificationPermission=await notifications.permission()
      }
    }
    notificationPermissionTask=task
    await task.value
    notificationPermissionTask=nil
  }
  func checkNotificationsOnAppOpen() async {
    // Existing enrollment is the opt-in. Never ask on a silent/background wake,
    // during another setup prompt, or repeatedly after returning from an alert.
    guard consented, !busy, !permissionSetup, !checkedNotificationsOnOpen,
          UIApplication.shared.applicationState == .active else { return }
    checkedNotificationsOnOpen=true
    await requestStopNotifications()
  }
  func researchScreenBecameActive() async {
    guard !permissionSetup else{return}
    if enabled,consented,CMMotionActivityManager.isActivityAvailable(),CMMotionActivityManager.authorizationStatus() == .notDetermined {
      requestPermissions()
    } else {await requestStopNotifications()}
  }
  func refreshConfirmations() {
    prepare()
    do {
      let state=ResearchConfirmation.state(try store?.confirmationRecords() ?? [])
      promptedVisitIDs=state.prompted;visitLabels=state.labels;notifiedVisitIDs=state.notified;departureTimes=state.departures;refreshCounts()
    } catch {issue=error.localizedDescription}
  }
  func openConfirmation(_ visit:ResearchVisit) {
    prepare();refreshConfirmations();confirmationVisit=visit
  }
  private func prompt(_ visit:ResearchVisit) {
    guard enabled,consented,!promptedVisitIDs.contains(visit.id),visitLabels[visit.id]==nil else{return}
    let fields:[String:Any]=["visitId":visit.id,"stationId":visit.station.id,"status":"created","confirmationState":"unconfirmed"]
    // Claim locally before scheduling: relaunches never repeat an unanswered prompt.
    guard record("visit_prompt",fields) else{return}
    promptedVisitIDs.insert(visit.id)
    Task {
      guard enabled,consented,visitLabels[visit.id]==nil,detector.active?.id==visit.id else{return}
      let result=await DrivingResearchNotifications.shared.schedule(visit)
      if !enabled || !consented || visitLabels[visit.id] != nil || detector.active?.id != visit.id {DrivingResearchNotifications.shared.remove(visit.id);return}
      var outcome=fields;outcome["status"]=result;record("visit_prompt",outcome);refreshConfirmations()
    }
  }
  @discardableResult func label(_ visit:ResearchVisit,_ label:String)->Bool {
    guard consented,let payload=ResearchConfirmation.payload(visit:visit,label:label,source:"app"),record("visit_label",payload) else{return false}
    DrivingResearchNotifications.shared.remove(visit.id);refreshConfirmations();sync();return true
  }
  func locationManager(_ manager:CLLocationManager,didFailWithError error:Error) {
    guard enabled else{return}
    // locationUnknown is a normal temporary lack of a fix, not a stopped trip.
    let locationError=error as? CLError
    if locationError?.code != .locationUnknown {
      setTrackingFault("location","Location updates were interrupted. Open Driving Research to check location access.")
    }
    if Date().timeIntervalSince(lastQualityErrorAt)>60 {lastQualityErrorAt=Date();record("diagnostic",["locationError":(error as NSError).code])}
  }
  func locationManagerDidPauseLocationUpdates(_ manager:CLLocationManager) {
    record("diagnostic",["locationPaused":true])
    if enabled,lastMode != "monitoring",running {
      setTrackingFault("location_paused","Location tracking paused during a drive or station stop. Open Fuel Up if it does not resume.")
      manager.startUpdatingLocation()
    }
  }
  func locationManagerDidResumeLocationUpdates(_ manager:CLLocationManager) {
    clearTrackingFault("location_paused");record("diagnostic",["locationResumed":true])
  }
  func locationManager(_ manager:CLLocationManager,monitoringDidFailFor region:CLRegion?,withError error:Error) {
    issue="A station geofence could not be registered. Location recording continues."
    record("diagnostic",["geofenceError":(error as NSError).code,"region":region?.identifier ?? ""])
  }
  func locationManager(_ manager:CLLocationManager,didEnterRegion region:CLRegion) {boundary(region,"enter")}
  func locationManager(_ manager:CLLocationManager,didVisit visit:CLVisit) {
    guard enabled,consented,ready,running else{return}
    // Use only the cached station catalog. Apple visits never trigger a fuel
    // label, notification, provider lookup, or an independent upload.
    // Visit delivery can lag behind the moving catalog. Retain recent observed
    // stations so a delayed departure can still be cross-checked locally.
    var known:[String:ResearchStation]=[:]
    for station in stations + visits.map(\.station) + [detector.active?.station].compactMap({$0}) {
      known[station.id]=station
    }
    crossChecks.visit(visit,stations:Array(known.values))
    if let fields=packetContext.visit(visit) {
      if record("diagnostic",fields) {packetContext.didSaveVisit(fields)}
    }
  }
  func locationManager(_ manager:CLLocationManager,didExitRegion region:CLRegion) {boundary(region,"exit")}
  func locationManager(_ manager:CLLocationManager,didDetermineState state:CLRegionState,for region:CLRegion) {boundary(region,"state_\(state.rawValue)")}
  private func boundary(_ region:CLRegion,_ transition:String) {
    guard enabled,ready,region.identifier.hasPrefix("research:") else{return}
    record("geofence",["region":region.identifier,"transition":transition])
    // Wake-up evidence only. A delayed boundary callback never proves fueling.
    manager.requestLocation();manager.startUpdatingLocation();checkMotion();sync()
  }
  func recordAppForeground() {
    guard enabled,consented,running,let fields=packetContext.foreground() else{return}
    record("diagnostic",fields)
  }
  func recordAppBackground() {
    guard enabled,consented,running,let fields=packetContext.background() else{return}
    record("diagnostic",fields)
  }
  @discardableResult func recordInteraction(_ fields:[String:Any])->Bool {
    guard enabled,consented,running,ready,
      let action=fields["action"] as? String,
      ["station_go","station_select","map_gesture","map_show_all"].contains(action),
      JSONSerialization.isValidJSONObject(fields),
      let data=try? JSONSerialization.data(withJSONObject:fields),data.count<=8000 else{return false}
    var evidence=fields
    evidence["source"]="fuelup_interaction";evidence["interactionVersion"]=1
    evidence["observedAt"]=Date().timeIntervalSince1970
    packetContext.interaction(action,fields:fields)
    return record("diagnostic",evidence)
  }
  @discardableResult private func record(_ kind:String,_ fields:[String:Any])->Bool {
    guard consented,let store else{return false}
    do {
      var payload=fields;payload["schemaVersion"]=1;payload["detectorVersion"]=ResearchStopPolicy.version;payload["sessionId"]=sessionID
      // Context describes receipt time, including for delayed historical samples.
      payload["timingContextVersion"]=2
      if let mileage {payload["mileageAtReceipt"]=mileage.state.payload}
      payload["contextAtReceipt"]=packetContext.snapshot()
      if let installationId=InstallationTelemetry.shared.installationId {payload["installationId"]=installationId}
      payload["networkAtReceipt"]=["known":networkKnown,"available":networkAvailable,"wifi":wifiNetwork,"expensive":expensiveNetwork,"constrained":constrainedNetwork]
      payload["locationPermissionAtReceipt"]=locationPermission
      payload["preciseLocationAtReceipt"]=precise
      payload["motionPermissionAtReceipt"]=motionPermission
      if let fix=lastFix {payload["lastFixAgeSecondsAtReceipt"]=max(0,Date().timeIntervalSince1970-fix.timestamp)}
      payload["deviceTimeZone"]=TimeZone.current.identifier
      payload["receiptUTCOffsetSeconds"]=TimeZone.current.secondsFromGMT()
      payload["appStateAtReceipt"]=UIApplication.shared.applicationState.rawValue
      try store.append(ResearchEvent(kind:kind,payload:payload));clearTrackingFault("storage");refreshCounts();sync();return true
    } catch {issue=error.localizedDescription;stopSensors();status="Paused — storage needs attention";setTrackingFault("storage","Drive recording stopped because data could not be saved. Check your iPhone’s available storage.");return false}
  }
  private func setTrackingFault(_ id:String,_ message:String) {
    trackingFaults[id]=message;checkTrackingHealth()
  }
  private func clearTrackingFault(_ id:String) {
    if trackingFaults.removeValue(forKey:id) != nil {checkTrackingHealth()}
  }
  private func checkTrackingHealth() {
    var problems:[ResearchTrackingIssue]=[]
    if !CLLocationManager.locationServicesEnabled() {
      problems.append(.init(id:"location_services",message:"Location Services is off. Turn it on to record drives."))
    } else if manager.authorizationStatus != .authorizedAlways {
      problems.append(.init(id:"location_permission",message:"Allow Always location access in Settings to record drives in the background."))
    } else if !precise {
      problems.append(.init(id:"precise_location",message:"Turn on Precise Location in Settings to detect station stops."))
    }
    if motionPermission != "Allowed" {
      problems.append(.init(id:"motion_permission",message:motionPermission == "Unavailable" ? "Motion tracking is unavailable on this device." : "Allow Motion & Fitness access to record drives."))
    }
    if UIApplication.shared.backgroundRefreshStatus != .available {
      problems.append(.init(id:"background_refresh",message:"Background App Refresh is unavailable. Check Settings and Low Power Mode."))
    }
    if ["Off","Alerts off","Not requested","Quiet delivery"].contains(notificationPermission) {
      problems.append(.init(id:"notifications",message:"Allow notifications in Settings to receive stop confirmations and tracking alerts."))
    }
    if configured,ready,!running,trackingFaults.isEmpty {
      problems.append(.init(id:"tracking_stopped",message:"Drive recording is not running. Open Fuel Up to resume it."))
    }
    problems += trackingFaults.sorted{$0.key<$1.key}.map{.init(id:$0.key,message:$0.value)}
    DrivingResearchHealth.shared.update(problems,enabled:enabled && consented,settingUp:permissionSetup || busy)
  }
  func refreshCounts() {
    do {
      let counts=try store?.counts();pending=counts?.pending ?? 0;total=counts?.total ?? 0
      recent=(try store?.events(limit:12)) ?? []
    } catch {issue=error.localizedDescription}
  }
  func sync(force:Bool=false) {
    DrivingResearchSync.shared.wake(online:networkAvailable,wifi:wifiNetwork,automatic:enabled)
    if force {DrivingResearchSync.shared.syncAll()}
  }
  private func refreshStations(around fix:ResearchFix) {
    guard !catalogBusy,let identity,Date().timeIntervalSince(lastCatalogAttempt)>30 else{return}
    guard networkAvailable else{return}
    let moved=catalogCenter.map{ResearchFix.distance(fix.latitude,fix.longitude,$0.latitude,$0.longitude)} ?? .infinity
    guard ResearchTransferPolicy.needsCatalog(moved:moved,age:Date().timeIntervalSince(lastCatalog ?? .distantPast),constrained:constrainedNetwork) else{return}
    lastCatalogAttempt=Date();catalogBusy=true
    Task {
      defer{catalogBusy=false}
      do {
        let response=try await transport.send("stations",identity:identity,fields:["latitude":fix.latitude,"longitude":fix.longitude])
        guard enabled else{return}
        let data=try JSONSerialization.data(withJSONObject:response["stations"] ?? [])
        let fetched=try JSONDecoder().decode([ResearchStation].self,from:data)
        stations=fetched;stationCount=fetched.count;catalogCenter=fix;lastCatalog=Date()
        if issue?.hasPrefix("Station coverage") == true {issue=nil}
        UserDefaults.standard.set(data,forKey:"research.stations")
        UserDefaults.standard.set(try? JSONEncoder().encode(fix),forKey:"research.catalogCenter")
        UserDefaults.standard.set(lastCatalog,forKey:"research.lastCatalog")
        record("station_catalog",["count":stations.count,"latitude":fix.latitude,"longitude":fix.longitude,"stationIds":Array(stations.prefix(100).map(\.id))])
        refreshFences(around:fix);applyMode()
      } catch {issue="Station coverage refresh pending. Cached stations remain available."}
    }
  }
  private func refreshFences(around fix:ResearchFix) {
    guard CLLocationManager.isMonitoringAvailable(for:CLCircularRegion.self) else{return}
    let nearest=stations.sorted{fix.distance(to:$0)<fix.distance(to:$1)}.filter{fix.distance(to:$0)<10000}.prefix(18)
    let wanted=Set(nearest.map{"research:station:\($0.id)"})
    let current=manager.monitoredRegions
    for region in current where region.identifier.hasPrefix("research:station:") && !wanted.contains(region.identifier) {manager.stopMonitoring(for:region)}
    let existing=Set(current.map(\.identifier))
    // Reserve capacity for a coarse movement anchor and other app-owned regions.
    var available=max(0,19-manager.monitoredRegions.count)
    for station in nearest where !existing.contains("research:station:\(station.id)") && available>0 {
      let region=CLCircularRegion(center:CLLocationCoordinate2D(latitude:station.latitude,longitude:station.longitude),radius:250,identifier:"research:station:\(station.id)")
      region.notifyOnEntry=true;region.notifyOnExit=true;manager.startMonitoring(for:region);manager.requestState(for:region);available-=1
    }
    let anchor=current.first{$0.identifier=="research:movement"} as? CLCircularRegion
    if anchor == nil || ResearchFix.distance(fix.latitude,fix.longitude,anchor!.center.latitude,anchor!.center.longitude)>500 {
      if let anchor {manager.stopMonitoring(for:anchor)}
      if manager.monitoredRegions.count<20 {
        let region=CLCircularRegion(center:CLLocationCoordinate2D(latitude:fix.latitude,longitude:fix.longitude),radius:800,identifier:"research:movement")
        region.notifyOnEntry=false;region.notifyOnExit=true;manager.startMonitoring(for:region)
      }
    }
    fenceCount=manager.monitoredRegions.filter{$0.identifier.hasPrefix("research:")}.count
  }
}
