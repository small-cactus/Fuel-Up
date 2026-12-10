import SwiftUI

@available(iOS 16.0, *)
struct OnboardingFlow: View {
  @Environment(\.dynamicTypeSize) private var typeSize
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @ObservedObject var model: OnboardingModel

  private var hideFooterBlur: Bool {
    model.step == 0 || model.step == OnboardingModel.pageCount - 1 || model.searchFocused
  }

  var body: some View {
    ZStack(alignment: .bottom) {
      OnboardingMapBackdrop(presentation: model.mapPresentation, onMapReady: { model.emit?(["type": "mapReady"]) })
        .ignoresSafeArea().accessibilityHidden(typeSize.isAccessibilitySize)
      OnboardingPager(model: model)
        .allowsHitTesting(!model.completing && !model.requestingAlerts)
        .ignoresSafeArea(.container, edges: .vertical)
      OnboardingFooter(model: model)
        .background {
          // Welcome already blurs beneath these controls, and Price Alerts uses
          // its own concentric Liquid Glass bottom sheet over the live map.
          // VariableBlurView updates inputRadius in place with a cached mask.
          PureProgressiveBlur(radius: model.step <= 1 ? 8 : 16, direction: .bottom)
              .padding(.top, -40)
              .ignoresSafeArea(.container, edges: .bottom)
              .allowsHitTesting(false)
              .opacity(hideFooterBlur ? 0 : 1)
              .animation(reduceMotion ? nil : .smooth(duration: 0.25), value: hideFooterBlur)
        }
        .background {
          GeometryReader { geometry in
            Color.clear.preference(key: OnboardingFooterHeightKey.self, value: geometry.size.height)
          }
        }
        .onPreferenceChange(OnboardingFooterHeightKey.self) { height in
          if height > 0 && abs(model.footerHeight - height) > 0.5 { model.footerHeight = height }
        }
    }
      .onChange(of: model.step) { step in
        if step != 3 && model.searchFocused {
          UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
          model.searchFocused = false
        }
      }
      .onChange(of: model.locationReady) { ready in
        // Wait for a usable location so the next pages can load nearby choices.
        // Later GPS updates must not advance a user who swiped back.
        if ready && model.step == 1 { model.selectStep(2) }
      }
      .tint(.blue)
      .alert("Location Access Is Off", isPresented: $model.showLocationSettingsAlert) {
        Button("Cancel", role: .cancel) {}
        Button("Settings") { model.openLocationSettings() }
      } message: {
        Text("Allow location access in Settings to find gas stations near you.")
      }
  }
}

struct OnboardingPageControl: UIViewRepresentable {
  @Binding var selection: Int
  let count: Int
  func makeCoordinator() -> Coordinator { Coordinator(self) }
  func makeUIView(context: Context) -> UIPageControl {
    let control = UIPageControl()
    control.numberOfPages = count
    control.currentPageIndicatorTintColor = .systemBlue
    control.pageIndicatorTintColor = .tertiaryLabel
    control.addTarget(context.coordinator, action: #selector(Coordinator.changed(_:)), for: .valueChanged)
    return control
  }
  func updateUIView(_ view: UIPageControl, context: Context) {
    context.coordinator.parent = self
    view.currentPage = selection
    view.accessibilityLabel = NSLocalizedString("Setup pages", comment: "")
    view.accessibilityValue = "\(selection + 1) of \(count)"
  }
  final class Coordinator: NSObject {
    var parent: OnboardingPageControl
    init(_ parent: OnboardingPageControl) { self.parent = parent }
    @objc func changed(_ sender: UIPageControl) {
      withAnimation(UIAccessibility.isReduceMotionEnabled ? nil : .easeInOut(duration: 0.3)) {
        parent.selection = sender.currentPage
        sender.currentPage = parent.selection
      }
    }
  }
}
