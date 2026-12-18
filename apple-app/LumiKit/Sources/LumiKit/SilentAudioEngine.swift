import Foundation

/// The engine in the simulator: no `AVAudioEngine`, no microphone, no audio session. Voice processing in the simulator
/// hung the Mac's audio for every program (docs/voice.md#apple-audio). It gives no frames and plays by the clock, with
/// the playback accounting of `AudioEngine`, so every screen and state of Talk can still be shown.
@MainActor public final class SilentAudioEngine: VoiceEngine {
    public private(set) var frames: AsyncStream<Data>
    public private(set) var events: AsyncStream<AudioEngineEvent>

    private var frameSink: AsyncStream<Data>.Continuation
    private var eventSink: AsyncStream<AudioEngineEvent>.Continuation
    private var queue = PlaybackQueue(rate: 24_000)
    private var startedAt: ContinuousClock.Instant?
    private let now: () -> ContinuousClock.Instant

    /// `now` is the clock it plays by; a test passes its own.
    public init(now: @escaping () -> ContinuousClock.Instant = { .now }) {
        self.now = now
        (frames, frameSink) = AsyncStream.makeStream()
        (events, eventSink) = AsyncStream.makeStream(bufferingPolicy: .unbounded)
    }

    deinit {
        frameSink.finish()
        eventSink.finish()
    }

    public func start(outputSampleRate: Double) async throws {
        guard startedAt == nil else { return }
        queue = PlaybackQueue(rate: outputSampleRate)
        _ = queue.attach(now: 0)
        startedAt = now()
        frameSink.finish()
        (frames, frameSink) = AsyncStream.makeStream()
        eventSink.finish()
        (events, eventSink) = AsyncStream.makeStream(bufferingPolicy: .unbounded)
    }

    public func stop() {
        startedAt = nil
        frameSink.finish()
    }

    public func forgetResponses() {
        queue.forget()
    }

    public func play(_ frame: Data) {
        guard startedAt != nil, let audio = ServerAudio(frame), !audio.samples.isEmpty else { return }
        let time = sampleTime()
        queue.fold(at: time)
        _ = queue.add(response: audio.response, samples: audio.samples, now: time)
    }

    public func finishedPlayback(response: UInt32) -> Double? {
        queue.finish(response: response, at: sampleTime())
    }

    public func dropPlayback(response: UInt32) -> Double? {
        queue.drop(response: response, at: sampleTime())?.playedMs
    }

    public func playSound(_ sound: SaveSound) {}

    /// Tells what a real engine would, such as an interruption by a call, to show its screen.
    public func simulate(_ event: AudioEngineEvent) {
        if case .stopped = event { stop() }
        eventSink.yield(event)
    }

    private func sampleTime() -> Int64 {
        guard let startedAt else { return 0 }
        return Int64(((now() - startedAt) / .seconds(1)) * queue.rate)
    }
}
