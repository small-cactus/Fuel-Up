import ExpoModulesCore
import SwiftUI
import ReactNativeBlur

/// Artwork clears ahead of a radial, progressively stronger live backdrop blur.
final class NativeLaunchSplashView: ExpoView {
  let onArtworkReady = EventDispatcher()
  let onExitComplete = EventDispatcher()
  var onFinished: (() -> Void)?
  private let model = LaunchSplashModel()
  private let backdrop = VariableBlurView(maxBlurRadius: 28, blurStyle: .regular)
  private var host: UIHostingController<LaunchSplashArtwork>!
  private var reportedReady = false
  private var capturedSystemAppearance = false
  private var displayLink: CADisplayLink?
  private var startedAt: CFTimeInterval?
  private var finished = false
  private var mapBubble: MapBubbleRevealView?
  private weak var unlockClusterMap: ClusterLabMapView?
  private var holdingClusterGate = false
  private var startedChipCascade = false
  private var warmupFrames = 2
  private var currentProgress = 0.0

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    backgroundColor = .clear
    backdrop.isUserInteractionEnabled = false
    backdrop.isHidden = true
    addSubview(backdrop)
    host = UIHostingController(rootView: LaunchSplashArtwork(model: model))
    host.safeAreaRegions = []
    host.view.backgroundColor = .clear
    addSubview(host.view)
  }

  // Onboarding supplies a native snapshot of its current screen; the same
  // Metal reveal and live backdrop then expose the already-rendered Home below.
  func setArtwork(_ image: UIImage, dark: Bool) {
    capturedSystemAppearance = true
    model.artwork = image
    model.dark = dark
    overrideUserInterfaceStyle = dark ? .dark : .light
    host.overrideUserInterfaceStyle = dark ? .dark : .light
  }

  private func captureSystemAppearance() {
    guard !capturedSystemAppearance, let scene = window?.windowScene else { return }
    // React Native overrides the window for the in-app theme. The scene still
    // carries the system appearance used by iOS's launch screen. Capture it once
    // so restoring a saved app theme cannot recolor the splash mid-transition.
    let dark = scene.traitCollection.userInterfaceStyle == .dark
    capturedSystemAppearance = true
    model.dark = dark
    overrideUserInterfaceStyle = dark ? .dark : .light
    host.overrideUserInterfaceStyle = dark ? .dark : .light
  }

  func setExiting(_ exiting: Bool) {
    guard exiting, displayLink == nil, startedAt == nil, !finished else { return }
    model.reduceMotion = UIAccessibility.isReduceMotionEnabled
    if !model.reduceMotion, let window,
       let map = MapBubbleRevealView.findRevealMap(in: window) {
      if let cluster = map as? ClusterLabMapView, cluster.canPlayUnlockChipCascade {
        // Drive the live iOS Home-unlock chip cascade directly over the real map
        // with zero snapshot ghosting and zero redundant drawHierarchy/Metal pass.
        unlockClusterMap = cluster
        cluster.prepareUnlockChipCascade()
        ClusterLabRevealGate.begin()
        holdingClusterGate = true
      } else {
        mapBubble = MapBubbleRevealView(map: map)
        mapBubble?.layoutIfNeeded()
      }
    }
    backdrop.isHidden = model.reduceMotion
    if !model.reduceMotion {
      // Pre-allocate the radial mask context and Metal layerEffect IOSurfaces
      // under the still-opaque artwork before the reveal clock begins.
      model.progress = 0.0001
      mapBubble?.update(progress: 0.0001)
      updateBlurMask(progress: 0.0001)
    }
    let link = CADisplayLink(target: self, selector: #selector(tick))
    if #available(iOS 15.0, *) {
      let maxFps = Float(max(window?.screen.maximumFramesPerSecond ?? 60, 60))
      link.preferredFrameRateRange = CAFrameRateRange(minimum: 60, maximum: maxFps, preferred: maxFps)
    }
    displayLink = link
    link.add(to: .main, forMode: .common)
  }

  @objc private func tick() {
    guard let startedAt else {
      // Render the new Metal surface under the opaque artwork before starting
      // the clock, so initial shader setup cannot skip the opening frames.
      warmupFrames -= 1
      if warmupFrames <= 0 { self.startedAt = CACurrentMediaTime() }
      return
    }
    // Give UIKit and SwiftUI a display interval to render the fully clear state
    // before React removes the native view. Completion must not reveal a new frame.
    if currentProgress >= 1 {
      displayLink?.invalidate()
      displayLink = nil
      finished = true
      mapBubble?.removeFromSuperview()
      mapBubble = nil
      releaseClusterGateIfNeeded()
      onFinished?()
      onExitComplete([:])
      return
    }
    let duration = model.reduceMotion ? 0.18 : LaunchSplashModel.revealDuration
    let progress = min(1, (CACurrentMediaTime() - startedAt) / duration)
    currentProgress = progress

    if model.reduceMotion {
      model.progress = progress
    } else {
      if !startedChipCascade, let cluster = unlockClusterMap, progress >= 0.08 {
        startedChipCascade = true
        cluster.playUnlockChipCascade()
      }
      // fuelUpLaunchBubble reaches full transparency at progress >= artworkDuration/revealDuration.
      // Hide the SwiftUI artwork host immediately once dissolved so we stop
      // executing the 9-tap full-screen Metal shader for the remainder of the reveal.
      let artworkProgress = min(1, progress * (LaunchSplashModel.revealDuration / LaunchSplashModel.artworkDuration))
      if artworkProgress >= 1 {
        if !host.view.isHidden {
          model.progress = progress
          host.view.isHidden = true
        }
      } else {
        model.progress = progress
      }
      mapBubble?.update(progress: progress)
      updateBlurMask(progress: progress)
    }
  }

  private func updateBlurMask(progress: Double) {
    guard !model.reduceMotion, !backdrop.isHidden, bounds.width > 0, bounds.height > 0 else { return }
    let t = min(1, max(0, progress))
    // Scale the whole blur profile, not just its clear center. Its inner 54%
    // stays clear and its outer 46% ramps to full blur at every frame, so the
    // progressive band widens with the bubble instead of sliding as a fixed rim.
    // Ease the shared scale for a quick opening and a soft landing at the edges.
    let eased = 1 - pow(1 - t, 3)
    let cornerRadius = hypot(bounds.width, bounds.height) / 2
    let clearFraction = 0.54
    let bubbleRadius = (cornerRadius + 2) * eased / clearFraction
    let clearRadius = bubbleRadius * clearFraction
    if clearRadius >= cornerRadius + 1 {
      // The entire viewport is completely inside the clear center; hide the
      // live backdrop layer so RenderServer stops running a 0-blur pass.
      backdrop.isHidden = true
      return
    }
    // Preserve those boundaries while increasingly favoring low blur within
    // the band near the edges: alpha = distanceFraction ^ exponent.
    let edgeProgress = min(1, max(0, (eased - 0.35) / 0.65))
    let softening = edgeProgress * edgeProgress * (3 - 2 * edgeProgress)
    backdrop.updateBlur(
      maxBlurRadius: 28,
      direction: .blurredBottomClearTop,
      startOffset: 0,
      radial: true,
      radialCenterX: 0.5, radialCenterY: 0.5,
      radialClearRadius: clearRadius,
      radialFeather: bubbleRadius * (1 - clearFraction),
      blurStyle: .regular,
      radialGradientExponent: 1 + 1.2 * softening
    )
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    backdrop.frame = bounds
    host.view.frame = bounds
    if model.size != bounds.size && bounds.width > 0 && bounds.height > 0 {
      model.size = bounds.size
    }
    if !backdrop.isHidden {
      updateBlurMask(progress: currentProgress)
    }
    guard window != nil, bounds.width > 0, bounds.height > 0, !reportedReady else { return }
    reportedReady = true
    DispatchQueue.main.async { [weak self] in
      self?.host.view.layoutIfNeeded()
      self?.onArtworkReady([:])
    }
  }

  private func releaseClusterGateIfNeeded() {
    if !startedChipCascade {
      unlockClusterMap?.finishUnlockChipCascadeIfNeeded()
    }
    if holdingClusterGate {
      holdingClusterGate = false
      ClusterLabRevealGate.end()
    }
    unlockClusterMap = nil
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    if window == nil {
      mapBubble?.removeFromSuperview()
      mapBubble = nil
      releaseClusterGateIfNeeded()
      displayLink?.invalidate()
      displayLink = nil
      host.willMove(toParent: nil)
      host.removeFromParent()
      return
    }
    captureSystemAppearance()
    var responder: UIResponder? = self
    while let next = responder?.next {
      if let parent = next as? UIViewController {
        if host.parent == nil { parent.addChild(host); host.didMove(toParent: parent) }
        break
      }
      responder = next
    }
    setNeedsLayout()
  }
}

private final class LaunchSplashModel: ObservableObject {
  static let revealDuration = 0.78
  static let artworkDuration = 0.42
  @Published var artwork: UIImage?
  @Published var dark = false
  @Published var progress = 0.0
  @Published var reduceMotion = false
  @Published var size: CGSize = .zero
}

private struct LaunchSplashArtwork: View {
  @ObservedObject var model: LaunchSplashModel

  private var artwork: Image {
    if let image = model.artwork { return Image(uiImage: image) }
    return Image("SplashScreenLegacy", bundle: .main)
  }

  var body: some View {
    let size = model.size
    Group {
      if size.width > 0 && size.height > 0 {
        artwork
          .resizable()
          .scaledToFit()
          .frame(width: size.width, height: size.height)
          .background(model.dark ? Color.black : Color.white)
          .environment(\.colorScheme, model.dark ? .dark : .light)
          .layerEffect(
            ShaderLibrary.default.fuelUpLaunchBubble(.float2(size), .float(min(1, model.progress * (LaunchSplashModel.revealDuration / LaunchSplashModel.artworkDuration)))),
            maxSampleOffset: CGSize(width: 44, height: 44),
            isEnabled: !model.reduceMotion
          )
          .opacity(model.reduceMotion ? 1 - model.progress : 1)
      } else {
        Color(model.dark ? .black : .white)
      }
    }
    .ignoresSafeArea()
    .accessibilityHidden(true)
  }
}
