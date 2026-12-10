import SwiftUI

/// Coordinates pausing background ClusterLabMapView ticks while a full-screen
/// bubble reveal snapshot covers the map, preventing competing GPU/CPU work.
enum ClusterLabRevealGate {
  private static var activeCount = 0
  static var isRevealing: Bool { activeCount > 0 }
  static func begin() { activeCount += 1 }
  static func end() { activeCount = max(0, activeCount - 1) }
}

/// A short-lived Metal surface over the rendered Home or Welcome map.
/// The map camera and cluster geometry stay in place throughout the reveal.
final class MapBubbleRevealView: UIView {
  private let model: MapBubbleRevealModel
  private let host: UIHostingController<MapBubbleArtwork>
  private var holdingGate = false

  init?(map: UIView) {
    guard map.bounds.width > 0, map.bounds.height > 0 else { return nil }
    let format = UIGraphicsImageRendererFormat()
    format.opaque = true
    format.preferredRange = .standard
    let image = UIGraphicsImageRenderer(bounds: map.bounds, format: format).image { _ in
      map.drawHierarchy(in: map.bounds, afterScreenUpdates: false)
    }
    let state = MapBubbleRevealModel(size: map.bounds.size)
    model = state
    host = UIHostingController(rootView: MapBubbleArtwork(image: image, model: state))
    super.init(frame: map.bounds)
    isUserInteractionEnabled = false
    accessibilityElementsHidden = true
    clipsToBounds = true
    autoresizingMask = [.flexibleWidth, .flexibleHeight]
    host.safeAreaRegions = []
    host.view.backgroundColor = .clear
    addSubview(host.view)
    map.addSubview(self)
    if map is ClusterLabMapView {
      ClusterLabRevealGate.begin()
      holdingGate = true
    }
  }

  required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

  deinit { releaseGateIfNeeded() }

  private func releaseGateIfNeeded() {
    guard holdingGate else { return }
    holdingGate = false
    ClusterLabRevealGate.end()
  }

  func update(progress: Double) {
    model.progress = progress
  }

  override func removeFromSuperview() {
    releaseGateIfNeeded()
    super.removeFromSuperview()
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    host.view.frame = bounds
    if model.size != bounds.size && bounds.width > 0 && bounds.height > 0 {
      model.size = bounds.size
    }
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    if window == nil {
      releaseGateIfNeeded()
      host.willMove(toParent: nil)
      host.removeFromParent()
      return
    }
    var responder: UIResponder? = self
    while let next = responder?.next {
      if let parent = next as? UIViewController {
        if host.parent == nil { parent.addChild(host); host.didMove(toParent: parent) }
        break
      }
      responder = next
    }
  }

  static func findRevealMap(in view: UIView) -> UIView? {
    guard !view.isHidden, view.alpha > 0 else { return nil }
    if view is ClusterLabMapView || view is OnboardingWelcomeMapView { return view }
    for child in view.subviews {
      if let map = findRevealMap(in: child) { return map }
    }
    return nil
  }
}

private final class MapBubbleRevealModel: ObservableObject {
  @Published var progress = 0.0
  @Published var size: CGSize
  init(size: CGSize) { self.size = size }
}

private struct MapBubbleArtwork: View {
  let image: UIImage
  @ObservedObject var model: MapBubbleRevealModel

  var body: some View {
    let size = model.size
    Image(uiImage: image)
      .resizable()
      .frame(width: size.width, height: size.height)
      .layerEffect(
        ShaderLibrary.default.fuelUpMapBubble(.float2(size), .float(model.progress)),
        maxSampleOffset: CGSize(width: 26, height: 26)
      )
      // Blend back to the live map after the wave settles, before removal.
      .opacity(1 - smoothFinish)
      .ignoresSafeArea()
      .accessibilityHidden(true)
  }

  private var smoothFinish: Double {
    let t = min(1, max(0, (model.progress - 0.82) / 0.18))
    return t * t * (3 - 2 * t)
  }
}
