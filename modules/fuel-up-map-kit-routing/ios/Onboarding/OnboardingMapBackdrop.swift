import MapKit
import SwiftUI

// One native scene for the welcome, location, and subsequent setup-page backgrounds.
enum OnboardingMapScene {
  static var camera: MKMapCamera {
    MKMapCamera(lookingAtCenter: .init(latitude: 37.7720, longitude: -122.3954),
                fromDistance: 1800, pitch: 0, heading: 0)
  }

  static var configuration: MKStandardMapConfiguration {
    let configuration = MKStandardMapConfiguration(elevationStyle: .flat, emphasisStyle: .muted)
    configuration.pointOfInterestFilter = .excludingAll
    return configuration
  }
}

// Keep MapKit renderers alive independently of UIKit's adjacent-page cache.
// Only 2 maps are needed for the entire 5-page flow: Welcome (page 0) and one
// shared Mission Creek scene (pages 1..4). Apply transforms synchronously in
// UIKit so maps and content move in one frame with zero per-tick allocations.
final class OnboardingMapPresentation {
  var welcomeOffset: CGFloat? = 0 {
    didSet {
      guard oldValue != welcomeOffset else { return }
      applyOffset?(welcomeOffset)
    }
  }
  var applyOffset: ((CGFloat?) -> Void)?
}

@available(iOS 16.0, *)
struct OnboardingMapBackdrop: UIViewControllerRepresentable {
  let presentation: OnboardingMapPresentation
  let onMapReady: () -> Void

  func makeUIViewController(context: Context) -> OnboardingMapBackdropController {
    OnboardingMapBackdropController(presentation: presentation, onMapReady: onMapReady)
  }
  func updateUIViewController(_ controller: OnboardingMapBackdropController, context: Context) {}
}

@available(iOS 16.0, *)
final class OnboardingMapBackdropController: UIViewController {
  private let presentation: OnboardingMapPresentation
  private let welcomeHost: UIHostingController<AnyView>
  private let sharedHost: UIHostingController<AnyView>
  private var lastLayoutSize: CGSize = .zero
  private var lastAppliedWelcomeOffset: CGFloat? = .nan

  init(presentation: OnboardingMapPresentation, onMapReady: @escaping () -> Void) {
    self.presentation = presentation
    // Two retained maps instead of five: Welcome (page 0) and a single shared
    // Mission Creek map behind pages 1..4. Cuts cold-launch MapEngine startup,
    // tile memory, scroll-tick layout work, and exit teardown by 60%.
    welcomeHost = UIHostingController(rootView: AnyView(OnboardingWelcomeMap(onMapReady: onMapReady).ignoresSafeArea()))
    sharedHost = UIHostingController(rootView: AnyView(LocationInvitationMap().ignoresSafeArea()))
    super.init(nibName: nil, bundle: nil)
    presentation.applyOffset = { [weak self] _ in self?.updateOffsets() }
  }
  required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

  override func viewDidLoad() {
    super.viewDidLoad()
    view.isUserInteractionEnabled = false
    view.accessibilityElementsHidden = true
    view.clipsToBounds = true
    for host in [sharedHost, welcomeHost] {
      addChild(host)
      view.addSubview(host.view)
      host.view.backgroundColor = .clear
      host.didMove(toParent: self)
    }
  }

  override func viewDidLayoutSubviews() {
    super.viewDidLayoutSubviews()
    let size = view.bounds.size
    if size != lastLayoutSize {
      lastLayoutSize = size
      let frameBounds = CGRect(origin: .zero, size: size)
      UIView.performWithoutAnimation {
        welcomeHost.view.bounds = frameBounds
        sharedHost.view.bounds = frameBounds
      }
      lastAppliedWelcomeOffset = .nan
    }
    updateOffsets()
  }

  private func updateOffsets() {
    guard isViewLoaded, view.bounds.width > 0 else { return }
    let offset = presentation.welcomeOffset
    if let last = lastAppliedWelcomeOffset, let cur = offset, abs(last - cur) < 0.0001 {
      return
    }
    if lastAppliedWelcomeOffset == nil && offset == nil {
      return
    }
    lastAppliedWelcomeOffset = offset

    let width = view.bounds.width
    let midX = view.bounds.midX
    let midY = view.bounds.midY

    UIView.performWithoutAnimation {
      if let welcomeOffset = offset {
        welcomeHost.view.isHidden = false
        welcomeHost.view.center = CGPoint(x: midX + welcomeOffset * width, y: midY)
        // Slide the shared Mission Creek map seamlessly alongside page 1.
        let sharedOffset = welcomeOffset + 1
        sharedHost.view.isHidden = sharedOffset >= 1.5
        sharedHost.view.center = CGPoint(x: midX + sharedOffset * width, y: midY)
      } else {
        // Pages 1..4: hide Welcome map completely and hold shared map centered.
        welcomeHost.view.isHidden = true
        sharedHost.view.isHidden = false
        sharedHost.view.center = CGPoint(x: midX, y: midY)
      }
    }
  }
}

@available(iOS 16.0, *)
struct LocationInvitationMap: UIViewRepresentable {
  func makeUIView(context: Context) -> MKMapView {
    let map = MKMapView()
    map.isScrollEnabled = false; map.isZoomEnabled = false
    map.isRotateEnabled = false; map.isPitchEnabled = false
    map.showsCompass = false
    map.preferredConfiguration = OnboardingMapScene.configuration
    map.layoutMargins = UIEdgeInsets(top: 0, left: 12, bottom: 180, right: 12)
    // Frame the creek, its park edges, and neighboring blocks together.
    map.setCamera(OnboardingMapScene.camera, animated: false)
    // Muted cartography and excluded points of interest keep the neighborhood graphic
    // quiet. MapKit retains its required attribution.
    return map
  }
  func updateUIView(_ view: MKMapView, context: Context) {}
}
