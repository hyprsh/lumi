import Foundation
import Observation

/// A text message of the voice socket from the server (docs/api.md#voice-socket).
enum VoiceEvent: Equatable, Sendable {
    case ready(conversationId: Int, outputSampleRate: Double)
    case state(TalkModel.VoiceState)
    case speechStarted
    case speechStopped
    case transcript(text: String, final: Bool)
    case responseStart(UInt32)
    case responseText(UInt32, String)
    case responseEnd(UInt32)
    case speechCancel(UInt32)
    /// `tool`, `confirm`, `memory` and `sources`, as in the chat stream.
    case chat(ChatEvent)
    case error(code: String, message: String, fatal: Bool)

    /// Nil for a message this app does not know or cannot read, so a newer server does not break it.
    init?(_ text: String) {
        struct Message: Decodable {
            let type: String
            let conversationId: Int?
            let outputSampleRate: Double?
            let state: String?
            let text: String?
            let final: Bool?
            let response: UInt32?
            let code: String?
            let message: String?
            let fatal: Bool?
        }
        guard let message = try? JSONDecoder().decode(Message.self, from: Data(text.utf8)) else { return nil }
        switch (message.type, message.response) {
        case ("ready", _):
            guard let id = message.conversationId, let rate = message.outputSampleRate else { return nil }
            self = .ready(conversationId: id, outputSampleRate: rate)
        case ("state", _):
            guard let state = message.state.flatMap(TalkModel.VoiceState.init) else { return nil }
            self = .state(state)
        case ("speech.started", _): self = .speechStarted
        case ("speech.stopped", _): self = .speechStopped
        case ("transcript", _):
            guard let text = message.text else { return nil }
            self = .transcript(text: text, final: message.final ?? true)
        case ("response.start", let response?): self = .responseStart(response)
        case ("response.text", let response?):
            guard let text = message.text else { return nil }
            self = .responseText(response, text)
        case ("response.end", let response?): self = .responseEnd(response)
        case ("speech.cancel", let response?): self = .speechCancel(response)
        case ("error", _):
            guard let code = message.code else { return nil }
            self = .error(code: code, message: message.message ?? "", fatal: message.fatal ?? false)
        case ("tool", _), ("confirm", _), ("memory", _), ("sources", _):
            guard let event = try? ChatEvent(ServerSentEvent(event: message.type, data: text)) else { return nil }
            self = .chat(event)
        default:
            return nil
        }
    }
}

/// One voice session at a time on the Talk tab (docs/app.md#structure): the voice socket and the audio engine, wired
/// as the browser page does it. Opening starts a session; closing (leaving the tab or the app) sends `end` and stops
/// the engine, and opening again starts a new session in the same conversation. The transcript is a list of chat
/// entries, so memory chips and confirmations work as in the chat.
///
/// Everything of a session belongs to it and ends with it: the socket's ordered events, the engine's start and the
/// events and frames of that start, the outgoing queue of each connection, the polls and the level.
@MainActor
@Observable
public final class TalkModel: MemoryChipHost {
    public enum VoiceState: String, Equatable, Sendable {
        case listening, thinking, speaking, confirming
    }

    public enum Phase: Equatable, Sendable {
        /// Talk is not open.
        case idle
        case running
        /// A call or another app took the audio; the session goes on when it ends.
        case interrupted
        /// The session ended by itself. `open()` starts a new one.
        case ended(EndReason)
    }

    public enum EndReason: Equatable, Sendable {
        /// The audio stopped for good after a call or another app took it.
        case interrupted
        /// The microphone or the speaker failed.
        case audioFailed
        case microphoneDenied
        /// The server closed it: another session replaced it.
        case closed
        /// The server's fatal `error`. After `not_found` (the conversation was deleted) the next session starts a new
        /// conversation.
        case failed(code: String)
        /// The server refused this device; it is unpaired.
        case unauthorized
    }

    public enum Connection: Equatable, Sendable {
        case connecting
        case connected
        /// The connection dropped; it comes back by itself.
        case reconnecting
    }

    public private(set) var phase = Phase.idle
    /// Nil while no session runs.
    public private(set) var connection: Connection?
    /// What the server says Lumi does; nil until it said so.
    public private(set) var voiceState: VoiceState?
    /// The server hears speech, between `speech.started` and `speech.stopped`.
    public private(set) var isHearing = false
    public private(set) var isMuted = false
    /// Nil for a new conversation until the server named it in `ready`.
    public private(set) var conversationId: Int?
    /// The user's transcripts and Lumi's spoken replies, with their memory chips, questions and sources.
    public private(set) var entries: [ChatEntry] = []
    /// The tool that runs, until the reply goes on.
    public private(set) var activity: String?
    /// The code of the last error that did not end the session, until the next transcript.
    public private(set) var notice: String?
    /// How loud the microphone (while listening) or the reply (while speaking) is, from 0 to 1, ten times a second.
    public private(set) var level = 0.0
    /// A memory chip action that failed, for the screen to show.
    public var error: (any Error)?
    /// When what the face reacts to happened in this session.
    public private(set) var faceMoments = FaceMoments()

    /// What the face on Talk shows, without the time.
    public var face: FaceInput {
        FaceInput(
            phase: phase, connection: connection, voiceState: voiceState, isHearing: isHearing, isMuted: isMuted,
            tool: activity, moments: faceMoments)
    }

    let device: DeviceSession
    private let engine: any VoiceEngine
    private let makeSocket: (Credentials, Int?) -> any VoiceConnection
    private let sleep: @Sendable (Duration) async throws -> Void
    private var session: Session?
    /// The last start of the engine, of this or an earlier session: a new start waits for it, because the engine takes
    /// one start at a time (the permission question may still be open).
    private var engineStart: Task<Void, Never>?
    /// Numbers the transcript's entries.
    private var lineNumber = 0
    private(set) var chipEpoch = 0

    /// One connection's outgoing messages, sent in order and only on that connection: the socket refuses a send for
    /// an older one, also when it reconnected before Talk heard of the drop. At most a second of microphone audio
    /// waits; older audio goes first, a control message never.
    @MainActor private final class Outbox {
        /// Fifty 20 ms frames.
        static let audioLimit = 50
        private let socket: any VoiceConnection
        private let connection: Int
        private var queue: [VoiceSocket.Frame] = []
        private var sending = false
        private var open = true
        private var stopsSocket = false

        init(_ socket: any VoiceConnection, connection: Int) {
            self.socket = socket
            self.connection = connection
        }

        func send(_ frame: VoiceSocket.Frame) {
            guard open, !stopsSocket else { return }
            if case .binary = frame, queue.count(where: \.isAudio) == Self.audioLimit,
                let oldest = queue.firstIndex(where: \.isAudio)
            {
                queue.remove(at: oldest)
            }
            queue.append(frame)
            drain()
        }

        /// The connection dropped: what waits is dropped.
        func drop() {
            open = false
            queue = []
        }

        /// The session ends: what waits goes out, then the socket closes.
        func close() {
            stopsSocket = true
            drain()
        }

        private func drain() {
            guard !sending else { return }
            sending = true
            Task {
                while !queue.isEmpty {
                    try? await socket.send(queue.removeFirst(), connection: connection)
                }
                sending = false
                if stopsSocket { await socket.stop() }
            }
        }
    }

    @MainActor private final class Session {
        let credentials: Credentials
        var socket: (any VoiceConnection)?
        /// The conversation the socket was opened with; a new conversation is named only in `ready`.
        var socketConversation: Int?
        /// The connection that said `ready`; nil before and after a drop.
        var outbox: Outbox?
        /// The socket's connections so far, counted by their `connected` states, as the socket counts them.
        var connections = 0
        var tasks: [Task<Void, Never>] = []
        var engineStart: Task<Void, Never>?
        /// The rate the engine was started with.
        var engineRate: Double?
        /// Responses of this connection, by number: the entry of their text, and the poll after `response.end`.
        var responses: [UInt32: String] = [:]
        var polls: [UInt32: Task<Void, Never>] = [:]
        var currentResponse: UInt32?
        var waitingCall: String?
        var interimEntry: String?
        /// The user's lines of this session, which memory chips attach to.
        var userLines: Set<String> = []
        /// The engine reported a dropped reply; its next event ends the session.
        var dropped = false
        var micMeter = LevelMeter(rate: 16_000)
        var replyMeter = LevelMeter(rate: 24_000)
        /// The reply's levels in the order it plays, one per 100 ms.
        var replyLevels: [Double] = []
        /// The tool call of the running search, so the same call said again is the same search.
        var searchCall: String?
        /// The memory of the last change, whose smile an Undo of it ends.
        var savedMemory: Int?

        init(credentials: Credentials) {
            self.credentials = credentials
        }
    }

    /// `makeSocket` opens the voice socket for a conversation (nil for a new one); `sleep` paces the playback poll and
    /// the level. Tests pass their own.
    public init(
        device: DeviceSession, engine: any VoiceEngine,
        makeSocket: @escaping (Credentials, Int?) -> any VoiceConnection = {
            VoiceSocket(server: $0.server, token: $0.token, conversationId: $1)
        },
        sleep: @escaping @Sendable (Duration) async throws -> Void = { try await Task.sleep(for: $0) }
    ) {
        self.device = device
        self.engine = engine
        self.makeSocket = makeSocket
        self.sleep = sleep
    }

    // MARK: Session

    /// Talk continues `conversationId`, or starts a new conversation for nil. Another conversation's transcript goes.
    public func show(conversation conversationId: Int?) {
        guard conversationId == nil || conversationId != self.conversationId else { return }
        close()
        self.conversationId = conversationId
        entries = []
    }

    /// Starts a session, unless one runs. Opens the socket; the engine starts after `ready`.
    public func open() {
        guard session == nil, let credentials = device.credentials else { return }
        if conversationId == nil { entries = [] }
        error = nil
        notice = nil
        faceMoments = FaceMoments()
        phase = .running
        connection = .connecting
        let session = Session(credentials: credentials)
        self.session = session
        session.tasks.append(Task { [weak self] in await self?.meter(session) })
        connect(session)
    }

    /// Leaving Talk: sends `end`, stops the engine.
    public func close() {
        finish()
        phase = .idle
    }

    public func setMuted(_ muted: Bool) {
        guard muted != isMuted else { return }
        isMuted = muted
        faceMoments.quietSince = .now
        if muted, voiceState != .speaking { level = 0 }
        if let session { send(["type": "mute", "muted": muted], session) }
    }

    private func connect(_ session: Session) {
        let socket = makeSocket(session.credentials, conversationId)
        session.socket = socket
        session.socketConversation = conversationId
        session.tasks.append(
            Task { [weak self] in
                for await event in socket.events { self?.handle(event, of: socket, in: session) }
            })
        Task { await socket.start() }
    }

    /// The session ended by itself.
    private func end(_ reason: EndReason) {
        finish()
        phase = .ended(reason)
    }

    private func finish() {
        chipEpoch += 1
        guard let session else { return }
        self.session = nil
        if let outbox = session.outbox {
            send(["type": "end"], session)
            outbox.close()
        } else if let socket = session.socket {
            Task { await socket.stop() }
        }
        session.engineStart?.cancel()
        for task in session.tasks + session.polls.values { task.cancel() }
        engine.stop()
        connection = nil
        voiceState = nil
        isHearing = false
        activity = nil
        faceMoments.search = nil
        level = 0
        endQuestions()
    }

    // MARK: Socket

    private func handle(_ event: VoiceSocket.Event, of socket: any VoiceConnection, in session: Session) {
        guard self.session === session, session.socket === socket else { return }
        if case .frame(.binary) = event {} else { faceMoments.quietSince = .now }
        switch event {
        case .state(.connecting):
            if connection != .connecting { connection = .reconnecting }
        case .state(.connected):
            session.connections += 1
        case .state(.waiting):
            connection = .reconnecting
            dropped(session)
            // Without a conversation the server would start another one: the next socket names the one it made.
            if session.socketConversation != conversationId {
                Task { await socket.stop() }
                connect(session)
            }
        case .state(.unauthorized):
            device.refused(session.credentials)
            end(.unauthorized)
        case .state(.notFound):
            notFound()
        case .state(.closed):
            end(.closed)
        case .frame(.binary(let data)):
            guard session.outbox != nil else { return }
            engine.play(data)
            if voiceState == .speaking, data.count > 4 {
                session.replyLevels += session.replyMeter.add(data.dropFirst(4))
            }
        case .frame(.text(let text)):
            if let event = VoiceEvent(text) { apply(event, session) }
        }
    }

    /// The connection dropped: the server stores the reply as far as it was heard, and the next one numbers its
    /// responses from 1 again. What waited to be sent goes with it.
    private func dropped(_ session: Session) {
        session.outbox?.drop()
        session.outbox = nil
        for poll in session.polls.values { poll.cancel() }
        session.polls = [:]
        session.responses = [:]
        session.currentResponse = nil
        session.waitingCall = nil
        session.interimEntry = nil
        session.searchCall = nil
        faceMoments.search = nil
        stopReplyLevel(session)
        engine.forgetResponses()
        voiceState = nil
        isHearing = false
        activity = nil
        endQuestions()
    }

    private func apply(_ event: VoiceEvent, _ session: Session) {
        switch event {
        case .ready(let id, let rate):
            conversationId = id
            // Another rate after a reconnect: a new session, as if Talk had been left and opened again.
            if let running = session.engineRate, running != rate {
                close()
                return open()
            }
            session.outbox = session.socket.map { Outbox($0, connection: session.connections) }
            connection = .connected
            session.replyMeter = LevelMeter(rate: rate)
            if isMuted { send(["type": "mute", "muted": true], session) }
            if session.engineRate == nil {
                stampExtra(\.ready)
                startEngine(rate, session)
            }
        case .state(let state):
            if voiceState == .speaking, state != .speaking { stopReplyLevel(session) }
            voiceState = state
        case .speechStarted:
            if voiceState == .thinking || voiceState == .speaking { faceMoments.interrupted = .now }
            isHearing = true
            // An extra that plays, or the trip around the globe, would go on in the middle of Hearing: they end.
            faceMoments.search = nil
            faceMoments.ready = nil
            faceMoments.declined = nil
            faceMoments.undone = nil
        case .speechStopped:
            isHearing = false
        case .transcript(let text, let final):
            notice = nil
            if let id = session.interimEntry, let index = entries.firstIndex(where: { $0.id == id }) {
                entries[index].text = text
            } else {
                session.interimEntry = addUserLine(text, session)
            }
            if final { session.interimEntry = nil }
        case .responseStart(let response):
            session.currentResponse = response
        case .responseText(let response, let text):
            endTool(session)
            updateReply(response, session) { $0.text += ($0.text.isEmpty ? "" : " ") + text }
        case .responseEnd(let response):
            endTool(session)
            pollPlayback(response, session)
        case .speechCancel(let response):
            endTool(session)
            session.polls.removeValue(forKey: response)?.cancel()
            stopReplyLevel(session)
            if let playedMs = engine.dropPlayback(response: response) { report(response, playedMs, false, session) }
            if let id = session.responses[response], let index = entries.firstIndex(where: { $0.id == id }) {
                entries[index].interrupted = true
            }
        case .chat(.tool(let id, let name, let status)):
            switch status {
            case "running":
                if !FaceExpression.searchTools.contains(name) {
                    endTool(session)
                } else if session.searchCall != id {
                    session.searchCall = id
                    faceMoments.search = .now
                }
                activity = name
            case "waiting":
                session.waitingCall = id
                endTool(session)
            default:
                endTool(session)
                if status == "error" { faceMoments.confused = .now }
                if status == "declined" { stampExtra(\.declined) }
            }
            for entryIndex in entries.indices {
                for index in entries[entryIndex].confirmations.indices
                where entries[entryIndex].confirmations[index].callId == id {
                    entries[entryIndex].confirmations[index].settle(status)
                }
            }
        case .chat(.confirm(let id, let tool, let summary, let keepsPrivate)):
            guard !entries.contains(where: { $0.confirmations.contains { $0.id == id } }) else { return }
            updateReply(session.currentResponse ?? 0, session) {
                var confirmation = Confirmation(
                    id: id, tool: tool, summary: summary, state: .open, callId: session.waitingCall)
                confirmation.keepsPrivateOnNo = keepsPrivate
                $0.confirmations.append(confirmation)
            }
        case .chat(.memory(let change)):
            // Proof of a real write, also while muted (docs/voice.md#save-sound).
            engine.playSound(SaveSound(change))
            faceMoments.saved = .now
            session.savedMemory = change.memoryId
            for index in entries.indices { entries[index].confirmations.noteSaved(change) }
            // On the user's last line of this session, or on a line of its own: never on an earlier session's.
            if entries.lastIndex(where: { $0.role == .user && session.userLines.contains($0.id) }) == nil {
                _ = addUserLine("", session)
            }
            if let line = entries.lastIndex(where: { $0.role == .user && session.userLines.contains($0.id) }) {
                entries[line].add(change)
            }
        case .chat(.sources(let sources)):
            updateReply(session.currentResponse ?? 0, session) { $0.sources.append(sources) }
        case .chat:
            break
        case .error(let code, _, let fatal):
            guard fatal else {
                notice = code
                faceMoments.confused = .now
                return
            }
            // The server closes the socket next.
            if code == "not_found" { return notFound() }
            end(.failed(code: code))
        }
    }

    /// A trigger of a one-shot extra counts only if the face may play it now; else it is dropped, not played later.
    /// The server reports `declined` while it still says `confirming`, and says `thinking` right after.
    private func stampExtra(_ moment: WritableKeyPath<FaceMoments, Date?>) {
        let now = Date.now
        var face = face
        if moment == \.declined, face.voiceState == .confirming { face.voiceState = .thinking }
        face.moments[keyPath: moment] = nil
        if FaceLook(face, at: now).expression.carriesExtras { faceMoments[keyPath: moment] = now }
    }

    /// No tool runs any more, so no search either.
    private func endTool(_ session: Session) {
        activity = nil
        session.searchCall = nil
        faceMoments.search = nil
    }

    /// The conversation was deleted, maybe on another device: it cannot go on, and the next session starts a new one.
    private func notFound() {
        end(.failed(code: "not_found"))
        conversationId = nil
    }

    private func addUserLine(_ text: String, _ session: Session) -> String {
        lineNumber += 1
        let id = "v\(lineNumber)"
        entries.append(ChatEntry(id: id, role: .user, text: text))
        session.userLines.insert(id)
        return id
    }

    /// Changes the entry of a response's reply, made on its first text, question or sources: a `response.start` can
    /// come before the transcript it answers.
    private func updateReply(_ response: UInt32, _ session: Session, _ change: (inout ChatEntry) -> Void) {
        let id: String
        if let known = session.responses[response] {
            id = known
        } else {
            lineNumber += 1
            id = "v\(lineNumber)"
            session.responses[response] = id
            entries.append(ChatEntry(id: id, role: .assistant, text: ""))
        }
        guard let index = entries.firstIndex(where: { $0.id == id }) else { return }
        change(&entries[index])
    }

    /// After `response.end`: every 50 ms, until all of the response was heard, then `playback { finished: true }`.
    private func pollPlayback(_ response: UInt32, _ session: Session) {
        session.polls[response]?.cancel()
        session.polls[response] = Task { [weak self, sleep] in
            while let self, self.session === session, !Task.isCancelled {
                if let playedMs = self.engine.finishedPlayback(response: response) {
                    session.polls[response] = nil
                    self.stopReplyLevel(session)
                    return self.report(response, playedMs, true, session)
                }
                do { try await sleep(.milliseconds(50)) } catch { return }
            }
        }
    }

    private func report(_ response: UInt32, _ playedMs: Double, _ finished: Bool, _ session: Session) {
        send(
            ["type": "playback", "response": response, "playedMs": Int(playedMs.rounded()), "finished": finished],
            session)
    }

    /// On the current connection, once it said `ready`; nothing before or between connections.
    private func send(_ message: [String: Any], _ session: Session) {
        let data = try! JSONSerialization.data(withJSONObject: message, options: .sortedKeys)
        session.outbox?.send(.text(String(decoding: data, as: UTF8.self)))
    }

    // MARK: Engine

    /// Starts the engine for this session, after any earlier start has settled. The start and the readers of its
    /// frames and events belong to the session: a session that ended meanwhile does not start it, or stops it again.
    private func startEngine(_ rate: Double, _ session: Session) {
        session.engineRate = rate
        let previous = engineStart
        let start = Task {
            await previous?.value
            guard self.session === session, !Task.isCancelled else { return }
            do {
                try await engine.start(outputSampleRate: rate)
            } catch is CancellationError {
                // Stopped by the end of the session, or interrupted while starting: then the engine resumes by
                // itself, with the frames and events of this start.
            } catch {
                guard self.session === session else { return }
                return end(error as? AudioEngineError == .microphoneDenied ? .microphoneDenied : .audioFailed)
            }
            guard self.session === session, !Task.isCancelled else {
                if self.session == nil { engine.stop() }
                return
            }
            let frames = engine.frames
            let events = engine.events
            session.tasks.append(
                Task {
                    for await event in events { self.handle(event, session) }
                })
            session.tasks.append(
                Task {
                    for await frame in frames { self.microphone(frame, session) }
                })
        }
        engineStart = start
        session.engineStart = start
    }

    private func microphone(_ frame: Data, _ session: Session) {
        guard self.session === session, session.outbox != nil, !isMuted else { return }
        send(frame: frame, session)
        let levels = session.micMeter.add(frame)
        if let last = levels.last, isHearing || voiceState == .listening || voiceState == .confirming { level = last }
    }

    private func send(frame: Data, _ session: Session) {
        session.outbox?.send(.binary(frame))
    }

    private func handle(_ event: AudioEngineEvent, _ session: Session) {
        guard self.session === session else { return }
        switch event {
        case .interrupted:
            if session.dropped { return end(.interrupted) }
            phase = .interrupted
        case .resumed:
            phase = .running
        case .restarted:
            break
        case .playbackDropped(let response, let playedMs):
            // The server takes the report only after its own cancel, so the session ends with the next event.
            session.polls.removeValue(forKey: response)?.cancel()
            report(response, playedMs, false, session)
            session.dropped = true
        case .stopped(let reason):
            end(reason == .interrupted ? .interrupted : .audioFailed)
        }
    }

    // MARK: Level

    /// While Lumi speaks, the reply's levels in the order it plays; else nothing moves but the microphone.
    private func meter(_ session: Session) async {
        while self.session === session {
            do { try await sleep(.milliseconds(100)) } catch { return }
            guard self.session === session else { return }
            switch voiceState {
            case .speaking:
                // The reply plays on while the user is heard, so its levels go on too; the microphone sets the level.
                let reply = session.replyLevels.isEmpty ? 0 : session.replyLevels.removeFirst()
                if !isHearing { level = reply }
            case _ where isHearing: break
            case .listening, .confirming: if isMuted { level = 0 }
            case .thinking, nil: level = 0
            }
        }
    }

    /// The reply stopped playing: what is left of its levels does not carry over to the next one.
    private func stopReplyLevel(_ session: Session) {
        session.replyLevels = []
        session.replyMeter.reset()
    }

    // MARK: Confirmations and chips

    /// Answers a question by button. A spoken answer closes it too, when the server reports the outcome.
    public func answer(_ confirmation: Confirmation, approve: Bool) async {
        guard let session, session.outbox != nil,
            let entryIndex = entries.firstIndex(where: { $0.confirmations.contains { $0.id == confirmation.id } }),
            let index = entries[entryIndex].confirmations.firstIndex(where: { $0.id == confirmation.id }),
            entries[entryIndex].confirmations[index].state == .open
        else { return }
        entries[entryIndex].confirmations[index].state = .answering(approve: approve)
        send(["type": "confirm", "confirmationId": confirmation.id, "approve": approve], session)
    }

    /// The session or its connection ended: an open question can no longer be answered.
    private func endQuestions() {
        for index in entries.indices { entries[index].confirmations.end() }
    }

    /// An Undo that would share needs its question: `share(_:)` with the chip's `undoQuestion`.
    public func undo(_ chip: MemoryChip) async {
        // A wink in place of the save's smile, if the smile is for this memory.
        if chip.memoryId == session?.savedMemory { faceMoments.saved = nil }
        stampExtra(\.undone)
        faceMoments.quietSince = .now
        await undoChip(chip)
    }
    /// Shares it, or undoes a change that made it private, once the question was answered with Share.
    public func share(_ question: ShareQuestion) async { await shareChip(question) }
    public func makePrivate(_ chip: MemoryChip) async { await makeChipPrivate(chip) }
    public func edit(_ chip: MemoryChip, _ content: String) async { await editChip(chip, content) }
    /// Dismisses the suggestion to share it.
    public func keepPrivate(_ chip: MemoryChip) async { await keepChipPrivate(chip) }

    func updateChip(_ id: String, _ memory: Memory?, _ update: (inout MemoryChip) -> Void) {
        entries.updateChip(id, memory, update)
    }

    /// A 401 unpaired the device inside `DeviceSession.call`; a cancelled request belongs to a screen that left.
    func fail(_ error: any Error) {
        if error as? APIError == .cancelled || error is CancellationError { return }
        self.error = error
    }
}

extension VoiceSocket.Frame {
    fileprivate var isAudio: Bool {
        if case .binary = self { true } else { false }
    }
}
