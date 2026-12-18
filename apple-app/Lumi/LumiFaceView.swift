import LumiKit
import SwiftUI

/// What the face shows: an expression of the call, or a playful extra over it.
enum FaceShown: Hashable {
    case expression(FaceExpression)
    case extra(FaceExtra)
}

/// Lumi's face on Talk (DESIGN.md#motion): the orb picture without eyes, and the two eyes as shapes on top. It draws
/// what it is given at `time` and nothing else; the poses and timings are those of `docs/assets/face-expressions.html`.
/// `since` is when the shown expression or extra began. `level` (0 to 1) swells the orb while Hearing and pulses it while
/// Speaking. `still` draws the shown pose at rest: no movement, no blinking (Reduce Motion). `frozen` draws the moment
/// `time - since` exactly, without easing or blinks, for screenshots.
struct LumiFaceView: View {
    let shown: FaceShown
    let since: Date
    let time: Date
    var level = 0.0
    var still = false
    var frozen = false
    /// The movement between frames, kept here so the face's animation never redraws its screen.
    @State private var motion = FaceMotion()

    var body: some View {
        let pose = motion.frame(shown, t: time.timeIntervalSince(since), now: time, level: level, mode: mode)
        GeometryReader { geometry in
            let unit = geometry.size.width / FaceGeometry.size
            ZStack {
                Image("LumiOrb")
                    .resizable()
                EyeView(eye: FaceGeometry.left, pose: pose.face.l, lid: pose.lid, unit: unit)
                EyeView(eye: FaceGeometry.right, pose: pose.face.r, lid: pose.lid, unit: unit)
            }
            .clipShape(.circle)
            .scaleEffect(pose.face.s)
            .rotationEffect(.degrees(pose.face.rot))
            .offset(y: pose.face.y * unit)
        }
        .aspectRatio(1, contentMode: .fit)
        .accessibilityHidden(true)
    }

    private var mode: FaceMotion.Mode { frozen ? .frozen : still ? .still : .live }
}

/// The icon's eyes in the orb's own coordinates: the icon's 1024 canvas cropped to the orb, a 660 square.
nonisolated enum FaceGeometry {
    struct Eye {
        let cx: Double, cy: Double, rx: Double, ry: Double, glint: Double
    }

    static let size = 660.0
    static let left = Eye(cx: 214, cy: 254, rx: 38, ry: 62, glint: 13)
    static let right = Eye(cx: 358, cy: 260, rx: 46, ry: 66, glint: 15)
    /// The outline is stroked this wide, so a closed eye is a line. The shape lies half of it inside the icon's eye,
    /// so the open eye is as big as the icon's.
    static let stroke = 8.0
    static let gradient = LinearGradient(
        colors: [
            Color(red: 0x2C / 255, green: 0x12 / 255, blue: 0x20 / 255),
            Color(red: 0x5A / 255, green: 0x24 / 255, blue: 0x40 / 255),
        ],
        startPoint: UnitPoint(x: 218 / size, y: 188 / size), endPoint: UnitPoint(x: 418 / size, y: 338 / size))
    static let light = Color(red: 1, green: 0xF7 / 255, blue: 0xE8 / 255)
}

/// One eye: two curves between its corners, one above and one below, and the point of light.
private struct EyeView: View {
    let eye: FaceGeometry.Eye
    let pose: FacePose.Eye
    let lid: Double
    let unit: Double

    var body: some View {
        let inset = FaceGeometry.stroke / 2
        let cx = eye.cx + pose.dx
        let cy = eye.cy + pose.dy
        let shape = EyeShape(
            cx: cx, cy: cy, rx: (eye.rx - inset) * pose.w, top: (eye.ry - inset) * pose.ht * lid,
            bottom: (eye.ry - inset) * pose.hb * lid)
        let opacity = clamp(pose.o)
        let ht = eye.ry * pose.ht * lid
        let glint = opacity * clamp((pose.ht * lid - 0.55) / 0.35) * clamp((pose.hb * lid - 0.3) / 0.3)
        ZStack {
            shape.fill(FaceGeometry.gradient)
            shape.stroke(
                FaceGeometry.gradient, style: StrokeStyle(lineWidth: FaceGeometry.stroke * unit, lineJoin: .round))
        }
        // Fill and outline fade as one shape.
        .compositingGroup()
        .opacity(opacity)
        // Inside the eye and as narrow as it at the ball's edge; a widened eye keeps the round glint.
        Circle()
            .fill(FaceGeometry.light)
            .frame(width: 2 * eye.glint * min(pose.w, 1) * unit, height: 2 * eye.glint * unit)
            .position(x: (cx - eye.rx * pose.w * 0.32) * unit, y: (cy - ht * 0.45) * unit)
            .clipShape(shape)
            .opacity(glint)
    }
}

/// In the orb's coordinates, scaled to the frame it is drawn in. A curve's height is in points of the 660 square;
/// a negative bottom bends it upward, which makes a smile.
nonisolated private struct EyeShape: Shape {
    let cx: Double, cy: Double, rx: Double, top: Double, bottom: Double

    func path(in rect: CGRect) -> Path {
        let unit = rect.width / FaceGeometry.size
        func point(_ x: Double, _ y: Double) -> CGPoint { CGPoint(x: rect.minX + x * unit, y: rect.minY + y * unit) }
        let left = cx - rx
        let right = cx + rx
        let up = cy - top * 4 / 3
        let down = cy + bottom * 4 / 3
        var path = Path()
        path.move(to: point(left, cy))
        path.addCurve(to: point(right, cy), control1: point(left, up), control2: point(right, up))
        path.addCurve(to: point(left, cy), control1: point(right, down), control2: point(left, down))
        path.closeSubpath()
        return path
    }
}

/// A pose of the face: each eye moved (`dx`, `dy`), widened (`w`), with the heights of its upper and lower curve in
/// units of its half height (`ht`, `hb`; 1 is open, near 0 closed) and its opacity; and the whole orb scaled,
/// turned in degrees and moved up or down.
struct FacePose {
    struct Eye {
        var dx = 0.0, dy = 0.0, w = 1.0, ht = 1.0, hb = 1.0, o = 1.0

        mutating func ease(to target: Eye, _ k: Double) {
            dx += (target.dx - dx) * k
            dy += (target.dy - dy) * k
            w += (target.w - w) * k
            ht += (target.ht - ht) * k
            hb += (target.hb - hb) * k
            o += (target.o - o) * k
        }
    }

    var l = Eye(), r = Eye(), s = 1.0, rot = 0.0, y = 0.0

    /// Both eyes changed alike, then each on its own.
    init(
        both: (inout Eye) -> Void = { _ in }, l: (inout Eye) -> Void = { _ in }, r: (inout Eye) -> Void = { _ in },
        s: Double = 1, rot: Double = 0, y: Double = 0
    ) {
        both(&self.l)
        both(&self.r)
        l(&self.l)
        r(&self.r)
        self.s = s
        self.rot = rot
        self.y = y
    }

    /// Each eye from its own function.
    init(each: (FaceGeometry.Eye) -> Eye) {
        l = each(FaceGeometry.left)
        r = each(FaceGeometry.right)
    }

    mutating func ease(to target: FacePose, _ k: Double) {
        l.ease(to: target.l, k)
        r.ease(to: target.r, k)
        s += (target.s - s) * k
        rot += (target.rot - rot) * k
        y += (target.y - y) * k
    }
}

/// The face's movement from frame to frame: easing towards each new pose, the blinks and where Waiting looks. Not
/// observed: the time that the view is given drives it.
final class FaceMotion {
    enum Mode {
        case live, still, frozen
    }

    private var current: FacePose?
    private var last: Date?
    private var shown: FaceShown?
    private var nextBlink: Date?
    private var blinkAt: Date?
    private var gaze = Gaze()

    struct Gaze {
        var x = 0.0, y = 0.0, from = -1.0, until = -1.0
    }

    func frame(_ shown: FaceShown, t: Double, now: Date, level: Double, mode: Mode) -> (face: FacePose, lid: Double) {
        if shown != self.shown {
            self.shown = shown
            gaze = Gaze()
            nextBlink = nil
            blinkAt = nil
        }
        let target = Self.pose(shown, t: max(0, t), still: mode == .still, level: level, gaze: &gaze)
        // Ease towards the target, so every change between expressions is a movement and not a cut.
        if mode == .live, var current, let last {
            // After a pause the first step counts as one frame, so the eyes ease from where they rested.
            let step = now.timeIntervalSince(last)
            current.ease(to: target, 1 - exp(-(step > 0.1 ? 1.0 / 60 : max(0, step)) / 0.07))
            self.current = current
        } else {
            current = target
        }
        last = now
        // Blinks sit on top and never run in a fixed rhythm.
        var lid = 1.0
        if mode == .live, let (least, most) = Self.blink(shown) {
            let next = nextBlink ?? now.addingTimeInterval(least * .random(in: 0..<1) + 0.6)
            nextBlink = next
            if now > next {
                blinkAt = now
                nextBlink = now.addingTimeInterval(least + .random(in: 0..<1) * (most - least))
            }
            if let blinkAt {
                let p = now.timeIntervalSince(blinkAt) / 0.16
                if p < 1 { lid = 1 - 0.96 * sin(.pi * p) } else { self.blinkAt = nil }
            }
        }
        return (current ?? target, lid)
    }

    /// Seconds between blinks, as least and most; nil for no blinks.
    private static func blink(_ shown: FaceShown) -> (Double, Double)? {
        switch shown {
        case .expression(.waiting): (2.2, 5.5)
        case .expression(.hearing): (4, 7)
        case .expression(.thinking): (3, 6)
        case .expression(.searching): (5, 9)
        case .expression(.speaking): (2.5, 5)
        case .expression(.asking): (2.5, 4)
        case .expression(.confused): (3, 5)
        default: nil
        }
    }

    /// The pose at `t` seconds after it began; `still` asks for its one resting pose.
    static func pose(_ shown: FaceShown, t: Double, still: Bool, level: Double, gaze: inout Gaze) -> FacePose {
        switch shown {
        case .expression(let expression): pose(expression, t: t, still: still, level: level, gaze: &gaze)
        case .extra(let extra): pose(extra, t: t, still: still)
        }
    }

    private static func pose(_ expression: FaceExpression, t: Double, still: Bool, level: Double, gaze: inout Gaze)
        -> FacePose
    {
        switch expression {
        case .waiting:
            if still { return FacePose() }
            if t > gaze.until || t < gaze.from {
                let home = Double.random(in: 0..<1) < 0.35
                gaze.x = home ? 0 : .random(in: -1..<1) * 34
                gaze.y = home ? 0 : .random(in: 0..<1) * 30 - 18
                gaze.from = t
                gaze.until = t + 1.2 + .random(in: 0..<1) * 2.6
            }
            let (x, y) = (gaze.x, gaze.y)
            return FacePose(both: {
                $0.dx = x
                $0.dy = y
            })
        case .hearing:
            return FacePose(both: { $0 = .init(dy: -4, w: 1.12, ht: 1.16, hb: 1.12) }, s: still ? 1 : 1 + 0.035 * level)
        case .thinking:
            let dx = 26 + (still ? 0 : 5 * sin(t * 0.9))
            let dy = -30 + (still ? 0 : 4 * cos(t * 0.7))
            return FacePose(both: {
                $0.dx = dx
                $0.dy = dy
            })
        case .searching:
            let x = t.truncatingRemainder(dividingBy: 1.4)
            let p = x < 1.15 ? x / 1.15 : 1 - ease((x - 1.15) / 0.25)
            return FacePose(both: { $0 = .init(dx: still ? 18 : -34 + 68 * p, dy: 8, ht: 0.8, hb: 0.95) })
        case .working:
            let glances = [-10.0, 8, -4, 12, 0]
            let dx = still ? 0 : glances[Int(t / 0.34) % 5]
            return FacePose(both: { $0 = .init(dx: dx, dy: 24, ht: 0.42, hb: 0.75) }, y: still ? 0 : 2 * sin(t * 8))
        case .speaking:
            let v = still ? 0 : level
            return FacePose(
                both: {
                    $0.ht = 1 - 0.14 * v
                    $0.hb = 1 - 0.05 * v
                }, s: 1 + 0.055 * v)
        case .asking:
            return FacePose(
                both: {
                    $0.w = 1.1
                    $0.ht = 1.12
                    $0.hb = 1.1
                }, l: { $0.dy = -10 }, r: { $0.dy = 4 },
                rot: -7 + (still ? 0 : sin(t * 1.3)))
        case .saved:
            return FacePose(
                both: {
                    $0.ht = 0.74
                    $0.hb = -0.3
                }, s: 1.03, y: still ? 0 : -12 * sin(.pi * clamp(t / 0.45)))
        case .interrupted:
            if !still && t < 0.14 {
                return FacePose(both: {
                    $0.ht = 0.04
                    $0.hb = 0.04
                })
            }
            return FacePose(both: { $0 = .init(dy: -6, w: 1.2, ht: 1.3, hb: 1.24) })
        case .confused:
            let dx = still ? 0 : 20 * sign(sin(t * 2.6))
            return FacePose(
                both: { $0.dx = dx },
                l: {
                    $0.w = 1.18
                    $0.ht = 1.22
                    $0.hb = 1.15
                    $0.dy = -8
                },
                r: {
                    $0.w = 0.95
                    $0.ht = 0.38
                    $0.hb = 0.72
                    $0.dy = 6
                }, rot: 6)
        case .dizzy:
            // One turn of the prototype's roll, then its resting pose: half closed.
            let a = t * 7
            if still || a >= 2 * .pi {
                return FacePose(
                    both: {
                        $0.ht = 0.5
                        $0.hb = 0.8
                    },
                    l: {
                        $0.dx = -8
                        $0.dy = 10
                    },
                    r: {
                        $0.dx = 8
                        $0.dy = -6
                    })
            }
            return FacePose(
                both: {
                    $0.ht = 0.82
                    $0.hb = 0.9
                },
                l: {
                    $0.dx = 16 * cos(a)
                    $0.dy = 16 * sin(a)
                },
                r: {
                    $0.dx = -16 * cos(a)
                    $0.dy = 16 * sin(a)
                }, rot: 3 * sin(t * 2))
        case .muted:
            return FacePose(both: { $0 = .init(dy: 6, ht: 0.07, hb: 0.07) })
        case .asleep:
            return FacePose(both: { $0 = .init(dy: 10, ht: -0.3, hb: 0.66) }, s: still ? 1 : 1 + 0.012 * sin(t * 1.3))
        }
    }

    private static func pose(_ extra: FaceExtra, t: Double, still: Bool) -> FacePose {
        switch extra {
        case .eyeRoll:
            if still {
                return FacePose(both: {
                    $0.dx = 16
                    $0.dy = -46
                    $0.ht = 0.9
                })
            }
            let a = 2 * .pi * ease(t / 1.15)
            return FacePose(both: {
                $0.dx = 34 * sin(a)
                $0.dy = -28 * (1 - cos(a))
                $0.ht = 0.9
            })
        case .aroundTheGlobe:
            let angle = still ? 0.9 : 2 * .pi * ease(t / 1.7)
            return FacePose(each: { turned($0, angle) })
        case .overTheTop:
            let angle = still ? -0.7 : -2 * .pi * ease(t / 1.5)
            return FacePose(each: { tipped($0, angle) })
        case .peekaboo:
            if still { return FacePose(each: { tipped($0, 1.15) }) }
            let down = t < 1.2 ? 1.85 * ease(t / 0.6) : 1.85 * (1 - ease((t - 1.2) / 0.22))
            let wide = t > 1.4 ? 1.22 - 0.22 * ease((t - 1.7) / 0.5) : 1
            return FacePose(each: {
                var eye = tipped($0, down)
                eye.w = wide
                eye.ht *= wide
                eye.hb *= wide
                return eye
            })
        case .crossEyed:
            let k = still ? 1 : t < 1.3 ? ease(t / 0.45) : 1 - ease((t - 1.3) / 0.15)
            let shake = !still && t > 1.3 ? 10 * sin((t - 1.3) * 40) * (1 - ease((t - 1.3) / 0.5)) : 0
            return FacePose(
                both: { $0.w = 1 + 0.06 * k },
                l: {
                    $0.dx = 26 * k + shake
                    $0.dy = 8 * k
                },
                r: {
                    $0.dx = -24 * k + shake
                    $0.dy = 4 * k
                })
        case .doubleTake:
            if still { return FacePose(both: { $0 = .init(dx: -38, w: 1.18, ht: 1.25, hb: 1.2) }) }
            if t < 0.35 { return FacePose(both: { $0.dx = -30 }) }
            if t < 0.75 { return FacePose() }
            if t < 1.6 { return FacePose(both: { $0 = .init(dx: -40, dy: -4, w: 1.2, ht: 1.3, hb: 1.24) }, rot: -4) }
            return FacePose()
        case .giggle:
            return FacePose(
                both: {
                    $0.ht = 0.74
                    $0.hb = -0.3
                }, rot: still ? 0 : 3 * sin(t * 17), y: still ? 0 : -5 * abs(sin(t * 17)))
        case .noddingOff:
            if still {
                return FacePose(both: {
                    $0.ht = 0.22
                    $0.hb = 0.8
                    $0.dy = 16
                })
            }
            if t < 2.3 {
                let k = ease(t / 2.2)
                return FacePose(
                    both: {
                        $0.ht = 1 - 0.85 * k
                        $0.hb = 1 - 0.25 * k
                        $0.dy = 20 * k
                    }, rot: 5 * k)
            }
            return FacePose(both: { $0 = .init(dy: -6, w: 1.14, ht: 1.24, hb: 1.16) })
        case .shy:
            let peek = !still && t > 1.2 && t < 1.7
            return FacePose(
                both: { $0 = .init(dx: peek ? 6 : 30, dy: peek ? 10 : 26, ht: peek ? 0.8 : 0.55, hb: 0.9) }, rot: 6)
        case .wink:
            if still || (t > 0.12 && t < 0.75) {
                return FacePose(
                    r: {
                        $0.ht = 0.74
                        $0.hb = -0.3
                    }, rot: 4)
            }
            return FacePose(rot: 4 * ease(t / 0.12) * (t < 0.75 ? 1 : 0))
        }
    }

    /// The ball's radius: the eyes are painted on it.
    private static let radius = FaceGeometry.size / 2

    /// An eye squashed towards the rim fades, and is gone before it is flatter than half its height: a flat dark
    /// oval on the rim reads as something other than an eye.
    private static func fade(_ squash: Double) -> Double { clamp((squash - 0.5) * 4) }

    /// The eye with the ball turned sideways by `angle` around its upright axis; on the far side it is hidden.
    private static func turned(_ eye: FaceGeometry.Eye, _ angle: Double) -> FacePose.Eye {
        let r = (radius * radius - pow(eye.cy - radius, 2)).squareRoot()
        let a0 = asin((eye.cx - radius) / r)
        let c = cos(a0 + angle)
        let w = max(0.02, c) / cos(a0)
        return .init(dx: radius + r * sin(a0 + angle) - eye.cx, w: w, o: fade(w))
    }

    /// The eye with the ball tipped forwards by `angle` around its level axis.
    private static func tipped(_ eye: FaceGeometry.Eye, _ angle: Double) -> FacePose.Eye {
        let r = (radius * radius - pow(eye.cx - radius, 2)).squareRoot()
        let a0 = asin((eye.cy - radius) / r)
        let c = cos(a0 + angle)
        let k = max(0.02, c) / cos(a0)
        return .init(dy: radius + r * sin(a0 + angle) - eye.cy, ht: k, hb: k, o: fade(k))
    }
}

private func clamp(_ x: Double, _ low: Double = 0, _ high: Double = 1) -> Double { min(high, max(low, x)) }

/// Smoothstep from 0 to 1.
private func ease(_ x: Double) -> Double {
    let x = clamp(x)
    return x * x * (3 - 2 * x)
}

private func sign(_ x: Double) -> Double { x > 0 ? 1 : x < 0 ? -1 : 0 }
