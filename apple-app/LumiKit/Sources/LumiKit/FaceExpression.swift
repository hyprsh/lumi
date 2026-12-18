import Foundation

/// What Lumi's face on Talk shows (DESIGN.md#motion): one expression for the state of the call, and at times a playful
/// extra that plays once over it. The poses are the app's; this file only decides which one, with time as a value.
public enum FaceExpression: String, CaseIterable, Sendable {
    case waiting, hearing, thinking, searching, working, speaking, asking, saved, interrupted, confused, dizzy, muted,
        asleep

    /// The tools that read, as against those that do something: their face is Searching, the others' Working.
    public static let searchTools: Set<String> = ["web_search", "web_fetch", "search_memory", "search_conversations"]

    /// The expressions an extra may play over.
    public var carriesExtras: Bool { [.waiting, .thinking, .searching, .working].contains(self) }

    /// Seconds the short reactions last. Saved and Interrupted from the prototype; Confused as in its sample call.
    static let savedSeconds = 1.6
    static let interruptedSeconds = 0.8
    static let confusedSeconds = 2.6
}

public enum FaceExtra: String, CaseIterable, Sendable {
    case peekaboo, noddingOff, aroundTheGlobe, eyeRoll, wink, overTheTop, crossEyed, doubleTake, giggle, shy

    /// Seconds it plays, from the prototype.
    public var duration: Double {
        switch self {
        case .peekaboo: 2.4
        case .noddingOff: 3.2
        case .aroundTheGlobe: 1.9
        case .eyeRoll: 1.3
        case .wink: 1.0
        case .overTheTop: 1.7
        case .crossEyed: 1.9
        case .doubleTake: 2.0
        case .giggle: 1.6
        case .shy: 2.2
        }
    }

    /// The other five need a signal about what was said, which the voice socket does not send: only the debug gallery
    /// plays them.
    public var hasTrigger: Bool { [.peekaboo, .noddingOff, .aroundTheGlobe, .eyeRoll, .wink].contains(self) }

    static let noddingOffAfter = 60.0
    static let aroundTheGlobeAfter = 6.0
}

/// When the things the face reacts to happened in this session, as the Talk model saw them; nil when they did not.
public struct FaceMoments: Equatable, Sendable {
    /// The session's first `ready`.
    public var ready: Date?
    /// The last server event, mute or tap: Lumi waits quietly since then.
    public var quietSince: Date?
    /// Speech started while Lumi thought or spoke.
    public var interrupted: Date?
    public var saved: Date?
    /// An error that did not end the session, or a tool that ended with `error`.
    public var confused: Date?
    /// A tool that ended with `declined`.
    public var declined: Date?
    /// Undo on a memory chip.
    public var undone: Date?
    /// The running search began; nil while none runs.
    public var search: Date?

    public init() {}
}

/// What the Talk model knows that the face shows.
public struct FaceInput: Equatable, Sendable {
    public var phase: TalkModel.Phase
    public var connection: TalkModel.Connection?
    public var voiceState: TalkModel.VoiceState?
    public var isHearing: Bool
    public var isMuted: Bool
    /// The tool that runs.
    public var tool: String?
    public var moments: FaceMoments

    public init(
        phase: TalkModel.Phase = .running, connection: TalkModel.Connection? = .connected,
        voiceState: TalkModel.VoiceState? = .listening, isHearing: Bool = false, isMuted: Bool = false,
        tool: String? = nil, moments: FaceMoments = FaceMoments()
    ) {
        self.phase = phase
        self.connection = connection
        self.voiceState = voiceState
        self.isHearing = isHearing
        self.isMuted = isMuted
        self.tool = tool
        self.moments = moments
    }
}

extension FaceInput {
    /// The next moment after `now` at which the face changes by itself, without new input: a short reaction ends, or
    /// an extra starts or ends. Nil when none will.
    public func nextChange(after now: Date) -> Date? {
        let ends: [(Date?, Double)] = [
            (moments.interrupted, FaceExpression.interruptedSeconds),
            (moments.confused, FaceExpression.confusedSeconds),
            (moments.saved, FaceExpression.savedSeconds),
        ]
        let extras: [(Date?, FaceExtra)] = [
            (moments.ready, .peekaboo),
            (moments.quietSince?.addingTimeInterval(FaceExtra.noddingOffAfter), .noddingOff),
            (moments.search?.addingTimeInterval(FaceExtra.aroundTheGlobeAfter), .aroundTheGlobe),
            (moments.declined, .eyeRoll), (moments.undone, .wink),
        ]
        let changes =
            ends.compactMap { start, seconds in start?.addingTimeInterval(seconds) }
            + extras.flatMap { start, extra in start.map { [$0, $0.addingTimeInterval(extra.duration)] } ?? [] }
        return changes.filter { $0 > now }.min()
    }
}

public struct FaceLook: Equatable, Sendable {
    public var expression: FaceExpression
    /// The extra that plays now, and when it began, so it plays from its start and once.
    public var extra: FaceExtra?
    public var extraStart: Date?

    public init(expression: FaceExpression, extra: FaceExtra? = nil, extraStart: Date? = nil) {
        self.expression = expression
        self.extra = extra
        self.extraStart = extraStart
    }

    /// Precedence, first wins: Asleep (no session, or before `ready`), Muted (closed eyes say nobody listens, also
    /// while reconnecting, as the state line says Muted then), Dizzy, Interrupted, Hearing, Asking, Confused, Saved,
    /// Speaking, Searching, Working, Thinking, Waiting. Extras play only over Waiting, Thinking, Searching and Working,
    /// so they never interrupt Hearing, Speaking or Asking, nor the closed eyes or a short reaction; the newest wins.
    public init(_ input: FaceInput, at now: Date) {
        let moments = input.moments
        func within(_ moment: Date?, _ seconds: Double) -> Bool {
            guard let moment else { return false }
            return now >= moment && now < moment.addingTimeInterval(seconds)
        }
        let expression: FaceExpression =
            if input.phase != .running || input.connection == .connecting || input.connection == nil {
                .asleep
            } else if input.isMuted {
                .muted
            } else if input.connection == .reconnecting {
                .dizzy
            } else if within(moments.interrupted, FaceExpression.interruptedSeconds) {
                .interrupted
            } else if input.isHearing {
                .hearing
            } else if input.voiceState == .confirming {
                .asking
            } else if within(moments.confused, FaceExpression.confusedSeconds) {
                .confused
            } else if within(moments.saved, FaceExpression.savedSeconds) {
                .saved
            } else if input.voiceState == .speaking {
                .speaking
            } else if let tool = input.tool {
                FaceExpression.searchTools.contains(tool) ? .searching : .working
            } else if input.voiceState == .thinking {
                .thinking
            } else {
                .waiting
            }
        self.init(expression: expression)
        guard expression.carriesExtras else { return }
        let starts: [(FaceExtra, Date?)] = [
            (.peekaboo, moments.ready),
            (
                .noddingOff,
                expression == .waiting ? moments.quietSince?.addingTimeInterval(FaceExtra.noddingOffAfter) : nil
            ),
            (
                .aroundTheGlobe,
                expression == .searching ? moments.search?.addingTimeInterval(FaceExtra.aroundTheGlobeAfter) : nil
            ),
            (.eyeRoll, moments.declined),
            (.wink, moments.undone),
        ]
        let playing = starts.compactMap { extra, start in
            start.flatMap { within($0, extra.duration) ? (extra, $0) : nil }
        }
        if let (extra, start) = playing.max(by: { $0.1 < $1.1 }) {
            self.extra = extra
            extraStart = start
        }
    }
}
