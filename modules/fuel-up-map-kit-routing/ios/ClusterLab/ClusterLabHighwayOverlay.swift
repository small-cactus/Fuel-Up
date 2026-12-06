import MapKit
import UIKit

// Native MapKit polyline renderer for the active ahead highway corridor, drawn
// in the signature Apple Maps two-layer navigation blue style with travel chevrons.
final class ClusterLabHighwayPolylineRenderer: MKPolylineRenderer {
  var isDarkTheme: Bool = false
  var isConnector: Bool = false

  override init(overlay: any MKOverlay) {
    super.init(overlay: overlay)
    lineCap = .round
    lineJoin = .round
  }

  override func draw(_ mapRect: MKMapRect, zoomScale: MKZoomScale, in context: CGContext) {
    let pointCount = polyline.pointCount
    guard pointCount >= 2 else { return }

    let mapPoints = polyline.points()
    let cgPath = CGMutablePath()
    let first = point(for: mapPoints[0])
    cgPath.move(to: first)

    var cgPoints: [CGPoint] = [first]
    cgPoints.reserveCapacity(pointCount)
    for i in 1..<pointCount {
      let pt = point(for: mapPoints[i])
      cgPath.addLine(to: pt)
      cgPoints.append(pt)
    }

    let safeZoom = max(zoomScale, 0.00001)
    let scaleFactor = 1.0 / safeZoom

    context.saveGState()
    context.setLineCap(.round)
    context.setLineJoin(.round)

    if isConnector {
      // Subtle dashed off-ramp connector from the highway to a focused station.
      let dashWidth = 4.5 * scaleFactor
      context.addPath(cgPath)
      context.setStrokeColor((isDarkTheme ? UIColor(red: 0.25, green: 0.62, blue: 1.0, alpha: 0.72)
                                          : UIColor(red: 0.0, green: 0.45, blue: 1.0, alpha: 0.7)).cgColor)
      context.setLineWidth(dashWidth)
      context.setLineDash(phase: 0, lengths: [8.0 * scaleFactor, 6.0 * scaleFactor])
      context.strokePath()
      context.restoreGState()
      return
    }

    // Layer 1: Soft ambient outer glow (Apple Maps navigation route depth).
    let haloWidth = 15.0 * scaleFactor
    let casingWidth = 11.2 * scaleFactor
    let coreWidth = 7.4 * scaleFactor

    context.addPath(cgPath)
    context.setStrokeColor(UIColor(red: 0.0, green: 0.34, blue: 0.88, alpha: isDarkTheme ? 0.28 : 0.18).cgColor)
    context.setLineWidth(haloWidth)
    context.strokePath()

    // Layer 2: Deep Apple Maps navigation blue outer casing.
    let casingColor = isDarkTheme
      ? UIColor(red: 0.05, green: 0.38, blue: 0.92, alpha: 0.98)
      : UIColor(red: 0.0, green: 0.32, blue: 0.84, alpha: 0.96)
    context.addPath(cgPath)
    context.setStrokeColor(casingColor.cgColor)
    context.setLineWidth(casingWidth)
    context.strokePath()

    // Layer 3: Luminous Apple Maps direction blue inner core.
    let coreColor = isDarkTheme
      ? UIColor(red: 0.24, green: 0.61, blue: 1.0, alpha: 1.0)
      : UIColor(red: 0.08, green: 0.54, blue: 1.0, alpha: 1.0)
    context.addPath(cgPath)
    context.setStrokeColor(coreColor.cgColor)
    context.setLineWidth(coreWidth)
    context.strokePath()

    // Layer 4: Subtle directional chevrons spaced evenly in screen points along the curve.
    drawDirectionChevrons(cgPoints: cgPoints, scaleFactor: scaleFactor, in: context)

    context.restoreGState()
  }

  private func drawDirectionChevrons(cgPoints: [CGPoint], scaleFactor: CGFloat, in context: CGContext) {
    let spacing = 64.0 * scaleFactor
    let armLength = 3.0 * scaleFactor
    let chevronStroke = 1.65 * scaleFactor

    var accumulated = spacing * 0.45
    context.setStrokeColor(UIColor(white: 1.0, alpha: 0.78).cgColor)
    context.setLineWidth(chevronStroke)
    context.setLineCap(.round)
    context.setLineJoin(.round)

    for i in 1..<cgPoints.count {
      let a = cgPoints[i - 1]
      let b = cgPoints[i]
      let dx = b.x - a.x
      let dy = b.y - a.y
      let segLen = hypot(dx, dy)
      guard segLen > 0.0001 else { continue }

      let ux = dx / segLen
      let uy = dy / segLen
      let px = -uy
      let py = ux

      var offset = spacing - accumulated
      while offset <= segLen {
        let tip = CGPoint(x: a.x + ux * offset, y: a.y + uy * offset)
        let backX = tip.x - ux * armLength
        let backY = tip.y - uy * armLength
        let left = CGPoint(x: backX + px * (armLength * 0.82), y: backY + py * (armLength * 0.82))
        let right = CGPoint(x: backX - px * (armLength * 0.82), y: backY - py * (armLength * 0.82))

        context.beginPath()
        context.move(to: left)
        context.addLine(to: tip)
        context.addLine(to: right)
        context.strokePath()

        offset += spacing
      }
      accumulated = (accumulated + segLen).truncatingRemainder(dividingBy: spacing)
    }
  }
}
