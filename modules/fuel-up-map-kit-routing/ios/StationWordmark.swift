import ExpoModulesCore
import SwiftUI

final class StationWordmarkProps: ExpoSwiftUI.ViewProps {
  @Field var artwork = ""
  @Field var stationName = ""
  @Field var scale = 1.0
  @Field var slotWidth = 92.0
}

struct StationWordmark: ExpoSwiftUI.View {
  @ObservedObject var props: StationWordmarkProps

  init(props: StationWordmarkProps) { self.props = props }

  var body: some View {
    if let image = OnboardingAssets.image("wordmark-" + props.artwork + ".png") {
      let height = 36 * props.scale
      let width = min(props.slotWidth, height * image.size.width / image.size.height)
      Image(uiImage: image)
        .resizable()
        .scaledToFit()
        .frame(width: width, height: height)
        .shadow(color: .black.opacity(0.20), radius: 0.65 * props.scale, y: 0.55 * props.scale)
        .accessibilityLabel(props.stationName)
    } else {
      Text(props.stationName).font(.system(size: 17 * props.scale, weight: .bold))
    }
  }
}
