import SwiftUI

public extension Color {
    static let coral = Color(red: 1, green: 112 / 255, blue: 86 / 255)
    static let ink = Color(red: 0.067, green: 0.067, blue: 0.074)
    static let panel = Color(red: 0.118, green: 0.118, blue: 0.127)
    static let hairline = Color.white.opacity(0.13)
}

public struct ReproMark: Shape {
    public init() {}
    public func path(in rect: CGRect) -> Path {
        let scale = min(rect.width, rect.height) / 28
        var path = Path()
        path.move(to: CGPoint(x: 0, y: 14))
        path.addArc(center: CGPoint(x: 14, y: 14), radius: 14, startAngle: .degrees(-180),
                    endAngle: .degrees(90), clockwise: false)
        path.addLine(to: CGPoint(x: 1.5, y: 28))
        path.addQuadCurve(to: CGPoint(x: 0, y: 26.5), control: CGPoint(x: 0, y: 28))
        path.closeSubpath()
        path.move(to: CGPoint(x: 10.2, y: 8.1))
        path.addQuadCurve(to: CGPoint(x: 8.65, y: 9), control: CGPoint(x: 8.65, y: 7.2))
        path.addLine(to: CGPoint(x: 8.65, y: 19))
        path.addQuadCurve(to: CGPoint(x: 10.2, y: 19.9), control: CGPoint(x: 8.65, y: 20.8))
        path.addLine(to: CGPoint(x: 18.88, y: 14.9))
        path.addQuadCurve(to: CGPoint(x: 18.88, y: 13.1), control: CGPoint(x: 20.43, y: 14))
        path.closeSubpath()
        return path.applying(CGAffineTransform(scaleX: scale, y: scale))
    }
}

// A still illustration matching Repro's web recording panel. It is never
// presented as an audio level or animated independently of the capture.
public struct Trace: View {
    public init() {}
    public var body: some View {
        Canvas { context, size in
            let mid = size.height * 0.46
            let span = size.width * 0.29
            let amplitude = min(47, span * 0.31)
            let tau = 2 * Double.pi
            var seed = 37
            func noise() -> Double {
                seed = (seed * 16807) % 2147483647
                return Double(seed) / 2147483647
            }
            for side in 0...1 {
                var g = context
                let dir: CGFloat = side == 0 ? 1 : -1
                g.translateBy(x: side == 0 ? 0 : size.width, y: mid)
                g.scaleBy(x: dir, y: dir)
                let bounds = CGRect(x: 0, y: -mid, width: span, height: 2 * mid)
                g.fill(Path(bounds), with: .radialGradient(
                    Gradient(colors: [.coral.opacity(0.11), .clear]),
                    center: CGPoint(x: span * 0.38, y: 0), startRadius: 0, endRadius: span * 0.63))
                let color = GraphicsContext.Shading.linearGradient(Gradient(colors: [
                    Color(red: 0.5, green: 0.17, blue: 0.14), .coral, Color(red: 1, green: 0.59, blue: 0.36),
                    .coral, .coral.opacity(0.07),
                ]), startPoint: .zero, endPoint: CGPoint(x: span, y: 0))
                g.blendMode = .plusLighter
                for row in 0..<62 {
                    let u = Double(row) / 61
                    var line = Path()
                    var dots = Path()
                    for x in stride(from: 0.0, through: Double(span), by: 1.5) {
                        let t = x / span
                        let envelope = pow(sin(.pi * (0.085 + t * 0.915)), 1.35)
                        let phase = t * 1.36 + u * 0.37 + Double(side) * 0.12
                        let strand = sin(phase * tau + sin(6 * t + u) * 0.83) * (0.62 + cos(u * 4.2) * 0.2)
                        let edge = sin(tau * (2.32 * t - u * 0.52 + 0.08 * Double(side))) * 0.32
                        let ripple = cos((3.48 * t + u * 0.23) * tau) * 0.09
                        let y = envelope * amplitude * (strand + edge + ripple + (0.48 - u) * 0.75)
                        let point = CGPoint(x: x, y: y)
                        if x == 0 { line.move(to: point) } else { line.addLine(to: point) }
                        if noise() < 0.33 {
                            let diameter = noise() * 0.88 + 0.5
                            dots.addEllipse(in: CGRect(x: x, y: y + (noise() - 0.5) * 11, width: diameter, height: diameter))
                        }
                    }
                    g.opacity = 0.102 + sin(u * 12 + 2.1) * 0.05
                    g.stroke(line, with: color, lineWidth: row.isMultiple(of: 7) ? 0.76 : 0.4)
                    g.opacity = 0.38 + noise() * 0.32
                    g.fill(dots, with: color)
                }
            }
            let ticks = max(1, Int((size.width - 42) / 12))
            for i in -ticks...ticks {
                let h: CGFloat = i == 0 ? 14 : i.isMultiple(of: 10) ? 10 : i.isMultiple(of: 5) ? 6 : 3
                let x = floor(size.width / 2) + CGFloat(i * 6)
                let tick = CGRect(x: x, y: size.height - h - 19, width: 1, height: h)
                context.fill(Path(tick), with: .color(i == 0 ? .coral : .white.opacity(0.27 - 0.2 * Double(abs(i)) / Double(ticks))))
            }
            for x in [20.0, size.width - 20] {
                for y in [20.0, size.height - 23] {
                    var corner = Path()
                    corner.move(to: CGPoint(x: x, y: y + (y == 20 ? 11 : -11)))
                    corner.addLine(to: CGPoint(x: x, y: y))
                    corner.addLine(to: CGPoint(x: x + (x == 20 ? 11 : -11), y: y))
                    context.stroke(corner, with: .color(.white.opacity(0.25)), lineWidth: 0.8)
                }
            }
        }
        .accessibilityHidden(true)
    }
}

