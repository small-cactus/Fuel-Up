import AppKit
import CoreGraphics
import CoreText
import Foundation
import Quartz

struct SlideTheme {
    let key: String
    let rawName: String
    let bgTop: String
    let bgBottom: String
    let glowHex: String
    let glowAlpha: CGFloat
    let inkHex: String
    let accentHex: String
    let subAlpha: CGFloat
    let closeCrop: Bool
    let isDarkBackdrop: Bool
}

struct SlideCopy {
    let line1: String
    let line2: String
    let subtitle: String
}

// Lighter, brighter, additive-luminous palettes engineered to dominate App Store Search
// against green/blue/white gas-app competitors while matching Fuel Up's solar-orange icon.
let themes: [SlideTheme] = [
    SlideTheme(
        key: "01-nearby", rawName: "01-nearby",
        bgTop: "#FF6B14", bgBottom: "#FFD15C", glowHex: "#FFF0A8", glowAlpha: 0.50,
        inkHex: "#FFFFFF", accentHex: "#FFF5C2", subAlpha: 0.95,
        closeCrop: false, isDarkBackdrop: true
    ),
    SlideTheme(
        key: "02-trends", rawName: "02-trends",
        bgTop: "#F2FBF8", bgBottom: "#D6F2E7", glowHex: "#FFFFFF", glowAlpha: 0.72,
        inkHex: "#0B2D24", accentHex: "#0D835B", subAlpha: 0.80,
        closeCrop: true, isDarkBackdrop: false
    ),
    SlideTheme(
        key: "03-e85", rawName: "03-e85",
        bgTop: "#FFF3BC", bgBottom: "#FFE07A", glowHex: "#FFFCEB", glowAlpha: 0.68,
        inkHex: "#2A1F0B", accentHex: "#875307", subAlpha: 0.82,
        closeCrop: false, isDarkBackdrop: false
    ),
    SlideTheme(
        key: "04-alerts", rawName: "04-alerts",
        bgTop: "#EFF6FF", bgBottom: "#D4E8FF", glowHex: "#FFFFFF", glowAlpha: 0.74,
        inkHex: "#0D2340", accentHex: "#006EE6", subAlpha: 0.80,
        closeCrop: false, isDarkBackdrop: false
    ),
    SlideTheme(
        key: "05-highway", rawName: "05-highway",
        bgTop: "#2270E0", bgBottom: "#5EB6FF", glowHex: "#B5EEFF", glowAlpha: 0.44,
        inkHex: "#FFFFFF", accentHex: "#DCF6FF", subAlpha: 0.94,
        closeCrop: false, isDarkBackdrop: true
    ),
    SlideTheme(
        key: "06-brands", rawName: "04-brands",
        bgTop: "#F6F2FE", bgBottom: "#E3D9FA", glowHex: "#FFFFFF", glowAlpha: 0.72,
        inkHex: "#261B42", accentHex: "#6640B5", subAlpha: 0.80,
        closeCrop: true, isDarkBackdrop: false
    ),
]

// All copy strictly free of em dashes or en dashes.
let localeCopy: [String: [String: SlideCopy]] = [
    "en-US": [
        "01-nearby": SlideCopy(line1: "Cheapest gas", line2: "near you.", subtitle: "Compare live prices and drive times. No signup."),
        "02-trends": SlideCopy(line1: "Time your", line2: "next fill-up.", subtitle: "Track local and national gas price trends."),
        "03-e85": SlideCopy(line1: "Find E85 and", line2: "diesel fast.", subtitle: "Filter every fuel grade from Regular to Flex Fuel."),
        "04-alerts": SlideCopy(line1: "Alerts when", line2: "prices drop.", subtitle: "Quiet daytime pings when nearby gas falls."),
        "05-highway": SlideCopy(line1: "Cheaper stops", line2: "along your way.", subtitle: "Spot low highway exits ahead with no backtracking."),
        "06-brands": SlideCopy(line1: "Your clubs.", line2: "Your brands.", subtitle: "Include Costco, Sam’s Club, and favorite stations."),
    ],
    "es-MX": [
        "01-nearby": SlideCopy(line1: "Gasolina barata", line2: "cerca de ti.", subtitle: "Compara precios y tiempo de llegada. Sin registro."),
        "02-trends": SlideCopy(line1: "Elige el mejor", line2: "momento.", subtitle: "Consulta tendencias locales y nacionales."),
        "03-e85": SlideCopy(line1: "Encuentra E85", line2: "y diésel.", subtitle: "Filtra cada combustible en el mapa."),
        "04-alerts": SlideCopy(line1: "Entérate cuando", line2: "baje el precio.", subtitle: "Avisos discretos de día cuando baja cerca de ti."),
        "05-highway": SlideCopy(line1: "Ahorra en", line2: "tu carretera.", subtitle: "Ve las estaciones más baratas en tu ruta."),
        "06-brands": SlideCopy(line1: "Tus clubes.", line2: "Tus marcas.", subtitle: "Incluye Costco, Sam’s Club y tus favoritas."),
    ],
    "fr-FR": [
        "01-nearby": SlideCopy(line1: "Essence moins", line2: "chère près de vous.", subtitle: "Comparez prix et temps de trajet. Sans compte."),
        "02-trends": SlideCopy(line1: "Faites le plein", line2: "au bon moment.", subtitle: "Suivez l’évolution des prix locaux et nationaux."),
        "03-e85": SlideCopy(line1: "Trouvez E85", line2: "et diesel vite.", subtitle: "Filtrez chaque carburant sur la carte."),
        "04-alerts": SlideCopy(line1: "Sachez quand", line2: "le prix baisse.", subtitle: "Alertes discrètes en journée près de vous."),
        "05-highway": SlideCopy(line1: "Moins cher", line2: "sur votre route.", subtitle: "Repérez les sorties d’autoroute économiques."),
        "06-brands": SlideCopy(line1: "Vos clubs.", line2: "Vos enseignes.", subtitle: "Ajoutez Costco, Sam’s Club et vos stations."),
    ],
    "vi": [
        "01-nearby": SlideCopy(line1: "Xăng rẻ nhất", line2: "gần bạn.", subtitle: "So sánh giá và thời gian lái xe. Không cần đăng ký."),
        "02-trends": SlideCopy(line1: "Đổ xăng đúng", line2: "thời điểm.", subtitle: "Theo dõi xu hướng giá xăng tại khu vực."),
        "03-e85": SlideCopy(line1: "Tìm E85 và", line2: "dầu diesel.", subtitle: "Lọc nhanh mọi loại nhiên liệu trên bản đồ."),
        "04-alerts": SlideCopy(line1: "Biết ngay khi", line2: "giá xăng giảm.", subtitle: "Nhận thông báo ban ngày khi giá gần bạn giảm."),
        "05-highway": SlideCopy(line1: "Trạm rẻ hơn", line2: "dọc tuyến đường.", subtitle: "Tìm trạm phía trước trên cao tốc, không đi ngược."),
        "06-brands": SlideCopy(line1: "Thẻ hội viên.", line2: "Hãng yêu thích.", subtitle: "Thêm Costco, Sam’s Club và trạm quen thuộc."),
    ],
    "zh-Hans": [
        "01-nearby": SlideCopy(line1: "附近更便宜的", line2: "加油站。", subtitle: "对比实时油价与车程，无需注册。"),
        "02-trends": SlideCopy(line1: "把握最佳", line2: "加油时机。", subtitle: "查看本地与全国油价走势。"),
        "03-e85": SlideCopy(line1: "快速查找", line2: "E85 与柴油。", subtitle: "按油品筛选，黄色标点一目了然。"),
        "04-alerts": SlideCopy(line1: "油价下跌，", line2: "及时知道。", subtitle: "附近降价时仅在白天安静提醒。"),
        "05-highway": SlideCopy(line1: "高速沿途", line2: "更省钱。", subtitle: "自动筛选前方顺路低价加油站。"),
        "06-brands": SlideCopy(line1: "你的会员卡，", line2: "你的偏好。", subtitle: "支持 Costco、Sam’s Club 与常用品牌。"),
    ],
    "zh-Hant": [
        "01-nearby": SlideCopy(line1: "附近更便宜的", line2: "加油站。", subtitle: "比較即時油價與車程，無需註冊。"),
        "02-trends": SlideCopy(line1: "掌握最佳", line2: "加油時機。", subtitle: "查看本地與全國油價走勢。"),
        "03-e85": SlideCopy(line1: "快速尋找", line2: "E85 與柴油。", subtitle: "依油品篩選，黃色標點一目了然。"),
        "04-alerts": SlideCopy(line1: "油價下跌，", line2: "及時知道。", subtitle: "附近降價時僅在白天安靜提醒。"),
        "05-highway": SlideCopy(line1: "高速沿途", line2: "更省錢。", subtitle: "自動篩選前方順路低價加油站。"),
        "06-brands": SlideCopy(line1: "你的會員卡，", line2: "你的偏好。", subtitle: "支援 Costco、Sam’s Club 與常用品牌。"),
    ],
]

struct ExportTarget {
    let name: String
    let width: Int
    let height: Int
    let isTablet: Bool
    let locales: [String]
}

let allLocales = ["en-US", "es-MX", "fr-FR", "vi", "zh-Hans", "zh-Hant"]
let targets: [ExportTarget] = [
    ExportTarget(name: "iphone-large", width: 1320, height: 2868, isTablet: false, locales: allLocales),
    ExportTarget(name: "ipad", width: 2064, height: 2752, isTablet: true, locales: allLocales),
    ExportTarget(name: "iphone-medium", width: 1206, height: 2622, isTablet: false, locales: ["en-US"]),
    ExportTarget(name: "iphone-compact", width: 1080, height: 2340, isTablet: false, locales: ["en-US"]),
]

// Official Apple DeviceKit & CoreSimulator vector hardware chrome assets
enum AppleHardware {
    static let phoneChromeDir = "/Library/Developer/DeviceKit/Chrome/phone11.devicechrome/Contents/Resources"
    static let phoneCompositePDF = loadPDF("\(phoneChromeDir)/PhoneComposite.pdf")
    static let muteBtnPDF = loadPDF("\(phoneChromeDir)/Mute BTN.pdf")
    static let volBtnPDF = loadPDF("\(phoneChromeDir)/Vol BTN.pdf")
    static let powerBtnPDF = loadPDF("\(phoneChromeDir)/X_Power BTN.pdf")
    static let phoneDisplayMaskPDF = loadPDF("/Library/Developer/CoreSimulator/Profiles/DeviceTypes/iPhone 17 Pro.simdevicetype/Contents/Resources/4E5532ED-1470-47D1-BDF4-7AA90C26957A.pdf")
    static let ipadDisplayMaskPDF = loadPDF("/Library/Developer/CoreSimulator/Profiles/DeviceTypes/iPad Pro 13-inch (M5).simdevicetype/Contents/Resources/75FF89F9-07DA-41E1-B66E-9AC4AF726865.pdf")

    static func loadPDF(_ path: String) -> CGPDFPage {
        guard let doc = CGPDFDocument(URL(fileURLWithPath: path) as CFURL),
              let page = doc.page(at: 1) else {
            fatalError("Missing official Apple hardware asset: \(path)")
        }
        return page
    }

    static func rasterizeMask(_ page: CGPDFPage, width: Int, height: Int) -> CGImage {
        let cs = CGColorSpaceCreateDeviceGray()
        let ctx = CGContext(
            data: nil, width: width, height: height,
            bitsPerComponent: 8, bytesPerRow: 0, space: cs,
            bitmapInfo: CGImageAlphaInfo.none.rawValue
        )!
        // Fill white (transparent in clip mask) then draw Apple's black screen region
        ctx.setFillColor(gray: 0.0, alpha: 1.0)
        ctx.fill(CGRect(x: 0, y: 0, width: width, height: height))
        // Apple's framebufferMask PDF paints black inside the visible screen area;
        // draw it into an alpha bitmap first, then extract alpha as our white-inside mask.
        let rgbaCS = CGColorSpace(name: CGColorSpace.sRGB)!
        let alphaCtx = CGContext(
            data: nil, width: width, height: height,
            bitsPerComponent: 8, bytesPerRow: 0, space: rgbaCS,
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        )!
        alphaCtx.clear(CGRect(x: 0, y: 0, width: width, height: height))
        let box = page.getBoxRect(.mediaBox)
        alphaCtx.scaleBy(x: CGFloat(width) / box.width, y: CGFloat(height) / box.height)
        alphaCtx.drawPDFPage(page)
        return alphaCtx.makeImage()!
    }
}

func colorFromHex(_ hex: String, alpha: CGFloat = 1.0) -> NSColor {
    let cleaned = hex.trimmingCharacters(in: CharacterSet(charactersIn: "#"))
    var rgb: UInt64 = 0
    Scanner(string: cleaned).scanHexInt64(&rgb)
    let r = CGFloat((rgb >> 16) & 0xFF) / 255.0
    let g = CGFloat((rgb >> 8) & 0xFF) / 255.0
    let b = CGFloat(rgb & 0xFF) / 255.0
    return NSColor(srgbRed: r, green: g, blue: b, alpha: alpha)
}

func roundedFont(size: CGFloat, weight: NSFont.Weight) -> NSFont {
    let base = NSFont.systemFont(ofSize: size, weight: weight)
    if let desc = base.fontDescriptor.withDesign(.rounded),
       let rounded = NSFont(descriptor: desc, size: size) {
        return rounded
    }
    return base
}

func makeAttributed(_ text: String, font: NSFont, color: NSColor, tracking: CGFloat) -> NSAttributedString {
    let style = NSMutableParagraphStyle()
    style.alignment = .center
    return NSAttributedString(string: text, attributes: [
        .font: font,
        .foregroundColor: color,
        .kern: tracking,
        .paragraphStyle: style,
    ])
}

func measureLine(_ attr: NSAttributedString) -> CGSize {
    let line = CTLineCreateWithAttributedString(attr)
    var ascent: CGFloat = 0
    var descent: CGFloat = 0
    var leading: CGFloat = 0
    let width = CGFloat(CTLineGetTypographicBounds(line, &ascent, &descent, &leading))
    return CGSize(width: width, height: ascent + descent)
}

func drawCenteredLine(_ attr: NSAttributedString, centerX: CGFloat, topY: CGFloat, canvasHeight: CGFloat, in ctx: CGContext) {
    let line = CTLineCreateWithAttributedString(attr)
    var ascent: CGFloat = 0
    var descent: CGFloat = 0
    var leading: CGFloat = 0
    let width = CGFloat(CTLineGetTypographicBounds(line, &ascent, &descent, &leading))
    let baselineY = canvasHeight - topY - ascent
    ctx.saveGState()
    ctx.textMatrix = .identity
    ctx.textPosition = CGPoint(x: centerX - width / 2.0, y: baselineY)
    CTLineDraw(line, ctx)
    ctx.restoreGState()
}

func cgRectFromTop(_ rect: CGRect, canvasHeight: CGFloat) -> CGRect {
    CGRect(x: rect.origin.x, y: canvasHeight - rect.origin.y - rect.size.height, width: rect.size.width, height: rect.size.height)
}

func loadCGImage(at url: URL) -> CGImage {
    guard let data = try? Data(contentsOf: url),
          let rep = NSBitmapImageRep(data: data),
          let cg = rep.cgImage else {
        fatalError("Failed to load image: \(url.path)")
    }
    return cg
}

func saveOpaquePNG(_ cgImage: CGImage, to url: URL) {
    let rep = NSBitmapImageRep(cgImage: cgImage)
    guard let png = rep.representation(using: .png, properties: [:]) else {
        fatalError("Failed to encode PNG: \(url.path)")
    }
    try! FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
    try! png.write(to: url)
}

func drawPDF(_ page: CGPDFPage, in rect: CGRect, ctx: CGContext) {
    let box = page.getBoxRect(.mediaBox)
    ctx.saveGState()
    ctx.translateBy(x: rect.origin.x, y: rect.origin.y)
    ctx.scaleBy(x: rect.width / box.width, y: rect.height / box.height)
    ctx.drawPDFPage(page)
    ctx.restoreGState()
}

func renderSlide(root: URL, target: ExportTarget, locale: String, theme: SlideTheme) -> URL {
    guard let copy = localeCopy[locale]?[theme.key] else {
        fatalError("Missing copy for \(locale) / \(theme.key)")
    }
    for s in [copy.line1, copy.line2, copy.subtitle] {
        assert(!s.contains("—") && !s.contains("–"), "Dash detected in \(locale)/\(theme.key): \(s)")
    }

    let w = CGFloat(target.width)
    let h = CGFloat(target.height)
    let tablet = target.isTablet
    let unit = w / (tablet ? 2064.0 : 1320.0)
    func px(_ n: CGFloat) -> CGFloat { (n * unit).rounded() }

    let colorSpace = CGColorSpace(name: CGColorSpace.sRGB)!
    guard let ctx = CGContext(
        data: nil,
        width: target.width,
        height: target.height,
        bitsPerComponent: 8,
        bytesPerRow: 0,
        space: colorSpace,
        bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue
    ) else {
        fatalError("Failed to create CGContext")
    }
    ctx.interpolationQuality = .high
    ctx.setAllowsAntialiasing(true)
    ctx.setShouldAntialias(true)
    ctx.setShouldSmoothFonts(true)

    // 1. Lighter, luminous editorial gradient backdrop
    let topCol = colorFromHex(theme.bgTop).cgColor
    let botCol = colorFromHex(theme.bgBottom).cgColor
    if let grad = CGGradient(colorsSpace: colorSpace, colors: [topCol, botCol] as CFArray, locations: [0.0, 1.0]) {
        ctx.drawLinearGradient(grad, start: CGPoint(x: w / 2, y: h), end: CGPoint(x: w / 2, y: 0), options: [])
    }

    // 2. Additive studio radial light blooms (.screen blend mode) behind the device
    ctx.saveGState()
    ctx.setBlendMode(.screen)
    let glowCenter = CGPoint(x: w * 0.50, y: h * (tablet ? 0.50 : 0.52))
    let glowRadius = w * (tablet ? 0.68 : 0.85)
    let glowStart = colorFromHex(theme.glowHex, alpha: theme.glowAlpha).cgColor
    let glowEnd = colorFromHex(theme.glowHex, alpha: 0.0).cgColor
    if let radial = CGGradient(colorsSpace: colorSpace, colors: [glowStart, glowEnd] as CFArray, locations: [0.0, 1.0]) {
        ctx.drawRadialGradient(radial, startCenter: glowCenter, startRadius: 0, endCenter: glowCenter, endRadius: glowRadius, options: [.drawsAfterEndLocation])
    }
    ctx.restoreGState()

    // 3. Editorial SF Pro Rounded Typography
    let isCJK = locale.hasPrefix("zh")
    var titleSize = px(tablet ? (isCJK ? 136 : 146) : (isCJK ? 118 : 132))
    let maxTitleWidth = w * 0.90
    let inkColor = colorFromHex(theme.inkHex)
    let accentColor = colorFromHex(theme.accentHex)
    var line1Attr: NSAttributedString
    var line2Attr: NSAttributedString
    while true {
        let f = roundedFont(size: titleSize, weight: .bold)
        let kern = isCJK ? px(-1.5) : (-titleSize * 0.028)
        line1Attr = makeAttributed(copy.line1, font: f, color: inkColor, tracking: kern)
        line2Attr = makeAttributed(copy.line2, font: f, color: accentColor, tracking: kern)
        if max(measureLine(line1Attr).width, measureLine(line2Attr).width) <= maxTitleWidth {
            break
        }
        titleSize -= 2
    }

    let topY = px(tablet ? 68 : 88)
    let lineStep = (titleSize * (isCJK ? 1.16 : 1.06)).rounded()
    drawCenteredLine(line1Attr, centerX: w / 2, topY: topY, canvasHeight: h, in: ctx)
    drawCenteredLine(line2Attr, centerX: w / 2, topY: topY + lineStep, canvasHeight: h, in: ctx)

    var subSize = px(tablet ? 52 : 46)
    let subColor = colorFromHex(theme.inkHex, alpha: theme.subAlpha)
    var subAttr: NSAttributedString
    while true {
        let sf = roundedFont(size: subSize, weight: .medium)
        let skern = isCJK ? 0 : (-subSize * 0.01)
        subAttr = makeAttributed(copy.subtitle, font: sf, color: subColor, tracking: skern)
        if measureLine(subAttr).width <= w * 0.90 {
            break
        }
        subSize -= 1
    }
    let subY = topY + lineStep + (titleSize * 1.16).rounded() + px(tablet ? 14 : 16)
    drawCenteredLine(subAttr, centerX: w / 2, topY: subY, canvasHeight: h, in: ctx)

    // 4. Official Apple Hardware Frame Geometry
    let rawURL = root.appendingPathComponent("raw/\(tablet ? "ipad" : "iphone")/\(theme.rawName).png")
    let rawImage = loadCGImage(at: rawURL)
    let rawW = CGFloat(rawImage.width)
    let rawH = CGFloat(rawImage.height)

    let deviceTopY = subY + px(tablet ? 96 : 104)

    if !tablet {
        // Exact Apple phone11.devicechrome proportions:
        // PhoneComposite.pdf = 436 x 908, screen inset = 18 on all 4 sides => screen = 400 x 872
        let bezelRatio: CGFloat = 18.0 / 400.0 // 4.5% exact Apple iPhone 17 Pro hardware bezel
        let sw: CGFloat
        if theme.closeCrop {
            sw = (w * 0.875).rounded()
        } else {
            let maxOuterW = w * 0.90
            let maxSW = maxOuterW / (1.0 + 2.0 * bezelRatio)
            let availOuterH = h - deviceTopY - px(52)
            let fitSW = availOuterH / ((rawH / rawW) + 2.0 * bezelRatio)
            sw = min(maxSW, fitSW).rounded()
        }
        let sh = (sw * rawH / rawW).rounded()
        let bezel = (sw * bezelRatio).rounded()
        let outerW = sw + 2.0 * bezel
        let outerH = sh + 2.0 * bezel
        let outerX = ((w - outerW) / 2.0).rounded()
        let outerY = deviceTopY
        let sx = outerX + bezel
        let sy = outerY + bezel

        let outerRectCG = cgRectFromTop(CGRect(x: outerX, y: outerY, width: outerW, height: outerH), canvasHeight: h)
        let screenRectTop = CGRect(x: sx, y: sy, width: sw, height: sh)
        let screenRectCG = cgRectFromTop(screenRectTop, canvasHeight: h)

        // Side hardware buttons using exact phone11 chrome.json coordinates (scale = outerW / 436)
        let chromeScale = outerW / 436.0
        let btnW = (16.0 * chromeScale).rounded()
        let actionBtnRect = cgRectFromTop(
            CGRect(x: outerX - (3.5 * chromeScale), y: outerY + 160.0 * chromeScale, width: btnW, height: 34.0 * chromeScale),
            canvasHeight: h
        )
        let volUpRect = cgRectFromTop(
            CGRect(x: outerX - (3.5 * chromeScale), y: outerY + 221.0 * chromeScale, width: btnW, height: 64.0 * chromeScale),
            canvasHeight: h
        )
        let volDownRect = cgRectFromTop(
            CGRect(x: outerX - (3.5 * chromeScale), y: outerY + 300.0 * chromeScale, width: btnW, height: 64.0 * chromeScale),
            canvasHeight: h
        )
        let powerRect = cgRectFromTop(
            CGRect(x: outerX + outerW - btnW + (3.5 * chromeScale), y: outerY + 262.0 * chromeScale, width: btnW, height: 101.0 * chromeScale),
            canvasHeight: h
        )

        // Draw side buttons behind the chassis
        drawPDF(AppleHardware.muteBtnPDF, in: actionBtnRect, ctx: ctx)
        drawPDF(AppleHardware.volBtnPDF, in: volUpRect, ctx: ctx)
        drawPDF(AppleHardware.volBtnPDF, in: volDownRect, ctx: ctx)
        drawPDF(AppleHardware.powerBtnPDF, in: powerRect, ctx: ctx)

        // Studio drop shadow cast directly by Apple's exact PhoneComposite.pdf silhouette
        let shadowColor = theme.isDarkBackdrop
            ? NSColor(srgbRed: 0.0, green: 0.06, blue: 0.08, alpha: 0.36).cgColor
            : NSColor(srgbRed: 0.06, green: 0.12, blue: 0.16, alpha: 0.22).cgColor
        ctx.saveGState()
        ctx.setShadow(offset: CGSize(width: 0, height: -px(30)), blur: px(58), color: shadowColor)
        drawPDF(AppleHardware.phoneCompositePDF, in: outerRectCG, ctx: ctx)
        ctx.restoreGState()

        // Crisp second contact pass for grounded weight
        let contactColor = theme.isDarkBackdrop
            ? NSColor(srgbRed: 0.0, green: 0.04, blue: 0.06, alpha: 0.28).cgColor
            : NSColor(srgbRed: 0.05, green: 0.10, blue: 0.14, alpha: 0.14).cgColor
        ctx.saveGState()
        ctx.setShadow(offset: CGSize(width: 0, height: -px(8)), blur: px(16), color: contactColor)
        drawPDF(AppleHardware.phoneCompositePDF, in: outerRectCG, ctx: ctx)
        ctx.restoreGState()

        // Mask the live app capture using Apple's exact iPhone 17 Pro continuous squircle mask PDF
        let maskImg = AppleHardware.rasterizeMask(AppleHardware.phoneDisplayMaskPDF, width: Int(sw), height: Int(sh))
        ctx.saveGState()
        ctx.clip(to: screenRectCG, mask: maskImg)
        ctx.draw(rawImage, in: screenRectCG)

        // Exact iPhone 17 Pro Dynamic Island (matches raw 02-trends/03-e85/04-brands 1:1 with zero fat overhang)
        let diW = (sw * 0.310).rounded()
        let diH = (sw * 0.090).rounded()
        let diTopY = sy + (sw * 0.034).rounded()
        let diRectCG = cgRectFromTop(CGRect(x: sx + (sw - diW) / 2.0, y: diTopY, width: diW, height: diH), canvasHeight: h)
        let diPath = CGPath(roundedRect: diRectCG, cornerWidth: diH / 2.0, cornerHeight: diH / 2.0, transform: nil)
        ctx.setFillColor(CGColor(srgbRed: 0, green: 0, blue: 0, alpha: 1))
        ctx.addPath(diPath)
        ctx.fillPath()
        ctx.restoreGState()
    } else {
        // Exact iPad Pro 13-inch proportions (tablet5.devicechrome: 46pt bezel around 1032pt display = 4.45%)
        let bezelRatio: CGFloat = 0.036
        let sw: CGFloat
        if theme.closeCrop {
            sw = (w * 0.86).rounded()
        } else {
            let maxOuterW = w * 0.89
            let maxSW = maxOuterW / (1.0 + 2.0 * bezelRatio)
            let availOuterH = h - deviceTopY - px(58)
            let fitSW = availOuterH / ((rawH / rawW) + 2.0 * bezelRatio)
            sw = min(maxSW, fitSW).rounded()
        }
        let sh = (sw * rawH / rawW).rounded()
        let bezel = (sw * bezelRatio).rounded()
        let rim = max(3, px(4))
        let outerW = sw + 2.0 * bezel
        let outerH = sh + 2.0 * bezel
        let outerX = ((w - outerW) / 2.0).rounded()
        let outerY = deviceTopY
        let sx = outerX + bezel
        let sy = outerY + bezel

        let screenRectCG = cgRectFromTop(CGRect(x: sx, y: sy, width: sw, height: sh), canvasHeight: h)
        let bezelRectCG = cgRectFromTop(CGRect(x: outerX, y: outerY, width: outerW, height: outerH), canvasHeight: h)
        let outerRectCG = bezelRectCG.insetBy(dx: -rim, dy: -rim)

        let screenCorner = (sw * 0.029).rounded()
        let bezelCorner = screenCorner + bezel
        let outerCorner = bezelCorner + rim

        let outerPath = CGPath(roundedRect: outerRectCG, cornerWidth: outerCorner, cornerHeight: outerCorner, transform: nil)
        let shadowColor = theme.isDarkBackdrop
            ? NSColor(srgbRed: 0.0, green: 0.06, blue: 0.08, alpha: 0.36).cgColor
            : NSColor(srgbRed: 0.06, green: 0.12, blue: 0.16, alpha: 0.22).cgColor
        ctx.saveGState()
        ctx.setShadow(offset: CGSize(width: 0, height: -px(30)), blur: px(58), color: shadowColor)
        ctx.setFillColor(colorFromHex("#111315").cgColor)
        ctx.addPath(outerPath)
        ctx.fillPath()
        ctx.restoreGState()

        // Brushed aluminum outer rim
        ctx.saveGState()
        ctx.addPath(outerPath)
        ctx.clip()
        let rimTop = colorFromHex("#92989B").cgColor
        let rimBot = colorFromHex("#484D50").cgColor
        if let rimGrad = CGGradient(colorsSpace: colorSpace, colors: [rimTop, rimBot] as CFArray, locations: [0.0, 1.0]) {
            ctx.drawLinearGradient(rimGrad, start: CGPoint(x: outerRectCG.midX, y: outerRectCG.maxY), end: CGPoint(x: outerRectCG.midX, y: outerRectCG.minY), options: [])
        }
        ctx.restoreGState()

        // Black iPad Pro bezel
        let bezelPath = CGPath(roundedRect: bezelRectCG, cornerWidth: bezelCorner, cornerHeight: bezelCorner, transform: nil)
        ctx.saveGState()
        ctx.addPath(bezelPath)
        ctx.setFillColor(colorFromHex("#0D0F10").cgColor)
        ctx.fillPath()
        ctx.restoreGState()

        // Mask the live iPad capture with Apple's exact iPad Pro 13-inch display mask PDF
        let maskImg = AppleHardware.rasterizeMask(AppleHardware.ipadDisplayMaskPDF, width: Int(sw), height: Int(sh))
        ctx.saveGState()
        ctx.clip(to: screenRectCG, mask: maskImg)
        ctx.draw(rawImage, in: screenRectCG)
        ctx.restoreGState()
    }

    guard let result = ctx.makeImage() else {
        fatalError("Failed to create output image")
    }
    let outURL = root.appendingPathComponent("exports-aso/\(locale)/\(target.name)/\(theme.key).png")
    saveOpaquePNG(result, to: outURL)
    return outURL
}

func makeContactSheet(urls: [URL], outURL: URL, isTablet: Bool) {
    let thumbW: CGFloat = isTablet ? 310 : 250
    let first = loadCGImage(at: urls[0])
    let thumbH = (CGFloat(first.height) * thumbW / CGFloat(first.width)).rounded()
    let pad: CGFloat = 14
    let sheetW = Int((CGFloat(urls.count) * thumbW + CGFloat(urls.count + 1) * pad).rounded())
    let sheetH = Int((thumbH + pad * 2).rounded())
    let cs = CGColorSpace(name: CGColorSpace.sRGB)!
    let ctx = CGContext(
        data: nil, width: sheetW, height: sheetH,
        bitsPerComponent: 8, bytesPerRow: 0, space: cs,
        bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue
    )!
    ctx.interpolationQuality = .high
    ctx.setFillColor(CGColor(srgbRed: 1, green: 1, blue: 1, alpha: 1))
    ctx.fill(CGRect(x: 0, y: 0, width: sheetW, height: sheetH))
    for (idx, u) in urls.enumerated() {
        let im = loadCGImage(at: u)
        let x = pad + CGFloat(idx) * (thumbW + pad)
        ctx.draw(im, in: CGRect(x: x, y: pad, width: thumbW, height: thumbH))
    }
    saveOpaquePNG(ctx.makeImage()!, to: outURL)
}

let root = URL(fileURLWithPath: CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : FileManager.default.currentDirectoryPath + "/docs/app-store/1.0.6")
var renderedCount = 0
for target in targets {
    for locale in target.locales {
        var files: [URL] = []
        for theme in themes {
            files.append(renderSlide(root: root, target: target, locale: locale, theme: theme))
            renderedCount += 1
        }
        if target.name == "iphone-large" || (target.name == "ipad" && locale == "en-US") {
            let previewURL = root.appendingPathComponent("exports-aso/preview-\(locale)-\(target.name).png")
            makeContactSheet(urls: files, outURL: previewURL, isTablet: target.isTablet)
        }
    }
}
print("RENDERED_OK total=\(renderedCount)")
