import AVFAudio
import Foundation

/// Cuts a stream of samples into frames of exactly `size` samples and carries the remainder to the next buffer.
struct FrameSlicer: Sendable {
    let size: Int
    private var pending: [Int16] = []

    init(size: Int) {
        self.size = size
        pending.reserveCapacity(size)
    }

    mutating func append(_ samples: some Collection<Int16>) -> [[Int16]] {
        var frames: [[Int16]] = []
        var rest = samples[...]
        while !rest.isEmpty {
            let take = rest.prefix(size - pending.count)
            pending += take
            rest = rest.dropFirst(take.count)
            if pending.count == size {
                frames.append(pending)
                pending.removeAll(keepingCapacity: true)
            }
        }
        return frames
    }
}

/// 16-bit samples as little-endian bytes, the socket's audio format (docs/api.md#voice).
func pcmData(_ samples: [Int16]) -> Data {
    var data = Data(capacity: samples.count * 2)
    for sample in samples { withUnsafeBytes(of: sample.littleEndian) { data.append(contentsOf: $0) } }
    return data
}

/// Microphone buffers in the input node's format → 16 kHz mono 16-bit samples, the format the server takes
/// (docs/api.md#voice). Keeps only the first channel: with voice processing a Mac's input node has 10 channels, and the
/// first carries the processed voice. Streams: the resampler keeps its state between buffers.
final class CaptureConverter {
    static let rate = 16_000.0
    static let format = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: rate, channels: 1, interleaved: true)!

    private let converter: AVAudioConverter

    init(from input: AVAudioFormat) throws {
        guard let converter = AVAudioConverter(from: input, to: Self.format) else {
            throw AudioEngineError.unsupportedFormat(input.description)
        }
        converter.channelMap = [0]
        self.converter = converter
    }

    /// Room for what `frames` input samples at `rate` become, plus what the resampler held back from the last buffer.
    static func capacity(frames: AVAudioFrameCount, rate: Double) -> AVAudioFrameCount {
        AVAudioFrameCount((Double(frames) * Self.rate / rate).rounded(.up)) + 32
    }

    /// `capacity` is the size of each output buffer; when it is too small, the converter delivers the rest in more.
    func convert(_ buffer: AVAudioPCMBuffer, capacity: AVAudioFrameCount? = nil) throws -> [Int16] {
        let capacity = capacity ?? Self.capacity(frames: buffer.frameLength, rate: buffer.format.sampleRate)
        var samples: [Int16] = []
        var given = false
        while true {
            let output = AVAudioPCMBuffer(pcmFormat: Self.format, frameCapacity: capacity)!
            var error: NSError?
            let status = converter.convert(to: output, error: &error) { _, inputStatus in
                if given {
                    inputStatus.pointee = .noDataNow
                    return nil
                }
                given = true
                inputStatus.pointee = .haveData
                return buffer
            }
            if let error { throw error }
            samples += UnsafeBufferPointer(start: output.int16ChannelData![0], count: Int(output.frameLength))
            guard status == .haveData else { return samples }
        }
    }
}
