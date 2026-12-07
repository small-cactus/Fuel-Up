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
}

struct StationPriceSticker: ExpoSwiftUI.View {
  @ObservedObject var props: StationPriceStickerProps

  init(props: StationPriceStickerProps) { self.props = props }

  var body: some View {
    StationStickerLettering(label: props.label, size: props.fontSize, isRank: false)
      .accessibilityLabel(Text(props.spokenLabel))
  }
}

private struct StationStickerLettering: View {
  let label: String
  let size: CGFloat
  let isRank: Bool

  var body: some View {
    let scale = size / 25
    let font = UIFont(name: "AvenirNextCondensed-HeavyItalic", size: 25 * scale)
      ?? .systemFont(ofSize: 25 * scale, weight: .black)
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
    let width = isRank ? min(42 * scale, inkWidth) : inkWidth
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
    .frame(width: width, height: 32 * scale)
    .shadow(color: .black.opacity(0.24), radius: 0.7 * scale, y: 0.8 * scale)
    .accessibilityElement(children: .ignore)
  }
}
