import SwiftUI

struct OnboardingFuelPage: View {
  @ObservedObject var model: OnboardingModel
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  var isSettings = false
  var topInset: CGFloat = 0
  var bottomInset: CGFloat = 0
  private let grades = [("regular", "Regular", "87"), ("midgrade", "Midgrade", "89"),
                        ("premium", "Premium", "91–93"), ("diesel", "Diesel", ""), ("e85", "E85", "Flex fuel")]
  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 26) {
        if !isSettings {
          OnboardingWordmark()
          OnboardingHeading(title: "Choose your fuel", subtitle: "Use the grade recommended for your car.")
        }
        VStack(spacing: 0) {
          ForEach(grades, id: \.0) { grade in
            OnboardingSelectionRow(title: grade.1, subtitle: grade.2.isEmpty ? nil : grade.2,
                                   fuelIcon: grade.0, selected: model.fuel == grade.0) {
              model.updateFuelSelection(fuel: grade.0)
            }.accessibilityIdentifier("onboarding-grade-\(grade.0)")
            if grade.0 != "e85" { Divider().padding(.horizontal, 20) }
          }
        }.modifier(OnboardingGlass())
          .transaction { $0.animation = nil }
        if model.fuel != "e85" {
          Toggle("Also show E85", isOn: $model.requiresE85)
            .font(.body).padding(20).modifier(OnboardingGlass())
            .accessibilityIdentifier("onboarding-requires-e85")
            .onChange(of: model.requiresE85) { next in model.updateFuelSelection(requiresE85: next) }
            .transition(.opacity.combined(with: .move(edge: .top)))
        }
      }.padding(.horizontal, 24).padding(.top, topInset).padding(.bottom, 24 + bottomInset)
        .animation(reduceMotion ? nil : .smooth(duration: 0.25), value: model.fuel == "e85")
    }
  }
}
