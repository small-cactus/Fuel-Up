import ExpoModulesCore
import Foundation
import MapKit
import StoreKit
import UIKit
import WidgetKit

internal final class MissingCoordinateFieldException: Exception {
  override var reason: String {
    "Route coordinate payload is missing latitude or longitude."
  }

  override var code: String {
    "ERR_INVALID_ROUTE_COORDINATE"
  }
}

internal final class RouteUnavailableException: Exception {
  private let details: String

  init(_ details: String) {
    self.details = details
    super.init()
  }

  override var reason: String {
    details
  }

  override var code: String {
    "ERR_ROUTE_UNAVAILABLE"
  }
}

public final class FuelUpMapKitRoutingModule: Module {
  public func definition() -> ModuleDefinition {
    Name("FuelUpMapKitRouting")

    View(ClusterLabMapView.self) {
      Prop("stations") { (view, stations: [[String: Any]]) in view.setStations(stations) }
      Prop("origin") { (view, origin: [String: Double]) in view.setOrigin(origin) }
      Prop("isDark") { (view, isDark: Bool) in view.setDark(isDark) }
      Prop("mapStyle") { (view, style: String) in view.setMapStyle(style) }
      Prop("active") { (view, active: Bool) in view.setActive(active) }
      Prop("probeToken") { (view, token: String?) in view.requestProbe(token) }
      Prop("overlayBottomInset") { (view, inset: Double) in view.setOverlayBottomInset(CGFloat(inset)) }
      Prop("contentReady") { (view, ready: Bool) in view.setContentReady(ready) }
      Prop("revealed") { (view, revealed: Bool) in view.setRevealed(revealed) }
      Prop("highwayModeEnabled") { (view, enabled: Bool) in view.setHighwayModeEnabled(enabled) }
      Prop("highwayDisplayMiles") { (view, miles: Double) in view.setHighwayDisplayMiles(miles) }
      Events("onStationSelect", "onOverviewChange", "onMapReady", "onResearchMapInteraction", "onHighwayCorridorChange")
      AsyncFunction("focusStation") { (view: ClusterLabMapView, id: String) in view.focusStation(id) }
      AsyncFunction("showAll") { (view: ClusterLabMapView) in view.showAll() }
    }

    View(StationRankSticker.self)
    View(StationWordmark.self)

    View(NativeLaunchSplashView.self) {
      ViewName("NativeLaunchSplashView")
      Prop("exiting") { (view, exiting: Bool) in view.setExiting(exiting) }
      Events("onArtworkReady", "onExitComplete")
    }

    View(NativeOnboardingView.self) {
      ViewName("NativeOnboardingView")
      Prop("initialChoices") { (view, choices: [String: Any]) in view.model.configure(choices) }
      Prop("revealing") { (view, ready: Bool) in view.setRevealing(ready) }
      Prop("saveError") { (view, message: String?) in view.setSaveError(message) }
      Prop("data") { (view, data: [String: Any]) in view.model.applyData(data) }
      Prop("isDark") { (view, dark: Bool) in view.setDark(dark) }
      Events("onAction")
    }

    View(NativePreferenceView.self) {
      ViewName("NativePreferenceView")
      Prop("page") { (view, page: String) in view.configure(page: page) }
      // Keep the viewport edge-to-edge so scrolled content glides seamlessly under TopCanopy.
      Prop("topInset") { (view, inset: Double) in view.setTopInset(CGFloat(inset)) }
      Prop("bottomInset") { (view, inset: Double) in view.setBottomInset(CGFloat(inset)) }
      Prop("initialChoices") { (view, choices: [String: Any]) in view.model.configure(choices) }
      Prop("data") { (view, data: [String: Any]) in view.model.applyData(data) }
      Prop("isDark") { (view, dark: Bool) in view.setDark(dark) }
      Events("onAction")
    }

    View(ClusterLabPageControl.self) {
      ViewName("ClusterLabPageControl")
      Prop("pageCount") { (view, count: Int) in view.pageCount = count }
      Prop("currentPage") { (view, page: Int) in view.currentPage = page }
      Prop("isDark") { (view, dark: Bool) in view.setDark(dark) }
      Events("onPageChange")
      OnViewDidUpdateProps { (view: ClusterLabPageControl) in view.applyPages() }
    }

    AsyncFunction("openDrivingDirectionsInMapsAsync") { (destination: [String: Any], promise: Promise) in
      DispatchQueue.main.async {
        do {
          let destinationItem = try mapItem(from: destination)
          let didOpen = destinationItem.openInMaps(launchOptions: [
            MKLaunchOptionsDirectionsModeKey: MKLaunchOptionsDirectionsModeDriving
          ])

          if didOpen {
            promise.resolve(["opened": true])
            return
          }

          promise.reject(RouteUnavailableException("Maps app declined the destination handoff."))
        } catch {
          promise.reject(error)
        }
      }
    }

    AsyncFunction("getDrivingTimeAsync") { (origin: [String: Double], destination: [String: Double]) async throws -> Double in
      let request = MKDirections.Request()
      request.source = try mapItem(from: origin)
      request.destination = try mapItem(from: destination)
      request.transportType = .automobile
      let eta = try await MKDirections(request: request).calculateETA()
      return eta.expectedTravelTime
    }

    AsyncFunction("requestStoreReviewAsync") { () async -> [String: Any] in
      await MainActor.run {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        let activeScene = scenes.first(where: { $0.activationState == .foregroundActive }) ?? scenes.first
        guard let scene = activeScene else {
          return ["requested": false, "reason": "no_active_scene"]
        }
        AppStore.requestReview(in: scene)
        return ["requested": true]
      }
    }

    AsyncFunction("updateWidgetSnapshotAsync") { (payloadJson: String) -> [String: Any] in
      let appGroupID = "group.com.anthonyh.fuelup"
      guard let defaults = UserDefaults(suiteName: appGroupID) else {
        return ["saved": false, "reason": "missing_app_group"]
      }
      if let containerURL = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: appGroupID) {
        let assetsDir = containerURL.appendingPathComponent("widget-assets", isDirectory: true)
        try? FileManager.default.createDirectory(at: assetsDir, withIntermediateDirectories: true)

        // Ensure alpha-trimmed Fuel Up script wordmarks exist once in the shared App Group container.
        for (sourceName, destName) in [
          ("FuelUp-text-logo-light.png", "fuelup-logo-light-v2.png"),
          ("FuelUp-text-logo-dark.png", "fuelup-logo-dark-v2.png"),
        ] {
          let destURL = assetsDir.appendingPathComponent(destName)
          if !FileManager.default.fileExists(atPath: destURL.path),
             let image = OnboardingAssets.image(sourceName),
             let png = trimTransparentPadding(image).pngData() {
            try? png.write(to: destURL, options: .atomic)
          }
        }

        // Export alpha-trimmed light & dark brand wordmarks for the current top-3 widget stations.
        if let data = payloadJson.data(using: .utf8),
           let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
           let stations = json["stations"] as? [[String: Any]] {
          for station in stations.prefix(3) {
            guard let artwork = station["wordmark"] as? String, !artwork.isEmpty else { continue }
            for (sourceName, destName) in [
              ("wordmark-\(artwork).png", "wm-trim-light-\(artwork).png"),
              ("dark-wordmark-\(artwork).webp", "wm-trim-dark-\(artwork).png"),
            ] {
              let destURL = assetsDir.appendingPathComponent(destName)
              if !FileManager.default.fileExists(atPath: destURL.path),
                 let image = OnboardingAssets.image(sourceName),
                 let png = trimTransparentPadding(image).pngData() {
                try? png.write(to: destURL, options: .atomic)
              }
            }
          }
        }
      }

      defaults.set(payloadJson, forKey: "fuelup.widget.snapshot.v1")
      WidgetCenter.shared.reloadTimelines(ofKind: "CheapestGasWidget")
      return ["saved": true]
    }

    AsyncFunction("getDrivingRouteAsync") { (origin: [String: Any], destination: [String: Any], promise: Promise) in
      DispatchQueue.main.async {
        do {
          let request = MKDirections.Request()
          request.source = try mapItem(from: origin)
          request.destination = try mapItem(from: destination)
          request.transportType = .automobile
          request.requestsAlternateRoutes = false

          let directions = MKDirections(request: request)
          directions.calculate { response, error in
            if let error {
              promise.reject(RouteUnavailableException(error.localizedDescription))
              return
            }

            guard let route = response?.routes.first else {
              promise.reject(RouteUnavailableException("MapKit did not return a drivable route."))
              return
            }

            promise.resolve([
              "coordinates": coordinatesPayload(from: route.polyline),
              "distanceMeters": route.distance,
              "expectedTravelTimeSeconds": route.expectedTravelTime,
              "steps": route.steps.compactMap(stepPayload(from:))
            ])
          }
        } catch {
          promise.reject(error)
        }
      }
    }

    AsyncFunction("inspectHighwayStationAccessAsync") { (origin: [String: Double], speedMph: Double, stations: [[String: Any]], promise: Promise) in
      guard let lat = origin["latitude"], let lon = origin["longitude"],
            CLLocationCoordinate2DIsValid(.init(latitude: lat, longitude: lon)) else {
        promise.resolve([])
        return
      }
      Task {
        let results = await ClusterLabHighwayAccessInspector.inspect(
          origin: CLLocationCoordinate2D(latitude: lat, longitude: lon),
          speedMph: speedMph,
          stations: stations
        )
        promise.resolve(results)
      }
    }
  }
}

private func mapItem(from payload: [String: Any]) throws -> MKMapItem {
  guard
    let latitude = payload["latitude"] as? CLLocationDegrees,
    let longitude = payload["longitude"] as? CLLocationDegrees
  else {
    throw MissingCoordinateFieldException()
  }

  let coordinate = CLLocationCoordinate2D(latitude: latitude, longitude: longitude)
  let placemark = MKPlacemark(coordinate: coordinate)
  let mapItem = MKMapItem(placemark: placemark)

  if let name = payload["name"] as? String {
    let trimmedName = name.trimmingCharacters(in: .whitespacesAndNewlines)
    if !trimmedName.isEmpty {
      mapItem.name = trimmedName
    }
  }

  return mapItem
}

private func coordinatesPayload(from polyline: MKPolyline) -> [[String: CLLocationDegrees]] {
  var coordinates = Array(
    repeating: CLLocationCoordinate2D(latitude: 0, longitude: 0),
    count: polyline.pointCount
  )
  polyline.getCoordinates(&coordinates, range: NSRange(location: 0, length: polyline.pointCount))

  return coordinates.map { coordinate in
    [
      "latitude": coordinate.latitude,
      "longitude": coordinate.longitude
    ]
  }
}

private func stepPayload(from step: MKRoute.Step) -> [String: Any]? {
  let coordinates = coordinatesPayload(from: step.polyline)

  guard let firstCoordinate = coordinates.first else {
    return nil
  }

  return [
    "instructions": step.instructions,
    "distanceMeters": step.distance,
    "expectedTravelTimeSeconds": step.distance > 0 ? step.distance / 13.4 : 0,
    "coordinate": firstCoordinate,
    "coordinates": coordinates
  ]
}

private func trimTransparentPadding(_ image: UIImage, alphaThreshold: UInt8 = 12) -> UIImage {
  guard let cgImage = image.cgImage else { return image }
  let width = cgImage.width
  let height = cgImage.height
  guard width > 0, height > 0 else { return image }

  let bytesPerRow = width * 4
  var pixels = [UInt8](repeating: 0, count: bytesPerRow * height)
  guard let context = CGContext(
    data: &pixels,
    width: width,
    height: height,
    bitsPerComponent: 8,
    bytesPerRow: bytesPerRow,
    space: CGColorSpaceCreateDeviceRGB(),
    bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
  ) else {
    return image
  }
  context.draw(cgImage, in: CGRect(x: 0, y: 0, width: width, height: height))

  var minX = width
  var minY = height
  var maxX = 0
  var maxY = 0
  for y in 0..<height {
    let rowStart = y * bytesPerRow
    for x in 0..<width {
      if pixels[rowStart + x * 4 + 3] > alphaThreshold {
        if x < minX { minX = x }
        if x > maxX { maxX = x }
        if y < minY { minY = y }
        if y > maxY { maxY = y }
      }
    }
  }
  guard minX <= maxX, minY <= maxY else { return image }
  let cropRect = CGRect(x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1)
  guard let cropped = cgImage.cropping(to: cropRect) else { return image }
  return UIImage(cgImage: cropped, scale: image.scale, orientation: image.imageOrientation)
}
