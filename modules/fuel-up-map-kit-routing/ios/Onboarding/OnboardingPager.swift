import SwiftUI
import UIKit

// Keep every page and its scroll state alive. UIKit owns both button-driven
// and interactive sliding; changing permission state never rebuilds the page list.
@available(iOS 16.0, *)
struct OnboardingPager: UIViewControllerRepresentable {
  @ObservedObject var model: OnboardingModel

  func makeUIViewController(context: Context) -> OnboardingPagerController {
    OnboardingPagerController(model: model)
  }
  func updateUIViewController(_ controller: OnboardingPagerController, context: Context) {
    controller.update()
  }
}

@available(iOS 16.0, *)
final class OnboardingPagerController: UIPageViewController, UIPageViewControllerDataSource, UIPageViewControllerDelegate {
  private let model: OnboardingModel
  private var pages: [UIHostingController<OnboardingPage>] = []
  private var transitioning = false
  private var scrollObservation: NSKeyValueObservation?
  private var gestureStartStep = 0
  private var locationReady: Bool
  private var prewarmedPages = Set<Int>()
  private var pendingPrewarm: DispatchWorkItem?

  init(model: OnboardingModel) {
    self.model = model
    locationReady = model.locationReady
    super.init(transitionStyle: .scroll, navigationOrientation: .horizontal)
    pages = (0..<OnboardingModel.pageCount).map { index in
      let host = OnboardingPageHost(rootView: OnboardingPage(index: index, model: model))
      return host
    }
    dataSource = self
    delegate = self
    setViewControllers([pages[model.step]], direction: .forward, animated: false)
  }
  required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

  override func viewDidLoad() {
    super.viewDidLoad()
    view.backgroundColor = .clear
    // Build the adjacent page while Welcome is first laid out, not on its first
    // Continue tap. Retain UIKit's pager and the existing live map renderers.
    pages[1].loadViewIfNeeded()
    prewarmedPages.insert(0)
    prewarmedPages.insert(1)
    // Read each page's real origin rather than estimating transition progress.
    // This covers edge bounce, cancellation, and nonadjacent page-dot jumps.
    if let scroll = view.subviews.compactMap({ $0 as? UIScrollView }).first {
      scrollObservation = scroll.observe(\.contentOffset, options: [.new]) { [weak self] _, _ in
        self?.updateMapOffsets()
      }
    }
  }

  override func viewDidLayoutSubviews() {
    super.viewDidLayoutSubviews()
    if let next = pages[1].viewIfLoaded, !next.isDescendant(of: view), next.bounds.size != view.bounds.size {
      next.frame = view.bounds
      next.layoutIfNeeded()
    }
    updateMapOffsets()
  }

  private func updateMapOffsets() {
    guard isViewLoaded, view.bounds.width > 0 else { return }
    if let welcomeView = pages[0].viewIfLoaded, welcomeView.isDescendant(of: view) {
      model.mapPresentation.welcomeOffset = welcomeView.convert(welcomeView.bounds, to: view).minX / view.bounds.width
    } else {
      model.mapPresentation.welcomeOffset = nil
    }
  }

  private func scheduleNextPagePrewarm(after currentIndex: Int) {
    pendingPrewarm?.cancel()
    pendingPrewarm = nil
    let nextIndex = currentIndex + 1
    guard nextIndex < pages.count, !prewarmedPages.contains(nextIndex) else { return }
    // Wait until page-entry animations (e.g. Step 1 price pills pop-in) have settled
    // before pre-warming the next page offscreen in-window during idle dwell.
    let delay: TimeInterval = currentIndex == 1 ? 0.85 : 0.55
    let work = DispatchWorkItem { [weak self] in
      guard let self, self.isViewLoaded, self.view.window != nil, self.view.bounds.width > 0, !self.transitioning else { return }
      guard !self.prewarmedPages.contains(nextIndex) else { return }
      let next = self.pages[nextIndex]
      guard next.parent == nil, next.viewIfLoaded?.superview == nil else {
        self.prewarmedPages.insert(nextIndex)
        return
      }
      self.prewarmedPages.insert(nextIndex)
      let size = self.view.bounds.size
      let nextView = next.view!
      nextView.frame = CGRect(x: size.width * 3, y: 0, width: size.width, height: size.height)
      nextView.alpha = 0.01
      nextView.isUserInteractionEnabled = false
      self.view.addSubview(nextView)
      nextView.setNeedsLayout()
      nextView.layoutIfNeeded()
      DispatchQueue.main.async { [weak self, weak nextView] in
        guard let self, let nextView, nextView.superview === self.view else { return }
        nextView.removeFromSuperview()
        nextView.alpha = 1
        nextView.isUserInteractionEnabled = true
        nextView.frame = CGRect(origin: .zero, size: self.view.bounds.size)
      }
    }
    pendingPrewarm = work
    DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: work)
  }

  func update() { showRequestedPage() }

  private func index(of controller: UIViewController?) -> Int? {
    pages.firstIndex { $0 === controller }
  }
  private func detachPrewarmedViewIfNeeded(_ controller: UIViewController) {
    guard let v = controller.viewIfLoaded, v.superview === view else { return }
    v.removeFromSuperview()
    v.alpha = 1
    v.isUserInteractionEnabled = true
    v.frame = CGRect(origin: .zero, size: view.bounds.size)
  }

  private func showRequestedPage() {
    guard !transitioning, let current = index(of: viewControllers?.first) else { return }
    let locationChanged = locationReady != model.locationReady
    if locationChanged {
      locationReady = model.locationReady
    }
    let target = model.locationReady ? model.step : min(model.step, 1)
    if target == current {
      if locationChanged {
        // Refresh cached adjacent pages only when staying on the current page.
        dataSource = nil
        setViewControllers([pages[current]], direction: .forward, animated: false)
        dataSource = self
      }
      return
    }
    pendingPrewarm?.cancel()
    pendingPrewarm = nil
    detachPrewarmedViewIfNeeded(pages[target])
    transitioning = true
    setViewControllers([pages[target]], direction: target > current ? .forward : .reverse,
                       animated: !UIAccessibility.isReduceMotionEnabled) { [weak self] _ in
      guard let self else { return }
      self.transitioning = false
      self.model.settledStep = target
      self.updateMapOffsets()
      self.scheduleNextPagePrewarm(after: target)
      // Serialize rapid taps and changes in permission during a gesture.
      self.showRequestedPage()
    }
  }

  func pageViewController(_ pageViewController: UIPageViewController,
                          viewControllerBefore viewController: UIViewController) -> UIViewController? {
    guard let current = index(of: viewController), current > 0 else { return nil }
    return pages[current - 1]
  }
  func pageViewController(_ pageViewController: UIPageViewController,
                          viewControllerAfter viewController: UIViewController) -> UIViewController? {
    guard let current = index(of: viewController), current < (model.locationReady ? OnboardingModel.pageCount - 1 : 1) else { return nil }
    let next = pages[current + 1]
    detachPrewarmedViewIfNeeded(next)
    return next
  }
  func pageViewController(_ pageViewController: UIPageViewController,
                          willTransitionTo pendingViewControllers: [UIViewController]) {
    pendingPrewarm?.cancel()
    pendingPrewarm = nil
    transitioning = true
    gestureStartStep = model.step
    if let pending = pendingViewControllers.first, index(of: pending) == OnboardingModel.pageCount - 1,
       !model.approachingPriceAlerts {
      model.approachingPriceAlerts = true
    }
    updateMapOffsets()
  }
  func pageViewController(_ pageViewController: UIPageViewController, didFinishAnimating finished: Bool,
                          previousViewControllers: [UIViewController], transitionCompleted completed: Bool) {
    transitioning = false
    updateMapOffsets()
    if completed, model.step == gestureStartStep, let visible = index(of: viewControllers?.first) {
      model.selectStep(visible)
    }
    let settled = index(of: viewControllers?.first) ?? model.step
    model.settledStep = settled
    scheduleNextPagePrewarm(after: settled)
    showRequestedPage()
  }
}

@available(iOS 16.0, *)
private struct OnboardingPage: View {
  let index: Int
  @ObservedObject var model: OnboardingModel

  var body: some View {
    page
      .frame(maxWidth: .infinity, maxHeight: .infinity)
      .modifier(OnboardingBottomBar(model: model, overlaysMap: index == 0 || index == OnboardingModel.pageCount - 1))
      .background {
        if index == 2 || index == 3 {
          PureProgressiveBlur(direction: .uniform)
            .ignoresSafeArea().allowsHitTesting(false).accessibilityHidden(true)
        }
      }
  }

  @ViewBuilder private var page: some View {
    switch index {
    case 0: OnboardingWelcomePage()
    case 1: OnboardingLocationPage(model: model)
    case 2: OnboardingFuelPage(model: model)
    case 3: OnboardingBrandsPage(model: model)
    default: OnboardingPriceAlertsPage(model: model)
    }
  }
}

// Map renderers remain mounted in the backdrop and track these exact page frames.
private final class OnboardingPageHost: UIHostingController<OnboardingPage> {
  override func viewDidLoad() {
    super.viewDidLoad()
    view.backgroundColor = .clear
    // Clip each page cleanly to its bounds so adjacent pages never bleed or
    // collide horizontally across the seam during slides and interactive swipes.
    view.clipsToBounds = true
  }
}
