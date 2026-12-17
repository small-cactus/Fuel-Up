import WidgetKit
import SwiftUI
import Foundation

private let widgetAppGroupID = "group.com.anthonyh.fuelup"
private let widgetSnapshotStorageKey = "fuelup.widget.snapshot.v1"
private let widgetKindID = "CheapestGasWidget"
private let defaultApiBaseURL = "https://fuel-up-api-alpha.antmannacho.workers.dev"
private let refreshIntervalSeconds: TimeInterval = 45 * 60

struct FuelUpWidgetStation: Codable, Hashable, Identifiable {
    let id: String
    let name: String
    let price: Double
    let distanceMiles: Double?
    let street: String?
    let updatedAt: String?

    var formattedPrice: String {
        String(format: "$%.2f", price)
    }

    var shortDistance: String? {
        guard let d = distanceMiles, d.isFinite, d >= 0 else { return nil }
        if d < 0.1 { return "Nearby" }
        return String(format: "%.1f mi", d)
    }

    var deepLinkURL: URL {
        var components = URLComponents()
        components.scheme = "fuelup"
        components.host = ""
        components.path = "/"
        components.queryItems = [
            URLQueryItem(name: "stationId", value: id),
            URLQueryItem(name: "source", value: "widget"),
        ]
        return components.url ?? URL(string: "fuelup:///")!
    }
}

struct FuelUpWidgetSnapshot: Codable {
    let updatedAt: String
    let fuelGrade: String
    let fuelLabel: String
    let radiusMiles: Double
    let latitude: Double?
    let longitude: Double?
    let apiBaseUrl: String?
    let stations: [FuelUpWidgetStation]

    var updatedDate: Date? {
        FuelUpWidgetDateParser.parse(updatedAt)
    }
}

private enum FuelUpWidgetDateParser {
    static func parse(_ raw: String?) -> Date? {
        guard let raw, !raw.isEmpty else { return nil }
        let fractional = ISO8601DateFormatter()
        fractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let d = fractional.date(from: raw) { return d }
        let basic = ISO8601DateFormatter()
        basic.formatOptions = [.withInternetDateTime]
        return basic.date(from: raw)
    }

    static func relativeAge(from raw: String?, now: Date) -> String? {
        guard let date = parse(raw) else { return nil }
        let mins = max(0, Int(now.timeIntervalSince(date) / 60))
        if mins < 1 { return "Now" }
        if mins < 60 { return "\(mins)m ago" }
        let hours = mins / 60
        if hours < 24 { return "\(hours)h ago" }
        return "\(hours / 24)d ago"
    }
}

struct CheapestGasEntry: TimelineEntry {
    let date: Date
    let snapshot: FuelUpWidgetSnapshot?
    let isPlaceholder: Bool

    static var preview: CheapestGasEntry {
        let nowIso = ISO8601DateFormatter().string(from: Date())
        return CheapestGasEntry(
            date: Date(),
            snapshot: FuelUpWidgetSnapshot(
                updatedAt: nowIso,
                fuelGrade: "regular",
                fuelLabel: "Regular",
                radiusMiles: 10,
                latitude: nil,
                longitude: nil,
                apiBaseUrl: nil,
                stations: [
                    FuelUpWidgetStation(id: "preview-1", name: "Chevron", price: 2.79, distanceMiles: 1.2, street: "S Lamar Blvd", updatedAt: nowIso),
                    FuelUpWidgetStation(id: "preview-2", name: "Shell", price: 2.84, distanceMiles: 1.8, street: "Congress Ave", updatedAt: nowIso),
                    FuelUpWidgetStation(id: "preview-3", name: "Costco", price: 2.89, distanceMiles: 2.6, street: "Research Blvd", updatedAt: nowIso),
                ]
            ),
            isPlaceholder: true
        )
    }
}

private enum WidgetSnapshotStore {
    static func load() -> FuelUpWidgetSnapshot? {
        guard let defaults = UserDefaults(suiteName: widgetAppGroupID),
              let raw = defaults.string(forKey: widgetSnapshotStorageKey),
              let data = raw.data(using: .utf8) else {
            return nil
        }
        return try? JSONDecoder().decode(FuelUpWidgetSnapshot.self, from: data)
    }

    static func save(_ snapshot: FuelUpWidgetSnapshot) {
        guard let defaults = UserDefaults(suiteName: widgetAppGroupID),
              let data = try? JSONEncoder().encode(snapshot),
              let raw = String(data: data, encoding: .utf8) else {
            return
        }
        defaults.set(raw, forKey: widgetSnapshotStorageKey)
    }
}

private struct WorkerGasPricesResponse: Decodable {
    let quotes: [WorkerQuote]?
}

private struct WorkerQuote: Decodable {
    let stationId: String?
    let stationName: String?
    let price: Double?
    let distanceMiles: Double?
    let address: String?
    let updatedAt: String?
}

private enum WidgetBackgroundRefresher {
    static func refreshIfStale(_ current: FuelUpWidgetSnapshot, now: Date) async -> FuelUpWidgetSnapshot {
        guard let lat = current.latitude, let lon = current.longitude,
              lat.isFinite, lon.isFinite, abs(lat) <= 90, abs(lon) <= 180 else {
            return current
        }
        if let updated = current.updatedDate, now.timeIntervalSince(updated) < refreshIntervalSeconds {
            return current
        }
        let base = (current.apiBaseUrl?.isEmpty == false ? current.apiBaseUrl! : defaultApiBaseURL)
            .trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        guard let url = URL(string: "\(base)/v1/gas-prices") else {
            return current
        }

        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 6)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        let body: [String: Any] = [
            "latitude": lat,
            "longitude": lon,
            "radiusMiles": max(2, min(15, current.radiusMiles)),
            "fuelType": current.fuelGrade.isEmpty ? "regular" : current.fuelGrade,
            "requiresE85": current.fuelGrade.lowercased() == "e85",
        ]
        guard let bodyData = try? JSONSerialization.data(withJSONObject: body) else {
            return current
        }
        request.httpBody = bodyData

        do {
            let (data, response) = try await URLSession.shared.data(for: request)
            guard let http = response as? HTTPURLResponse, (200...299).contains(http.statusCode) else {
                return current
            }
            let decoded = try JSONDecoder().decode(WorkerGasPricesResponse.self, from: data)
            let validQuotes = (decoded.quotes ?? [])
                .compactMap { q -> FuelUpWidgetStation? in
                    guard let id = q.stationId, !id.isEmpty,
                          let price = q.price, price.isFinite, price > 0 else {
                        return nil
                    }
                    let street = q.address?.split(separator: ",").first.map { String($0).trimmingCharacters(in: .whitespaces) }
                    return FuelUpWidgetStation(
                        id: id,
                        name: (q.stationName?.isEmpty == false ? q.stationName! : "Gas Station"),
                        price: price,
                        distanceMiles: q.distanceMiles,
                        street: street,
                        updatedAt: q.updatedAt
                    )
                }
                .sorted { lhs, rhs in
                    if lhs.price != rhs.price { return lhs.price < rhs.price }
                    return (lhs.distanceMiles ?? 999) < (rhs.distanceMiles ?? 999)
                }

            guard !validQuotes.isEmpty else { return current }
            let updatedSnapshot = FuelUpWidgetSnapshot(
                updatedAt: ISO8601DateFormatter().string(from: now),
                fuelGrade: current.fuelGrade,
                fuelLabel: current.fuelLabel,
                radiusMiles: current.radiusMiles,
                latitude: lat,
                longitude: lon,
                apiBaseUrl: current.apiBaseUrl,
                stations: Array(validQuotes.prefix(3))
            )
            WidgetSnapshotStore.save(updatedSnapshot)
            return updatedSnapshot
        } catch {
            return current
        }
    }
}

struct CheapestGasTimelineProvider: TimelineProvider {
    func placeholder(in context: Context) -> CheapestGasEntry {
        .preview
    }

    func getSnapshot(in context: Context, completion: @escaping (CheapestGasEntry) -> Void) {
        if let stored = WidgetSnapshotStore.load(), !stored.stations.isEmpty {
            completion(CheapestGasEntry(date: Date(), snapshot: stored, isPlaceholder: false))
        } else if context.isPreview {
            completion(.preview)
        } else {
            completion(CheapestGasEntry(date: Date(), snapshot: nil, isPlaceholder: false))
        }
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<CheapestGasEntry>) -> Void) {
        let now = Date()
        let nextRefresh = now.addingTimeInterval(refreshIntervalSeconds)
        guard let stored = WidgetSnapshotStore.load() else {
            let entry = CheapestGasEntry(date: now, snapshot: nil, isPlaceholder: false)
            completion(Timeline(entries: [entry], policy: .after(nextRefresh)))
            return
        }

        Task {
            let latest = await WidgetBackgroundRefresher.refreshIfStale(stored, now: now)
            let entry = CheapestGasEntry(date: now, snapshot: latest, isPlaceholder: false)
            completion(Timeline(entries: [entry], policy: .after(nextRefresh)))
        }
    }
}

private struct CheapestGasWidgetView: View {
    @Environment(\.widgetFamily) private var family
    @Environment(\.colorScheme) private var colorScheme
    let entry: CheapestGasEntry

    private var accentGreen: Color {
        colorScheme == .dark
            ? Color(red: 0.19, green: 0.82, blue: 0.35)
            : Color(red: 0.09, green: 0.64, blue: 0.29)
    }

    private var stations: [FuelUpWidgetStation] {
        entry.snapshot?.stations ?? []
    }

    private var topStation: FuelUpWidgetStation? {
        stations.first
    }

    private var fuelLabel: String {
        entry.snapshot?.fuelLabel ?? "Regular"
    }

    private var ageLabel: String? {
        FuelUpWidgetDateParser.relativeAge(from: topStation?.updatedAt ?? entry.snapshot?.updatedAt, now: entry.date)
    }

    var body: some View {
        Group {
            switch family {
            case .systemSmall:
                smallView
            case .systemMedium:
                mediumView
            case .accessoryRectangular:
                accessoryRectangularView
            case .accessoryCircular:
                accessoryCircularView
            case .accessoryInline:
                accessoryInlineView
            default:
                smallView
            }
        }
        .widgetURL(topStation?.deepLinkURL ?? URL(string: "fuelup:///")!)
        .containerBackground(.fill.tertiary, for: .widget)
    }

    private var emptySmallView: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 5) {
                Image(systemName: "fuelpump.fill")
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(accentGreen)
                Text("Fuel Up")
                    .font(.system(size: 13, weight: .semibold, design: .rounded))
                    .foregroundStyle(.secondary)
            }
            Spacer(minLength: 0)
            Text("Find cheap gas")
                .font(.system(size: 17, weight: .bold, design: .rounded))
                .foregroundStyle(.primary)
            Text("Open Fuel Up to load nearby prices.")
                .font(.system(size: 12, weight: .medium))
                .foregroundStyle(.secondary)
                .lineLimit(2)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
    }

    private var smallView: some View {
        Group {
            if let top = topStation {
                VStack(alignment: .leading, spacing: 4) {
                    HStack(spacing: 4) {
                        Image(systemName: "fuelpump.fill")
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundStyle(accentGreen)
                        Text(fuelLabel)
                            .font(.system(size: 12, weight: .semibold, design: .rounded))
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                        Spacer(minLength: 2)
                        if let age = ageLabel {
                            Text(age)
                                .font(.system(size: 10, weight: .medium))
                                .foregroundStyle(.tertiary)
                                .lineLimit(1)
                        }
                    }

                    Spacer(minLength: 2)

                    HStack(alignment: .firstTextBaseline, spacing: 2) {
                        Text(top.formattedPrice)
                            .font(.system(size: 32, weight: .bold, design: .rounded))
                            .monospacedDigit()
                            .foregroundStyle(accentGreen)
                            .minimumScaleFactor(0.75)
                            .lineLimit(1)
                        Text("/gal")
                            .font(.system(size: 12, weight: .semibold, design: .rounded))
                            .foregroundStyle(.secondary)
                    }

                    Spacer(minLength: 2)

                    Text(top.name)
                        .font(.system(size: 15, weight: .semibold, design: .rounded))
                        .foregroundStyle(.primary)
                        .lineLimit(1)

                    HStack(spacing: 4) {
                        if let dist = top.shortDistance {
                            Text(dist)
                                .font(.system(size: 12, weight: .medium))
                                .foregroundStyle(.secondary)
                        }
                        if let street = top.street, !street.isEmpty {
                            Text("· \(street)")
                                .font(.system(size: 12, weight: .regular))
                                .foregroundStyle(.secondary)
                                .lineLimit(1)
                        }
                    }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
            } else {
                emptySmallView
            }
        }
    }

    private var mediumView: some View {
        Group {
            if let top = topStation {
                HStack(spacing: 14) {
                    VStack(alignment: .leading, spacing: 4) {
                        HStack(spacing: 5) {
                            Image(systemName: "fuelpump.fill")
                                .font(.system(size: 12, weight: .semibold))
                                .foregroundStyle(accentGreen)
                            Text("Cheapest \(fuelLabel)")
                                .font(.system(size: 12, weight: .semibold, design: .rounded))
                                .foregroundStyle(.secondary)
                                .lineLimit(1)
                        }

                        Spacer(minLength: 2)

                        HStack(alignment: .firstTextBaseline, spacing: 2) {
                            Text(top.formattedPrice)
                                .font(.system(size: 34, weight: .bold, design: .rounded))
                                .monospacedDigit()
                                .foregroundStyle(accentGreen)
                                .minimumScaleFactor(0.75)
                                .lineLimit(1)
                            Text("/gal")
                                .font(.system(size: 12, weight: .semibold, design: .rounded))
                                .foregroundStyle(.secondary)
                        }

                        Text(top.name)
                            .font(.system(size: 15, weight: .semibold, design: .rounded))
                            .foregroundStyle(.primary)
                            .lineLimit(1)

                        HStack(spacing: 4) {
                            if let dist = top.shortDistance {
                                Text(dist)
                            }
                            if let age = ageLabel {
                                Text("· \(age)")
                            }
                        }
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)

                    VStack(alignment: .leading, spacing: 6) {
                        ForEach(Array(stations.prefix(3).enumerated()), id: \.element.id) { index, station in
                            Link(destination: station.deepLinkURL) {
                                HStack(spacing: 6) {
                                    Text("\(index + 1)")
                                        .font(.system(size: 11, weight: .bold, design: .rounded))
                                        .foregroundStyle(index == 0 ? accentGreen : .secondary)
                                        .frame(width: 14, alignment: .leading)

                                    VStack(alignment: .leading, spacing: 1) {
                                        Text(station.name)
                                            .font(.system(size: 12, weight: .semibold, design: .rounded))
                                            .foregroundStyle(.primary)
                                            .lineLimit(1)
                                        if let dist = station.shortDistance {
                                            Text(dist)
                                                .font(.system(size: 10, weight: .medium))
                                                .foregroundStyle(.secondary)
                                                .lineLimit(1)
                                        }
                                    }

                                    Spacer(minLength: 4)

                                    Text(station.formattedPrice)
                                        .font(.system(size: 13, weight: .bold, design: .rounded))
                                        .monospacedDigit()
                                        .foregroundStyle(index == 0 ? accentGreen : .primary)
                                }
                                .padding(.vertical, 4)
                                .padding(.horizontal, 8)
                                .background(.quaternary.opacity(index == 0 ? 0.65 : 0.35), in: RoundedRectangle(cornerRadius: 9, style: .continuous))
                            }
                        }
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .center)
                }
            } else {
                emptySmallView
            }
        }
    }

    private var accessoryRectangularView: some View {
        VStack(alignment: .leading, spacing: 2) {
            if let top = topStation {
                HStack(spacing: 4) {
                    Image(systemName: "fuelpump.fill")
                        .font(.system(size: 11, weight: .semibold))
                    Text("\(top.formattedPrice)/gal")
                        .font(.system(size: 15, weight: .bold, design: .rounded))
                        .monospacedDigit()
                }
                Text(top.name)
                    .font(.system(size: 13, weight: .semibold))
                    .lineLimit(1)
                Text([top.shortDistance, fuelLabel].compactMap { $0 }.joined(separator: " · "))
                    .font(.system(size: 11, weight: .regular))
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            } else {
                HStack(spacing: 4) {
                    Image(systemName: "fuelpump.fill")
                    Text("Fuel Up")
                        .font(.headline)
                }
                Text("Open app for nearby gas")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var accessoryCircularView: some View {
        ZStack {
            AccessoryWidgetBackground()
            VStack(spacing: 1) {
                Image(systemName: "fuelpump.fill")
                    .font(.system(size: 12, weight: .semibold))
                Text(topStation?.formattedPrice ?? "--")
                    .font(.system(size: 13, weight: .bold, design: .rounded))
                    .monospacedDigit()
                    .minimumScaleFactor(0.7)
                    .lineLimit(1)
            }
            .padding(4)
        }
    }

    private var accessoryInlineView: some View {
        if let top = topStation {
            Label("\(top.formattedPrice) · \(top.name)", systemImage: "fuelpump.fill")
        } else {
            Label("Fuel Up", systemImage: "fuelpump.fill")
        }
    }
}

struct CheapestGasWidget: Widget {
    let kind: String = widgetKindID

    var body: some WidgetConfiguration {
        StaticConfiguration(kind: kind, provider: CheapestGasTimelineProvider()) { entry in
            CheapestGasWidgetView(entry: entry)
        }
        .configurationDisplayName("Cheapest Gas Nearby")
        .description("Live lowest gas prices near you on your Home Screen, Lock Screen, and CarPlay.")
        .supportedFamilies([
            .systemSmall,
            .systemMedium,
            .accessoryRectangular,
            .accessoryCircular,
            .accessoryInline,
        ])
    }
}
