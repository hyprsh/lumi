import Foundation
import Synchronization
import Testing

@testable import LumiKit

/// A voice socket that the test plays the server for. One ordered stream of states and frames, as `VoiceSocket` gives.
final class FakeSocket: VoiceConnection, @unchecked Sendable {
    let conversationId: Int?
    let events: AsyncStream<VoiceSocket.Event>
    private let sink: AsyncStream<VoiceSocket.Event>.Continuation
    private let log = Mutex<
        (started: Bool, stopped: Bool, blocked: Bool, waiting: Int, connection: Int, sent: [VoiceSocket.Frame])
    >((false, false, false, 0, 0, []))

    init(conversationId: Int?) {
        self.conversationId = conversationId
        (events, sink) = AsyncStream.makeStream()
    }

    func start() async { log.withLock { $0.started = true } }

    /// Waits while sends are blocked, as a send on a stalled connection does. Like `VoiceSocket`, it sends only on the
    /// connection it is meant for, counted by the `connected` states given so far.
    func send(_ frame: VoiceSocket.Frame, connection: Int?) async throws {
        log.withLock { $0.waiting += 1 }
        while log.withLock({ $0.blocked }) { try await Task.sleep(for: .milliseconds(1)) }
        try log.withLock {
            $0.waiting -= 1
            guard connection == nil || connection == $0.connection else { throw VoiceSocketError.notConnected }
            $0.sent.append(frame)
        }
    }

    func stop() async {
        log.withLock { $0.stopped = true }
        sink.yield(.state(.closed))
        sink.finish()
    }

    var started: Bool { log.withLock { $0.started } }
    var stopped: Bool { log.withLock { $0.stopped } }
    /// Sends that wait while sends are blocked.
    var waitingSends: Int { log.withLock { $0.waiting } }
    var blocksSends: Bool {
        get { log.withLock { $0.blocked } }
        set { log.withLock { $0.blocked = newValue } }
    }

    /// The JSON messages sent, as dictionaries.
    var messages: [NSDictionary] {
        log.withLock { $0.sent }.compactMap { frame in
            guard case .text(let text) = frame else { return nil }
            return try? JSONSerialization.jsonObject(with: Data(text.utf8)) as? NSDictionary
        }
    }

    func messages(_ type: String) -> [NSDictionary] { messages.filter { $0["type"] as? String == type } }

    var audio: [Data] {
        log.withLock { $0.sent }.compactMap { frame in
            guard case .binary(let data) = frame else { return nil }
            return data
        }
    }

    func server(_ json: String) { sink.yield(.frame(.text(json))) }
    func server(audio: Data) { sink.yield(.frame(.binary(audio))) }
    func state(_ state: VoiceSocket.State) {
        if state == .connected { log.withLock { $0.connection += 1 } }
        sink.yield(.state(state))
    }
}

/// An engine that records what the model asks of it, with the real engine's rules: each response reports once, one
/// start at a time (a second one while the first waits is `alreadyStarting`), a stop while a start waits makes it
/// throw `CancellationError`, and each start has its own frames and events.
@MainActor final class FakeEngine: VoiceEngine {
    private(set) var frames: AsyncStream<Data>
    private(set) var events: AsyncStream<AudioEngineEvent>
    private var frameSink: AsyncStream<Data>.Continuation
    private var eventSink: AsyncStream<AudioEngineEvent>.Continuation
    private(set) var running = false
    /// What the model asked, in order: start, stop, play, forget.
    private(set) var log: [String] = []
    private(set) var startedRates: [Double] = []
    private(set) var stops = 0
    private(set) var forgets = 0
    private(set) var played: [Data] = []
    private(set) var sounds: [SaveSound] = []
    /// How often the model asked whether a response finished.
    private(set) var finishedPolls = 0
    var startError: (any Error)?
    /// A start waits until `release()`, as the real one waits for the permission question.
    var holdsStart = false
    /// A start is interrupted by a call before it runs: it says `interrupted` and throws `CancellationError`.
    var interruptsStart = false
    /// Milliseconds heard of each response; a response in `finished` has played to its end.
    var heard: [UInt32: Double] = [:]
    var finished: Set<UInt32> = []
    private var ended: Set<UInt32> = []
    private var asking = false
    private var life = 0
    private var held: CheckedContinuation<Void, Never>?

    init() {
        (frames, frameSink) = AsyncStream.makeStream()
        (events, eventSink) = AsyncStream.makeStream()
    }

    func start(outputSampleRate: Double) async throws {
        if asking { throw AudioEngineError.alreadyStarting }
        asking = true
        defer { asking = false }
        let life = life
        if holdsStart { await withCheckedContinuation { held = $0 } }
        guard life == self.life else { throw CancellationError() }
        if let startError { throw startError }
        frameSink.finish()
        (frames, frameSink) = AsyncStream.makeStream()
        eventSink.finish()
        (events, eventSink) = AsyncStream.makeStream()
        startedRates.append(outputSampleRate)
        log.append("start")
        if interruptsStart {
            eventSink.yield(.interrupted)
            throw CancellationError()
        }
        running = true
    }

    func release() {
        held?.resume()
        held = nil
    }

    var isHoldingStart: Bool { held != nil }

    func stop() {
        life += 1
        stops += 1
        running = false
        log.append("stop")
        frameSink.finish()
    }

    /// The interruption ended and the engine runs again.
    func resume() {
        running = true
        eventSink.yield(.resumed)
    }

    func emit(_ event: AudioEngineEvent) { eventSink.yield(event) }

    func forgetResponses() {
        forgets += 1
        log.append("forget")
        heard = [:]
        ended = []
    }

    func play(_ frame: Data) {
        played.append(frame)
        log.append("play")
    }

    func finishedPlayback(response: UInt32) -> Double? {
        finishedPolls += 1
        guard finished.contains(response), ended.insert(response).inserted else { return nil }
        return heard[response] ?? 0
    }

    func dropPlayback(response: UInt32) -> Double? {
        guard ended.insert(response).inserted else { return nil }
        return heard[response] ?? 0
    }

    func playSound(_ sound: SaveSound) { sounds.append(sound) }

    func microphone(_ frame: Data) { frameSink.yield(frame) }
}

@MainActor
struct TalkModelTests {
    let engine = FakeEngine()
    let sockets = Sockets()

    @MainActor final class Sockets {
        var all: [FakeSocket] = []
        var last: FakeSocket { all.last! }
    }

    func model(server: URL = StubProtocol.baseURL { _ in .response(status: 204, body: "") }) -> TalkModel {
        let device = DeviceSession(
            store: MemoryTokenStore(Credentials(server: server, token: "device-token")), deviceName: "Test Phone",
            urlSession: StubProtocol.session)
        return TalkModel(
            device: device, engine: engine,
            makeSocket: { [sockets] _, conversationId in
                let socket = FakeSocket(conversationId: conversationId)
                sockets.all.append(socket)
                return socket
            },
            // Fifty times faster than the clock.
            sleep: { try await Task.sleep(for: $0 / 50) })
    }

    func waitUntil(_ condition: () -> Bool) async throws {
        let deadline = ContinuousClock.now + .seconds(5)
        while !condition() {
            #expect(ContinuousClock.now < deadline)
            if ContinuousClock.now >= deadline { return }
            try await Task.sleep(for: .milliseconds(2))
        }
    }

    /// Lets the model's tasks run, to show that something does not happen.
    func settle() async throws {
        try await Task.sleep(for: .milliseconds(30))
    }

    /// An open session whose socket said `ready`; the engine's start may still wait.
    func ready(_ model: TalkModel, conversationId: Int = 7) async throws -> FakeSocket {
        model.open()
        let socket = sockets.last
        try await waitUntil { socket.started }
        socket.server(#"{"type":"ready","conversationId":\#(conversationId),"outputSampleRate":24000}"#)
        try await waitUntil { model.connection == .connected }
        return socket
    }

    /// An open session whose socket said `ready`, with the engine started.
    func live(_ model: TalkModel, conversationId: Int = 7) async throws -> FakeSocket {
        model.open()
        let socket = sockets.last
        try await waitUntil { socket.started }
        socket.server(#"{"type":"ready","conversationId":\#(conversationId),"outputSampleRate":24000}"#)
        socket.server(#"{"type":"state","state":"listening"}"#)
        try await waitUntil { engine.running && model.voiceState == .listening }
        return socket
    }

    func audio(response: UInt32, samples: [Int16]) -> Data {
        withUnsafeBytes(of: response.littleEndian) { Data($0) } + pcmData(samples)
    }

    // MARK: Wiring

    @Test func readyStartsTheEngineWithItsRateAndAudioFlowsBothWays() async throws {
        let model = model()
        model.open()
        #expect(model.connection == .connecting)
        let socket = sockets.last
        #expect(socket.conversationId == nil)
        try await waitUntil { socket.started }
        #expect(engine.startedRates.isEmpty)
        socket.server(#"{"type":"ready","conversationId":7,"outputSampleRate":22050}"#)
        try await waitUntil { engine.startedRates == [22050] }
        #expect(model.conversationId == 7)
        #expect(model.connection == .connected)
        let frame = pcmData([Int16](repeating: 100, count: 320))
        engine.microphone(frame)
        try await waitUntil { socket.audio == [frame] }
        let speech = audio(response: 1, samples: [1, 2, 3])
        socket.server(audio: speech)
        try await waitUntil { engine.played == [speech] }
    }

    @Test func aCancelReportsOnceWhatWasHeard() async throws {
        let model = model()
        let socket = try await live(model)
        engine.heard[3] = 420
        socket.server(#"{"type":"speech.cancel","response":3}"#)
        socket.server(#"{"type":"speech.cancel","response":3}"#)
        try await waitUntil { !socket.messages("playback").isEmpty }
        try await settle()
        #expect(
            socket.messages("playback") == [["type": "playback", "response": 3, "playedMs": 420, "finished": false]])
    }

    @Test func anEndedResponseIsPolledUntilItWasHeard() async throws {
        let model = model()
        let socket = try await live(model)
        engine.heard[2] = 1500
        socket.server(#"{"type":"response.end","response":2}"#)
        try await settle()
        #expect(socket.messages("playback").isEmpty)
        engine.finished.insert(2)
        try await waitUntil { !socket.messages("playback").isEmpty }
        try await settle()
        #expect(
            socket.messages("playback") == [["type": "playback", "response": 2, "playedMs": 1500, "finished": true]])
    }

    @Test func aCancelAfterTheEndStopsThePollAndReportsOnce() async throws {
        let model = model()
        let socket = try await live(model)
        engine.heard[4] = 800
        socket.server(#"{"type":"response.end","response":4}"#)
        try await settle()
        socket.server(#"{"type":"speech.cancel","response":4}"#)
        try await waitUntil { !socket.messages("playback").isEmpty }
        engine.finished.insert(4)
        // The poll stopped with the cancel.
        let polls = engine.finishedPolls
        try await settle()
        #expect(engine.finishedPolls == polls)
        #expect(
            socket.messages("playback") == [["type": "playback", "response": 4, "playedMs": 800, "finished": false]])
    }

    @Test func muteTellsTheServerAndStopsTheFrames() async throws {
        let model = model()
        let socket = try await live(model)
        model.setMuted(true)
        engine.microphone(pcmData([1, 2]))
        try await waitUntil { socket.messages("mute").count == 1 }
        try await settle()
        #expect(socket.audio.isEmpty)
        model.setMuted(false)
        let frame = pcmData([3, 4])
        engine.microphone(frame)
        try await waitUntil { socket.audio == [frame] }
        #expect(socket.messages("mute").map { $0["muted"] as? Bool } == [true, false])
    }

    // MARK: Leaving and coming back

    @Test func leavingEndsTheSessionAndComingBackKeepsTheConversation() async throws {
        let model = model()
        let first = try await live(model, conversationId: 7)
        first.server(#"{"type":"transcript","text":"Hello Lumi","final":true}"#)
        try await waitUntil { model.entries.count == 1 }
        model.close()
        #expect(model.phase == .idle)
        #expect(engine.stops == 1)
        try await waitUntil { first.stopped }
        #expect(first.messages.last == ["type": "end"])
        model.open()
        #expect(sockets.all.count == 2)
        #expect(sockets.last.conversationId == 7)
        #expect(model.entries.map(\.text) == ["Hello Lumi"])
        // Another conversation from a chat's Talk button starts over.
        model.show(conversation: 9)
        #expect(model.entries.isEmpty && model.phase == .idle)
        model.open()
        #expect(sockets.last.conversationId == 9)
    }

    @Test func aDroppedConnectionForgetsItsResponsesAndANewConversationIsKept() async throws {
        let model = model()
        let socket = try await live(model, conversationId: 7)
        socket.server(#"{"type":"response.start","response":1}"#)
        socket.server(#"{"type":"response.text","response":1,"text":"Before the drop."}"#)
        try await waitUntil { model.entries.count == 1 }
        socket.state(.waiting(.milliseconds(500)))
        try await waitUntil { model.connection == .reconnecting }
        #expect(engine.forgets == 1)
        // The first socket had no conversation: the next one names the one the server made.
        try await waitUntil { sockets.all.count == 2 }
        let next = sockets.last
        #expect(next.conversationId == 7)
        try await waitUntil { socket.stopped && next.started }
        next.server(#"{"type":"ready","conversationId":7,"outputSampleRate":24000}"#)
        next.server(#"{"type":"response.start","response":1}"#)
        next.server(#"{"type":"response.text","response":1,"text":"After it."}"#)
        try await waitUntil { model.entries.count == 2 }
        #expect(model.entries.map(\.text) == ["Before the drop.", "After it."])
        #expect(model.connection == .connected)
        // The engine is started once per session, not per connection.
        #expect(engine.startedRates.count == 1)
    }

    @Test func aSocketWithItsConversationReconnectsByItself() async throws {
        let model = model()
        model.show(conversation: 7)
        let socket = try await live(model, conversationId: 7)
        model.setMuted(true)
        try await waitUntil { socket.messages("mute").count == 1 }
        socket.state(.waiting(.milliseconds(500)))
        socket.state(.connecting)
        try await waitUntil { model.connection == .reconnecting }
        socket.server(#"{"type":"ready","conversationId":7,"outputSampleRate":24000}"#)
        try await waitUntil { model.connection == .connected }
        #expect(sockets.all.count == 1)
        // A new connection is a new server session: it is told about the mute again.
        try await waitUntil { socket.messages("mute").count == 2 }
    }

    @Test func anUnauthorizedSocketUnpairs() async throws {
        let model = model()
        let socket = try await live(model)
        socket.state(.unauthorized)
        try await waitUntil { model.phase == .ended(.unauthorized) }
        #expect(model.device.credentials == nil)
        #expect(model.device.unpairedByServer)
        #expect(engine.stops == 1)
    }

    @Test func aFatalErrorEndsTheSessionAndAnotherIsShownAsALine() async throws {
        let model = model()
        let socket = try await live(model)
        socket.server(#"{"type":"error","code":"llm_timeout","message":"Timed out","fatal":false}"#)
        try await waitUntil { model.notice == "llm_timeout" }
        #expect(model.phase == .running)
        socket.server(#"{"type":"transcript","text":"Again please","final":true}"#)
        try await waitUntil { model.notice == nil }
        socket.server(#"{"type":"error","code":"voice_unavailable","message":"Worker down","fatal":true}"#)
        try await waitUntil { model.phase == .ended(.failed(code: "voice_unavailable")) }
        #expect(engine.stops == 1)
        try await waitUntil { socket.stopped }
        #expect(socket.messages("end").count == 1)
        // A new session starts on demand.
        model.open()
        #expect(model.phase == .running && sockets.all.count == 2)
    }

    @Test func aServerCloseEndsTheSession() async throws {
        let model = model()
        let socket = try await live(model)
        socket.state(.closed)
        try await waitUntil { model.phase == .ended(.closed) }
        #expect(model.connection == nil)
    }

    @Test func aRefusedMicrophoneEndsTheSession() async throws {
        let model = model()
        engine.startError = AudioEngineError.microphoneDenied
        model.open()
        let socket = sockets.last
        try await waitUntil { socket.started }
        socket.server(#"{"type":"ready","conversationId":7,"outputSampleRate":24000}"#)
        try await waitUntil { model.phase == .ended(.microphoneDenied) }
    }

    // MARK: Engine events

    @Test func anInterruptionIsShownAndItsEndResumes() async throws {
        let model = model()
        _ = try await live(model)
        engine.emit(.interrupted)
        try await waitUntil { model.phase == .interrupted }
        engine.emit(.resumed)
        try await waitUntil { model.phase == .running }
        engine.emit(.restarted)
        try await settle()
        #expect(model.phase == .running)
    }

    @Test func aDroppedReplyAndTheStopEndTheSessionOnce() async throws {
        let model = model()
        let socket = try await live(model)
        engine.emit(.playbackDropped(response: 5, playedMs: 300))
        engine.emit(.stopped(.interrupted))
        try await waitUntil { model.phase == .ended(.interrupted) }
        try await waitUntil { socket.stopped }
        #expect(socket.messages.map { $0["type"] as? String } == ["playback", "end"])
        #expect(socket.messages("playback").first?["playedMs"] as? Int == 300)
        #expect(engine.stops == 1)
    }

    @Test func aReplyDroppedByAnInterruptionEndsTheSession() async throws {
        let model = model()
        _ = try await live(model)
        engine.emit(.playbackDropped(response: 2, playedMs: 120))
        engine.emit(.interrupted)
        try await waitUntil { model.phase == .ended(.interrupted) }
    }

    @Test func aFailedEngineEndsTheSession() async throws {
        let model = model()
        _ = try await live(model)
        engine.emit(.stopped(.failed("no microphone")))
        try await waitUntil { model.phase == .ended(.audioFailed) }
    }

    // MARK: Transcript

    @Test func theTranscriptGrowsAsTheServerSpeaks() async throws {
        let model = model()
        let socket = try await live(model)
        socket.server(#"{"type":"speech.started"}"#)
        try await waitUntil { model.isHearing }
        socket.server(#"{"type":"transcript","text":"What is","final":false}"#)
        socket.server(#"{"type":"transcript","text":"What is the plan for today?","final":true}"#)
        socket.server(#"{"type":"speech.stopped"}"#)
        // The reply's number can come before its transcript.
        socket.server(#"{"type":"response.start","response":1}"#)
        socket.server(#"{"type":"state","state":"thinking"}"#)
        socket.server(#"{"type":"response.text","response":1,"text":"Swim class at four."}"#)
        socket.server(#"{"type":"response.text","response":1,"text":"Then the vet."}"#)
        socket.server(#"{"type":"transcript","text":"Thanks","final":true}"#)
        socket.server(#"{"type":"response.start","response":2}"#)
        socket.server(#"{"type":"response.text","response":2,"text":"You are welcome."}"#)
        socket.server(#"{"type":"speech.cancel","response":2}"#)
        try await waitUntil { model.entries.last?.interrupted == true }
        #expect(!model.isHearing)
        #expect(
            model.entries.map(\.text) == [
                "What is the plan for today?", "Swim class at four. Then the vet.", "Thanks", "You are welcome.",
            ])
        #expect(model.entries.map(\.role) == [.user, .assistant, .user, .assistant])
        #expect(model.entries.map(\.interrupted) == [false, false, false, true])
    }

    @Test func aRunningToolIsShownUntilTheReplyGoesOn() async throws {
        let model = model()
        let socket = try await live(model)
        socket.server(#"{"type":"tool","id":"c1","name":"web_search","status":"running"}"#)
        try await waitUntil { model.activity == "web_search" }
        socket.server(
            #"{"type":"sources","query":"swim class","items":[{"title":"Pool","url":"https://pool.example"}]}"#)
        socket.server(#"{"type":"response.text","response":1,"text":"The pool opens at nine."}"#)
        try await waitUntil { model.activity == nil }
        #expect(model.entries.first?.sources.first?.query == "swim class")
    }

    // MARK: Memory and questions

    @Test func aMemoryShowsAChipWithUndoAndPlaysTheSound() async throws {
        let server = StubProtocol.baseURL { request in
            request.httpMethod == "DELETE"
                ? .response(status: 409, body: #"{"error":{"code":"changed","message":"The memory changed"}}"#)
                : .response(status: 204, body: "")
        }
        let model = model(server: server)
        let socket = try await live(model)
        socket.server(#"{"type":"transcript","text":"Ben likes apple cake","final":true}"#)
        let memory = ChatFixtures.memory(id: 5, content: "Ben likes apple cake")
        socket.server(#"{"type":"memory","action":"saved","memory":\#(memory)}"#)
        socket.server(#"{"type":"memory","action":"deleted","memory":{"id":6}}"#)
        try await waitUntil { engine.sounds.count == 2 }
        #expect(engine.sounds == [.saved, .deleted])
        let chip = try #require(model.entries.first?.memories.first)
        #expect(chip.canUndo && chip.content == "Ben likes apple cake")
        await model.undo(chip)
        let request = try #require(StubProtocol.requests(to: server).last)
        #expect(request.httpMethod == "DELETE")
        #expect(request.url?.query() == "ifUpdatedAt=2026-12-18T09:30:00.000Z")
        #expect(model.error as? APIError == .server(status: 409, code: "changed"))
        #expect(model.entries.first?.memories.first?.isUndone == false)
    }

    // Talk's chips ask before sharing as the chat's do: the question holds the text and tags, and Share sends the
    // version it showed.
    @Test func sharingAChipAsksFirst() async throws {
        let server = StubProtocol.baseURL { _ in
            .response(status: 200, body: ChatFixtures.memory(id: 5, scope: "family", content: "Ben likes apple cake"))
        }
        let model = model(server: server)
        let socket = try await live(model)
        socket.server(#"{"type":"transcript","text":"Ben likes apple cake","final":true}"#)
        let memory = ChatFixtures.memory(id: 5, content: "Ben likes apple cake")
        socket.server(#"{"type":"memory","action":"saved","memory":\#(memory)}"#)
        let sensitive = MemoriesModelTests.memory(id: 6, scope: "user", sensitive: true)
        socket.server(#"{"type":"memory","action":"saved","memory":\#(sensitive)}"#)
        try await waitUntil { model.entries.first?.memories.count == 2 }
        let chips = try #require(model.entries.first?.memories)
        #expect(chips[1].shareQuestion == nil)
        let question = try #require(chips[0].shareQuestion)
        #expect(question.write.draft.content == "Ben likes apple cake" && question.write.draft.tags == ["ben"])
        #expect(StubProtocol.requests(to: server).isEmpty)
        await model.share(question)
        let request = try #require(StubProtocol.requests(to: server).last)
        #expect(request.httpMethod == "PATCH")
        let body = try JSONDecoder().decode([String: String].self, from: request.httpBody ?? Data())
        #expect(body == ["scope": "family", "ifUpdatedAt": "2026-12-18T09:30:00.000Z"])
        #expect(model.entries.first?.memories.first?.scope == .family)
    }

    @Test func anUndoneMemoryIsMarked() async throws {
        let model = model()
        let socket = try await live(model)
        socket.server(#"{"type":"transcript","text":"Ben likes apple cake","final":true}"#)
        let memory = ChatFixtures.memory(id: 5, content: "Ben likes apple cake")
        socket.server(#"{"type":"memory","action":"saved","memory":\#(memory)}"#)
        try await waitUntil { model.entries.first?.memories.isEmpty == false }
        await model.undo(try #require(model.entries.first?.memories.first))
        #expect(model.entries.first?.memories.first?.isUndone == true)
        #expect(model.error == nil)
    }

    @Test func aQuestionIsAnsweredByButton() async throws {
        let model = model()
        let socket = try await live(model)
        socket.server(#"{"type":"response.start","response":1}"#)
        socket.server(#"{"type":"tool","id":"c1","name":"save_memory","status":"waiting"}"#)
        socket.server(#"{"type":"confirm","confirmationId":"k1","tool":"save_memory","summary":"Swim class moves"}"#)
        socket.server(#"{"type":"response.text","response":1,"text":"Shall I save for the family: swim class moves?"}"#)
        try await waitUntil { model.entries.first?.text.isEmpty == false }
        let question = try #require(model.entries.first?.confirmations.first)
        #expect(question.state == .open && question.summary == "Swim class moves")
        await model.answer(question, approve: true)
        try await waitUntil { !socket.messages("confirm").isEmpty }
        #expect(socket.messages("confirm") == [["type": "confirm", "confirmationId": "k1", "approve": true]])
        socket.server(#"{"type":"tool","id":"c1","name":"save_memory","status":"done"}"#)
        try await waitUntil { model.entries.first?.confirmations.first?.state == .approved }
    }

    @Test func aSpokenAnswerClosesTheQuestionWhenTheServerSaysSo() async throws {
        let model = model()
        let socket = try await live(model)
        socket.server(#"{"type":"response.start","response":1}"#)
        socket.server(#"{"type":"tool","id":"c2","name":"delete_memory","status":"waiting"}"#)
        socket.server(#"{"type":"confirm","confirmationId":"k2","tool":"delete_memory","summary":"Forget the cake"}"#)
        socket.server(#"{"type":"state","state":"confirming"}"#)
        try await waitUntil { model.voiceState == .confirming }
        socket.server(#"{"type":"transcript","text":"No","final":true}"#)
        socket.server(#"{"type":"tool","id":"c2","name":"delete_memory","status":"declined"}"#)
        try await waitUntil { model.entries.first?.confirmations.first?.isFinal == true }
        #expect(socket.messages("confirm").isEmpty)
    }

    @Test func anOpenQuestionEndsWithTheSession() async throws {
        let model = model()
        let socket = try await live(model)
        socket.server(#"{"type":"confirm","confirmationId":"k3","tool":"save_memory","summary":"Plums"}"#)
        try await waitUntil { model.entries.first?.confirmations.isEmpty == false }
        model.close()
        #expect(model.entries.first?.confirmations.first?.state == .unanswered)
    }

    // MARK: Level

    @Test func theMicrophoneLevelMovesWhileListening() async throws {
        let model = model()
        _ = try await live(model)
        #expect(model.level == 0)
        let loud = (0..<320).map { Int16(16000 * sin(Double($0) * 0.3)) }
        for _ in 0..<5 { engine.microphone(pcmData(loud)) }
        try await waitUntil { model.level > 0.8 }
    }

    @Test func theReplyLevelMovesWhileSpeaking() async throws {
        let model = model()
        let socket = try await live(model)
        socket.server(#"{"type":"state","state":"speaking"}"#)
        let loud = (0..<4800).map { Int16(30000 * sin(Double($0) * 0.3)) }
        socket.server(audio: audio(response: 1, samples: loud))
        try await waitUntil { model.level > 0.9 }
        // 200 ms of audio give two levels; then it is still.
        try await waitUntil { model.level == 0 }
    }

    @Test func silenceIsZeroAndAFullScaleSineIsOne() {
        var meter = LevelMeter(rate: 16_000)
        #expect(meter.window == 1600)
        #expect(meter.add(pcmData([Int16](repeating: 0, count: 1600))) == [0])
        let sine = (0..<3200).map { Int16(32767 * sin(2 * .pi * 440 * Double($0) / 16_000)) }
        let levels = meter.add(pcmData(sine))
        #expect(levels.count == 2)
        #expect(levels.allSatisfy { abs($0 - 1) < 0.01 })
        // Half a window waits for the rest.
        #expect(meter.add(pcmData([Int16](repeating: 1000, count: 800))).isEmpty)
    }

    // MARK: Sound and the stand-in

    @Test func theSaveSoundRisesAndTheDeleteSoundFalls() {
        let saved = SaveSound.saved.samples(rate: 48_000)
        #expect(saved.count == 7200)
        #expect(saved.first == 0 && abs(saved.last ?? 1) < 0.001)
        #expect(saved.map(abs).max()! <= 0.15)
        func crossings(_ samples: ArraySlice<Float>) -> Int {
            zip(samples, samples.dropFirst()).filter { $0 < 0 && $1 >= 0 }.count
        }
        // 70 ms of 660 Hz, then of 880 Hz.
        #expect(crossings(saved[0..<3360]) == 46)
        #expect(crossings(saved[3840..<7200]) == 61)
        let deleted = SaveSound.deleted.samples(rate: 48_000)
        #expect(crossings(deleted[0..<3360]) == 61)
        #expect(SaveSound(.deleted(id: 3)) == .deleted)
    }

    @Test func theStandInPlaysByTheClock() async throws {
        final class Clock {
            var now = ContinuousClock.now
        }
        let clock = Clock()
        let engine = SilentAudioEngine(now: { clock.now })
        try await engine.start(outputSampleRate: 24_000)
        engine.play(audio(response: 1, samples: [Int16](repeating: 0, count: 2400)))
        engine.play(audio(response: 2, samples: [Int16](repeating: 0, count: 2400)))
        #expect(engine.finishedPlayback(response: 1) == nil)
        clock.now += .milliseconds(150)
        // An 80 ms lead, then 100 ms of response 1: 70 ms heard.
        #expect(engine.dropPlayback(response: 1) == 70)
        #expect(engine.dropPlayback(response: 1) == nil)
        clock.now += .milliseconds(200)
        #expect(engine.finishedPlayback(response: 2) == 100)
        #expect(engine.finishedPlayback(response: 2) == nil)
        engine.stop()
        var frames = engine.frames.makeAsyncIterator()
        #expect(await frames.next() == nil)
    }

    // MARK: Round 1: the engine's start belongs to its session

    @Test func aStartWaitingForAnEarlierOneNeverStartsAfterTheSessionEnded() async throws {
        let model = model()
        engine.holdsStart = true
        _ = try await ready(model)
        try await waitUntil { engine.isHoldingStart }
        model.close()
        // The second session's start waits behind the first, whose permission question is still open.
        _ = try await ready(model)
        model.close()
        engine.holdsStart = false
        engine.release()
        try await settle()
        #expect(!engine.running)
        #expect(engine.startedRates.isEmpty)
    }

    @Test func reopeningWhileThePermissionIsAskedStartsOnceItIsAnswered() async throws {
        let model = model()
        engine.holdsStart = true
        _ = try await ready(model)
        try await waitUntil { engine.isHoldingStart }
        model.close()
        let socket = try await ready(model)
        engine.holdsStart = false
        engine.release()
        try await waitUntil { engine.running }
        #expect(model.phase == .running)
        let frame = pcmData([5, 6])
        engine.microphone(frame)
        try await waitUntil { socket.audio == [frame] }
    }

    @Test func anInterruptionWhileStartingResumesWithTheMicrophone() async throws {
        let model = model()
        engine.interruptsStart = true
        let socket = try await ready(model)
        try await waitUntil { model.phase == .interrupted }
        engine.resume()
        try await waitUntil { model.phase == .running }
        let frame = pcmData([7, 8])
        engine.microphone(frame)
        try await waitUntil { socket.audio == [frame] }
    }

    @Test func eventsOfAnEarlierSessionDoNotEndTheNextOne() async throws {
        let model = model()
        _ = try await live(model)
        engine.emit(.playbackDropped(response: 1, playedMs: 200))
        engine.emit(.stopped(.interrupted))
        model.close()
        let socket = try await ready(model)
        try await waitUntil { engine.startedRates.count == 2 }
        try await settle()
        #expect(model.phase == .running)
        #expect(socket.messages("playback").isEmpty)
    }

    @Test func aNewRateAfterAReconnectStartsANewSession() async throws {
        let model = model()
        model.show(conversation: 7)
        let socket = try await live(model)
        socket.state(.waiting(.milliseconds(500)))
        socket.server(#"{"type":"ready","conversationId":7,"outputSampleRate":48000}"#)
        try await waitUntil { sockets.all.count == 2 && sockets.last.started }
        #expect(socket.stopped)
        #expect(sockets.last.conversationId == 7)
        sockets.last.server(#"{"type":"ready","conversationId":7,"outputSampleRate":48000}"#)
        try await waitUntil { engine.running }
        #expect(engine.log.filter { $0 == "start" || $0 == "stop" } == ["start", "stop", "start"])
        #expect(engine.startedRates == [24000, 48000])
        #expect(model.phase == .running)
    }

    // MARK: Round 1: one ordered connection

    @Test func aCancelOfTheOldConnectionDoesNotEndTheNewResponseOfTheSameNumber() async throws {
        let model = model()
        model.show(conversation: 7)
        let socket = try await live(model)
        engine.heard[1] = 300
        socket.server(#"{"type":"speech.cancel","response":1}"#)
        socket.state(.waiting(.milliseconds(500)))
        socket.state(.connecting)
        socket.state(.connected)
        try await waitUntil { model.connection == .reconnecting }
        socket.server(#"{"type":"ready","conversationId":7,"outputSampleRate":24000}"#)
        try await waitUntil { model.connection == .connected }
        socket.server(#"{"type":"response.end","response":1}"#)
        engine.heard[1] = 900
        engine.finished.insert(1)
        try await waitUntil { socket.messages("playback").contains { $0["finished"] as? Bool == true } }
        #expect(socket.messages("playback").last?["playedMs"] as? Int == 900)
    }

    @Test func audioOfTheOldConnectionPlaysBeforeTheResetAndNeverAfter() async throws {
        let model = model()
        model.show(conversation: 7)
        let socket = try await live(model)
        socket.server(audio: audio(response: 1, samples: [1]))
        socket.state(.waiting(.milliseconds(500)))
        // Between connections nothing plays.
        socket.server(audio: audio(response: 1, samples: [2]))
        socket.server(#"{"type":"ready","conversationId":7,"outputSampleRate":24000}"#)
        socket.server(audio: audio(response: 1, samples: [3]))
        try await waitUntil { engine.played.count == 2 }
        try await settle()
        #expect(engine.log == ["start", "play", "forget", "play"])
        #expect(engine.played.last == audio(response: 1, samples: [3]))
    }

    // The socket can reconnect before Talk has read the drop: what was on its way is still not sent.
    @Test func whatWaitedToBeSentIsNotSentOnTheNextConnection() async throws {
        let model = model()
        model.show(conversation: 7)
        let socket = try await live(model)
        socket.blocksSends = true
        let frames = (1...3).map { pcmData([Int16($0)]) }
        for frame in frames { engine.microphone(frame) }
        try await settle()
        socket.state(.waiting(.milliseconds(500)))
        socket.state(.connecting)
        socket.state(.connected)
        socket.blocksSends = false
        try await settle()
        #expect(socket.audio.isEmpty)
        socket.server(#"{"type":"ready","conversationId":7,"outputSampleRate":24000}"#)
        try await waitUntil { model.connection == .connected }
        let next = pcmData([4])
        engine.microphone(next)
        try await waitUntil { socket.audio == [next] }
    }

    @Test func aFullQueueDropsOldAudioAndKeepsReports() async throws {
        let model = model()
        let socket = try await live(model)
        socket.blocksSends = true
        let frames = (0..<60).map { pcmData([Int16($0)]) }
        engine.microphone(frames[0])
        try await waitUntil { socket.waitingSends == 1 }
        for frame in frames[1..<30] { engine.microphone(frame) }
        engine.heard[1] = 300
        socket.server(#"{"type":"speech.cancel","response":1}"#)
        try await settle()
        for frame in frames[30...] { engine.microphone(frame) }
        try await settle()
        socket.blocksSends = false
        try await waitUntil { socket.audio.last == frames[59] }
        // The first frame was on its way; of the rest, the newest second waited.
        #expect(socket.audio == [frames[0]] + frames[10...])
        #expect(socket.messages("playback").count == 1)
    }

    @Test func muteBeforeReadyIsSentWithReady() async throws {
        let model = model()
        model.setMuted(true)
        model.open()
        let socket = sockets.last
        try await waitUntil { socket.started }
        #expect(socket.messages.isEmpty)
        socket.server(#"{"type":"ready","conversationId":7,"outputSampleRate":24000}"#)
        try await waitUntil { socket.messages("mute").count == 1 }
    }

    // MARK: Round 1: endings and stale lines

    @Test func aFatalErrorKeepsItsReasonWhenTheCloseFollows() async throws {
        let model = model()
        let socket = try await live(model)
        socket.server(#"{"type":"error","code":"voice_unavailable","message":"Worker down","fatal":true}"#)
        socket.state(.closed)
        try await waitUntil { model.phase == .ended(.failed(code: "voice_unavailable")) }
    }

    @Test func aDeletedConversationStartsANewOneNextTime() async throws {
        let model = model()
        let socket = try await live(model, conversationId: 7)
        socket.server(#"{"type":"error","code":"not_found","message":"The conversation is gone","fatal":true}"#)
        try await waitUntil { model.phase == .ended(.failed(code: "not_found")) }
        #expect(model.conversationId == nil)
        model.open()
        #expect(sockets.last.conversationId == nil)
        #expect(model.entries.isEmpty)
    }

    @Test func aConversationDeletedElsewhereStartsANewOneNextTime() async throws {
        let model = model()
        model.show(conversation: 7)
        model.open()
        let socket = sockets.last
        try await waitUntil { socket.started }
        socket.state(.notFound)
        try await waitUntil { model.phase == .ended(.failed(code: "not_found")) }
        #expect(model.conversationId == nil)
        model.open()
        #expect(sockets.last.conversationId == nil)
    }

    @Test func showingNoConversationStartsANewOne() async throws {
        let model = model()
        let socket = try await live(model, conversationId: 7)
        socket.server(#"{"type":"transcript","text":"Hello","final":true}"#)
        try await waitUntil { model.entries.count == 1 }
        model.show(conversation: nil)
        #expect(model.phase == .idle && model.conversationId == nil && model.entries.isEmpty)
        try await waitUntil { socket.stopped }
        model.open()
        #expect(sockets.last.conversationId == nil)
    }

    @Test func aDropEndsAnAnsweredQuestionAndACancelEndsTheToolLine() async throws {
        let model = model()
        model.show(conversation: 7)
        let socket = try await live(model)
        socket.server(#"{"type":"response.start","response":1}"#)
        socket.server(#"{"type":"tool","id":"c1","name":"web_search","status":"running"}"#)
        try await waitUntil { model.activity == "web_search" }
        socket.server(#"{"type":"speech.cancel","response":1}"#)
        try await waitUntil { model.activity == nil }
        socket.server(#"{"type":"response.start","response":2}"#)
        socket.server(#"{"type":"tool","id":"c2","name":"save_memory","status":"waiting"}"#)
        socket.server(#"{"type":"confirm","confirmationId":"k1","tool":"save_memory","summary":"Plums"}"#)
        try await waitUntil { model.entries.last?.confirmations.isEmpty == false }
        await model.answer(try #require(model.entries.last?.confirmations.first), approve: true)
        socket.state(.waiting(.milliseconds(500)))
        try await waitUntil { model.connection == .reconnecting }
        let question = try #require(model.entries.last?.confirmations.first)
        #expect(question.isEnded && question.state == .answering(approve: true))
    }

    @Test func aChipRequestThatFinishesAfterLeavingChangesNothing() async throws {
        let server = StubProtocol.baseURL { _ in
            .response(status: 409, body: #"{"error":{"code":"changed","message":"x"}}"#, delay: 0.2)
        }
        let model = model(server: server)
        let socket = try await live(model)
        socket.server(#"{"type":"transcript","text":"Ben likes apple cake","final":true}"#)
        let memory = ChatFixtures.memory(id: 5, content: "Ben likes apple cake")
        socket.server(#"{"type":"memory","action":"saved","memory":\#(memory)}"#)
        try await waitUntil { model.entries.first?.memories.isEmpty == false }
        let undo = Task { await model.undo(try #require(model.entries.first?.memories.first)) }
        try await settle()
        model.close()
        _ = await undo.result
        #expect(model.error == nil)
    }

    @Test func aMemoryWithoutALineOfThisSessionGetsALineOfItsOwn() async throws {
        let model = model()
        let first = try await live(model)
        first.server(#"{"type":"transcript","text":"Earlier words","final":true}"#)
        try await waitUntil { model.entries.count == 1 }
        model.close()
        let socket = try await ready(model)
        let memory = ChatFixtures.memory(id: 5, content: "Plums in June")
        socket.server(#"{"type":"memory","action":"saved","memory":\#(memory)}"#)
        try await waitUntil { model.entries.count == 2 }
        #expect(model.entries[0].memories.isEmpty)
        #expect(model.entries[1].role == .user && model.entries[1].text.isEmpty)
        #expect(model.entries[1].memories.map(\.memoryId) == [5])
    }

    @Test func theReplyLevelDoesNotCarryOverToListening() async throws {
        let model = model()
        let socket = try await live(model)
        socket.server(#"{"type":"state","state":"speaking"}"#)
        let loud = (0..<24000).map { Int16(30000 * sin(Double($0) * 0.3)) }
        socket.server(audio: audio(response: 1, samples: loud))
        try await waitUntil { model.level > 0.9 }
        socket.server(#"{"type":"state","state":"listening"}"#)
        socket.server(#"{"type":"state","state":"speaking"}"#)
        // A second of levels was left; they went when the state left speaking.
        try await waitUntil { model.level == 0 }
    }

    // MARK: Round 1: polls

    @Test func thePollStopsAfterItsReport() async throws {
        let model = model()
        let socket = try await live(model)
        engine.finished.insert(2)
        socket.server(#"{"type":"response.end","response":2}"#)
        try await waitUntil { socket.messages("playback").count == 1 }
        let polls = engine.finishedPolls
        try await settle()
        #expect(engine.finishedPolls == polls)
    }

    @Test func thePollStopsAfterADroppedReply() async throws {
        let model = model()
        let socket = try await live(model)
        socket.server(#"{"type":"response.end","response":2}"#)
        try await waitUntil { engine.finishedPolls > 0 }
        engine.emit(.playbackDropped(response: 2, playedMs: 400))
        try await waitUntil { socket.messages("playback").count == 1 }
        let polls = engine.finishedPolls
        try await settle()
        #expect(engine.finishedPolls == polls)
    }

    // MARK: Round 1: a no to a family save

    // A family save asked because of web content has the same summary, but a no saves nothing there.
    @Test func onlyTheServerSaysThatANoKeepsItPrivate() async throws {
        let model = model()
        let socket = try await live(model)
        socket.server(#"{"type":"response.start","response":1}"#)
        socket.server(#"{"type":"tool","id":"c1","name":"save_memory","status":"waiting"}"#)
        socket.server(
            #"{"type":"confirm","confirmationId":"k1","tool":"save_memory","summary":"Save memory (family): \"Bins\"","decline":"nothing"}"#
        )
        try await waitUntil { model.entries.first?.confirmations.isEmpty == false }
        #expect(model.entries.first?.confirmations.first?.keepsPrivateOnNo == false)
        await model.answer(try #require(model.entries.first?.confirmations.first), approve: false)
        socket.server(#"{"type":"tool","id":"c1","name":"save_memory","status":"declined"}"#)
        try await waitUntil { model.entries.first?.confirmations.first?.state == .declined }
    }

    @Test func aSpokenNoToAFamilySaveKeepsItPrivate() async throws {
        let model = model()
        let socket = try await live(model)
        socket.server(#"{"type":"transcript","text":"Remember the bins for everyone","final":true}"#)
        socket.server(#"{"type":"response.start","response":1}"#)
        socket.server(#"{"type":"tool","id":"c1","name":"save_memory","status":"waiting"}"#)
        socket.server(
            #"{"type":"confirm","confirmationId":"k1","tool":"save_memory","summary":"Save memory (family): \"Bins on Tuesday\"","decline":"keep_private"}"#
        )
        socket.server(#"{"type":"transcript","text":"No","final":true}"#)
        let mine = ChatFixtures.memory(id: 6, content: "Bins on Tuesday")
        socket.server(#"{"type":"memory","action":"saved","memory":\#(mine)}"#)
        socket.server(#"{"type":"tool","id":"c1","name":"save_memory","status":"done"}"#)
        try await waitUntil { model.entries.contains { $0.confirmations.first?.isFinal == true } }
        let question = try #require(model.entries.first { !$0.confirmations.isEmpty }?.confirmations.first)
        #expect(question.state == .keptPrivate)
    }

    @Test func aTappedNoToAFamilySaveKeepsItPrivate() async throws {
        let model = model()
        let socket = try await live(model)
        socket.server(#"{"type":"response.start","response":1}"#)
        socket.server(#"{"type":"tool","id":"c1","name":"save_memory","status":"waiting"}"#)
        socket.server(
            #"{"type":"confirm","confirmationId":"k1","tool":"save_memory","summary":"Save memory (family): \"Bins\"","decline":"keep_private"}"#
        )
        try await waitUntil { model.entries.first?.confirmations.isEmpty == false }
        await model.answer(try #require(model.entries.first?.confirmations.first), approve: false)
        let mine = ChatFixtures.memory(id: 6, content: "Bins")
        socket.server(#"{"type":"memory","action":"saved","memory":\#(mine)}"#)
        socket.server(#"{"type":"tool","id":"c1","name":"save_memory","status":"done"}"#)
        try await waitUntil { model.entries.first?.confirmations.first?.state == .keptPrivate }
    }

    @Test func theStandInEndsItsFramesOnStopAfterASecondStart() async throws {
        let engine = SilentAudioEngine()
        try await engine.start(outputSampleRate: 24_000)
        engine.stop()
        try await engine.start(outputSampleRate: 24_000)
        let frames = engine.frames
        engine.stop()
        var iterator = frames.makeAsyncIterator()
        #expect(await iterator.next() == nil)
    }
}
