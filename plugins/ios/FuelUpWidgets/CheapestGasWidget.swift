import CoreText
import Foundation
import SwiftUI
import UIKit
import WidgetKit

private let widgetAppGroupID = "group.com.anthonyh.fuelup"
private let widgetSnapshotStorageKey = "fuelup.widget.snapshot.v1"
private let widgetKindID = "CheapestGasWidget"
private let defaultApiBaseURL = "https://fuel-up-api-alpha.antmannacho.workers.dev"
private let refreshIntervalSeconds: TimeInterval = 45 * 60

// Exact Fuel Up visual tokens (from NativeStationCard.js, ThemeContext.js, ClusterLabGlass.swift).
private let goButtonGreen = Color(red: 52.0 / 255.0, green: 199.0 / 255.0, blue: 89.0 / 255.0) // #34C759
private let starGold = Color(red: 1.0, green: 184.0 / 255.0, blue: 0.0) // #FFB800
private let canopyGreenTint = Color(red: 0.0, green: 1.0, blue: 47.0 / 255.0)
private let canopyE85Tint = Color(red: 1.0, green: 0.8, blue: 0.0)

struct FuelUpWidgetStation: Codable, Hashable, Identifiable {
    let id: String
    let name: String
    let wordmark: String?
    let rating: Double?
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

    var formattedRating: String? {
        guard let r = rating, r.isFinite, r > 0 else { return nil }
        return String(format: "%.1f", r)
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
    let fuelDetail: String?
    let radiusMiles: Double
    let latitude: Double?
    let longitude: Double?
    let apiBaseUrl: String?
    let stations: [FuelUpWidgetStation]

    var updatedDate: Date? {
        FuelUpWidgetDateParser.parse(updatedAt)
    }

    var displayFuelDetail: String {
        if let detail = fuelDetail, !detail.isEmpty { return detail }
        return fuelLabel
    }

    var isE85: Bool {
        fuelGrade.lowercased() == "e85"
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

private enum WidgetSharedAssets {
    private static var assetsDir: URL? {
        FileManager.default
            .containerURL(forSecurityApplicationGroupIdentifier: widgetAppGroupID)?
            .appendingPathComponent("widget-assets", isDirectory: true)
    }

    static func wordmarkImage(id: String?, dark: Bool) -> UIImage? {
        guard let id, !id.isEmpty, let dir = assetsDir else { return nil }
        let candidates = dark
            ? ["wm-trim-dark-\(id).png", "wm-trim-light-\(id).png", "wm-dark-\(id).png", "wm-light-\(id).png"]
            : ["wm-trim-light-\(id).png", "wm-light-\(id).png"]
        for file in candidates {
            if let img = UIImage(contentsOfFile: dir.appendingPathComponent(file).path) {
                return img
            }
        }
        return nil
    }

    static func fuelUpLogo(dark: Bool) -> UIImage? {
        guard let dir = assetsDir else { return nil }
        let candidates = dark
            ? ["fuelup-logo-dark-v2.png", "fuelup-logo-dark.png"]
            : ["fuelup-logo-light-v2.png", "fuelup-logo-light.png"]
        for file in candidates {
            if let img = UIImage(contentsOfFile: dir.appendingPathComponent(file).path) {
                return img
            }
        }
        return nil
    }
}

// Exact match to Fuel Up's StationRankSticker.swift (AvenirNextCondensed-HeavyItalic, outlined).
private struct WidgetRankSticker: View {
    @Environment(\.colorScheme) private var colorScheme
    let rank: Int
    let scale: CGFloat

    private var label: String {
        switch rank {
        case 1: return "1st"
        case 2: return "2nd"
        case 3: return "3rd"
        default: return "\(rank)th"
        }
    }

    var body: some View {
        let font = UIFont(name: "AvenirNextCondensed-HeavyItalic", size: 25 * scale)
            ?? .systemFont(ofSize: 25 * scale, weight: .black)
        let darkInk = UIColor(red: 0.08, green: 0.15, blue: 0.22, alpha: 1)
        let fill = colorScheme == .dark ? UIColor.white : darkInk
        let stroke = colorScheme == .dark ? darkInk : UIColor.white
        let text = NSMutableAttributedString(string: label, attributes: [
            .font: font,
            .foregroundColor: fill,
        ])
        let suffix = label.drop(while: { $0.isNumber })
        if !suffix.isEmpty {
            text.addAttributes([
                .font: font.withSize(15 * scale),
                .baselineOffset: 5 * scale,
            ], range: NSRange(suffix.startIndex..<suffix.endIndex, in: label))
        }
        let lettering = CTLineCreateWithAttributedString(NSAttributedString(attributedString: text))
        let bounds = CTLineGetBoundsWithOptions(lettering, .useGlyphPathBounds)
        let cut = 1.5 * scale
        text.addAttributes([.strokeColor: stroke, .strokeWidth: -14], range: NSRange(location: 0, length: text.length))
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
    }
}

private struct WidgetStationBrand: View {
    @Environment(\.colorScheme) private var colorScheme
    let station: FuelUpWidgetStation
    let targetInkHeight: CGFloat
    let maxWidth: CGFloat
    let fallbackFontSize: CGFloat

    var body: some View {
        if let image = WidgetSharedAssets.wordmarkImage(id: station.wordmark, dark: colorScheme == .dark) {
            let ratio = max(0.8, image.size.height > 0 ? image.size.width / image.size.height : 2.5)
            // Equal optical scale across wide (Chevron 4.6:1) and compact (Exxon/Shell 2.4:1) trimmed wordmarks.
            let opticalHeight = min(targetInkHeight, max(targetInkHeight * 0.78, targetInkHeight * sqrt(3.0 / ratio)))
            let fittedWidth = min(maxWidth, opticalHeight * ratio)
            let fittedHeight = fittedWidth / ratio
            Image(uiImage: image)
                .resizable()
                .interpolation(.high)
                .scaledToFit()
                .frame(width: fittedWidth, height: fittedHeight, alignment: .leading)
                .shadow(color: .black.opacity(0.20), radius: 0.65, y: 0.55)
        } else {
            Text(station.name)
                .font(.system(size: fallbackFontSize, weight: .bold))
                .foregroundStyle(colorScheme == .dark ? Color.white : Color.black)
                .lineLimit(1)
        }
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
                fuelDetail: "Regular 87",
                radiusMiles: 10,
                latitude: nil,
                longitude: nil,
                apiBaseUrl: nil,
                stations: [
                    FuelUpWidgetStation(id: "preview-1", name: "Chevron", wordmark: "q319642", rating: 4.4, price: 2.79, distanceMiles: 1.2, street: "S Lamar Blvd", updatedAt: nowIso),
                    FuelUpWidgetStation(id: "preview-2", name: "Shell", wordmark: "q110716465", rating: 4.3, price: 2.84, distanceMiles: 1.8, street: "Congress Ave", updatedAt: nowIso),
                    FuelUpWidgetStation(id: "preview-3", name: "Costco", wordmark: "q715583", rating: 4.7, price: 2.89, distanceMiles: 2.6, street: "Research Blvd", updatedAt: nowIso),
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
    let rating: Double?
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

        let existingWordmarks = Dictionary(
            uniqueKeysWithValues: current.stations.compactMap { s in
                s.wordmark.map { (s.name.lowercased(), $0) }
            }
        )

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
                    let name = (q.stationName?.isEmpty == false ? q.stationName! : "Gas Station")
                    let street = q.address?.split(separator: ",").first.map { String($0).trimmingCharacters(in: .whitespaces) }
                    return FuelUpWidgetStation(
                        id: id,
                        name: name,
                        wordmark: existingWordmarks[name.lowercased()],
                        rating: q.rating,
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
                fuelDetail: current.fuelDetail,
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

    private var isDark: Bool { colorScheme == .dark }
    private var primaryInk: Color { isDark ? .white : .black }
    private var secondaryInk: Color { isDark ? .white.opacity(0.64) : .black.opacity(0.60) }
    private var stations: [FuelUpWidgetStation] { entry.snapshot?.stations ?? [] }
    private var topStation: FuelUpWidgetStation? { stations.first }
    private var fuelDetail: String { entry.snapshot?.displayFuelDetail ?? "Regular 87" }
    private var fuelLabel: String { entry.snapshot?.fuelLabel ?? "Regular" }
    private var isE85: Bool { entry.snapshot?.isE85 ?? false }

    private var topAge: String? {
        FuelUpWidgetDateParser.relativeAge(from: topStation?.updatedAt ?? entry.snapshot?.updatedAt, now: entry.date)
    }

    private var canopyWash: LinearGradient {
        let baseTint = isE85 ? canopyE85Tint : canopyGreenTint
        let topAlpha = isE85 ? (isDark ? 0.25 : 0.24) : (isDark ? 0.20 : 0.16)
        return LinearGradient(
            colors: [
                baseTint.opacity(topAlpha),
                baseTint.opacity(topAlpha * 0.20),
                .clear,
            ],
            startPoint: .top,
            endPoint: .bottom
        )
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
        .containerBackground(for: .widget) {
            ZStack {
                (isDark ? Color.black : Color(red: 242.0 / 255.0, green: 241.0 / 255.0, blue: 246.0 / 255.0))
                canopyWash
            }
        }
    }

    private var emptyView: some View {
        VStack(alignment: .leading, spacing: 6) {
            if let logo = WidgetSharedAssets.fuelUpLogo(dark: isDark) {
                Image(uiImage: logo)
                    .resizable()
                    .scaledToFit()
                    .frame(height: 26, alignment: .leading)
            } else {
                Text("Fuel Up!")
                    .font(.system(size: 20, weight: .black, design: .rounded))
                    .italic()
                    .foregroundStyle(primaryInk)
            }

            Spacer(minLength: 4)

            Text("No prices yet")
                .font(.system(size: 16, weight: .semibold))
                .foregroundStyle(primaryInk)
                .lineLimit(2)

            Text("Open Fuel Up to refresh")
                .font(.system(size: 13, weight: .medium))
                .foregroundStyle(secondaryInk)
                .lineLimit(2)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
    }

    // Small (170x170): Iconic 1st sticker + equal-scale brand wordmark, commanding 40pt hero price, clean footer.
    private var smallView: some View {
        Group {
            if let top = topStation {
                VStack(alignment: .leading, spacing: 0) {
                    HStack(alignment: .center, spacing: 5) {
                        WidgetRankSticker(rank: 1, scale: 0.88)
                        WidgetStationBrand(station: top, targetInkHeight: 20, maxWidth: 96, fallbackFontSize: 17)
                        Spacer(minLength: 0)
                    }

                    Spacer(minLength: 4)

                    // Hero price dominates the square
                    Text(top.formattedPrice)
                        .font(.system(size: 40, weight: .heavy, design: .rounded))
                        .monospacedDigit()
                        .tracking(-1.0)
                        .foregroundStyle(primaryInk)
                        .minimumScaleFactor(0.75)
                        .lineLimit(1)

                    Spacer(minLength: 4)

                    // Clean 2-line readable footer (no tiny 10pt text)
                    VStack(alignment: .leading, spacing: 2) {
                        if let street = top.street, !street.isEmpty {
                            Text(street)
                                .font(.system(size: 13.5, weight: .semibold))
                                .foregroundStyle(primaryInk.opacity(0.85))
                                .lineLimit(1)
                        }
                        Text([top.shortDistance, fuelLabel].compactMap { $0 }.joined(separator: " · "))
                            .font(.system(size: 13, weight: .medium))
                            .foregroundStyle(secondaryInk)
                            .lineLimit(1)
                    }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
            } else {
                emptyView
            }
        }
    }

    // Medium (364x170): Same clean price, address & grade hierarchy as Small & Home Screen card, plus rating, Go pill, and runner-up.
    private var mediumView: some View {
        Group {
            if let top = topStation {
                let metaText = [top.shortDistance, fuelLabel].compactMap { $0 }.joined(separator: " · ")
                VStack(alignment: .leading, spacing: 0) {
                    // Top block: [1st] [Wordmark] [★ 4.4] + Hero Price on left, [Go] pill top-right
                    HStack(alignment: .top, spacing: 8) {
                        VStack(alignment: .leading, spacing: 11) {
                            HStack(alignment: .center, spacing: 6) {
                                WidgetRankSticker(rank: 1, scale: 0.96)
                                WidgetStationBrand(station: top, targetInkHeight: 22, maxWidth: 112, fallbackFontSize: 19)
                                if let rating = top.formattedRating {
                                    HStack(spacing: 3) {
                                        Image(systemName: "star.fill")
                                            .font(.system(size: 12))
                                            .foregroundStyle(starGold)
                                        Text(rating)
                                            .font(.system(size: 13.5, weight: .semibold))
                                            .foregroundStyle(primaryInk)
                                    }
                                    .fixedSize(horizontal: true, vertical: true)
                                }
                            }

                            Text(top.formattedPrice)
                                .font(.system(size: 40, weight: .heavy, design: .rounded))
                                .monospacedDigit()
                                .tracking(-1.0)
                                .foregroundStyle(primaryInk)
                                .minimumScaleFactor(0.8)
                                .lineLimit(1)
                        }
                        .layoutPriority(1)

                        Spacer(minLength: 4)

                        Text("Go")
                            .font(.system(size: 18, weight: .bold))
                            .foregroundStyle(.white)
                            .padding(.horizontal, 20)
                            .padding(.vertical, 10)
                            .background(goButtonGreen, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                            .fixedSize(horizontal: true, vertical: true)
                    }

                    Spacer(minLength: 4)

                    // Clean 2-line footer matching Small & Home Screen card + quiet runner-up link
                    VStack(alignment: .leading, spacing: 2) {
                        if let street = top.street, !street.isEmpty {
                            Text(street)
                                .font(.system(size: 13.5, weight: .semibold))
                                .foregroundStyle(primaryInk.opacity(0.85))
                                .lineLimit(1)
                        }

                        HStack(alignment: .center, spacing: 6) {
                            HStack(spacing: 5) {
                                if !metaText.isEmpty {
                                    Text(metaText)
                                }
                                if !metaText.isEmpty && topAge != nil {
                                    Text("·")
                                }
                                if let age = topAge {
                                    HStack(spacing: 3.5) {
                                        Image(systemName: "clock.fill")
                                            .font(.system(size: 11))
                                        Text(age)
                                    }
                                }
                            }
                            .font(.system(size: 13, weight: .medium))
                            .foregroundStyle(secondaryInk)
                            .lineLimit(1)

                            Spacer(minLength: 6)

                            if let second = stations.dropFirst().first {
                                Link(destination: second.deepLinkURL) {
                                    Text("2nd \(second.name) \(second.formattedPrice)")
                                        .font(.system(size: 12.5, weight: .semibold))
                                        .foregroundStyle(secondaryInk)
                                        .lineLimit(1)
                                }
                            }
                        }
                    }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
            } else {
                emptyView
            }
        }
    }

    private var accessoryRectangularView: some View {
        VStack(alignment: .leading, spacing: 2) {
            if let top = topStation {
                HStack(alignment: .firstTextBaseline, spacing: 5) {
                    Text(top.formattedPrice)
                        .font(.system(size: 20, weight: .heavy, design: .rounded))
                        .monospacedDigit()
                    Text(top.name)
                        .font(.system(size: 13.5, weight: .semibold))
                        .lineLimit(1)
                }
                if let street = top.street, !street.isEmpty {
                    Text(street)
                        .font(.system(size: 12.5, weight: .semibold))
                        .lineLimit(1)
                }
                Text([top.shortDistance, fuelLabel].compactMap { $0 }.joined(separator: " · "))
                    .font(.system(size: 11.5, weight: .medium))
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            } else {
                Label("Fuel Up!", systemImage: "fuelpump.fill")
                    .font(.headline)
                Text("Open Fuel Up to refresh")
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
                    .font(.system(size: 11, weight: .semibold))
                Text(topStation?.formattedPrice ?? "--")
                    .font(.system(size: 14, weight: .heavy, design: .rounded))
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
            Label("Fuel Up!", systemImage: "fuelpump.fill")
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
