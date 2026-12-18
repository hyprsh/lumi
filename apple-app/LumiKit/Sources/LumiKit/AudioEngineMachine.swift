/// What the audio engine tells its caller (docs/app.md#project).
public enum AudioEngineEvent: Equatable, Sendable {
    public enum StopReason: Equatable, Sendable {
        /// The interruption ended without the system's recommendation to resume.
        case interrupted
        /// Starting again failed, or the microphone failed.
        case failed(String)
    }

    /// A call or another app took the audio. Stopped until the interruption ends.
    case interrupted
    /// Running again after an interruption.
    case resumed
    /// Started again with the current devices and formats (AirPods, a format change, a media services reset). The reply
    /// goes on where it was heard.
    case restarted
    /// Stopped for good: `frames` ended and the session is inactive. `start()` again to go on.
    case stopped(StopReason)
    /// The engine stopped for good while a response played: what of it was heard. Nothing more of it plays.
    case playbackDropped(response: UInt32, playedMs: Double)
}

/// The engine's life cycle without hardware: fed with what happened, it returns what to do. Every start of the
/// hardware is a new `life`; what comes back from an asynchronous start or the microphone names its life and is ignored
/// when that life is over. One start at a time: a restart asked for meanwhile runs once after it.
struct AudioEngineMachine: Sendable {
    enum State: Equatable, Sendable {
        case stopped
        case starting
        case running
        case interrupted
    }

    enum Input: Equatable, Sendable {
        /// The caller's `start()`, after the microphone was allowed.
        case start
        /// The caller's `stop()`.
        case stop
        /// The hardware of this life runs.
        case started(life: Int)
        /// Starting this life failed, or its microphone failed.
        case failed(life: Int, String)
        case interruptionBegan
        case interruptionEnded(shouldResume: Bool)
        /// A device came or went, the format changed, or media services were reset: new hardware is needed.
        case restart
    }

    enum Effect: Equatable, Sendable {
        /// Stop the hardware; the playback queue detaches where it was heard.
        case tearDown
        /// Set up and activate the session, then start new hardware as this life and attach the queue.
        case startEngine(life: Int)
        /// End the responses still playing or waiting, each with `playbackDropped`.
        case reportDrops
        /// End `frames` and deactivate the session.
        case finish
        case emit(AudioEngineEvent)
    }

    private(set) var state = State.stopped
    private(set) var life = 0
    private var restartAgain = false
    /// What to tell the caller once the start in flight runs: nil for the caller's own start.
    private var onStarted: AudioEngineEvent?

    mutating func handle(_ input: Input) -> [Effect] {
        switch (input, state) {
        case (.start, .stopped), (.start, .interrupted):
            return begin(nil)
        case (.stop, .stopped):
            life += 1
            return []
        case (.stop, _):
            life += 1
            state = .stopped
            return [.tearDown, .finish]
        case (.started(let started), .starting) where started == life:
            if restartAgain {
                restartAgain = false
                return [.tearDown] + begin(onStarted)
            }
            state = .running
            return onStarted.map { [.emit($0)] } ?? []
        case (.failed(let failed, let message), .starting) where failed == life,
            (.failed(let failed, let message), .running) where failed == life:
            life += 1
            state = .stopped
            return [.tearDown, .reportDrops, .finish, .emit(.stopped(.failed(message)))]
        case (.interruptionBegan, .starting), (.interruptionBegan, .running):
            life += 1
            state = .interrupted
            return [.tearDown, .reportDrops, .emit(.interrupted)]
        case (.interruptionEnded(true), .interrupted):
            return begin(.resumed)
        case (.interruptionEnded(false), .interrupted):
            state = .stopped
            return [.finish, .emit(.stopped(.interrupted))]
        case (.restart, .running):
            return [.tearDown] + begin(.restarted)
        case (.restart, .starting):
            restartAgain = true
            return []
        default:
            // Among them an interruption's end without its beginning: the caller can start again.
            return []
        }
    }

    private mutating func begin(_ event: AudioEngineEvent?) -> [Effect] {
        life += 1
        state = .starting
        restartAgain = false
        onStarted = event
        return [.startEngine(life: life)]
    }
}
