import CoreText
import ExpoModulesCore
import SwiftUI
import UIKit

final class StationRankStickerProps: ExpoSwiftUI.ViewProps {
  @Field var label = ""
  @Field var scale = 1.0
}

struct StationRankSticker: ExpoSwiftUI.View {
  @ObservedObject var props: StationRankStickerProps

  init(props: StationRankStickerProps) { self.props = props }

  var body: some View {
    StationStickerLettering(label: props.label, size: 25 * props.scale, isRank: true)
      .accessibilityLabel(Text(props.label))
  }
}

final class StationPriceStickerProps: ExpoSwiftUI.ViewProps {
  @Field var label = ""
  @Field var spokenLabel = ""
  @Field var fontSize = 32.0
  @Field var maxWidth: Double?
}

struct StationPriceSticker: ExpoSwiftUI.View {
  @ObservedObject var props: StationPriceStickerProps

  init(props: StationPriceStickerProps) { self.props = props }

  var body: some View {
    StationStickerLettering(label: props.label, size: props.fontSize, isRank: false,
                           maxWidth: props.maxWidth.map { CGFloat($0) })
      .accessibilityLabel(Text(props.spokenLabel))
  }
}

private struct StationStickerLettering: View {
  let label: String
  let size: CGFloat
  let isRank: Bool
  var maxWidth: CGFloat? = nil

  private var letteringFont: UIFont {
    if isRank {
      return UIFont(name: "AvenirNextCondensed-HeavyItalic", size: size)
        ?? .systemFont(ofSize: size, weight: .black)
    }
    let systemFont = UIFont.systemFont(ofSize: size, weight: .heavy)
    let descriptor = systemFont.fontDescriptor.withDesign(.rounded) ?? systemFont.fontDescriptor
    return UIFont(descriptor: descriptor, size: size)
  }

  var body: some View {
    let scale = size / 25
    let font = letteringFont
    let text = NSMutableAttributedString(string: label, attributes: [
      .font: font,
      .foregroundColor: isRank ? UIColor(red: 0.08, green: 0.15, blue: 0.22, alpha: 1) : UIColor.black
    ])
    // Keep the localized ordinal intact, with the digits carrying the visual weight.
    let suffix = label.drop(while: { $0.isNumber })
    if isRank && !suffix.isEmpty {
      text.addAttributes([.font: font.withSize(15 * scale), .baselineOffset: 5 * scale],
                         range: NSRange(suffix.startIndex..<suffix.endIndex, in: label))
    }
    let lettering = CTLineCreateWithAttributedString(NSAttributedString(attributedString: text))
    let bounds = CTLineGetBoundsWithOptions(lettering, .useGlyphPathBounds)
    let cut = 1.5 * scale
    // Stroke the glyphs, then print the fill over them to preserve narrow counters.
    text.addAttributes([.strokeColor: UIColor.white, .strokeWidth: -14],
                       range: NSRange(location: 0, length: text.length))
    let outline = CTLineCreateWithAttributedString(text)
    let inkWidth = ceil(bounds.width + 2 * cut + 2)
    let width = min(inkWidth, isRank ? 42 * scale : maxWidth ?? inkWidth)
    let height = 32 * scale * (isRank ? 1 : width / inkWidth)
    return Canvas { context, size in
      guard bounds.width > 0, bounds.height > 0 else { return }
      let fit = min(1, (size.width - 2 * cut - 2) / bounds.width,
                    (size.height - 2 * cut - 2) / bounds.height)
      context.withCGContext { cg in
        cg.translateBy(x: size.width / 2, y: size.height / 2)
        cg.scaleBy(x: fit, y: -fit)
        cg.textMatrix = .identity
        cg.setLineJoin(.round)
        let origin = CGPoint(x: -bounds.midX, y: -bounds.midY)
        cg.textPosition = origin
        CTLineDraw(outline, cg)
        cg.textPosition = origin
        CTLineDraw(lettering, cg)
      }
    }
    .frame(width: width, height: height)
    .shadow(color: .black.opacity(0.24), radius: 0.7 * scale, y: 0.8 * scale)
    .accessibilityElement(children: .ignore)
  }
}
