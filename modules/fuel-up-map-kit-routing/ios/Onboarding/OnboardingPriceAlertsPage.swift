import SwiftUI

/// Final onboarding permission screen: live map canvas with an authentic
/// price-drop notification preview above a concentric Liquid Glass sheet.
@available(iOS 16.0, *)
struct OnboardingPriceAlertsPage: View {
  @ObservedObject var model: OnboardingModel
  @Environment(\.dynamicTypeSize) private var typeSize
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @ScaledMetric(relativeTo: .largeTitle) private var titleSize: CGFloat = 36
  @State private var revealed = false

  private var isActive: Bool { model.step == OnboardingModel.pageCount - 1 }
  private var instant: Bool { reduceMotion }

  private struct FuelPreview {
    let labelKey: String
    let dropped: String
    let nearbyA: String
    let nearbyB: String
  }

  private var preview: FuelPreview {
    switch model.fuel {
    case "midgrade":
      return FuelPreview(labelKey: "Midgrade", dropped: "$3.55", nearbyA: "$3.79", nearbyB: "$3.85")
    case "premium":
      return FuelPreview(labelKey: "Premium", dropped: "$3.95", nearbyA: "$4.19", nearbyB: "$4.29")
    case "diesel":
      return FuelPreview(labelKey: "Diesel", dropped: "$3.65", nearbyA: "$3.89", nearbyB: "$3.99")
    case "e85":
      return FuelPreview(labelKey: "E85", dropped: "$2.45", nearbyA: "$2.69", nearbyB: "$2.75")
    default:
      return FuelPreview(labelKey: "Regular", dropped: "$3.15", nearbyA: "$3.39", nearbyB: "$3.45")
    }
  }

  private var notificationSubtitle: String {
    let fuelName = NSLocalizedString(preview.labelKey, comment: "")
    let template = NSLocalizedString("%@ %@ · 0.6 mi away", comment: "")
    return String(format: template, preview.dropped, fuelName)
  }

  var body: some View {
    GeometryReader { geometry in
      let compact = geometry.size.height < 680
      if typeSize.isAccessibilitySize {
        accessibilityLayout(safeTop: geometry.safeAreaInsets.top)
      } else {
        ZStack(alignment: .top) {
          // Soft top blur keeps the wordmark crisp without clouding the map.
          PureProgressiveBlur(radius: 10, direction: .top)
            .frame(height: geometry.safeAreaInsets.top + 66)
            .ignoresSafeArea(.container, edges: .top)
            .allowsHitTesting(false)
            .accessibilityHidden(true)

          VStack(spacing: 0) {
            OnboardingWordmark()

            // Open map canvas: authentic iOS notification banner + nearby map price pills.
            mapHero(compact: compact)
              .frame(maxWidth: .infinity, maxHeight: .infinity)

            // Concentric Liquid Glass bottom sheet wrapping the copy and shared footer.
            bottomSheet(
              compact: compact,
              bottomInset: geometry.safeAreaInsets.bottom
            )
          }
        }
      }
    }
    .accessibilityIdentifier("onboarding-price-alerts")
    .onAppear {
      if isActive || model.approachingPriceAlerts || instant { revealed = true }
    }
    .onChange(of: model.approachingPriceAlerts) { approaching in
      if approaching && !revealed {
        triggerReveal()
      }
    }
    .onChange(of: model.step) { step in
      if step == OnboardingModel.pageCount - 1 && !revealed {
        triggerReveal()
      }
    }
  }

  private func triggerReveal() {
    if instant {
      revealed = true
    } else {
      withAnimation(.smooth(duration: 0.75)) {
        revealed = true
      }
    }
  }

  private func mapHero(compact: Bool) -> some View {
    GeometryReader { area in
      let w = area.size.width
      let h = area.size.height
      ZStack {
        // Quiet map price pills matching Fuel Up's map vocabulary.
        AlertMapPill(price: preview.nearbyB, isDropped: false)
          .position(x: w * 0.24, y: h * 0.63)
          .modifier(AlertSoftReveal(visible: revealed, reduced: instant, delay: 0.14))

        AlertMapPill(price: preview.nearbyA, isDropped: false)
          .position(x: w * 0.78, y: h * 0.72)
          .modifier(AlertSoftReveal(visible: revealed, reduced: instant, delay: 0.22))

        AlertMapPill(price: preview.dropped, isDropped: true)
          .position(x: w * 0.50, y: h * 0.80)
          .modifier(AlertSoftReveal(visible: revealed, reduced: instant, delay: 0.08))

        // Authentic iOS notification banner floating cleanly over the upper map.
        notificationBanner
          .padding(.horizontal, 18)
          .frame(maxWidth: 440)
          .position(x: w * 0.50, y: max(compact ? 64 : 78, h * (compact ? 0.27 : 0.30)))
          .modifier(AlertSoftReveal(visible: revealed, reduced: instant, delay: 0.0))
      }
    }
    .allowsHitTesting(false)
  }

  private var notificationBanner: some View {
    HStack(alignment: .center, spacing: 12) {
      appIcon
      VStack(alignment: .leading, spacing: 2) {
        HStack(alignment: .firstTextBaseline) {
          Text(verbatim: "Fuel Up")
            .font(.subheadline.weight(.semibold))
            .foregroundStyle(.primary)
          Spacer(minLength: 8)
          Text("now")
            .font(.caption)
            .foregroundStyle(.secondary)
        }
        Text("Gas dropped 24¢ nearby")
          .font(.subheadline.weight(.medium))
          .foregroundStyle(.primary)
          .lineLimit(1)
        Text(verbatim: notificationSubtitle)
          .font(.footnote)
          .foregroundStyle(.secondary)
          .lineLimit(1)
      }
    }
    .padding(.horizontal, 14)
    .padding(.vertical, 13)
    .frame(maxWidth: .infinity, alignment: .leading)
    .modifier(AlertBannerGlass())
    .shadow(color: .black.opacity(0.08), radius: 18, x: 0, y: 8)
    .accessibilityElement(children: .combine)
  }

  private func bottomSheet(compact: Bool, bottomInset: CGFloat) -> some View {
    let footerReserved = max(134, model.footerHeight) + max(0, bottomInset - 8)
    return VStack(alignment: .leading, spacing: 0) {
      VStack(alignment: .leading, spacing: compact ? 10 : 12) {
        Text("Know when\ngas drops.")
          .font(.system(size: titleSize * (compact ? 0.88 : 1), weight: .bold, design: .rounded))
          .tracking(-1)
          .fixedSize(horizontal: false, vertical: true)
          .accessibilityAddTraits(.isHeader)
          .accessibilityLabel("Know when gas drops.")
          .modifier(AlertSoftReveal(visible: revealed, reduced: instant, delay: 0.06))

        Text("Get an occasional daytime alert when nearby prices fall.")
          .font(.system(.body, design: .rounded))
          .foregroundStyle(.secondary)
          .fixedSize(horizontal: false, vertical: true)
          .modifier(AlertSoftReveal(visible: revealed, reduced: instant, delay: 0.14))
      }
      .padding(.horizontal, 20)
      .padding(.top, compact ? 20 : 24)
      .padding(.bottom, 8)
      .frame(maxWidth: 600, alignment: .leading)
      .frame(maxWidth: .infinity, alignment: .leading)

      Color.clear
        .frame(height: footerReserved)
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }
    .modifier(AlertBottomSheetGlass())
    .padding(.horizontal, 8)
    .padding(.bottom, 8 - bottomInset)
  }

  private func accessibilityLayout(safeTop: CGFloat) -> some View {
    ZStack {
      Color(uiColor: .systemBackground).ignoresSafeArea()
      ScrollView {
        VStack(alignment: .leading, spacing: 18) {
          OnboardingWordmark()
          Text("Know when gas drops.")
            .font(.system(.largeTitle, design: .rounded, weight: .bold))
            .fixedSize(horizontal: false, vertical: true)
            .accessibilityAddTraits(.isHeader)
          Text("Get an occasional daytime alert when nearby prices fall.")
            .font(.body)
            .foregroundStyle(.secondary)
            .fixedSize(horizontal: false, vertical: true)
          notificationBanner
        }
        .padding(.horizontal, 24)
        .padding(.top, safeTop + 12)
        .padding(.bottom, max(160, model.footerHeight + 24))
      }
    }
  }

  @ViewBuilder
  private var appIcon: some View {
    if let uiImage = OnboardingAssets.image("fuelup-icon.png") {
      Image(uiImage: uiImage)
        .resizable()
        .scaledToFill()
        .frame(width: 38, height: 38)
        .clipShape(RoundedRectangle(cornerRadius: 9, style: .continuous))
        .accessibilityHidden(true)
    } else {
      Image(systemName: "fuelpump.fill")
        .font(.system(size: 18, weight: .semibold))
        .foregroundStyle(.white)
        .frame(width: 38, height: 38)
        .background(Color.blue, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
        .accessibilityHidden(true)
    }
  }
}

private struct AlertMapPill: View {
  let price: String
  let isDropped: Bool

  @ViewBuilder var body: some View {
    if #available(iOS 26.0, *) {
      label.glassEffect(.regular.tint(isDropped ? .green.opacity(0.32) : .clear), in: .capsule)
    } else {
      label.background(
        isDropped ? Color.green.opacity(0.32) : Color(uiColor: .secondarySystemGroupedBackground),
        in: Capsule()
      )
    }
  }

  private var label: some View {
    HStack(spacing: 6) {
      Image(systemName: "fuelpump.fill")
        .font(.system(size: 13, weight: .semibold))
      Text(verbatim: price)
        .font(.system(size: 16, weight: .bold, design: .rounded))
        .monospacedDigit()
    }
    .foregroundStyle(.primary)
    .padding(.horizontal, 12)
    .frame(height: 36)
  }
}

private struct AlertBannerGlass: ViewModifier {
  func body(content: Content) -> some View {
    if #available(iOS 26.0, *) {
      content.glassEffect(.regular, in: .rect(cornerRadius: 24))
    } else {
      content.background(.regularMaterial, in: RoundedRectangle(cornerRadius: 24, style: .continuous))
    }
  }
}

private struct AlertBottomSheetGlass: ViewModifier {
  func body(content: Content) -> some View {
    if #available(iOS 26.0, *) {
      let shape = ConcentricRectangle(
        uniformTopCorners: .fixed(32),
        uniformBottomCorners: .concentric(minimum: 32)
      )
      content.glassEffect(.regular, in: shape)
    } else {
      content.background(
        .regularMaterial,
        in: RoundedRectangle(cornerRadius: 32, style: .continuous)
      )
    }
  }
}

private struct AlertSoftReveal: ViewModifier {
  let visible: Bool
  let reduced: Bool
  var delay: Double = 0

  func body(content: Content) -> some View {
    content
      .blur(radius: visible || reduced ? 0 : 7)
      .offset(y: visible || reduced ? 0 : 14)
      .opacity(visible || reduced ? 1 : 0)
      .animation(
        reduced ? nil : .smooth(duration: visible ? 0.72 : 0.2, extraBounce: 0).delay(visible ? delay : 0),
        value: visible
      )
  }
}
