import ExpoModulesCore
import SwiftUI

final class StationWordmarkProps: ExpoSwiftUI.ViewProps {
  @Field var artwork = ""
  @Field var stationName = ""
  @Field var scale = 1.0
}

struct StationWordmark: ExpoSwiftUI.View {
  @ObservedObject var props: StationWordmarkProps
  @Environment(\.colorScheme) private var scheme

  init(props: StationWordmarkProps) { self.props = props }

  var body: some View {
    if let image = OnboardingAssets.image("wordmark-" + props.artwork + ".png") {
      let height = 24 * props.scale
      let width = min(118 * props.scale, height * image.size.width / image.size.height)
      Image(uiImage: image)
        .resizable()
        .scaledToFit()
        .frame(idealWidth: width, maxWidth: width, maxHeight: height, alignment: .leading)
        .padding(.horizontal, 3)
        .padding(.vertical, 2)
        .background(scheme == .dark ? Color.white : Color.clear, in: RoundedRectangle(cornerRadius: 3))
        .frame(height: height + 4, alignment: .leading)
        .accessibilityLabel(props.stationName)
    } else {
      Text(props.stationName).font(.system(size: 17 * props.scale, weight: .bold))
    }
  }
}
