import AVFAudio
import Foundation

public enum AudioEngineError: Error, Equatable, Sendable {
    case microphoneDenied
    /// `start()` was called while a start waits.
    case alreadyStarting
    /// The system did not activate the audio session.
    case sessionNotActivated
    /// No microphone, or one the converter cannot read.
    case unsupportedFormat(String)
}

/// What the Talk model uses of the audio engine: `AudioEngine` on a device, `SilentAudioEngine` in the simulator, a fake
/// in tests.
@MainActor public protocol VoiceEngine: AnyObject {
    /// The microphone of the current start; read it after `start()` returned or threw `CancellationError`.
    var frames: AsyncStream<Data> { get }
    /// What happens to the current start, a new stream with each start, so events of an earlier one never reach it.
    var events: AsyncStream<AudioEngineEvent> { get }
    func start(outputSampleRate: Double) async throws
    func stop()
    func forgetResponses()
    func play(_ frame: Data)
    func finishedPlayback(response: UInt32) -> Double?
    func dropPlayback(response: UInt32) -> Double?
    /// Mixed over the speech, outside the playback reports.
    func playSound(_ sound: SaveSound)
}

/// Microphone and speech playback for a voice session (docs/voice.md#apple-audio): one `AVAudioEngine` with voice
/// processing, so the echo canceller hears what Lumi says. `frames` delivers the microphone as the server takes it,
/// `play` takes the server's audio, `events` tells about interruptions and restarts. The engine gives timing and frames;
/// `TalkModel` talks to the socket.
///
/// Each start of the hardware (the first, a restart, a resume) builds a new engine and player and sets up the session;
/// the life cycle is `AudioEngineMachine`, the playback accounting `PlaybackQueue` and `PlayerClock`.
@MainActor public final class AudioEngine: VoiceEngine {
    /// The microphone of the current start, a new stream for each `start()` (read it after `start()` returned): 20 ms
    /// frames of 16 kHz mono 16-bit little-endian PCM, as the browser page sends. Keeps the newest second when nobody
    /// reads; ends when the engine stops for good.
    public private(set) var frames: AsyncStream<Data>
    /// A new stream for each `start()`, made with its `frames`.
    public private(set) var events: AsyncStream<AudioEngineEvent>

    private let permission: @Sendable () async -> Bool
    private var frameSink: AsyncStream<Data>.Continuation
    private var eventSink: AsyncStream<AudioEngineEvent>.Continuation
    private var hardware: (engine: AVAudioEngine, player: AVAudioPlayerNode)?
    /// Plays the save sound beside the speech.
    private var effects: AVAudioPlayerNode?
    /// A save sound that came while the hardware restarted, played once it runs.
    private var pendingSound: SaveSound?
    private var machine = AudioEngineMachine()
    private var queue = PlaybackQueue(rate: 24_000)
    private var clock = PlayerClock()
    /// Seconds from rendering to the speaker, read at each start.
    private var outputLatency = 0.0
    private var asking = false
    private var startTask: Task<Void, Never>?
    private var startError: (any Error)?
    private nonisolated(unsafe) var observers: [any NSObjectProtocol] = []

    /// `permission` asks for the microphone; a test passes its own answer.
    public init(
        permission: @escaping @Sendable () async -> Bool = { await AVAudioApplication.requestRecordPermission() }
    ) {
        self.permission = permission
        (frames, frameSink) = AsyncStream.makeStream(bufferingPolicy: .bufferingNewest(50))
        (events, eventSink) = AsyncStream.makeStream(bufferingPolicy: .unbounded)
        observe()
    }

    deinit {
        for observer in observers { NotificationCenter.default.removeObserver(observer) }
        frameSink.finish()
        eventSink.finish()
    }

    public var isRunning: Bool { machine.state == .running }

    /// Asks for the microphone (the system asks the user only the first time), sets up the session and starts.
    /// `outputSampleRate` is the socket's `ready.outputSampleRate`, fixed for the session, so start after `ready`; a
    /// new rate needs a stop and a start. Forgets the responses of the last socket session. Throws `microphoneDenied`,
    /// `alreadyStarting` while a start waits, `CancellationError` when `stop()` came meanwhile, or why the start failed.
    public func start(outputSampleRate: Double = 24_000) async throws {
        guard machine.state == .stopped || machine.state == .interrupted else {
            if machine.state == .starting { throw AudioEngineError.alreadyStarting }
            return
        }
        guard !asking else { throw AudioEngineError.alreadyStarting }
        asking = true
        defer { asking = false }
        let life = machine.life
        guard await permission() else { throw AudioEngineError.microphoneDenied }
        guard life == machine.life else { throw CancellationError() }
        queue = PlaybackQueue(rate: outputSampleRate)
        frameSink.finish()
        (frames, frameSink) = AsyncStream.makeStream(bufferingPolicy: .bufferingNewest(50))
        eventSink.finish()
        (events, eventSink) = AsyncStream.makeStream(bufferingPolicy: .unbounded)
        startError = nil
        apply(.start)
        while machine.state == .starting, let task = startTask {
            await task.value
            if task == startTask { break }
        }
        guard isRunning else { throw startError ?? CancellationError() }
    }

    public func stop() {
        apply(.stop)
    }

    /// A new voice socket numbers its responses from 1 again: forgets them and silences what is queued, without a
    /// report. `start()` forgets them too.
    public func forgetResponses() {
        queue.forget()
        silence()
    }

    /// Plays a binary frame of the voice socket. Audio of an ended response is ignored; while the hardware restarts it
    /// waits in order.
    public func play(_ frame: Data) {
        guard machine.state != .stopped, let audio = ServerAudio(frame), !audio.samples.isEmpty else { return }
        let now = playerTime()
        queue.fold(at: now - latency)
        schedule(queue.add(response: audio.response, samples: audio.samples, now: now))
    }

    /// Poll after `response.end`: nil while its audio is still to be heard (or the hardware restarts), then once the
    /// milliseconds heard, for `playback { finished: true }`. Nil for a response that ended before.
    public func finishedPlayback(response: UInt32) -> Double? {
        queue.finish(response: response, at: heardTime())
    }

    /// Barge-in: ends `response`, so its late frames are ignored, and unschedules its queued audio at once (what is
    /// already in the output buffer still plays out). Returns the milliseconds of it that were heard, once; nil when it
    /// ended before.
    public func dropPlayback(response: UInt32) -> Double? {
        guard let dropped = queue.drop(response: response, at: heardTime()) else { return nil }
        if dropped.onPlayer { silence() }
        return dropped.playedMs
    }

    /// Plays the save sound now, mixed over the speech without stopping it. While the hardware restarts or the audio
    /// is interrupted, the newest one waits and plays once it runs again; nothing after a stop.
    public func playSound(_ sound: SaveSound) {
        guard machine.state != .stopped else { return }
        guard machine.state == .running, let effects, hardware?.engine.isRunning == true else {
            pendingSound = sound
            return
        }
        let samples = sound.samples(rate: SaveSound.rate)
        let format = AVAudioFormat(standardFormatWithSampleRate: SaveSound.rate, channels: 1)!
        let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(samples.count))!
        buffer.frameLength = buffer.frameCapacity
        for (i, sample) in samples.enumerated() { buffer.floatChannelData![0][i] = sample }
        effects.scheduleBuffer(buffer)
    }

    // MARK: Life cycle

    private func apply(_ input: AudioEngineMachine.Input) {
        for effect in machine.handle(input) {
            switch effect {
            case .tearDown: tearDown()
            case .startEngine(let life): startTask = Task { await startLife(life) }
            case .reportDrops:
                for dropped in queue.dropAll(at: heardTime()) {
                    eventSink.yield(.playbackDropped(response: dropped.response, playedMs: dropped.playedMs))
                }
            case .finish:
                pendingSound = nil
                frameSink.finish()
                deactivateSession()
            case .emit(let event): eventSink.yield(event)
            }
        }
    }

    private func startLife(_ life: Int) async {
        do {
            try await activateSession()
            guard life == machine.life else {
                // A stop came while the session activated, and it deactivated before: once more.
                if machine.state == .stopped { deactivateSession() }
                return
            }
            try startHardware(life: life)
        } catch {
            if life == machine.life { startError = error }
            return apply(.failed(life: life, String(describing: error)))
        }
        apply(.started(life: life))
        if isRunning, let sound = pendingSound {
            pendingSound = nil
            playSound(sound)
        }
    }

    private func activateSession() async throws {
        #if os(iOS)
            let session = AVAudioSession.sharedInstance()
            // The speaker, not the receiver, for hands-free talk; AirPods through the hands-free profile.
            try session.setCategory(.playAndRecord, mode: .voiceChat, options: [.defaultToSpeaker, .allowBluetoothHFP])
            guard try await session.activate(options: []) else { throw AudioEngineError.sessionNotActivated }
        #endif
    }

    private func deactivateSession() {
        #if os(iOS)
            // Lets music that the session interrupted play on. A failure leaves the session active until another app
            // takes it, which no caller could change.
            AVAudioSession.sharedInstance().deactivate(options: .notifyOthersOnDeactivation) { _, _ in }
        #endif
    }

    // MARK: Hardware

    /// Voice processing first: it can change the input's channel count, so formats are read after it.
    private func startHardware(life: Int) throws {
        let engine = AVAudioEngine()
        let player = AVAudioPlayerNode()
        hardware = (engine, player)
        let input = engine.inputNode
        try input.setVoiceProcessingEnabled(true)
        let format = input.outputFormat(forBus: 0)
        guard format.sampleRate > 0, format.channelCount > 0 else {
            throw AudioEngineError.unsupportedFormat(format.description)
        }
        let capture = Capture(
            converter: try CaptureConverter(from: format), frameSamples: 320, sink: frameSink,
            failed: { [weak self] message in Task { @MainActor in self?.apply(.failed(life: life, message)) } })
        try input.installAudioTap(onBus: 0, bufferSize: 1024, format: format) { buffer, _ in capture.receive(buffer) }
        engine.attach(player)
        try engine.connectNode(
            player, to: engine.mainMixerNode,
            format: AVAudioFormat(standardFormatWithSampleRate: queue.rate, channels: 1))
        let effects = AVAudioPlayerNode()
        self.effects = effects
        engine.attach(effects)
        try engine.connectNode(
            effects, to: engine.mainMixerNode,
            format: AVAudioFormat(standardFormatWithSampleRate: SaveSound.rate, channels: 1))
        engine.prepare()
        try engine.start()
        try player.playAudio()
        try effects.playAudio()
        outputLatency = engine.outputNode.presentationLatency
        clock.started(at: hostSeconds())
        schedule(queue.attach(now: 0))
    }

    private func tearDown() {
        queue.detach(at: heardTime())
        if let (engine, player) = hardware {
            // A start that failed early never attached the player, and a node without an engine must not be stopped.
            if player.engine != nil { player.stop() }
            if let effects, effects.engine != nil { effects.stop() }
            engine.inputNode.removeTap(onBus: 0)
            engine.stop()
        }
        hardware = nil
        effects = nil
    }

    /// Unschedules everything on the player; what is still queued and not dropped is scheduled again from now.
    private func silence() {
        guard let (engine, player) = hardware, queue.attached else { return }
        queue.detach(at: heardTime())
        // The hardware stopped by itself and its restart is on the way: that attaches the queue again.
        guard engine.isRunning else { return }
        player.stop()
        do {
            try player.playAudio()
        } catch {
            return apply(.failed(life: machine.life, String(describing: error)))
        }
        clock.started(at: hostSeconds())
        schedule(queue.attach(now: 0))
    }

    private func schedule(_ chunks: [PlaybackQueue.Scheduled]) {
        guard let player = hardware?.player else { return }
        let format = AVAudioFormat(standardFormatWithSampleRate: queue.rate, channels: 1)!
        for (start, samples) in chunks {
            let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(samples.count))!
            buffer.frameLength = buffer.frameCapacity
            for (i, sample) in samples.enumerated() { buffer.floatChannelData![0][i] = Float(sample) / 32768 }
            player.scheduleBuffer(buffer, at: AVAudioTime(sampleTime: start, atRate: queue.rate))
        }
    }

    /// The player's sample time now: read from the player while it renders, else frozen where it stopped.
    private func playerTime() -> Int64 {
        let now = hostSeconds()
        if let player = hardware?.player, let node = player.lastRenderTime, node.isSampleTimeValid,
            node.isHostTimeValid,
            let time = player.playerTime(forNodeTime: node)
        {
            clock.rendered(sample: time.sampleTime, at: AVAudioTime.seconds(forHostTime: node.hostTime))
        } else {
            clock.stalled(at: now)
        }
        return clock.sample(at: now, rate: queue.rate)
    }

    private var latency: Int64 { Int64(outputLatency * queue.rate) }

    /// The player's sample time leaving the speaker: rendered audio reaches the ear after the output latency.
    private func heardTime() -> Int64 {
        max(playerTime() - latency, 0)
    }

    // MARK: Notifications

    /// Delivered on the posting thread (`queue: nil`): the engine is never stopped or started inside a notification,
    /// which `AVAudioEngine.h` warns can deadlock. Its time and engine are read there, the work hops to the main actor.
    private func observe() {
        let center = NotificationCenter.default
        let on = {
            [weak self]
            (name: Notification.Name, input: @escaping @Sendable (Notification) -> AudioEngineMachine.Input?) in
            center.addObserver(forName: name, object: nil, queue: nil) { notification in
                guard let input = input(notification) else { return }
                let at = hostSeconds()
                let engine =
                    name == .AVAudioEngineConfigurationChange
                    ? (notification.object as AnyObject?).map(ObjectIdentifier.init) : nil
                Task { @MainActor in self?.notified(input, at: at, engine: engine) }
            }
        }
        observers.append(on(.AVAudioEngineConfigurationChange) { _ in AudioEngineMachine.Input.restart })
        #if os(iOS)
            observers.append(on(AVAudioSession.didBecomeInactiveNotification) { Self.interruption($0) })
            observers.append(on(AVAudioSession.resumptionRecommendationNotification) { Self.resumption($0) })
            observers.append(on(AVAudioSession.routeChangeNotification) { Self.routeChange($0) })
            observers.append(on(AVAudioSession.mediaServicesWereResetNotification) { _ in .restart })
        #endif
    }

    private func notified(_ input: AudioEngineMachine.Input, at: Double, engine: ObjectIdentifier?) {
        // A configuration change counts only from the running engine and only when it stopped it: enabling voice
        // processing during a start can post one too.
        if let engine {
            guard let current = hardware?.engine, engine == ObjectIdentifier(current), !current.isRunning,
                machine.state == .running
            else { return }
        }
        // If the hardware stopped, it stopped no later than this.
        clock.stalled(at: at)
        apply(input)
    }

    #if os(iOS)
        /// The system took the session, for a call or another app. Our own deactivation is not one.
        private nonisolated static func interruption(_ notification: Notification) -> AudioEngineMachine.Input? {
            let context =
                notification.userInfo?[AVAudioSession.deactivationContextKey] as? AVAudioSession.DeactivationContext
            return context?.source == .system ? .interruptionBegan : nil
        }

        private nonisolated static func resumption(_ notification: Notification) -> AudioEngineMachine.Input? {
            guard
                let context = notification.userInfo?[AVAudioSession.resumptionContextKey]
                    as? AVAudioSession.ResumptionContext
            else { return nil }
            return .interruptionEnded(shouldResume: context.recommendation == .shouldResume)
        }

        /// A device came or went, such as AirPods: restart with its formats.
        private nonisolated static func routeChange(_ notification: Notification) -> AudioEngineMachine.Input? {
            guard let raw = notification.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt else { return nil }
            let reason = AVAudioSession.RouteChangeReason(rawValue: raw)
            return reason == .newDeviceAvailable || reason == .oldDeviceUnavailable ? .restart : nil
        }
    #endif
}

private func hostSeconds() -> Double {
    AVAudioTime.seconds(forHostTime: mach_absolute_time())
}

/// The microphone path of one start, used only on the tap's thread, one buffer at a time.
private final class Capture: @unchecked Sendable {
    private let converter: CaptureConverter
    private var slicer: FrameSlicer
    private let sink: AsyncStream<Data>.Continuation
    private let failed: @Sendable (String) -> Void
    private var broken = false

    init(
        converter: CaptureConverter, frameSamples: Int, sink: AsyncStream<Data>.Continuation,
        failed: @escaping @Sendable (String) -> Void
    ) {
        self.converter = converter
        slicer = FrameSlicer(size: frameSamples)
        self.sink = sink
        self.failed = failed
    }

    /// A conversion error stops the microphone for good: reported once, so the engine stops instead of running deaf.
    func receive(_ buffer: AVReadOnlyAudioPCMBuffer) {
        guard !broken else { return }
        do {
            let samples = try converter.convert(AVAudioPCMBuffer(copying: buffer))
            for frame in slicer.append(samples) { sink.yield(pcmData(frame)) }
        } catch {
            broken = true
            failed(String(describing: error))
        }
    }
}
