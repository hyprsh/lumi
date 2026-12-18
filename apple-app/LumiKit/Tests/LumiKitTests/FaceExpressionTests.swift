import Foundation
import Synchronization
import Testing

@testable import LumiKit

/// Each row of issue 110's two tables, from the socket's events through the Talk model to the face. Time is a value:
/// the face is asked about a moment relative to when the model saw the event.
extension TalkModelTests {
    func face(_ model: TalkModel, _ seconds: Double = 0, after moment: KeyPath<FaceMoments, Date?>) throws -> FaceLook {
        let start = try #require(model.face.moments[keyPath: moment])
        return FaceLook(model.face, at: start.addingTimeInterval(seconds))
    }

    func face(_ model: TalkModel) -> FaceLook { FaceLook(model.face, at: Date()) }

    // MARK: Expressions

    @Test func waitingWhileListeningAndNobodySpeaks() async throws {
        let model = model()
        _ = try await live(model)
        #expect(try face(model, 10, after: \.quietSince) == FaceLook(expression: .waiting))
    }

    @Test func hearingFromSpeechStartedUntilSpeechStopped() async throws {
        let model = model()
        let socket = try await live(model)
        socket.server(#"{"type":"speech.started"}"#)
        try await waitUntil { model.isHearing }
        #expect(face(model).expression == .hearing)
        socket.server(#"{"type":"speech.stopped"}"#)
        try await waitUntil { !model.isHearing }
        #expect(face(model).expression == .waiting)
    }

    @Test func thinkingWhileTheStateIsThinking() async throws {
        let model = model()
        let socket = try await live(model)
        socket.server(#"{"type":"state","state":"thinking"}"#)
        try await waitUntil { model.voiceState == .thinking }
        #expect(face(model).expression == .thinking)
    }

    @Test(arguments: ["web_search", "web_fetch", "search_memory", "search_conversations"])
    func searchingWhileASearchRuns(tool: String) async throws {
        let model = model()
        let socket = try await live(model)
        socket.server(#"{"type":"state","state":"thinking"}"#)
        socket.server(#"{"type":"tool","id":"c1","name":"\#(tool)","status":"running"}"#)
        try await waitUntil { model.activity == tool }
        #expect(face(model).expression == .searching)
    }

    @Test func workingWhileAnotherToolRuns() async throws {
        let model = model()
        let socket = try await live(model)
        socket.server(#"{"type":"state","state":"thinking"}"#)
        socket.server(#"{"type":"tool","id":"c1","name":"create_reminder","status":"running"}"#)
        try await waitUntil { model.activity == "create_reminder" }
        #expect(face(model).expression == .working)
        socket.server(#"{"type":"tool","id":"c1","name":"create_reminder","status":"done"}"#)
        try await waitUntil { model.activity == nil }
        #expect(face(model).expression == .thinking)
    }

    @Test func speakingWhileTheStateIsSpeaking() async throws {
        let model = model()
        let socket = try await live(model)
        socket.server(#"{"type":"state","state":"speaking"}"#)
        try await waitUntil { model.voiceState == .speaking }
        #expect(face(model).expression == .speaking)
    }

    @Test func askingWhileTheStateIsConfirming() async throws {
        let model = model()
        let socket = try await live(model)
        socket.server(#"{"type":"state","state":"confirming"}"#)
        try await waitUntil { model.voiceState == .confirming }
        #expect(face(model).expression == .asking)
    }

    @Test func savedForAMomentAfterAMemoryEvent() async throws {
        let model = model()
        let socket = try await live(model)
        socket.server(#"{"type":"state","state":"thinking"}"#)
        let memory = ChatFixtures.memory(id: 5, content: "Ben likes apple cake")
        socket.server(#"{"type":"memory","action":"saved","memory":\#(memory)}"#)
        try await waitUntil { model.face.moments.saved != nil }
        #expect(try face(model, 0, after: \.saved).expression == .saved)
        #expect(try face(model, 1.5, after: \.saved).expression == .saved)
        #expect(try face(model, 1.6, after: \.saved).expression == .thinking)
    }

    @Test(arguments: [TalkModel.VoiceState.thinking, .speaking])
    func interruptedThenHearingWhenTheUserSpeaksOverLumi(state: TalkModel.VoiceState) async throws {
        let model = model()
        let socket = try await live(model)
        socket.server(#"{"type":"state","state":"\#(state.rawValue)"}"#)
        socket.server(#"{"type":"speech.started"}"#)
        try await waitUntil { model.isHearing }
        #expect(try face(model, 0, after: \.interrupted).expression == .interrupted)
        #expect(try face(model, 0.7, after: \.interrupted).expression == .interrupted)
        #expect(try face(model, 0.8, after: \.interrupted).expression == .hearing)
    }

    @Test func speechWhileListeningIsNoInterruption() async throws {
        let model = model()
        let socket = try await live(model)
        socket.server(#"{"type":"speech.started"}"#)
        try await waitUntil { model.isHearing }
        #expect(model.face.moments.interrupted == nil)
    }

    @Test func confusedAfterAnErrorThatDoesNotEndTheSession() async throws {
        let model = model()
        let socket = try await live(model)
        socket.server(#"{"type":"error","code":"llm_timeout","message":"Timed out","fatal":false}"#)
        try await waitUntil { model.notice == "llm_timeout" }
        #expect(try face(model, 0, after: \.confused).expression == .confused)
        #expect(try face(model, 2.5, after: \.confused).expression == .confused)
        #expect(try face(model, 2.6, after: \.confused).expression == .waiting)
    }

    @Test func confusedAfterAToolThatEndsWithAnError() async throws {
        let model = model()
        let socket = try await live(model)
        socket.server(#"{"type":"state","state":"thinking"}"#)
        socket.server(#"{"type":"tool","id":"c1","name":"create_reminder","status":"running"}"#)
        socket.server(#"{"type":"tool","id":"c1","name":"create_reminder","status":"error"}"#)
        try await waitUntil { model.face.moments.confused != nil }
        #expect(try face(model, 0, after: \.confused).expression == .confused)
    }

    @Test func dizzyWhileTheSocketReconnects() async throws {
        let model = model()
        model.show(conversation: 7)
        let socket = try await live(model)
        socket.state(.waiting(.milliseconds(500)))
        socket.state(.connecting)
        try await waitUntil { model.connection == .reconnecting }
        #expect(face(model).expression == .dizzy)
        socket.server(#"{"type":"ready","conversationId":7,"outputSampleRate":24000}"#)
        try await waitUntil { model.connection == .connected }
        #expect(face(model).expression == .waiting)
    }

    @Test func mutedWhileMuteIsOn() async throws {
        let model = model()
        _ = try await live(model)
        model.setMuted(true)
        #expect(face(model).expression == .muted)
        model.setMuted(false)
        #expect(face(model).expression == .waiting)
    }

    @Test func asleepBeforeReadyAndAfterAFatalError() async throws {
        let model = model()
        #expect(face(model).expression == .asleep)
        model.open()
        #expect(face(model).expression == .asleep)
        let socket = sockets.last
        try await waitUntil { socket.started }
        socket.server(#"{"type":"ready","conversationId":7,"outputSampleRate":24000}"#)
        try await waitUntil { model.connection == .connected }
        #expect(face(model).expression == .waiting)
        socket.server(#"{"type":"error","code":"voice_unavailable","message":"Worker down","fatal":true}"#)
        try await waitUntil { model.phase == .ended(.failed(code: "voice_unavailable")) }
        #expect(face(model).expression == .asleep)
    }

    // MARK: Extras with a trigger

    @Test func peekabooWhenTheCallIsReadyNotAfterAReconnect() async throws {
        let model = model()
        model.show(conversation: 7)
        let socket = try await live(model)
        let ready = try #require(model.face.moments.ready)
        #expect(
            try face(model, 0, after: \.ready)
                == FaceLook(expression: .waiting, extra: .peekaboo, extraStart: ready))
        #expect(try face(model, 2.3, after: \.ready).extra == .peekaboo)
        #expect(try face(model, 2.4, after: \.ready).extra == nil)
        socket.state(.waiting(.milliseconds(500)))
        socket.state(.connecting)
        try await waitUntil { model.connection == .reconnecting }
        socket.server(#"{"type":"ready","conversationId":7,"outputSampleRate":24000}"#)
        try await waitUntil { model.connection == .connected }
        #expect(model.face.moments.ready == ready)
    }

    @Test func noddingOffAfterSixtySecondsOfWaiting() async throws {
        let model = model()
        let socket = try await live(model)
        socket.server(#"{"type":"speech.started"}"#)
        socket.server(#"{"type":"speech.stopped"}"#)
        try await waitUntil { !model.isHearing && model.face.moments.quietSince != nil }
        let quiet = try #require(model.face.moments.quietSince)
        #expect(try face(model, 59, after: \.quietSince).extra == nil)
        #expect(
            try face(model, 60, after: \.quietSince)
                == FaceLook(expression: .waiting, extra: .noddingOff, extraStart: quiet.addingTimeInterval(60)))
        let start = quiet.addingTimeInterval(60)
        #expect(FaceLook(model.face, at: start.addingTimeInterval(3.1)).extra == .noddingOff)
        // Once: after it played, the face waits on.
        #expect(FaceLook(model.face, at: start.addingTimeInterval(3.2)) == FaceLook(expression: .waiting))
        #expect(try face(model, 120, after: \.quietSince) == FaceLook(expression: .waiting))
    }

    @Test func eachEventStartsTheQuietAgain() async throws {
        let model = model()
        let socket = try await live(model)
        let first = try #require(model.face.moments.quietSince)
        try await Task.sleep(for: .milliseconds(5))
        socket.server(#"{"type":"speech.started"}"#)
        try await waitUntil { (model.face.moments.quietSince ?? first) > first }
        let second = try #require(model.face.moments.quietSince)
        model.setMuted(true)
        #expect(try #require(model.face.moments.quietSince) > second)
    }

    @Test func aroundTheGlobeOnceWhenASearchRunsLongerThanSixSeconds() async throws {
        let model = model()
        let socket = try await live(model)
        socket.server(#"{"type":"state","state":"thinking"}"#)
        socket.server(#"{"type":"tool","id":"c1","name":"web_search","status":"running"}"#)
        try await waitUntil { model.face.moments.search != nil }
        let search = try #require(model.face.moments.search)
        #expect(try face(model, 5.9, after: \.search) == FaceLook(expression: .searching))
        #expect(
            try face(model, 6, after: \.search)
                == FaceLook(expression: .searching, extra: .aroundTheGlobe, extraStart: search.addingTimeInterval(6)))
        let start = search.addingTimeInterval(6)
        #expect(FaceLook(model.face, at: start.addingTimeInterval(1.8)).extra == .aroundTheGlobe)
        // Once per search, not twice.
        #expect(FaceLook(model.face, at: start.addingTimeInterval(1.9)) == FaceLook(expression: .searching))
        #expect(try face(model, 30, after: \.search) == FaceLook(expression: .searching))
        // The same call said again is the same search; another call is a new one.
        socket.server(#"{"type":"tool","id":"c1","name":"web_search","status":"running"}"#)
        try await settle()
        #expect(model.face.moments.search == search)
        socket.server(#"{"type":"tool","id":"c1","name":"web_search","status":"done"}"#)
        try await waitUntil { model.face.moments.search == nil }
        socket.server(#"{"type":"tool","id":"c2","name":"search_memory","status":"running"}"#)
        try await waitUntil { model.face.moments.search != nil }
        #expect(try #require(model.face.moments.search) > search)
    }

    @Test func aToolThatIsNoSearchIsNoSearch() async throws {
        let model = model()
        let socket = try await live(model)
        socket.server(#"{"type":"tool","id":"c1","name":"create_reminder","status":"running"}"#)
        try await waitUntil { model.activity == "create_reminder" }
        #expect(model.face.moments.search == nil)
    }

    @Test func eyeRollWhenAToolIsDeclined() async throws {
        let model = model()
        let socket = try await live(model)
        socket.server(#"{"type":"tool","id":"c1","name":"save_memory","status":"waiting"}"#)
        socket.server(#"{"type":"tool","id":"c1","name":"save_memory","status":"declined"}"#)
        try await waitUntil { model.face.moments.declined != nil }
        #expect(try face(model, 0, after: \.declined).extra == .eyeRoll)
        #expect(try face(model, 1.3, after: \.declined).extra != .eyeRoll)
    }

    @Test func winkWhenUndoIsTapped() async throws {
        let model = model()
        let socket = try await live(model)
        socket.server(#"{"type":"transcript","text":"Ben likes apple cake","final":true}"#)
        let memory = ChatFixtures.memory(id: 5, content: "Ben likes apple cake")
        socket.server(#"{"type":"memory","action":"saved","memory":\#(memory)}"#)
        try await waitUntil { model.entries.first?.memories.isEmpty == false }
        await model.undo(try #require(model.entries.first?.memories.first))
        #expect(try face(model, 0, after: \.undone).extra == .wink)
        #expect(try face(model, 1, after: \.undone).extra != .wink)
    }

    @Test func aNewSessionForgetsTheLastOnesMoments() async throws {
        let model = model()
        let socket = try await live(model)
        socket.server(#"{"type":"tool","id":"c1","name":"save_memory","status":"declined"}"#)
        try await waitUntil { model.face.moments.declined != nil }
        model.close()
        model.open()
        #expect(model.face.moments == FaceMoments())
    }

    // MARK: Round 1

    @Test func hearingAfterThinkingSwellsWithTheMicrophone() async throws {
        let model = model()
        let socket = try await live(model)
        socket.server(#"{"type":"state","state":"thinking"}"#)
        socket.server(#"{"type":"speech.started"}"#)
        try await waitUntil { model.isHearing }
        let loud = (0..<320).map { Int16(16000 * sin(Double($0) * 0.3)) }
        for _ in 0..<5 { engine.microphone(pcmData(loud)) }
        try await waitUntil { model.level > 0.8 }
        // The meter does not set it back to the thinking's 0.
        try await settle()
        #expect(model.level > 0.8)
    }

    @Test func hearingOverTheReplyFollowsTheMicrophoneNotTheReply() async throws {
        let model = model()
        let socket = try await live(model)
        socket.server(#"{"type":"state","state":"speaking"}"#)
        // Two seconds of a loud reply: its levels would be about 1.
        let reply = (0..<48000).map { Int16(30000 * sin(Double($0) * 0.3)) }
        socket.server(audio: audio(response: 1, samples: reply))
        try await waitUntil { model.level > 0.9 }
        socket.server(#"{"type":"speech.started"}"#)
        try await waitUntil { model.isHearing }
        // A quiet voice: about 0.39.
        let quiet = (0..<320).map { Int16(1000 * sin(Double($0) * 0.3)) }
        for _ in 0..<5 { engine.microphone(pcmData(quiet)) }
        try await waitUntil { model.level > 0.3 && model.level < 0.5 }
        try await settle()
        #expect(model.level > 0.3 && model.level < 0.5)
    }

    @Test func aWinkWhileSpeakingIsDroppedNotPlayedLater() async throws {
        let model = model()
        let socket = try await live(model)
        socket.server(#"{"type":"transcript","text":"Ben likes apple cake","final":true}"#)
        let memory = ChatFixtures.memory(id: 5, content: "Ben likes apple cake")
        socket.server(#"{"type":"memory","action":"saved","memory":\#(memory)}"#)
        socket.server(#"{"type":"state","state":"speaking"}"#)
        try await waitUntil { model.voiceState == .speaking && model.entries.first?.memories.isEmpty == false }
        await model.undo(try #require(model.entries.first?.memories.first))
        #expect(model.face.moments.undone == nil)
        socket.server(#"{"type":"state","state":"listening"}"#)
        try await waitUntil { model.voiceState == .listening }
        #expect(face(model).extra != .wink)
    }

    @Test func anEyeRollWhileSpeakingIsDroppedNotPlayedLater() async throws {
        let model = model()
        let socket = try await live(model)
        socket.server(#"{"type":"state","state":"speaking"}"#)
        socket.server(#"{"type":"tool","id":"c1","name":"save_memory","status":"declined"}"#)
        socket.server(#"{"type":"state","state":"listening"}"#)
        socket.server(#"{"type":"transcript","text":"Never mind","final":true}"#)
        try await waitUntil { model.entries.count == 1 }
        #expect(model.face.moments.declined == nil)
    }

    // The server reports `declined` while it still says confirming, and says thinking right after.
    @Test func anEyeRollAfterTheQuestionWasDeclined() async throws {
        let model = model()
        let socket = try await live(model)
        socket.server(#"{"type":"tool","id":"c1","name":"save_memory","status":"waiting"}"#)
        socket.server(#"{"type":"state","state":"confirming"}"#)
        socket.server(#"{"type":"tool","id":"c1","name":"save_memory","status":"declined"}"#)
        socket.server(#"{"type":"state","state":"thinking"}"#)
        try await waitUntil { model.voiceState == .thinking }
        #expect(try face(model, 0.1, after: \.declined).extra == .eyeRoll)
    }

    @Test func undoEndsOnlyTheSmileOfItsOwnMemory() async throws {
        let model = model()
        let socket = try await live(model)
        socket.server(#"{"type":"transcript","text":"Ben likes apple cake","final":true}"#)
        let first = ChatFixtures.memory(id: 5, content: "Ben likes apple cake")
        socket.server(#"{"type":"memory","action":"saved","memory":\#(first)}"#)
        try await waitUntil { model.entries.first?.memories.count == 1 }
        let second = ChatFixtures.memory(id: 6, content: "Ben likes plums")
        socket.server(#"{"type":"memory","action":"saved","memory":\#(second)}"#)
        try await waitUntil { model.entries.first?.memories.count == 2 }
        let smile = try #require(model.face.moments.saved)
        await model.undo(try #require(model.entries.first?.memories.first { $0.memoryId == 5 }))
        #expect(model.face.moments.saved == smile)
        await model.undo(try #require(model.entries.first?.memories.first { $0.memoryId == 6 }))
        #expect(model.face.moments.saved == nil)
    }

    @Test func aDroppedConnectionEndsTheSearch() async throws {
        let model = model()
        model.show(conversation: 7)
        let socket = try await live(model)
        socket.server(#"{"type":"tool","id":"c1","name":"web_search","status":"running"}"#)
        try await waitUntil { model.face.moments.search != nil }
        socket.state(.waiting(.milliseconds(500)))
        try await waitUntil { model.connection == .reconnecting }
        #expect(model.face.moments.search == nil)
    }

    @Test func leavingEndsTheSearch() async throws {
        let model = model()
        let socket = try await live(model)
        socket.server(#"{"type":"tool","id":"c1","name":"web_search","status":"running"}"#)
        try await waitUntil { model.face.moments.search != nil }
        model.close()
        #expect(model.face.moments.search == nil)
    }

    @Test func anotherToolEndsTheSearch() async throws {
        let model = model()
        let socket = try await live(model)
        socket.server(#"{"type":"tool","id":"c1","name":"web_search","status":"running"}"#)
        try await waitUntil { model.face.moments.search != nil }
        socket.server(#"{"type":"tool","id":"c2","name":"create_reminder","status":"running"}"#)
        try await waitUntil { model.activity == "create_reminder" }
        #expect(model.face.moments.search == nil)
    }

    @Test func speechDuringASearchDropsItsTrip() async throws {
        let model = model()
        let socket = try await live(model)
        socket.server(#"{"type":"tool","id":"c1","name":"web_search","status":"running"}"#)
        try await waitUntil { model.face.moments.search != nil }
        socket.server(#"{"type":"speech.started"}"#)
        try await waitUntil { model.isHearing }
        #expect(model.face.moments.search == nil)
    }

    // Reply audio comes only while Lumi speaks, and the state events around it start the quiet: the audio itself
    // does not, so 50 frames a second do not change what the face is given.
    @Test func audioDoesNotStartTheQuiet() async throws {
        let model = model()
        let socket = try await live(model)
        let quiet = try #require(model.face.moments.quietSince)
        let speech = audio(response: 1, samples: [1, 2, 3])
        socket.server(audio: speech)
        try await waitUntil { engine.played == [speech] }
        #expect(model.face.moments.quietSince == quiet)
    }

    // MARK: Round 2

    @Test func theReplyPulseKeepsUpWhileTheUserIsHeard() async throws {
        let clock = MeterClock()
        let model = TalkModel(
            device: DeviceSession(
                store: MemoryTokenStore(
                    Credentials(server: StubProtocol.baseURL { _ in .response(status: 204, body: "") }, token: "t")),
                deviceName: "Test Phone", urlSession: StubProtocol.session),
            engine: engine,
            makeSocket: { [sockets] _, conversationId in
                let socket = FakeSocket(conversationId: conversationId)
                sockets.all.append(socket)
                return socket
            },
            sleep: { _ in await clock.sleep() })
        let socket = try await live(model)
        try await waitUntil { clock.entered == 1 }
        socket.server(#"{"type":"state","state":"speaking"}"#)
        // A second of a loud reply, then a second of silence: ten levels of about 1, then ten of 0.
        let reply = (0..<48000).map { $0 < 24000 ? Int16(30000 * sin(Double($0) * 0.3)) : 0 }
        socket.server(audio: audio(response: 1, samples: reply))
        try await waitUntil { engine.played.count == 1 }
        clock.tick()
        try await waitUntil { clock.entered == 2 }
        #expect(model.level > 0.9)
        // The user is heard for two seconds of the reply, which plays on.
        socket.server(#"{"type":"speech.started"}"#)
        try await waitUntil { model.isHearing }
        for step in 3...22 {
            clock.tick()
            try await waitUntil { clock.entered == step }
        }
        socket.server(#"{"type":"speech.stopped"}"#)
        try await waitUntil { !model.isHearing }
        clock.tick()
        try await waitUntil { clock.entered == 23 }
        #expect(model.level < 0.1)
    }

    @Test func undoDuringAQuestionPlaysNoWinkLater() async throws {
        let model = model()
        let socket = try await live(model)
        socket.server(#"{"type":"transcript","text":"Ben likes apple cake","final":true}"#)
        let memory = ChatFixtures.memory(id: 5, content: "Ben likes apple cake")
        socket.server(#"{"type":"memory","action":"saved","memory":\#(memory)}"#)
        socket.server(#"{"type":"state","state":"confirming"}"#)
        try await waitUntil { model.voiceState == .confirming && model.entries.first?.memories.isEmpty == false }
        await model.undo(try #require(model.entries.first?.memories.first))
        #expect(model.face.moments.undone == nil)
    }

    @Test func hearingEndsAnExtraForGood() async throws {
        let model = model()
        let socket = try await live(model)
        #expect(model.face.moments.ready != nil)
        socket.server(#"{"type":"speech.started"}"#)
        socket.server(#"{"type":"speech.stopped"}"#)
        try await waitUntil { model.face.moments.ready == nil }
        #expect(face(model).extra == nil)
    }
}

/// Precedence and the timed extras, with the model's knowledge as a value.
struct FacePrecedenceTests {
    let now = Date(timeIntervalSinceReferenceDate: 1000)

    func look(_ input: FaceInput, _ seconds: Double = 0) -> FaceLook {
        FaceLook(input, at: now.addingTimeInterval(seconds))
    }

    func moments(_ change: (inout FaceMoments) -> Void) -> FaceMoments {
        var moments = FaceMoments()
        change(&moments)
        return moments
    }

    @Test func muteDuringSpeakingIsMuted() {
        #expect(look(FaceInput(voiceState: .speaking, isMuted: true)).expression == .muted)
    }

    @Test func anErrorDuringAToolIsConfused() {
        let input = FaceInput(voiceState: .thinking, tool: "create_reminder", moments: moments { $0.confused = now })
        #expect(look(input).expression == .confused)
        #expect(look(input, 2.6).expression == .working)
    }

    @Test func aReconnectWhileMutedIsMuted() {
        #expect(look(FaceInput(connection: .reconnecting, isMuted: true)).expression == .muted)
    }

    @Test func asleepBeforeReadyBeatsEverything() {
        let all = moments {
            $0.saved = now
            $0.confused = now
            $0.interrupted = now
            $0.ready = now
        }
        for phase in [TalkModel.Phase.idle, .interrupted, .ended(.closed)] {
            #expect(
                look(FaceInput(phase: phase, isHearing: true, isMuted: true, moments: all))
                    == FaceLook(expression: .asleep))
        }
        #expect(
            look(FaceInput(connection: .connecting, isHearing: true, isMuted: true, moments: all))
                == FaceLook(expression: .asleep))
    }

    @Test func speakingAndAskingAreNotInterruptedBySavedOrConfusedOnlyWhenHearing() {
        #expect(look(FaceInput(voiceState: .confirming, moments: moments { $0.saved = now })).expression == .asking)
        #expect(look(FaceInput(isHearing: true, moments: moments { $0.confused = now })).expression == .hearing)
        #expect(look(FaceInput(voiceState: .speaking, moments: moments { $0.saved = now })).expression == .saved)
    }

    @Test func extrasNeverPlayDuringHearingSpeakingOrAsking() {
        let all = moments {
            $0.ready = now
            $0.quietSince = now.addingTimeInterval(-60)
            $0.search = now.addingTimeInterval(-6)
            $0.declined = now
            $0.undone = now
        }
        for input in [
            FaceInput(isHearing: true, tool: "web_search", moments: all),
            FaceInput(voiceState: .speaking, tool: "web_search", moments: all),
            FaceInput(voiceState: .confirming, tool: "web_search", moments: all),
        ] {
            #expect(look(input).extra == nil)
        }
    }

    @Test func extrasPlayOverThinkingSearchingAndWorking() {
        let declined = moments { $0.declined = now }
        #expect(look(FaceInput(voiceState: .thinking, moments: declined)).extra == .eyeRoll)
        #expect(look(FaceInput(voiceState: .thinking, tool: "web_fetch", moments: declined)).extra == .eyeRoll)
        #expect(look(FaceInput(voiceState: .thinking, tool: "create_reminder", moments: declined)).extra == .eyeRoll)
        #expect(look(FaceInput(isMuted: true, moments: declined)).extra == nil)
        #expect(look(FaceInput(connection: .reconnecting, moments: declined)).extra == nil)
    }

    @Test func noddingOffOnlyWhileWaiting() {
        let quiet = moments { $0.quietSince = now.addingTimeInterval(-60) }
        #expect(look(FaceInput(moments: quiet)).extra == .noddingOff)
        #expect(look(FaceInput(voiceState: .thinking, moments: quiet)).extra == nil)
    }

    @Test func aroundTheGlobeOnlyWhileTheSearchRuns() {
        let search = moments { $0.search = now.addingTimeInterval(-6) }
        #expect(look(FaceInput(voiceState: .thinking, tool: "web_search", moments: search)).extra == .aroundTheGlobe)
        #expect(look(FaceInput(voiceState: .thinking, moments: search)).extra == nil)
    }

    @Test func theNewestExtraWins() {
        let both = moments {
            $0.ready = now
            $0.undone = now.addingTimeInterval(0.5)
        }
        #expect(
            look(FaceInput(moments: both), 0.6)
                == FaceLook(expression: .waiting, extra: .wink, extraStart: now.addingTimeInterval(0.5)))
    }

    @Test func extrasWithoutATriggerAreNeverReturned() {
        let untriggered = Set(FaceExtra.allCases.filter { !$0.hasTrigger })
        #expect(untriggered == [.overTheTop, .crossEyed, .doubleTake, .giggle, .shy])
        // Each trigger in turn over ten seconds, then the short reactions, then long after every extra's window.
        let every = moments {
            $0.ready = now
            $0.declined = now.addingTimeInterval(3)
            $0.undone = now.addingTimeInterval(5)
            $0.quietSince = now.addingTimeInterval(7 - 60)
            $0.search = now.addingTimeInterval(7 - 6)
            $0.saved = now.addingTimeInterval(12)
            $0.confused = now.addingTimeInterval(14)
            $0.interrupted = now.addingTimeInterval(17)
        }
        var seen: Set<FaceExtra> = []
        for state in [nil, TalkModel.VoiceState.listening, .thinking, .speaking, .confirming] {
            for tool in [nil, "web_search", "create_reminder"] {
                for hearing in [false, true] {
                    for step in 0..<400 {
                        let look = look(
                            FaceInput(voiceState: state, isHearing: hearing, tool: tool, moments: every),
                            Double(step) / 10)
                        if let extra = look.extra { seen.insert(extra) }
                    }
                }
            }
        }
        #expect(seen.isDisjoint(with: untriggered))
        #expect(seen == [.peekaboo, .noddingOff, .aroundTheGlobe, .eyeRoll, .wink])
    }

    // A face that does not move is drawn again only when the inputs change or at the next of these moments.
    @Test func theNextChangeIsTheNearestEndOrStart() {
        #expect(FaceInput().nextChange(after: now) == nil)
        var moments = FaceMoments()
        moments.saved = now
        moments.confused = now.addingTimeInterval(-2)
        moments.quietSince = now
        #expect(
            FaceInput(moments: moments).nextChange(after: now) == now.addingTimeInterval(-2).addingTimeInterval(2.6))
        #expect(
            FaceInput(moments: moments).nextChange(after: now.addingTimeInterval(0.6)) == now.addingTimeInterval(1.6))
        #expect(
            FaceInput(moments: moments).nextChange(after: now.addingTimeInterval(1.6)) == now.addingTimeInterval(60))
        #expect(
            FaceInput(moments: moments).nextChange(after: now.addingTimeInterval(60))
                == now.addingTimeInterval(60).addingTimeInterval(3.2))
        // The trip around the globe starts 6 s into the search.
        moments = FaceMoments()
        moments.search = now
        let trip = now.addingTimeInterval(6)
        #expect(FaceInput(moments: moments).nextChange(after: now) == trip)
        #expect(FaceInput(moments: moments).nextChange(after: trip) == trip.addingTimeInterval(1.9))
        #expect(FaceInput(moments: moments).nextChange(after: trip.addingTimeInterval(1.9)) == nil)
        moments = FaceMoments()
        moments.interrupted = now
        moments.declined = now.addingTimeInterval(0.1)
        #expect(FaceInput(moments: moments).nextChange(after: now) == now.addingTimeInterval(0.1))
        #expect(
            FaceInput(moments: moments).nextChange(after: now.addingTimeInterval(0.1)) == now.addingTimeInterval(0.8))
    }

    /// Each pair of neighbours in the precedence list, with both signals at once: the first wins.
    @Test(arguments: [
        ("asleep over muted", FaceInput(connection: .connecting, isMuted: true), FaceExpression.asleep),
        ("muted over dizzy", FaceInput(connection: .reconnecting, isMuted: true), .muted),
        (
            "dizzy over interrupted",
            FaceInput(connection: .reconnecting, moments: FacePrecedenceTests.at(\.interrupted)), .dizzy
        ),
        (
            "interrupted over hearing", FaceInput(isHearing: true, moments: FacePrecedenceTests.at(\.interrupted)),
            .interrupted
        ),
        ("hearing over asking", FaceInput(voiceState: .confirming, isHearing: true), .hearing),
        (
            "asking over confused", FaceInput(voiceState: .confirming, moments: FacePrecedenceTests.at(\.confused)),
            .asking
        ),
        ("confused over saved", FaceInput(moments: FacePrecedenceTests.at(\.confused, \.saved)), .confused),
        ("saved over speaking", FaceInput(voiceState: .speaking, moments: FacePrecedenceTests.at(\.saved)), .saved),
        ("speaking over searching", FaceInput(voiceState: .speaking, tool: "web_search"), .speaking),
        ("speaking over working", FaceInput(voiceState: .speaking, tool: "create_reminder"), .speaking),
        ("searching over thinking", FaceInput(voiceState: .thinking, tool: "web_search"), .searching),
        ("working over thinking", FaceInput(voiceState: .thinking, tool: "create_reminder"), .working),
        ("thinking over waiting", FaceInput(voiceState: .thinking), .thinking),
    ])
    func neighboursInThePrecedence(pair: String, input: FaceInput, wins: FaceExpression) {
        #expect(look(input).expression == wins, "\(pair)")
    }

    @Test(arguments: [\FaceMoments.saved, \.confused, \.interrupted])
    func noExtraOverAShortReaction(reaction: WritableKeyPath<FaceMoments, Date?> & Sendable) {
        var moments = Self.at(reaction)
        moments.declined = now
        #expect(look(FaceInput(voiceState: .thinking, moments: moments)).extra == nil)
    }

    /// Moments that all happened at `now`.
    static func at(_ keys: WritableKeyPath<FaceMoments, Date?>...) -> FaceMoments {
        var moments = FaceMoments()
        for key in keys { moments[keyPath: key] = Date(timeIntervalSinceReferenceDate: 1000) }
        return moments
    }
}

/// The Talk model's sleep for the level, one tick at a time: `entered` counts the sleeps begun, so a test knows the
/// meter finished a tick when the next sleep begins.
final class MeterClock: Sendable {
    private let state = Mutex<(entered: Int, released: Int, waiting: CheckedContinuation<Void, Never>?)>((0, 0, nil))

    var entered: Int { state.withLock { $0.entered } }

    func sleep() async {
        await withCheckedContinuation { continuation in
            state.withLock {
                $0.entered += 1
                if $0.released >= $0.entered { continuation.resume() } else { $0.waiting = continuation }
            }
        }
    }

    func tick() {
        state.withLock {
            $0.released += 1
            if let waiting = $0.waiting, $0.released >= $0.entered {
                $0.waiting = nil
                waiting.resume()
            }
        }
    }
}
