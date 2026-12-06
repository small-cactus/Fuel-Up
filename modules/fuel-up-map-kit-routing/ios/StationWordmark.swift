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
      Image(uiImage: image)
        .resizable()
        .scaledToFit()
        .frame(width: props.slotWidth, height: 36 * props.scale)
        .shadow(color: .black.opacity(0.20), radius: 0.65 * props.scale, y: 0.55 * props.scale)
        .accessibilityLabel(props.stationName)
    } else {
      Text(props.stationName).font(.system(size: 17 * props.scale, weight: .bold))
    }
  }
}
