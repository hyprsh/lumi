import Foundation

/// The short sound for a `memory` event during a voice session (docs/voice.md#save-sound): two rising tones for a
/// saved, updated or shared memory, two falling tones for a deleted one. The same tones as the browser page.
public enum SaveSound: Equatable, Sendable {
    case saved
    case deleted

    static let rate = 48_000.0

    public init(_ change: MemoryChange) {
        switch change {
        case .saved, .updated, .shared: self = .saved
        case .deleted: self = .deleted
        }
    }

    /// Two tones of 70 ms, the second 80 ms after the first, at a peak of 0.15 with 10 ms fades so they never click.
    func samples(rate: Double) -> [Float] {
        let (first, second) = self == .saved ? (660.0, 880.0) : (880.0, 660.0)
        var samples = [Float](repeating: 0, count: Int(rate * 0.15))
        for (frequency, start) in [(first, 0.0), (second, 0.08)] {
            let offset = Int(rate * start)
            let count = Int(rate * 0.07)
            let fade = rate * 0.01
            for i in 0..<count {
                let gain = 0.15 * min(Double(i) / fade, Double(count - i) / fade, 1)
                samples[offset + i] += Float(gain * sin(2 * .pi * frequency * Double(i) / rate))
            }
        }
        return samples
    }
}

/// How loud 16-bit PCM is, from 0 to 1, for the orb: one level per window of samples (100 ms), so the screen redraws a
/// few times a second, not for every frame. On a scale of 50 dB below full scale: silence is 0, a full-scale sine 1.
struct LevelMeter: Sendable {
    let window: Int
    private var sum = 0.0
    private var count = 0

    init(rate: Double, window: Duration = .milliseconds(100)) {
        self.window = Int(rate * (window / .seconds(1)))
    }

    /// Takes little-endian samples; returns the level of each window they completed.
    mutating func add(_ pcm: Data) -> [Double] {
        var levels: [Double] = []
        pcm.withUnsafeBytes { bytes in
            for index in stride(from: 0, to: bytes.count - 1, by: 2) {
                let sample = Double(Int16(littleEndian: bytes.loadUnaligned(fromByteOffset: index, as: Int16.self)))
                sum += sample * sample
                count += 1
                if count == window {
                    levels.append(Self.level(meanSquare: sum / Double(count)))
                    sum = 0
                    count = 0
                }
            }
        }
        return levels
    }

    mutating func reset() {
        sum = 0
        count = 0
    }

    /// A sine's peak is √2 times its RMS, so a full-scale sine is 0 dB.
    static func level(meanSquare: Double) -> Double {
        let peak = (meanSquare * 2).squareRoot() / 32768
        guard peak > 0 else { return 0 }
        return min(max((20 * log10(peak) + 50) / 50, 0), 1)
    }
}
