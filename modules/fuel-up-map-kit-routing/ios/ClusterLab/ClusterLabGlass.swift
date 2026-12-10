import UIKit

// Use Apple's effect views directly so UIKit owns their material and layout.
// No masks, custom blur, borders, or replicated glass.
enum ClusterLabGlass {
  #if DEBUG
  static var containersCreated = 0
  static var pillsCreated = 0
  #endif
  static func container() -> UIView {
    #if DEBUG
    containersCreated += 1
    #endif
    if #available(iOS 26.0, *), NSClassFromString("UIGlassContainerEffect") != nil {
      // The library's container rebuilds its effect on every layout, causing
      // material/tint settling flashes when membership changes. UIKit's native
      // view preserves one effect through layouts and chip reparenting.
      let effect = UIGlassContainerEffect()
      effect.spacing = ClusterLabGeometry.glassSpacing
      let view = ClusterLabGlassContainer(effect: effect)
      view.clipsToBounds = false
      view.contentView.clipsToBounds = false
      return view
    }
    return UIView()
  }

  static func content(of view: UIView) -> UIView {
    (view as? UIVisualEffectView)?.contentView ?? view
  }

  static func pill() -> UIView {
    #if DEBUG
    pillsCreated += 1
    #endif
    if #available(iOS 26.0, *), NSClassFromString("UIGlassEffect") != nil {
      // The library subclass returns from layoutSubviews without calling
      // super once an effect exists. That skips UIKit's native material layout
      // during resizing/reparenting even when effect.tintColor is unchanged.
      let view = UIVisualEffectView(effect: nil)
      view.cornerConfiguration = .capsule()
      return view
    }
    let view = UIView()
    view.backgroundColor = .secondarySystemBackground
    view.layer.cornerRadius = 16
    return view
  }

  static func marketTint(score: Double) -> UIColor? {
    guard score > 0 else { return nil }
    // One fixed onboarding green (#00FF2F); every other pill is native,
    // untinted regular glass, independent of its distance from the median.
    return UIColor(red: 0, green: 1, blue: 47.0 / 255, alpha: 0.3)
  }
}

final class ClusterLabPill {
  #if DEBUG
  static private(set) var createdCount = 0
  #endif
  let view = ClusterLabGlass.pill()
  private let priceLabel = UILabel()
  private let countLabel = UILabel()
  private let icon = UIImageView(image: UIImage(systemName: "fuelpump.fill"))
  private var lastScale: CGFloat = 1
  private var lastWidth: CGFloat?
  private var lastPriceMix: CGFloat?
  private var lastCount = 0
  private var marketDescription = "Price comparison unavailable"
  private var lastCheapestPrice: Double?
  private var wasRecommended = false
  private(set) var highlightE85: Bool
  private var price: Double
  private(set) var stationID: String
  private(set) var tintScore: Double = 0
  private(set) var tintUpdateCount = 0
  private var hasTint = false
  private var lastHighlightedContainer: Bool?
  private(set) var materialReassertions = 0
  private var lastAccessibilityIsPrice: Bool?
  private var lastAccessibilityCount: Int?
  private var lastAccessibilityMarketDesc: String?
  private var lastAccessibilityPriceText: String?
  var materialTint: [CGFloat] {
    var red: CGFloat = 0, green: CGFloat = 0, blue: CGFloat = 0, alpha: CGFloat = 0
    if #available(iOS 26.0, *), let glass = view as? UIVisualEffectView,
       let effect = glass.effect as? UIGlassEffect,
       effect.tintColor?.getRed(&red, green: &green, blue: &blue, alpha: &alpha) == true {
      return [red, green, blue, alpha]
    }
    return []
  }

  init(stationID: String, price: Double, name: String, highlightE85: Bool = false) {
    #if DEBUG
    Self.createdCount += 1
    #endif
    self.stationID = stationID
    self.price = price
    self.highlightE85 = highlightE85
    view.isUserInteractionEnabled = false
    view.clipsToBounds = false
    let content = ClusterLabGlass.content(of: view)
    priceLabel.text = price.isFinite ? String(format: "$%.2f", price) : "E85"
    for label in [priceLabel, countLabel] {
      label.font = .systemFont(ofSize: 15, weight: .bold)
      label.textAlignment = .center
      // Keep the dynamic UIColor itself; UIKit resolves light/dark changes.
      label.textColor = .label
      content.addSubview(label)
    }
    content.addSubview(icon)
    icon.contentMode = .scaleAspectFit
    icon.tintColor = .label
    view.isAccessibilityElement = true
    view.accessibilityLabel = name
  }

  #if DEBUG
  static func verifyPresentationUpdates() -> Bool {
    let pill = ClusterLabPill(stationID: "presentation", price: 3.25, name: "Station")
    pill.render(center: .zero, width: 84, priceMix: 1, count: 1, market: nil, dark: false)
    let labelFrame = pill.priceLabel.frame
    let value = pill.view.accessibilityValue
    pill.render(center: CGPoint(x: 70, y: 90), width: 84, priceMix: 1, count: 1, market: nil, dark: false)
    guard pill.view.center == CGPoint(x: 70, y: 90), pill.priceLabel.frame == labelFrame,
          pill.view.accessibilityValue == value, pill.priceLabel.alpha == 1,
          pill.countLabel.alpha == 0 else { return false }
    pill.render(center: .zero, width: 44, priceMix: 0.25, count: 4, market: nil, dark: false, scale: 1.2)
    guard pill.view.bounds.size == CGSize(width: 44 * 1.2, height: 32 * 1.2),
          pill.countLabel.frame == pill.view.bounds, pill.priceLabel.alpha == 0.25,
          pill.countLabel.alpha == 0.75, pill.view.accessibilityValue == "+4" else { return false }
    pill.render(center: .zero, width: 84, priceMix: 0.25, count: 4, market: nil, dark: false, scale: 1.2)
    guard pill.view.bounds.width == 84 * 1.2, pill.icon.frame.width == 14 * 1.2 else { return false }
    pill.render(center: .zero, width: 84, priceMix: 1, count: 1, market: nil, dark: false)
    guard pill.priceLabel.frame == labelFrame, pill.icon.frame == CGRect(x: 9, y: 9, width: 14, height: 14),
          pill.icon.alpha == 1, pill.countLabel.font.pointSize == 15 else { return false }
    pill.adoptCluster(stationID: "updated", price: 4.75, name: "Updated", highlightE85: true)
    pill.render(center: .zero, width: 84, priceMix: 1, count: 1, market: nil, dark: true)
    guard pill.priceLabel.frame == labelFrame, pill.priceLabel.text == "$4.75",
          pill.view.accessibilityLabel == "Updated",
          pill.view.accessibilityValue?.contains("E85 available") == true,
          pill.priceLabel.font.pointSize == 15, pill.view.alpha == 1 else { return false }
    let recommendation = LabMarketAssessment(median: 4, peerCount: 3, cheapestPrice: 3,
      cheapestStationID: "other", recommendedStationID: "updated", score: 1)
    pill.render(center: .zero, width: 84, priceMix: 1, count: 1, market: recommendation, dark: true)
    guard pill.view.accessibilityValue?.contains("Recommended station") == true else { return false }
    // UIKit resolves the retained dynamic color for both trait environments.
    for style in [UIUserInterfaceStyle.light, .dark] {
      let traits = UITraitCollection(userInterfaceStyle: style)
      let expected = UIColor.label.resolvedColor(with: traits)
      guard pill.priceLabel.textColor.resolvedColor(with: traits).isEqual(expected),
            pill.countLabel.textColor.resolvedColor(with: traits).isEqual(expected),
            pill.icon.tintColor.resolvedColor(with: traits).isEqual(expected) else { return false }
    }
    return true
  }
  #endif

  var largeContentItem: UILargeContentViewerItem {
    let value = (lastPriceMix ?? 1) > 0.5 ? priceLabel.text : countLabel.text
    view.showsLargeContentViewer = true
    view.largeContentTitle = [view.accessibilityLabel, value].compactMap { $0 }.joined(separator: "\n")
    return view
  }

  func matches(_ station: ClusterLabStation) -> Bool {
    stationID == station.id && price == station.price && highlightE85 == station.highlightE85 &&
      view.accessibilityLabel == station.name
  }

  // An arriving view may be reused as the attached cluster count. That is the
  // only identity transfer; traveling station pills retain their own ID.
  func adoptCluster(stationID: String, price: Double, name: String, highlightE85: Bool = false) {
    self.stationID = stationID
    self.price = price
    self.highlightE85 = highlightE85
    priceLabel.text = price.isFinite ? String(format: "$%.2f", price) : "E85"
    view.accessibilityLabel = name
    lastCheapestPrice = nil
    wasRecommended = false
    hasTint = false
  }

  // Reassert neutral material after leaving a tinted native composite. The
  // intended tint may still be nil even when UIKit retains the old appearance.
  // This runs once per boundary crossing, never as an every-frame rebuild.
  func didAssignGlassContainer(highlighted: Bool, market: LabMarketAssessment) {
    let leftHighlight = lastHighlightedContainer == true && !highlighted
    lastHighlightedContainer = highlighted
    if leftHighlight {
      materialReassertions += 1
      applyMarket(market, force: true)
    }
  }

  func applyMarket(_ market: LabMarketAssessment, force: Bool = false) {
    let isRecommended = stationID == (market.recommendedStationID ?? market.cheapestStationID)
    if lastCheapestPrice != market.cheapestPrice || wasRecommended != isRecommended {
      lastCheapestPrice = market.cheapestPrice
      wasRecommended = isRecommended
      if isRecommended {
        marketDescription = "Recommended station for your preferences"
      } else if let cheapest = market.cheapestPrice, price.isFinite {
        let cents = Int((max(0, price - cheapest) * 100).rounded())
        marketDescription = (cents == 0 ? "Same price as the cheapest confirmed station" :
            "\(cents) cents above the cheapest confirmed station in this search")
      } else { marketDescription = "Price comparison unavailable" }
    }
    let nextScore: Double = isRecommended ? 1 : 0
    guard force || !hasTint || nextScore != tintScore else { return }
    hasTint = true; tintScore = nextScore; tintUpdateCount += 1
    let color = highlightE85 ? UIColor(red: 1, green: 0.8, blue: 0, alpha: 0.5) : ClusterLabGlass.marketTint(score: nextScore)
    if #available(iOS 26.0, *), let glass = view as? UIVisualEffectView {
      let effect = UIGlassEffect(style: .regular)
      effect.isInteractive = false
      effect.tintColor = color
      // Commit a content-role tint change once without a separate color tween.
      // Also clear a stale tinted composite once when returning to a neutral
      // container; ordinary unchanged frames never recreate their material.
      UIView.performWithoutAnimation { glass.effect = effect }
    } else { view.backgroundColor = color ?? .secondarySystemBackground }
  }

  func render(center: CGPoint, width: CGFloat, priceMix: CGFloat, count: Int, market: LabMarketAssessment?, dark: Bool, scale: CGFloat = 1) {
    if let market { applyMarket(market) }
    let layoutChanged = lastWidth != width || lastScale != scale
    if layoutChanged {
      view.bounds = CGRect(x: 0, y: 0, width: width * scale, height: 32 * scale)
    }
    if view.center != center { view.center = center }
    if lastCount != count {
      countLabel.text = "+\(max(1, count))"
      lastCount = count
    }
    // Only text fades. Unchanged assignments still invoke UIKit work, so a
    // camera-only movement updates position without restyling the native pill.
    // The effect and every glass ancestor stay at alpha 1.
    if lastPriceMix != priceMix {
      lastPriceMix = priceMix
      priceLabel.alpha = priceMix
      icon.alpha = priceMix
      countLabel.alpha = 1 - priceMix
    }
    if scale != lastScale {
      lastScale = scale
      priceLabel.font = .systemFont(ofSize: 15 * scale, weight: .bold)
      countLabel.font = .systemFont(ofSize: 15 * scale, weight: .bold)
      if !(view is UIVisualEffectView) { view.layer.cornerRadius = 16 * scale }
    }
    if layoutChanged {
      lastWidth = width
      icon.frame = CGRect(x: (width - 66) / 2 * scale, y: 9 * scale, width: 14 * scale, height: 14 * scale)
      priceLabel.frame = CGRect(x: ((width - 66) / 2 + 16) * scale, y: 0, width: 50 * scale, height: 32 * scale)
      countLabel.frame = view.bounds
    }
    let isPriceRole = priceMix > 0.5
    let priceText = priceLabel.text
    if lastAccessibilityIsPrice != isPriceRole ||
        (isPriceRole && (lastAccessibilityMarketDesc != marketDescription || lastAccessibilityPriceText != priceText)) ||
        (!isPriceRole && lastAccessibilityCount != count) {
      lastAccessibilityIsPrice = isPriceRole
      lastAccessibilityCount = count
      lastAccessibilityMarketDesc = marketDescription
      lastAccessibilityPriceText = priceText
      let accessibilityValue = isPriceRole ? "\(priceText ?? ""), \(highlightE85 ? "E85 available, " : "")\(marketDescription)" : countLabel.text
      if view.accessibilityValue != accessibilityValue { view.accessibilityValue = accessibilityValue }
    }
  }
}

// Track public material assignments, rather than UIKit's copied effect getter.
// Native UIKit continues to own all layout, merging, and material rendering.
final class ClusterLabGlassContainer: UIVisualEffectView {
  private(set) var materialResetCount = 0
  override var effect: UIVisualEffect? {
    didSet { materialResetCount += 1 }
  }
}
