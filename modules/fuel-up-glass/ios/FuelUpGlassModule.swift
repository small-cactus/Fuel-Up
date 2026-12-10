import ExpoModulesCore
import ExpoUI
import UIKit

/// Hardware-accelerated GPU linear gradient backed directly by CAGradientLayer.
/// Eliminates full-screen CPU CGGradient bitmap drawing on Trends backgrounds.
final class NativeLinearGradientView: ExpoView {
  private let gradientLayer = CAGradientLayer()
  private var rawColors: [UIColor] = []

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    isUserInteractionEnabled = false
    backgroundColor = .clear
    gradientLayer.actions = [
      "bounds": NSNull(),
      "position": NSNull(),
      "colors": NSNull(),
      "startPoint": NSNull(),
      "endPoint": NSNull(),
    ]
    layer.addSublayer(gradientLayer)
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    gradientLayer.frame = bounds
  }

  func setColors(_ colors: [UIColor]) {
    rawColors = colors
    gradientLayer.colors = colors.map(\.cgColor)
  }

  func setStartPoint(_ point: [String: Double]) {
    gradientLayer.startPoint = CGPoint(x: point["x"] ?? 0, y: point["y"] ?? 0)
  }

  func setEndPoint(_ point: [String: Double]) {
    gradientLayer.endPoint = CGPoint(x: point["x"] ?? 0, y: point["y"] ?? 1)
  }

  override func traitCollectionDidChange(_ previousTraitCollection: UITraitCollection?) {
    super.traitCollectionDidChange(previousTraitCollection)
    if traitCollection.hasDifferentColorAppearance(comparedTo: previousTraitCollection) {
      gradientLayer.colors = rawColors.map(\.cgColor)
    }
  }
}

public final class FuelUpGlassModule: Module {
  public func definition() -> ModuleDefinition {
    Name("FuelUpGlass")
    Function("getAppLanguage") { Bundle.main.preferredLocalizations.first ?? "en" }
    OnCreate {
      ViewModifierRegistry.register("fuelGlassForm") { params, _, _ in
        GlassFormModifier(
          topContentInset: params["topContentInset"] as? Double ?? 0,
          bottomContentInset: params["bottomContentInset"] as? Double ?? 0
        )
      }
      ViewModifierRegistry.register("fuelGlassSection") { params, _, _ in
        GlassSectionModifier(id: params["id"] as? String ?? "section")
      }
    }
    View(NativeLinearGradientView.self) {
      ViewName("NativeLinearGradientView")
      Prop("colors") { (view, colors: [UIColor]) in view.setColors(colors) }
      Prop("start") { (view, point: [String: Double]) in view.setStartPoint(point) }
      Prop("end") { (view, point: [String: Double]) in view.setEndPoint(point) }
    }
    OnDestroy {
      ViewModifierRegistry.unregister("fuelGlassForm")
      ViewModifierRegistry.unregister("fuelGlassSection")
    }
  }
}
