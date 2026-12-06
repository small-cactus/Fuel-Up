import MapKit
import UIKit

// Native MapKit polyline renderer for the active ahead highway corridor, drawn
// in the signature Apple Maps two-layer navigation blue style with travel chevrons
// and a smooth blur-fade dissolving the route where the search horizon ends.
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
    var cgPoints: [CGPoint] = []
    cgPoints.reserveCapacity(pointCount)
    var cumDist: [CGFloat] = [0]
    cumDist.reserveCapacity(pointCount)

    let first = point(for: mapPoints[0])
    cgPoints.append(first)
    for i in 1..<pointCount {
      let pt = point(for: mapPoints[i])
      let seg = hypot(pt.x - cgPoints[i - 1].x, pt.y - cgPoints[i - 1].y)
      cgPoints.append(pt)
      cumDist.append(cumDist[i - 1] + seg)
    }

    let totalLen = cumDist.last ?? 0
    guard totalLen > 0.0001 else { return }

    let safeZoom = max(zoomScale, 0.00001)
    let scaleFactor = 1.0 / safeZoom

    context.saveGState()

    if isConnector {
      let cgPath = makePath(from: cgPoints)
      context.setLineCap(.round)
      context.setLineJoin(.round)
      context.addPath(cgPath)
      context.setStrokeColor((isDarkTheme ? UIColor(red: 0.25, green: 0.62, blue: 1.0, alpha: 0.72)
                                          : UIColor(red: 0.0, green: 0.45, blue: 1.0, alpha: 0.7)).cgColor)
      context.setLineWidth(4.5 * scaleFactor)
      context.setLineDash(phase: 0, lengths: [8.0 * scaleFactor, 6.0 * scaleFactor])
      context.strokePath()
      context.restoreGState()
      return
    }

    // Solid body covers 0% -> 68% of the horizon; final 32% dissolves smoothly with a soft blur-fade
    // so users immediately see it is a forward search horizon rather than a destination route.
    let fadeStartDist = totalLen * 0.68
    let fadeSpan = max(0.0001, totalLen - fadeStartDist)

    let haloWidth = 15.0 * scaleFactor
    let casingWidth = 11.2 * scaleFactor
    let coreWidth = 7.4 * scaleFactor

    let haloRGB: (CGFloat, CGFloat, CGFloat, CGFloat) = isDarkTheme
      ? (0.05, 0.44, 1.0, 0.30)
      : (0.0, 0.36, 0.92, 0.20)
    let casingRGB: (CGFloat, CGFloat, CGFloat, CGFloat) = isDarkTheme
      ? (0.05, 0.38, 0.92, 0.98)
      : (0.0, 0.32, 0.84, 0.96)
    let coreRGB: (CGFloat, CGFloat, CGFloat, CGFloat) = isDarkTheme
      ? (0.24, 0.61, 1.0, 1.0)
      : (0.08, 0.54, 1.0, 1.0)

    // 1. Draw solid body (0 -> fadeStartDist) as one continuous path with butt end cap at the fade seam.
    let solidPoints = slicePoints(cgPoints, cumDist: cumDist, from: 0, to: fadeStartDist)
    if solidPoints.count >= 2 {
      let bodyPath = makePath(from: solidPoints)
      context.setLineJoin(.round)
      context.setLineCap(.butt)

      // Rounded start cap right at the car's snapped position.
      if let startPt = solidPoints.first {
        drawRoundCap(at: startPt, radius: haloWidth * 0.5, rgba: haloRGB, in: context)
        drawRoundCap(at: startPt, radius: casingWidth * 0.5, rgba: casingRGB, in: context)
        drawRoundCap(at: startPt, radius: coreWidth * 0.5, rgba: coreRGB, in: context)
      }

      strokePath(bodyPath, width: haloWidth, rgba: haloRGB, in: context)
      strokePath(bodyPath, width: casingWidth, rgba: casingRGB, in: context)
      strokePath(bodyPath, width: coreWidth, rgba: coreRGB, in: context)
    }

    // 2. Draw progressive blur-fade tail (fadeStartDist -> totalLen) in 28 butt-joined slices.
    // As u goes 0 -> 1: outer soft blur bloom widens and melts away, casing & core fade smoothly to 0.
    let sliceCount = 28
    context.setLineJoin(.round)
    context.setLineCap(.butt)

    // Pass A: Soft widening blur bloom underneath the dissolving tail (3 concentric translucent rings).
    for i in 0..<sliceCount {
      let d0 = fadeStartDist + fadeSpan * (CGFloat(i) / CGFloat(sliceCount))
      let d1 = fadeStartDist + fadeSpan * (CGFloat(i + 1) / CGFloat(sliceCount))
      let u = (CGFloat(i) + 0.5) / CGFloat(sliceCount)
      let smoothAlpha = pow(max(0, 1.0 - u), 1.75)
      guard smoothAlpha > 0.01 else { continue }
      let segPts = slicePoints(cgPoints, cumDist: cumDist, from: d0, to: d1)
      guard segPts.count >= 2 else { continue }
      let segPath = makePath(from: segPts)

      // Outer wide atmospheric blur ring expands as the line dissolves.
      let wideBlurW = haloWidth * (1.0 + u * 1.35)
      strokePath(segPath, width: wideBlurW,
                 rgba: (coreRGB.0, coreRGB.1, coreRGB.2, haloRGB.3 * 0.45 * smoothAlpha),
                 in: context)
      // Mid soft halo ring.
      let midBlurW = haloWidth * (1.0 + u * 0.65)
      strokePath(segPath, width: midBlurW,
                 rgba: (haloRGB.0, haloRGB.1, haloRGB.2, haloRGB.3 * 0.85 * smoothAlpha),
                 in: context)
    }

    // Pass B: Fading casing + gently tapering luminous core.
    for i in 0..<sliceCount {
      let d0 = fadeStartDist + fadeSpan * (CGFloat(i) / CGFloat(sliceCount))
      let d1 = fadeStartDist + fadeSpan * (CGFloat(i + 1) / CGFloat(sliceCount))
      let u = (CGFloat(i) + 0.5) / CGFloat(sliceCount)
      let coreAlpha = pow(max(0, 1.0 - u), 2.15)
      guard coreAlpha > 0.01 else { continue }
      let segPts = slicePoints(cgPoints, cumDist: cumDist, from: d0, to: d1)
      guard segPts.count >= 2 else { continue }
      let segPath = makePath(from: segPts)

      let taper = 1.0 - u * 0.22
      strokePath(segPath, width: casingWidth * taper,
                 rgba: (casingRGB.0, casingRGB.1, casingRGB.2, casingRGB.3 * coreAlpha),
                 in: context)
      strokePath(segPath, width: coreWidth * taper,
                 rgba: (coreRGB.0, coreRGB.1, coreRGB.2, coreRGB.3 * coreAlpha),
                 in: context)
    }

    // 3. Directional chevrons along the curve, smoothly fading out as the blur-fade begins.
    drawDirectionChevrons(cgPoints: cgPoints, cumDist: cumDist, fadeStartDist: fadeStartDist,
                          fadeSpan: fadeSpan, scaleFactor: scaleFactor, in: context)

    context.restoreGState()
  }

  private func makePath(from pts: [CGPoint]) -> CGPath {
    let path = CGMutablePath()
    guard let first = pts.first else { return path }
    path.move(to: first)
    for i in 1..<pts.count { path.addLine(to: pts[i]) }
    return path
  }

  private func strokePath(_ path: CGPath, width: CGFloat, rgba: (CGFloat, CGFloat, CGFloat, CGFloat), in context: CGContext) {
    guard rgba.3 > 0.005 else { return }
    context.addPath(path)
    context.setStrokeColor(UIColor(red: rgba.0, green: rgba.1, blue: rgba.2, alpha: rgba.3).cgColor)
    context.setLineWidth(width)
    context.strokePath()
  }

  private func drawRoundCap(at pt: CGPoint, radius: CGFloat, rgba: (CGFloat, CGFloat, CGFloat, CGFloat), in context: CGContext) {
    guard radius > 0, rgba.3 > 0.005 else { return }
    context.setFillColor(UIColor(red: rgba.0, green: rgba.1, blue: rgba.2, alpha: rgba.3).cgColor)
    context.fillEllipse(in: CGRect(x: pt.x - radius, y: pt.y - radius, width: radius * 2, height: radius * 2))
  }

  private func slicePoints(_ pts: [CGPoint], cumDist: [CGFloat], from startD: CGFloat, to endD: CGFloat) -> [CGPoint] {
    guard pts.count >= 2, endD > startD else { return [] }
    var out: [CGPoint] = []
    out.append(interpolatedPoint(pts, cumDist: cumDist, at: startD))
    for i in 1..<(pts.count - 1) {
      if cumDist[i] > startD && cumDist[i] < endD {
        out.append(pts[i])
      }
    }
    out.append(interpolatedPoint(pts, cumDist: cumDist, at: endD))
    return out
  }

  private func interpolatedPoint(_ pts: [CGPoint], cumDist: [CGFloat], at targetD: CGFloat) -> CGPoint {
    if targetD <= 0 { return pts[0] }
    guard let lastD = cumDist.last, targetD < lastD else { return pts[pts.count - 1] }
    var lo = 0
    var hi = cumDist.count - 1
    while lo + 1 < hi {
      let mid = (lo + hi) / 2
      if cumDist[mid] <= targetD { lo = mid } else { hi = mid }
    }
    let seg = max(0.00001, cumDist[hi] - cumDist[lo])
    let t = max(0, min(1, (targetD - cumDist[lo]) / seg))
    return CGPoint(
      x: pts[lo].x + (pts[hi].x - pts[lo].x) * t,
      y: pts[lo].y + (pts[hi].y - pts[lo].y) * t
    )
  }

  private func drawDirectionChevrons(cgPoints: [CGPoint], cumDist: [CGFloat], fadeStartDist: CGFloat,
                                     fadeSpan: CGFloat, scaleFactor: CGFloat, in context: CGContext) {
    let spacing = 64.0 * scaleFactor
    let armLength = 3.0 * scaleFactor
    let chevronStroke = 1.65 * scaleFactor

    var accumulated = spacing * 0.45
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
        let arcDist = cumDist[i - 1] + offset
        var chevronAlpha: CGFloat = 0.78
        if arcDist > fadeStartDist {
          let u = min(1.0, (arcDist - fadeStartDist) / (fadeSpan * 0.55))
          chevronAlpha *= pow(max(0, 1.0 - u), 1.8)
        }
        if chevronAlpha > 0.03 {
          let tip = CGPoint(x: a.x + ux * offset, y: a.y + uy * offset)
          let backX = tip.x - ux * armLength
          let backY = tip.y - uy * armLength
          let left = CGPoint(x: backX + px * (armLength * 0.82), y: backY + py * (armLength * 0.82))
          let right = CGPoint(x: backX - px * (armLength * 0.82), y: backY - py * (armLength * 0.82))

          context.setStrokeColor(UIColor(white: 1.0, alpha: chevronAlpha).cgColor)
          context.beginPath()
          context.move(to: left)
          context.addLine(to: tip)
          context.addLine(to: right)
          context.strokePath()
        }
        offset += spacing
      }
      accumulated = (accumulated + segLen).truncatingRemainder(dividingBy: spacing)
    }
  }
}
