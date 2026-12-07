import CoreText
import ExpoModulesCore
import SwiftUI
import UIKit

final class StationRankStickerProps: ExpoSwiftUI.ViewProps {
  @Field var label = ""
  @Field var scale = 1.0
}

struct StationRankSticker: ExpoSwiftUI.View {
  @Environment(\.colorScheme) private var colorScheme
  @ObservedObject var props: StationRankStickerProps

  init(props: StationRankStickerProps) { self.props = props }

  var body: some View {
    let scale = props.scale
    let font = UIFont(name: "AvenirNextCondensed-HeavyItalic", size: 25 * scale)
      ?? .systemFont(ofSize: 25 * scale, weight: .black)
    let darkInk = UIColor(red: 0.08, green: 0.15, blue: 0.22, alpha: 1)
    let fill = colorScheme == .dark ? UIColor.white : darkInk
    let stroke = colorScheme == .dark ? darkInk : UIColor.white
    let text = NSMutableAttributedString(string: props.label, attributes: [
      .font: font,
      .foregroundColor: fill
    ])
    // Keep the localized ordinal intact, with the digits carrying the visual weight.
    let suffix = props.label.drop(while: { $0.isNumber })
    if !suffix.isEmpty {
      text.addAttributes([.font: font.withSize(15 * scale), .baselineOffset: 5 * scale],
                         range: NSRange(suffix.startIndex..<suffix.endIndex, in: props.label))
    }
    let lettering = CTLineCreateWithAttributedString(NSAttributedString(attributedString: text))
    let bounds = CTLineGetBoundsWithOptions(lettering, .useGlyphPathBounds)
    let cut = 1.5 * scale
    // Stroke the glyphs, then print the fill over them to preserve narrow counters.
    text.addAttributes([.strokeColor: stroke, .strokeWidth: -14],
                       range: NSRange(location: 0, length: text.length))
    let outline = CTLineCreateWithAttributedString(text)
    let width = min(42 * scale, ceil(bounds.width + 2 * cut + 2))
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
    .accessibilityLabel(Text(props.label))
  }
}
