import Foundation
import Synchronization
import Testing

@testable import LumiKit

/// One conversation's state, driven by the event sequences of docs/api.md and the server's chat tests. All content
/// is invented.
@MainActor
struct ConversationModelTests {
    typealias Events = [(String, String)]

    func device(_ server: URL) -> DeviceSession {
        DeviceSession(
            store: MemoryTokenStore(Credentials(server: server, token: "device-token")), deviceName: "Test Phone",
            urlSession: StubProtocol.session)
    }

    /// A server that answers each `POST /api/chat` with the next of `streams`, and everything else with `other`.
    func server(
        _ streams: [StubProtocol.Reply],
        other: @escaping @Sendable (URLRequest) -> StubProtocol.Reply = { _ in
            .response(status: 204, body: "")
        }
    ) -> URL {
        let next = Queue(streams)
        return StubProtocol.baseURL { request in
            guard request.url?.path() == "/api/chat" else { return other(request) }
            return next.pop() ?? .response(status: 500, body: "")
        }
    }

    func stream(_ events: Events) -> StubProtocol.Reply {
        .response(status: 200, body: ChatFixtures.stream(events), contentType: "text/event-stream")
    }

    func requests(_ server: URL, _ path: String) -> [URLRequest] {
        StubProtocol.requests(to: server).filter { $0.url?.path() == path }
    }

    func json(_ request: URLRequest?) throws -> NSDictionary {
        let body = try #require(request?.httpBody)
        return try #require(try JSONSerialization.jsonObject(with: body) as? NSDictionary)
    }

    func waitUntil(_ condition: () -> Bool) async throws {
        let deadline = ContinuousClock.now + .seconds(5)
        while !condition() {
            #expect(ContinuousClock.now < deadline)
            if ContinuousClock.now >= deadline { return }
            try await Task.sleep(for: .milliseconds(5))
        }
    }

    let start = ("start", #"{"conversationId":7,"userMessageId":41,"responseId":"r-1"}"#)
    func delta(_ text: String) -> (String, String) { ("delta", #"{"text":"\#(text)"}"#) }
    func done(_ id: Int? = 42, _ reason: String = "stop") -> (String, String) {
        ("done", #"{"messageId":\#(id.map(String.init) ?? "null"),"finishReason":"\#(reason)"}"#)
    }

    // MARK: Events

    @Test func appliesEveryEventInOrder() throws {
        let model = ConversationModel(device: device(server([])))
        model.beginTurn("Find an apple cake recipe")
        let events = try ChatFixtures.everyEvent.compactMap { try ChatEvent(ServerSentEvent(event: $0, data: $1)) }
        let reply = try #require(model.reply)
        var states: [String] = []
        for event in events {
            model.apply(event)
            states.append(
                "\(reply.text)|\(reply.activity ?? "-")|[\(reply.confirmations.map { "\($0.state)" }.joined())]")
        }
        #expect(
            states == [
                "|-|[]",
                "Let me look. |-|[]",
                "Let me look. |web_search|[]",
                "Let me look. |web_search|[]",
                "Let me look. |-|[]",
                "Let me look. Here is one.|-|[]",
                "Let me look. Here is one.|save_memory|[]",
                "Let me look. Here is one.|save_memory|[]",
                "Let me look. Here is one.|-|[]",
                "Let me look. Here is one.|-|[]",
                "Let me look. Here is one.|-|[open]",
                // Declined without an answer: the question timed out.
                "Let me look. Here is one.|-|[unanswered]",
                "Let me look. Here is one.\n\nOkay, I’ll leave it.|-|[unanswered]",
                "Let me look. Here is one.\n\nOkay, I’ll leave it.|-|[unanswered]",
            ])
        #expect(model.reply == nil)
        #expect(model.conversationId == 7)
        #expect(model.entries.map(\.messageId) == [41, 42])
        #expect(model.entries.map(\.role) == [.user, .assistant])
        let user = model.entries[0]
        #expect(user.text == "Find an apple cake recipe")
        #expect(user.memories.map(\.content) == ["Ben likes apple cake"])
        #expect(user.memories.map(\.action) == [.saved])
        #expect(user.memories.map(\.scope) == [.user])
        let answer = model.entries[1]
        #expect(answer.text == "Let me look. Here is one.\n\nOkay, I’ll leave it.")
        #expect(answer.sources.map(\.query) == ["apple cake"])
        #expect(answer.confirmations.map(\.summary) == [#"Delete memory #4: "Old note""#])
        #expect(answer.confirmations.map(\.offset) == ["Let me look. Here is one.".utf8.count])
        #expect(reply.format.lines.map { String($0.text.characters) } == ["", "", "Okay, I’ll leave it."])
        #expect(!answer.interrupted)
    }

    @Test func aStreamedReplyEndsAsAnAnswer() async throws {
        let server = server([stream([start, delta("Hello "), ("future", "{}"), delta("Sam."), done()])])
        let model = ConversationModel(device: device(server))
        model.draft = "  Hi Lumi "
        model.send()
        #expect(model.draft == "")
        #expect(model.isReplying)
        await model.streamTask?.value
        #expect(model.entries.map(\.text) == ["Hi Lumi", "Hello Sam."])
        #expect(!model.isReplying)
        let body = try json(requests(server, "/api/chat").first)
        #expect(body["text"] as? String == "Hi Lumi")
        #expect(body["conversationId"] == nil)
        #expect((body["clientMessageId"] as? String)?.isEmpty == false)
    }

    @Test func anOpenConversationSendsItsId() async throws {
        let server = server([stream([start, done()])], other: { _ in .response(status: 200, body: "[]") })
        let model = ConversationModel(device: device(server), conversationId: 7)
        model.draft = "Next"
        // Sending waits for the history, so the new message lands after it.
        model.send()
        #expect(model.entries.isEmpty)
        await model.load()
        #expect(model.draft == "Next")
        model.send()
        await model.streamTask?.value
        #expect(try json(requests(server, "/api/chat").first)["conversationId"] as? Int == 7)
    }

    @Test func anErrorEventKeepsTheMessageAndRetriesWithTheSameId() async throws {
        let failed = stream([start, delta("Half"), ("error", #"{"code":"llm_timeout","message":"Too slow"}"#)])
        let server = server([failed, stream([start, delta("Whole answer."), done()])])
        let model = ConversationModel(device: device(server))
        model.draft = "Question"
        model.send()
        await model.streamTask?.value
        #expect(model.reply?.phase == .failed(code: "llm_timeout"))
        #expect(model.reply?.text == "Half")
        #expect(model.entries.map(\.text) == ["Question"])
        #expect(!model.isReplying)
        model.retry()
        await model.streamTask?.value
        #expect(model.entries.map(\.text) == ["Question", "Whole answer."])
        let ids = try requests(server, "/api/chat").map { try json($0)["clientMessageId"] as? String }
        #expect(ids.count == 2)
        #expect(ids[0] == ids[1])
    }

    @Test func aNewMessageAfterAnErrorGivesTheFailedReplyUp() async throws {
        let failed = stream([start, ("error", #"{"code":"llm_unavailable","message":"Down"}"#)])
        let server = server([
            failed,
            stream([
                ("start", #"{"conversationId":7,"userMessageId":43,"responseId":"r-2"}"#), delta("Here."), done(44),
            ]),
        ])
        let model = ConversationModel(device: device(server))
        model.draft = "First"
        model.send()
        await model.streamTask?.value
        model.draft = "Second"
        #expect(model.canSend)
        model.send()
        await model.streamTask?.value
        #expect(model.entries.map(\.text) == ["First", "Second", "Here."])
        #expect(model.entries.map(\.messageId) == [41, 43, 44])
    }

    @Test func aLostReplyBlocksSendingUntilItIsBack() async throws {
        let model = ConversationModel(device: device(server([stream([start, delta("Eins")])])))
        model.draft = "Count"
        model.send()
        await model.streamTask?.value
        model.draft = "Next"
        #expect(!model.canSend)
        model.send()
        #expect(model.entries.count == 1)
    }

    // MARK: Cut streams and attaching

    // Coming back to the foreground must not generate a failed reply again by itself.
    @Test func reattachingAfterAnErrorSendsNothing() async throws {
        let server = server([
            stream([start, delta("Half"), ("error", #"{"code":"llm_timeout","message":"Too slow"}"#)])
        ])
        let model = ConversationModel(device: device(server))
        model.draft = "Question"
        model.send()
        await model.streamTask?.value
        model.reattach()
        await model.streamTask?.value
        #expect(requests(server, "/api/chat").count == 1)
        #expect(model.reply?.phase == .failed(code: "llm_timeout"))
    }

    @Test func reattachingALostReplyAttaches() async throws {
        let server = server([stream([start, delta("Eins, ")]), stream([start, delta("Eins, zwei."), done()])])
        let model = ConversationModel(device: device(server))
        model.draft = "Count"
        model.send()
        await model.streamTask?.value
        model.reattach()
        await model.streamTask?.value
        #expect(requests(server, "/api/chat").count == 2)
        #expect(model.entries.last?.text == "Eins, zwei.")
    }

    // MARK: The answer of a turn, for VoiceOver

    @Test func onlyAnAnswerThisTurnAddedIsAnnounced() async throws {
        let server = server([
            stream([start, delta("Hello."), done()]),
            .response(status: 409, body: #"{"error":{"code":"reply_running","message":"Busy"}}"#),
            stream([start, done(nil, "none")]),
        ])
        let model = ConversationModel(device: device(server))
        model.draft = "Hi"
        model.send()
        await model.streamTask?.value
        #expect(model.answerOfLastTurn == "Hello.")
        model.draft = "Again"
        model.send()
        await model.streamTask?.value
        #expect(model.answerOfLastTurn == nil)
        model.draft = "Once more"
        model.send()
        await model.streamTask?.value
        #expect(model.answerOfLastTurn == nil)
    }

    @Test func aStreamCutInTheMiddleKeepsWhatCameAndCanAttach() async throws {
        let server = server([
            stream([start, delta("Eins, ")]),
            // Attaching gives the text so far as one delta, then the live events.
            stream([start, delta("Eins, "), delta("zwei."), done()]),
        ])
        let model = ConversationModel(device: device(server))
        model.draft = "Count"
        model.send()
        await model.streamTask?.value
        #expect(model.reply?.phase == .lost)
        #expect(model.reply?.text == "Eins, ")
        #expect(model.entries.map(\.messageId) == [41])
        model.retry()
        await model.streamTask?.value
        #expect(model.entries.map(\.text) == ["Count", "Eins, zwei."])
        #expect(model.reply == nil)
    }

    // The attach stream repeats only the text and an open question (docs/api.md#chat-stream); what came before the
    // cut stays from the first stream.
    @Test func attachingGivesTheSameStateAsWatchingFromTheStart() async throws {
        let sources = ("sources", #"{"query":"plums","items":[{"title":"Plums","url":"https://example.org/p"}]}"#)
        let memory = (
            "memory", #"{"memory":\#(ChatFixtures.memory(id: 5, content: "Plums in June")),"action":"saved"}"#
        )
        let waiting = ("tool", #"{"id":"c3","name":"delete_memory","status":"waiting"}"#)
        let confirm = ("confirm", #"{"confirmationId":"f-1","tool":"delete_memory","summary":"Delete memory #4"}"#)
        let declined = ("tool", #"{"id":"c3","name":"delete_memory","status":"declined"}"#)
        let watched = server([
            stream([start, delta("Eins, "), sources, memory, waiting, confirm, delta("zwei."), declined, done()])
        ])
        let attached = server([
            stream([start, delta("Eins, "), sources, memory, waiting, confirm]),
            stream([start, delta("Eins, "), waiting, confirm, delta("zwei."), declined, done()]),
        ])
        let first = ConversationModel(device: device(watched))
        first.draft = "Plums"
        first.send()
        await first.streamTask?.value
        let second = ConversationModel(device: device(attached))
        second.draft = "Plums"
        second.send()
        await second.streamTask?.value
        #expect(second.reply?.confirmations.map(\.state) == [.open])
        second.retry()
        await second.streamTask?.value
        func comparable(_ model: ConversationModel) -> [String] {
            model.entries.map {
                "\($0.role) \($0.messageId ?? 0) \($0.text) \($0.memories.map(\.content)) \($0.sources)"
                    + " \($0.confirmations.map { "\($0.id) \($0.state)" })"
            }
        }
        #expect(comparable(second) == comparable(first))
        #expect(second.entries[1].confirmations.count == 1)
    }

    // MARK: Stop

    @Test func stopCancelsTheReplyAndKeepsTheTextAsInterrupted() async throws {
        let cancelled = Flag()
        let server = server(
            [
                .stream(parts: [
                    .init(ChatFixtures.stream([start, delta("Halb")])),
                    .init(ChatFixtures.stream([done(42, "cancelled")]), when: { cancelled.isSet }),
                ])
            ],
            other: { request in
                if request.url?.path() == "/api/responses/r-1/cancel" { cancelled.set() }
                return .response(status: 204, body: "")
            })
        let model = ConversationModel(device: device(server))
        model.draft = "Tell me a long story"
        model.send()
        try await waitUntil { model.reply?.text == "Halb" }
        await model.stop()
        await model.streamTask?.value
        #expect(requests(server, "/api/responses/r-1/cancel").map(\.httpMethod) == ["POST"])
        #expect(model.entries.map(\.text) == ["Tell me a long story", "Halb"])
        #expect(model.entries.last?.interrupted == true)
        #expect(model.reply == nil)
    }

    // MARK: Confirmations

    func confirmationServer(answered: Flag, then rest: Events) -> URL {
        let waiting = ("tool", #"{"id":"c1","name":"save_memory","status":"waiting"}"#)
        let confirm = (
            "confirm",
            #"{"confirmationId":"f-1","tool":"save_memory","summary":"Save memory (family)","decline":"keep_private"}"#
        )
        return server(
            [
                .stream(parts: [
                    .init(ChatFixtures.stream([start, waiting, confirm])),
                    .init(ChatFixtures.stream(rest), when: { answered.isSet }),
                ])
            ],
            other: { request in
                if request.url?.path() == "/api/confirmations/f-1" { answered.set() }
                return .response(status: 204, body: "")
            })
    }

    @Test func aConfirmationAnsweredYes() async throws {
        let answered = Flag()
        let family = ChatFixtures.memory(id: 6, scope: "family", content: "Bins go out on Tuesday")
        let server = confirmationServer(
            answered: answered,
            then: [
                ("tool", #"{"id":"c1","name":"save_memory","status":"running"}"#),
                ("memory", #"{"memory":\#(family),"action":"saved"}"#),
                ("tool", #"{"id":"c1","name":"save_memory","status":"done"}"#), delta("Saved."), done(),
            ])
        let model = ConversationModel(device: device(server))
        model.draft = "Remember the bins for everyone"
        model.send()
        try await waitUntil { model.reply?.confirmations.first?.state == .open }
        let confirmation = try #require(model.reply?.confirmations.first)
        #expect(confirmation.tool == "save_memory")
        await model.answer(confirmation, approve: true)
        await model.streamTask?.value
        #expect(try json(requests(server, "/api/confirmations/f-1").first) == ["approve": true])
        #expect(model.entries.last?.confirmations.map(\.state) == [.approved])
        #expect(model.entries.first?.memories.map(\.scope) == [.family])
    }

    // A no to a family save saves it privately: a `memory` event and `done` without `running`.
    @Test func aConfirmationAnsweredNo() async throws {
        let answered = Flag()
        let mine = ChatFixtures.memory(id: 6, content: "Bins go out on Tuesday")
        let server = confirmationServer(
            answered: answered,
            then: [
                ("memory", #"{"memory":\#(mine),"action":"saved"}"#),
                ("tool", #"{"id":"c1","name":"save_memory","status":"done"}"#),
                delta("Okay, I saved it just for you."), done(),
            ])
        let model = ConversationModel(device: device(server))
        model.draft = "Remember the bins"
        model.send()
        try await waitUntil { model.reply?.confirmations.first?.state == .open }
        await model.answer(try #require(model.reply?.confirmations.first), approve: false)
        await model.streamTask?.value
        #expect(try json(requests(server, "/api/confirmations/f-1").first) == ["approve": false])
        #expect(model.entries.last?.confirmations.map(\.state) == [.keptPrivate])
        #expect(model.entries.first?.memories.map(\.scope) == [.user])
    }

    @Test func aConfirmationLeftOpenEndsUnanswered() async throws {
        let server = server([
            stream([
                start, ("tool", #"{"id":"c1","name":"delete_memory","status":"waiting"}"#),
                ("confirm", #"{"confirmationId":"f-1","tool":"delete_memory","summary":"Delete memory #4"}"#),
                ("tool", #"{"id":"c1","name":"delete_memory","status":"declined"}"#), delta("Okay, I’ll leave it."),
                done(),
            ])
        ])
        let model = ConversationModel(device: device(server))
        model.draft = "Forget the old note"
        model.send()
        await model.streamTask?.value
        #expect(model.entries.last?.confirmations.map(\.state) == [.unanswered])
        #expect(requests(server, "/api/confirmations/f-1").isEmpty)
    }

    @Test func aFailedAnswerReopensTheQuestion() async throws {
        let server = server(
            [stream([start, ("confirm", #"{"confirmationId":"f-1","tool":"web_search","summary":"Search"}"#)])],
            other: { _ in .failure(.notConnectedToInternet) })
        let model = ConversationModel(device: device(server))
        model.draft = "Search"
        model.send()
        await model.streamTask?.value
        await model.answer(try #require(model.reply?.confirmations.first), approve: true)
        #expect(model.reply?.confirmations.map(\.state) == [.open])
        #expect(model.error as? APIError == .unreachable)
    }

    @Test func answeringTwiceOrAfterTheReplyEndedDoesNothing() async throws {
        let answered = Flag()
        let server = confirmationServer(
            answered: answered,
            then: [("tool", #"{"id":"c1","name":"save_memory","status":"declined"}"#), delta("Okay."), done()])
        let model = ConversationModel(device: device(server))
        model.draft = "Remember the bins"
        model.send()
        try await waitUntil { model.reply?.confirmations.first?.state == .open }
        let confirmation = try #require(model.reply?.confirmations.first)
        // Two child tasks would run in either order, so the first answer is on its way before the second is tried.
        let first = Task { await model.answer(confirmation, approve: false) }
        try await waitUntil { model.reply?.confirmations.first?.state != .open }
        await model.answer(confirmation, approve: true)
        await first.value
        await model.streamTask?.value
        await model.answer(confirmation, approve: true)
        #expect(requests(server, "/api/confirmations/f-1").count == 1)
        #expect(model.entries.last?.confirmations.map(\.state) == [.declined])
    }

    // The outcome can arrive before the answer's own request returns: a no must never show as done. A no to a family
    // save keeps the memory privately (memory, then done).
    @Test func anOutcomeWhileTheAnswerIsOnItsWayShowsTheAnswer() async throws {
        let received = Flag()
        let returned = Flag()
        let mine = ChatFixtures.memory(id: 6, content: "Bins go out on Tuesday")
        let waiting = ("tool", #"{"id":"c1","name":"save_memory","status":"waiting"}"#)
        let confirm = (
            "confirm",
            #"{"confirmationId":"f-1","tool":"save_memory","summary":"Save memory (family)","decline":"keep_private"}"#
        )
        let server = server(
            [
                .stream(parts: [
                    .init(ChatFixtures.stream([start, waiting, confirm])),
                    .init(
                        ChatFixtures.stream([
                            ("memory", #"{"memory":\#(mine),"action":"saved"}"#),
                            ("tool", #"{"id":"c1","name":"save_memory","status":"done"}"#),
                        ]), when: { received.isSet }),
                    .init(ChatFixtures.stream([done()]), when: { returned.isSet }),
                ])
            ],
            other: { _ in
                received.set()
                return .response(status: 204, body: "", delay: 0.5)
            })
        let model = ConversationModel(device: device(server))
        model.draft = "Remember the bins"
        model.send()
        try await waitUntil { model.reply?.confirmations.first?.state == .open }
        let confirmation = try #require(model.reply?.confirmations.first)
        let answering = Task { await model.answer(confirmation, approve: false) }
        // The answer's request takes 0.5 s; the outcome comes before it returns.
        try await waitUntil { model.reply?.confirmations.first?.isFinal == true }
        #expect(model.reply?.confirmations.first?.state == .keptPrivate)
        await answering.value
        returned.set()
        await model.streamTask?.value
        #expect(model.entries.last?.confirmations.map(\.state) == [.keptPrivate])
    }

    // The server writes a failed reply again from the start: nothing of the first try stays on it.
    @Test func tryingAgainAfterAnErrorStartsAFreshReply() async throws {
        let server = server([
            stream([
                start, delta("Ich speichere."),
                ("tool", #"{"id":"c1","name":"web_search","status":"running"}"#),
                ("sources", #"{"query":"kuchen","items":[]}"#),
                ("tool", #"{"id":"c2","name":"save_memory","status":"waiting"}"#),
                ("confirm", #"{"confirmationId":"f-1","tool":"save_memory","summary":"Save"}"#),
                ("tool", #"{"id":"c2","name":"save_memory","status":"done"}"#),
                ("error", #"{"code":"llm_timeout","message":"Slow"}"#),
            ]),
            stream([start, delta("Grüße, äöü."), done()]),
        ])
        let model = ConversationModel(device: device(server))
        model.draft = "Merk dir das"
        model.send()
        await model.streamTask?.value
        #expect(model.reply?.confirmations.count == 1)
        model.retry()
        await model.streamTask?.value
        let answer = try #require(model.entries.last)
        #expect(answer.text == "Grüße, äöü.")
        #expect(answer.confirmations.isEmpty)
        #expect(answer.sources.isEmpty)
    }

    // Answered yes, and the connection broke before the tool's outcome: attaching again does not repeat it, so the
    // card must not claim it was not done.
    @Test func aQuestionAnsweredBeforeAReattachIsNotShownAsNotDone() throws {
        let model = ConversationModel(device: device(server([])))
        model.beginTurn("Remember the bins")
        model.apply(.start(conversationId: 7, userMessageId: 41, responseId: "r-1"))
        model.apply(.tool(id: "c1", name: "save_memory", status: "waiting"))
        model.apply(.confirm(confirmationId: "f-1", tool: "save_memory", summary: "Save"))
        model.reply?.confirmations[0].state = .answering(approve: true)
        model.apply(.start(conversationId: 7, userMessageId: 41, responseId: "r-1"))
        model.apply(.delta("Saved."))
        model.apply(.done(messageId: 42, finishReason: "stop"))
        #expect(model.entries.last?.confirmations.map(\.state) == [.answering(approve: true)])
    }

    // Another device may have added to the conversation: opening it again shows the newest messages.
    @Test func openingAgainLoadsNewerMessages() async throws {
        let newest = Queue([40, 42])
        let server = StubProtocol.baseURL { _ in
            let last = newest.pop() ?? 42
            let messages = (40...last).filter { $0 != 41 }.map {
                #"{"id":\#($0),"role":"user","modality":"text","content":"Note \#($0)","interrupted":false,"#
                    + #""createdAt":"2026-12-18T09:30:00.000Z","memories":[]}"#
            }
            return .response(status: 200, body: "[\(messages.joined(separator: ","))]")
        }
        let model = ConversationModel(device: device(server), conversationId: 7)
        await model.load()
        #expect(model.entries.map(\.text) == ["Note 40"])
        await model.load()
        #expect(model.entries.map(\.text) == ["Note 40", "Note 42"])
    }

    // MARK: A reply running when the chat opens

    /// A server whose conversation 7 has the user's message 41; `answered` says for each load whether Lumi's answer 42
    /// is there yet.
    func runningServer(_ streams: [StubProtocol.Reply], answered: Queue<Bool> = Queue([])) -> URL {
        server(streams) { _ in
            let user =
                #"{"id":41,"role":"user","modality":"text","content":"Tell me a long story","interrupted":false,"#
                + #""createdAt":"2026-12-18T09:30:00.000Z","memories":[]}"#
            let answer =
                #"{"id":42,"role":"assistant","modality":"text","content":"Once upon a time.","interrupted":false,"#
                + #""createdAt":"2026-12-18T09:30:05.000Z","memories":[],"sources":[]}"#
            return .response(status: 200, body: answered.pop() == true ? "[\(user),\(answer)]" : "[\(user)]")
        }
    }

    // After a relaunch the chat list names the reply that still runs: opening the chat attaches without text.
    @Test func openingAChatWithARunningReplyAttaches() async throws {
        let sources = ("sources", #"{"query":"stories","items":[{"title":"Tales","url":"https://example.org/t"}]}"#)
        let server = runningServer([stream([start, delta("Once upon"), sources, delta(" a time."), done()])])
        let model = ConversationModel(device: device(server), conversationId: 7)
        await model.load(running: "c-1")
        await model.streamTask?.value
        #expect(try requests(server, "/api/chat").map(json) == [["conversationId": 7, "clientMessageId": "c-1"]])
        #expect(model.entries.map(\.text) == ["Tell me a long story", "Once upon a time."])
        #expect(model.entries.map(\.messageId) == [41, 42])
        #expect(model.entries[1].sources.map(\.query) == ["stories"])
        #expect(model.reply == nil && model.error == nil)
        #expect(model.answerOfLastTurn == "Once upon a time.")
        // Opened again with the same, now stale, name: it does not attach again.
        await model.load(running: "c-1")
        await model.streamTask?.value
        #expect(requests(server, "/api/chat").count == 1)
    }

    // The reply ended between the list and the messages: the replay does not add it twice.
    @Test func aRunningReplyThatEndedMeanwhileShowsOnce() async throws {
        let server = runningServer(
            [stream([start, delta("Once upon a time."), done()])], answered: Queue([true, true]))
        let model = ConversationModel(device: device(server), conversationId: 7)
        await model.load(running: "c-1")
        await model.streamTask?.value
        #expect(model.entries.map(\.messageId) == [41, 42])
        #expect(model.reply == nil)
    }

    // `404`: the reply ended meanwhile, so the messages are loaded again and show it.
    @Test func aRunningReplyThatIsGoneLoadsTheMessages() async throws {
        let server = runningServer(
            [.response(status: 404, body: #"{"error":{"code":"not_found","message":"Not found"}}"#)],
            answered: Queue([false, true]))
        let model = ConversationModel(device: device(server), conversationId: 7)
        await model.load(running: "c-1")
        await model.streamTask?.value
        #expect(model.entries.map(\.text) == ["Tell me a long story", "Once upon a time."])
        #expect(model.reply == nil && model.error == nil)
        model.draft = "Another one"
        #expect(model.canSend)
        #expect(requests(server, "/api/conversations/7/messages").count == 2)
    }

    // A network error is no answer: opening the chat again attaches again.
    @Test func aFailedAttachIsTriedAgain() async throws {
        let server = runningServer([
            .response(status: 503, body: #"{"error":{"code":"unavailable","message":"Unavailable"}}"#),
            stream([start, delta("Once upon a time."), done()]),
        ])
        let model = ConversationModel(device: device(server), conversationId: 7)
        await model.load(running: "c-1")
        await model.streamTask?.value
        #expect(model.reply == nil && model.error as? APIError == .server(status: 503, code: "unavailable"))
        model.error = nil
        await model.load(running: "c-1")
        await model.streamTask?.value
        #expect(requests(server, "/api/chat").count == 2)
        #expect(model.entries.map(\.messageId) == [41, 42])
    }

    // Sent here, left while it ran, the list loaded with it running, and it ended: opening the chat does not replay it.
    @Test func theChatsOwnFinishedTurnIsNotAttachedAgain() async throws {
        let server = runningServer(
            [stream([start, delta("Once upon a time."), done()])], answered: Queue([false, true]))
        let model = ConversationModel(device: device(server), conversationId: 7)
        await model.load()
        model.draft = "Tell me a long story"
        model.send()
        await model.streamTask?.value
        let id = try #require(try json(requests(server, "/api/chat").first)["clientMessageId"] as? String)
        await model.load(running: id)
        await model.streamTask?.value
        #expect(requests(server, "/api/chat").count == 1)
        #expect(model.reply == nil)
    }

    // A slow page from before a turn the user sent and finished meanwhile neither replaces it nor attaches.
    @Test func aLatePageKeepsTheNewerTurn() async throws {
        let released = Flag()
        let old =
            #"[{"id":40,"role":"user","modality":"text","content":"Earlier","interrupted":false,"#
            + #""createdAt":"2026-12-18T09:20:00.000Z","memories":[]}]"#
        let pages = Queue<StubProtocol.Reply>([
            .response(status: 200, body: old),
            .stream(parts: [.init(old, when: { released.isSet })], contentType: "application/json"),
        ])
        let replyB = ("start", #"{"conversationId":7,"userMessageId":41,"responseId":"r-2"}"#)
        let server = server([stream([replyB, delta("B done."), done(42)])]) { _ in
            pages.pop() ?? .response(status: 200, body: old)
        }
        let model = ConversationModel(device: device(server), conversationId: 7)
        await model.load()
        let opening = Task { await model.load(running: "c-A") }
        try await waitUntil { requests(server, "/api/conversations/7/messages").count == 2 }
        model.draft = "B"
        model.send()
        await model.streamTask?.value
        released.set()
        await opening.value
        await model.streamTask?.value
        #expect(model.entries.map(\.text) == ["Earlier", "B", "B done."])
        #expect(requests(server, "/api/chat").count == 1)
    }

    // Opened again, a chat shows what the server sends now, also when no message was added: a memory that changed or
    // that its author made private meanwhile.
    @Test func aReopenedChatShowsTheServersPage() async throws {
        let memory = { (content: String, updated: String) in
            #"{"id":5,"scope":"family","mine":false,"content":"\#(content)","previousContent":null,"#
                + #""sensitive":false,"suggestedScope":null,"tags":[],"createdBy":"user","#
                + #""updatedAt":"\#(updated)","action":"saved","changedSince":false}"#
        }
        let page = { (memories: String) in
            #"[{"id":40,"role":"user","modality":"text","content":"Ben likes cake","interrupted":false,"#
                + #""createdAt":"2026-12-18T09:30:00.000Z","memories":[\#(memories)]}]"#
        }
        let pages = Queue([
            page(memory("Ben likes cake", "2026-12-18T09:30:00.000Z")),
            page(memory("Ben likes plum cake", "2026-12-18T09:40:00.000Z")), page(""),
        ])
        let server = StubProtocol.baseURL { _ in .response(status: 200, body: pages.pop() ?? "[]") }
        let model = ConversationModel(device: device(server), conversationId: 7)
        await model.load()
        #expect(model.entries.first?.memories.map(\.content) == ["Ben likes cake"])
        await model.load()
        #expect(model.entries.first?.memories.map(\.content) == ["Ben likes plum cake"])
        #expect(model.entries.first?.memories.first?.updatedAt?.serverText == "2026-12-18T09:40:00.000Z")
        await model.load()
        #expect(model.entries.first?.memories.isEmpty == true)
    }

    /// Sends a turn that saves memory 5, then opens the chat again with `page`, which the server sends for it now.
    func reopenAfterALiveTurn(_ page: (_ memory: String, _ sources: String) -> String) async throws -> ConversationModel
    {
        let saved = ChatFixtures.memory(id: 5, content: "Ben likes cake")
        let entry = #"\#(saved.dropLast()),"action":"saved","changedSince":false}"#
        let body = page(entry, "[]")
        let server = server([
            stream([start, ("memory", #"{"memory":\#(saved),"action":"saved"}"#), delta("Noted."), done()])
        ]) { _ in .response(status: 200, body: body) }
        let model = ConversationModel(device: device(server))
        model.draft = "Ben likes cake"
        model.send()
        await model.streamTask?.value
        #expect(model.entries.first?.memories.first?.canUndo == true)
        await model.load()
        #expect(requests(server, "/api/conversations/7/messages").count == 1)
        return model
    }

    nonisolated static func livePage(memory: String, sources: String) -> String {
        #"[{"id":41,"role":"user","modality":"text","content":"Ben likes cake","interrupted":false,"#
            + #""createdAt":"2026-12-18T09:30:00.000Z","memories":[\#(memory)]},{"id":42,"role":"assistant","#
            + #""modality":"text","content":"Noted.","interrupted":false,"createdAt":"2026-12-18T09:30:02.000Z","#
            + #""memories":[],"sources":\#(sources)}]"#
    }

    // A page that shows what this session shows keeps the session's chips, with their Undo.
    @Test func aReopenedChatKeepsItsLiveChipsWhileThePageAgrees() async throws {
        let model = try await reopenAfterALiveTurn { Self.livePage(memory: $0, sources: $1) }
        #expect(model.entries.first?.memories.first?.canUndo == true)
    }

    // Another device changed the memory's tags: same text and scope, a newer version. The server's page wins.
    @Test func aReopenedChatTakesANewerVersionOfAMemory() async throws {
        let model = try await reopenAfterALiveTurn { _, sources in
            let changed =
                MemoriesModelTests.memory(
                    id: 5, scope: "user", content: "Ben likes cake", tags: ["ben", "food"],
                    updated: "2026-12-18T09:45:00.000Z"
                ).dropLast() + #","action":"saved","changedSince":true}"#
            return Self.livePage(memory: String(changed), sources: sources)
        }
        let chip = try #require(model.entries.first?.memories.first)
        #expect(chip.updatedAt?.serverText == "2026-12-18T09:45:00.000Z")
        #expect(!chip.canUndo)
    }

    @Test func aReopenedChatTakesDifferentSources() async throws {
        let model = try await reopenAfterALiveTurn { memory, _ in
            Self.livePage(
                memory: memory, sources: #"[{"query":"cake","items":[{"title":"Cake","url":"https://example.org/c"}]}]"#
            )
        }
        #expect(model.entries[1].sources.map(\.query) == ["cake"])
        #expect(model.entries.first?.memories.first?.canUndo == false)
    }

    nonisolated static func messages(_ ids: ClosedRange<Int>, memoryOn: Int? = nil) -> String {
        let memory =
            #"{"id":5,"scope":"family","mine":false,"content":"Ben likes cake","previousContent":null,"#
            + #""sensitive":false,"suggestedScope":null,"tags":[],"createdBy":"user","#
            + #""updatedAt":"2026-12-18T09:30:00.000Z","action":"saved","changedSince":false}"#
        let messages = ids.map {
            #"{"id":\#($0),"role":"user","modality":"text","content":"Note \#($0)","interrupted":false,"#
                + #""createdAt":"2026-12-18T09:30:00.000Z","memories":[\#($0 == memoryOn ? memory : "")]}"#
        }
        return "[\(messages.joined(separator: ","))]"
    }

    // Scrolled back to a memory its author has made private since: opening the chat again shows the newest page
    // alone, without it; older pages load again when scrolled to.
    @Test func aReopenedChatDropsWhatItLoadedBeyondTheNewestPage() async throws {
        let server = StubProtocol.baseURL { request in
            let before = request.url?.query()?.contains("before=") == true
            return .response(status: 200, body: before ? Self.messages(1...10, memoryOn: 5) : Self.messages(11...60))
        }
        let model = ConversationModel(device: device(server), conversationId: 7)
        await model.load()
        await model.loadEarlier()
        #expect(model.entries.count == 60 && model.entries[4].memories.count == 1)
        await model.load()
        #expect(model.entries.map(\.messageId) == Array(11...60))
        #expect(model.hasEarlier)
    }

    // Opened again while its own reply runs: the history waits for the reply, then shows what the server sends.
    @Test func aChatOpenedWhileItsTurnRunsLoadsAfterTheTurn() async throws {
        let released = Flag()
        let pages = Queue([Self.messages(40...40, memoryOn: 40), Self.messages(40...42)])
        let server = server([
            .stream(parts: [
                .init(ChatFixtures.stream([start, delta("Once")])),
                .init(ChatFixtures.stream([delta(" upon a time."), done()]), when: { released.isSet }),
            ])
        ]) { _ in .response(status: 200, body: pages.pop() ?? "[]") }
        let model = ConversationModel(device: device(server), conversationId: 7)
        await model.load()
        #expect(model.entries.first?.memories.count == 1)
        model.draft = "Tell me a story"
        model.send()
        try await waitUntil { model.reply?.text == "Once" }
        await model.load()
        released.set()
        await model.streamTask?.value
        #expect(requests(server, "/api/conversations/7/messages").count == 2)
        #expect(model.entries.first?.memories.isEmpty == true)
        #expect(model.entries.map(\.messageId) == [40, 41, 42])
    }

    // Two loads overlap: the answer to the newer request wins, also when the older one arrives last.
    @Test func theNewestLoadWins() async throws {
        let released = Flag()
        let pages = Queue<StubProtocol.Reply>([
            .response(status: 200, body: Self.messages(40...40, memoryOn: 40)),
            .stream(
                parts: [.init(Self.messages(40...40, memoryOn: 40), when: { released.isSet })],
                contentType: "application/json"),
            .response(status: 200, body: Self.messages(40...40)),
        ])
        let server = StubProtocol.baseURL { _ in pages.pop() ?? .response(status: 500, body: "") }
        let model = ConversationModel(device: device(server), conversationId: 7)
        await model.load()
        let older = Task { await model.load() }
        try await waitUntil { StubProtocol.requests(to: server).count == 2 }
        await model.load()
        #expect(model.entries.first?.memories.isEmpty == true)
        released.set()
        await older.value
        #expect(model.entries.first?.memories.isEmpty == true)
    }

    // An earlier page that arrives after the list was replaced does not belong in front of it.
    @Test func anEarlierPageAfterANewerLoadIsDropped() async throws {
        let released = Flag()
        let pages = Queue<StubProtocol.Reply>([
            .response(status: 200, body: Self.messages(11...60)),
            .stream(parts: [.init(Self.messages(1...10), when: { released.isSet })], contentType: "application/json"),
            .response(status: 200, body: Self.messages(12...61)),
        ])
        let server = StubProtocol.baseURL { _ in pages.pop() ?? .response(status: 500, body: "") }
        let model = ConversationModel(device: device(server), conversationId: 7)
        await model.load()
        let earlier = Task { await model.loadEarlier() }
        try await waitUntil { StubProtocol.requests(to: server).count == 2 }
        await model.load()
        released.set()
        await earlier.value
        #expect(model.entries.map(\.messageId) == Array(12...61))
    }

    // The store closed a model whose first load was on its way: the page still shows, never an endless spinner.
    @Test func aFirstLoadIsNeverDropped() async throws {
        let released = Flag()
        let server = StubProtocol.baseURL { _ in
            .stream(parts: [.init(Self.messages(40...40), when: { released.isSet })], contentType: "application/json")
        }
        let model = ConversationModel(device: device(server), conversationId: 7)
        let loading = Task { await model.load() }
        try await waitUntil { StubProtocol.requests(to: server).count == 1 }
        model.close()
        released.set()
        await loading.value
        #expect(model.isLoaded && model.entries.map(\.messageId) == [40])
    }

    // The connection broke before `start`, but the server stored the message and answers it: once the list names
    // it, opening the chat attaches.
    @Test func aSendThatFailedBeforeStartIsAttachedLater() async throws {
        let server = runningServer([
            .failure(.networkConnectionLost), stream([start, delta("Once upon a time."), done()]),
        ])
        let model = ConversationModel(device: device(server), conversationId: 7)
        await model.load()
        model.draft = "Tell me a long story"
        model.send()
        await model.streamTask?.value
        let id = try #require(try json(requests(server, "/api/chat").first)["clientMessageId"] as? String)
        await model.load(running: id)
        await model.streamTask?.value
        #expect(requests(server, "/api/chat").count == 2)
        #expect(model.entries.map(\.text) == ["Tell me a long story", "Once upon a time."])
    }

    @Test func aChatWithoutARunningReplyDoesNotAttach() async throws {
        let server = runningServer([])
        let model = ConversationModel(device: device(server), conversationId: 7)
        await model.load()
        await model.load(running: nil)
        #expect(requests(server, "/api/chat").isEmpty)
        #expect(model.reply == nil)
    }

    // A turn of this session is followed already; the list's name for it does not start a second stream.
    @Test func aTurnOfThisSessionIsNotAttachedTwice() async throws {
        let server = server([
            .stream(parts: [.init(ChatFixtures.stream([start, delta("Halb")])), .init("", when: { false })])
        ])
        let model = ConversationModel(device: device(server))
        model.draft = "Long story"
        model.send()
        try await waitUntil { model.reply?.text == "Halb" }
        await model.load(running: "other")
        #expect(requests(server, "/api/chat").count == 1)
        model.close()
    }

    // MARK: Keeping models

    // Opened from the list before the server named the new chat: once it does, the list opens the new chat's model.
    @Test func aNewChatTakesItsPlaceOnceNamed() async throws {
        let started = Flag()
        let server = server([
            .stream(parts: [
                .init("", when: { started.isSet }), .init(ChatFixtures.stream([start, delta("Hi."), done()])),
            ])
        ])
        let models = ConversationModels(device: device(server))
        let new = models.newChat(UUID())
        new.draft = "Hello"
        new.send()
        let early = models.chat(7)
        #expect(early !== new)
        started.set()
        await new.streamTask?.value
        #expect(models.chat(7) === new)
    }

    // Leaving a chat while its reply runs keeps the model: reopening shows the same reply and its open question.
    @Test func aKeptModelGoesOnAndCanAnswerItsQuestion() async throws {
        let answered = Flag()
        let server = confirmationServer(
            answered: answered,
            then: [("tool", #"{"id":"c1","name":"save_memory","status":"running"}"#), delta("Saved."), done()])
        let models = ConversationModels(device: device(server))
        let key = UUID()
        let new = models.newChat(key)
        new.draft = "Remember the bins for everyone"
        new.send()
        try await waitUntil { new.reply?.confirmations.first?.state == .open }
        #expect(models.newChat(key) === new)
        let reopened = models.chat(7)
        #expect(reopened === new)
        await reopened.answer(try #require(reopened.reply?.confirmations.first), approve: true)
        await reopened.streamTask?.value
        #expect(reopened.entries.map(\.text) == ["Remember the bins for everyone", "Saved."])
        #expect(models.chat(7) === new)
    }

    @Test func removingAChatStopsItsStream() async throws {
        let server = server([
            .stream(parts: [.init(ChatFixtures.stream([start, delta("Halb")])), .init("", when: { false })])
        ])
        let models = ConversationModels(device: device(server))
        let model = models.newChat(UUID())
        model.draft = "Long story"
        model.send()
        try await waitUntil { model.reply?.text == "Halb" }
        models.remove(7)
        await model.streamTask?.value
        #expect(models.chat(7) !== model)
        #expect(model.reply?.phase == .streaming)
    }

    @Test func deletingAChatCallsTheServerOnceAndDropsItsModel() async throws {
        let server = server([])
        let models = ConversationModels(device: device(server))
        let model = models.chat(7)
        try await models.delete(7)
        let deletes = requests(server, "/api/conversations/7").filter { $0.httpMethod == "DELETE" }
        #expect(deletes.count == 1)
        #expect(models.chat(7) !== model)
    }

    @Test func aChatThatIsAlreadyGoneCountsAsDeleted() async throws {
        let server = server([], other: { _ in .response(status: 404, body: #"{"error":{"code":"not_found"}}"#) })
        let models = ConversationModels(device: device(server))
        let model = models.chat(7)
        try await models.delete(7)
        #expect(models.chat(7) !== model)
    }

    @Test func aFailedDeleteKeepsTheModel() async throws {
        let server = server([], other: { _ in .response(status: 500, body: "") })
        let models = ConversationModels(device: device(server))
        let model = models.chat(7)
        await #expect(throws: APIError.self) { try await models.delete(7) }
        #expect(models.chat(7) === model)
    }

    // MARK: Memory chips

    /// A messages page as docs/api.md describes it: the user's message with the full memory it saved, and Lumi's
    /// answer with the sources of its search.
    nonisolated static let historyPage =
        #"[{"id":40,"role":"user","modality":"text","content":"Ben likes cake","interrupted":false,"#
        + #""createdAt":"2026-12-18T09:30:00.000Z","memories":[{"id":5,"scope":"user","mine":true,"#
        + #""content":"Ben likes cake","previousContent":null,"sensitive":false,"suggestedScope":"family","#
        + #""tags":["ben","cake"],"createdBy":"tool","updatedAt":"2026-12-18T09:30:00.000Z","action":"saved","#
        + #""changedSince":false}],"sources":[]},"#
        + #"{"id":41,"role":"assistant","modality":"text","content":"Noted, and here is a recipe.","#
        + #""interrupted":false,"createdAt":"2026-12-18T09:30:02.000Z","memories":[],"#
        + #""sources":[{"query":"cake recipe","items":[{"title":"Cake","url":"https://example.org/cake"}]},"#
        + #"{"items":[{"title":"Plum cake","url":"https://example.org/plum"}]}]}]"#

    func memoryServer(history: String = historyPage) -> URL {
        StubProtocol.baseURL { request in
            switch (request.httpMethod, request.url?.path()) {
            case ("GET", "/api/conversations/7/messages"):
                return .response(status: 200, body: history)
            case ("DELETE", _):
                return .response(status: 204, body: "")
            default:
                let body = String(decoding: request.httpBody ?? Data(), as: UTF8.self)
                let memory =
                    body.contains("family")
                    ? ChatFixtures.memory(id: 5, scope: "family", content: "Ben likes cake")
                    : body.contains("plum")
                        ? ChatFixtures.memory(
                            id: 5, content: "Ben likes plum cake", previous: "Ben likes cake",
                            updated: "2026-12-18T09:31:00.000Z")
                        : ChatFixtures.memory(id: 5, content: "Ben likes cake")
                return .response(status: 200, body: memory)
            }
        }
    }

    // Since the server replays the sources on attach, they must not double (docs/api.md#chat-stream).
    @Test func sourcesReplayedOnAttachAreShownOnce() async throws {
        let sources = ("sources", #"{"query":"plums","items":[{"title":"Plums","url":"https://example.org/p"}]}"#)
        let server = server([
            stream([start, delta("Eins, "), sources]),
            stream([start, delta("Eins, "), sources, delta("zwei."), done()]),
        ])
        let model = ConversationModel(device: device(server))
        model.draft = "Plums"
        model.send()
        await model.streamTask?.value
        model.retry()
        await model.streamTask?.value
        #expect(model.entries[1].sources.map(\.query) == ["plums"])
    }

    @Test func aChipFromHistorySaysWhatTheMessageDid() throws {
        func actions(_ memories: String) throws -> [MemoryChip.Action] {
            let json =
                #"{"id":40,"role":"user","modality":"text","content":"Ben","interrupted":false,"#
                + #""createdAt":"2026-12-18T09:30:00.000Z","memories":[\#(memories)]}"#
            return try ChatEntry(APIClient.decoder.decode(ChatMessage.self, from: Data(json.utf8))).memories.map(
                \.action)
        }
        let memory = #""id":5,"scope":"family","content":"Ben likes cake""#
        #expect(try actions(#"{\#(memory),"action":"updated"},{\#(memory),"action":"shared"}"#) == [.updated, .shared])
        // An older server names no action; an action this build does not know gives no chip, as in the stream.
        #expect(try actions(#"{\#(memory)},{\#(memory),"action":"merged"}"#) == [.saved])
    }

    // A chip from history may stand for a memory saved weeks ago, or the family's: only its text can change here, and
    // the change names the version the server sent, so a memory shared meanwhile is never overwritten.
    @Test func aChipFromHistoryIsEditedWithItsVersion() async throws {
        let server = memoryServer()
        let model = ConversationModel(device: device(server), conversationId: 7)
        await model.load()
        var chip = try #require(model.entries.first?.memories.first)
        #expect(chip.action == .saved && chip.updatedAt?.serverText == "2026-12-18T09:30:00.000Z")
        #expect(chip.canEdit && !chip.canUndo && !chip.canChangeScope && !chip.canShare)
        // Its suggestion to share is for the Memories view.
        #expect(!chip.suggestsSharing && chip.shareQuestion == nil && chip.undoQuestion == nil)
        await model.undo(chip)
        await model.keepPrivate(chip)
        await model.edit(chip, "Ben likes plum cake")
        chip = try #require(model.entries.first?.memories.first)
        #expect(chip.content == "Ben likes plum cake")
        #expect(!chip.isUndone)
        let memoryRequests = StubProtocol.requests(to: server).filter { $0.url?.path() == "/api/memories/5" }
        #expect(memoryRequests.map(\.httpMethod) == ["PATCH"])
        #expect(
            try memoryRequests.map(json) == [
                ["content": "Ben likes plum cake", "ifUpdatedAt": "2026-12-18T09:30:00.000Z"]
            ])
    }

    @Test func aChipFromHistoryOfAChangedMemorySaysSo() async throws {
        let server = StubProtocol.baseURL { request in
            request.httpMethod == "GET"
                ? .response(status: 200, body: Self.historyPage)
                : .response(status: 409, body: #"{"error":{"code":"changed","message":"Changed meanwhile"}}"#)
        }
        let model = ConversationModel(device: device(server), conversationId: 7)
        await model.load()
        await model.edit(try #require(model.entries.first?.memories.first), "Ben likes plum cake")
        #expect(model.error as? APIError == .server(status: 409, code: "changed"))
        #expect(model.entries.first?.memories.first?.content == "Ben likes cake")
    }

    // An older server sends no version: such a chip only says what the message did, and never writes.
    @Test func aChipFromAnOlderHistoryOffersNothing() async throws {
        let server = memoryServer(
            history: #"[{"id":40,"role":"user","modality":"text","content":"Ben likes cake","#
                + #""interrupted":false,"createdAt":"2026-12-18T09:30:00.000Z","#
                + #""memories":[{"id":5,"scope":"user","content":"Ben likes cake","action":"updated"}]}]"#)
        let model = ConversationModel(device: device(server), conversationId: 7)
        await model.load()
        let chip = try #require(model.entries.first?.memories.first)
        #expect(chip.action == .updated && chip.content == "Ben likes cake")
        #expect(!chip.canEdit && !chip.canUndo && !chip.canShare && !chip.canMakePrivate && !chip.suggestsSharing)
        await model.edit(chip, "Ben likes plum cake")
        await model.undo(chip)
        #expect(requests(server, "/api/memories/5").isEmpty)
    }

    @Test func sourcesFromHistoryShowUnderTheReply() async throws {
        let model = ConversationModel(device: device(memoryServer()), conversationId: 7)
        await model.load()
        #expect(model.entries.map(\.sources.count) == [0, 2])
        #expect(model.entries[1].sources.map(\.query) == ["cake recipe", nil])
        #expect(model.entries[1].sources[1].items.map(\.url) == ["https://example.org/plum"])
    }

    // MARK: Sharing asks first

    func liveChip(_ model: ConversationModel, _ memory: String = ChatFixtures.memory(id: 5, content: "Ben likes cake"))
        throws -> MemoryChip
    {
        model.beginTurn("Ben likes cake")
        model.apply(.memory(.saved(try decodeMemory(memory))))
        return try #require(model.entries.last?.memories.first)
    }

    @Test func sharingAChipAsksWithTheTextAndTagsAndSendsTheVersion() async throws {
        let server = memoryServer()
        let model = ConversationModel(device: device(server))
        let chip = try liveChip(model)
        let question = try #require(chip.shareQuestion)
        #expect(question.write.draft.content == "Ben likes cake" && question.write.draft.tags == ["ben"])
        #expect(question.write.draft.scope == .family && !question.undoes)
        // Asking, and cancelling, send nothing.
        #expect(StubProtocol.requests(to: server).isEmpty)
        await model.share(question)
        #expect(
            try StubProtocol.requests(to: server).map(json) == [
                ["scope": "family", "ifUpdatedAt": "2026-12-18T09:30:00.000Z"]
            ])
        #expect(model.entries.first?.memories.first?.scope == .family)
        #expect(model.entries.first?.memories.first?.isUndone == false)
    }

    @Test func aSuggestionsShareAsksToo() async throws {
        let server = memoryServer()
        let model = ConversationModel(device: device(server))
        let chip = try liveChip(model, ChatFixtures.memory(id: 5, content: "Lake on Sunday", suggested: "family"))
        #expect(chip.suggestsSharing)
        let question = try #require(chip.shareQuestion)
        #expect(question.write.draft.content == "Lake on Sunday")
        await model.share(question)
        #expect(
            try StubProtocol.requests(to: server).map(json) == [
                ["scope": "family", "ifUpdatedAt": "2026-12-18T09:30:00.000Z"]
            ])
    }

    @Test func aSensitiveMemoryIsNeverShared() async throws {
        let server = memoryServer()
        let model = ConversationModel(device: device(server))
        let chip = try liveChip(model, MemoriesModelTests.memory(id: 6, scope: "user", sensitive: true))
        #expect(!chip.canShare && chip.shareQuestion == nil)
        let other = try liveChip(model, MemoriesModelTests.memory(id: 7, scope: "user"))
        // A question made for another chip does not share this one.
        await model.share(ShareQuestion(chip: chip, write: try #require(other.shareQuestion).write, undoes: false))
        #expect(StubProtocol.requests(to: server).isEmpty)
    }

    // MARK: Undo that would share

    func madePrivate(_ model: ConversationModel, sensitive: Bool = false) throws -> MemoryChip {
        model.beginTurn("Keep the cake private")
        let memory = MemoriesModelTests.memory(id: 5, scope: "user", content: "Ben likes cake", sensitive: sensitive)
        model.apply(.memory(.shared(try decodeMemory(memory))))
        return try #require(model.entries.last?.memories.first)
    }

    @Test func anUndoThatWouldShareAsksFirst() async throws {
        let server = memoryServer()
        let model = ConversationModel(device: device(server))
        let chip = try madePrivate(model)
        #expect(chip.canUndo && chip.undoShares)
        // Without the question nothing is sent.
        await model.undo(chip)
        #expect(StubProtocol.requests(to: server).isEmpty)
        let question = try #require(chip.undoQuestion)
        #expect(question.undoes && question.write.draft.content == "Ben likes cake")
        #expect(question.write.draft.tags == ["ben"])
        await model.share(question)
        #expect(
            try StubProtocol.requests(to: server).map(json) == [
                ["scope": "family", "ifUpdatedAt": "2026-12-18T09:30:00.000Z"]
            ])
        let undone = try #require(model.entries.last?.memories.first)
        #expect(undone.isUndone && undone.scope == .family)
    }

    @Test func anUndoThatWouldShareASensitiveMemoryIsNotOffered() async throws {
        let server = memoryServer()
        let model = ConversationModel(device: device(server))
        let chip = try madePrivate(model, sensitive: true)
        #expect(!chip.canUndo && chip.undoQuestion == nil)
        await model.undo(chip)
        #expect(StubProtocol.requests(to: server).isEmpty)
    }

    // Undoing a share makes it private again: nothing reaches the family, so it does not ask.
    // Its Undo is that Share already: the chip shows it once.
    @Test func anUndoThatWouldShareHidesShare() async throws {
        let model = ConversationModel(device: device(memoryServer()))
        let chip = try madePrivate(model)
        #expect(chip.canShare && chip.undoShares && !chip.showsShare)
        #expect(try liveChip(model).showsShare)
    }

    @Test func anUndoOfAShareDoesNotAsk() async throws {
        let server = memoryServer()
        let model = ConversationModel(device: device(server))
        model.beginTurn("Share the cake")
        let memory = ChatFixtures.memory(id: 5, scope: "family", content: "Ben likes cake")
        model.apply(.memory(.shared(try decodeMemory(memory))))
        let chip = try #require(model.entries.first?.memories.first)
        #expect(chip.canUndo && !chip.undoShares && chip.undoQuestion == nil)
        await model.undo(chip)
        #expect(
            try StubProtocol.requests(to: server).map(json) == [
                ["scope": "user", "ifUpdatedAt": "2026-12-18T09:30:00.000Z"]
            ])
        #expect(model.entries.first?.memories.first?.isUndone == true)
    }

    @Test func aLiveChipIsSharedAndUndone() async throws {
        let server = memoryServer()
        let model = ConversationModel(device: device(server))
        model.beginTurn("Ben likes cake")
        let saved = ChatFixtures.memory(id: 5, content: "Ben likes cake")
        model.apply(.memory(.saved(try decodeMemory(saved))))
        var chip = try #require(model.entries.first?.memories.first)
        #expect(chip.canUndo && chip.canEdit && chip.canChangeScope)
        await model.share(try #require(chip.shareQuestion))
        chip = try #require(model.entries.first?.memories.first)
        #expect(chip.scope == .family)
        await model.undo(chip)
        chip = try #require(model.entries.first?.memories.first)
        #expect(chip.isUndone)
        #expect(!chip.canUndo && !chip.canEdit && !chip.canChangeScope)
        let memoryRequests = StubProtocol.requests(to: server).filter { $0.url?.path() == "/api/memories/5" }
        #expect(memoryRequests.map(\.httpMethod) == ["PATCH", "DELETE"])
        // The Undo names the version it undoes, so the server can refuse a memory that changed elsewhere.
        #expect(memoryRequests.last?.url?.query() == "ifUpdatedAt=2026-12-18T09:30:00.000Z")
    }

    // An Undo after an edit names the version the edit made, not the one the chip started with.
    @Test func anUndoAfterAnEditNamesTheEditedVersion() async throws {
        let server = memoryServer()
        let model = ConversationModel(device: device(server))
        model.beginTurn("Ben likes cake")
        model.apply(.memory(.saved(try decodeMemory(ChatFixtures.memory(id: 5, content: "Ben likes cake")))))
        await model.edit(try #require(model.entries.first?.memories.first), "Ben likes plum cake")
        await model.undo(try #require(model.entries.first?.memories.first))
        let memoryRequests = StubProtocol.requests(to: server).filter { $0.url?.path() == "/api/memories/5" }
        #expect(memoryRequests.map(\.httpMethod) == ["PATCH", "DELETE"])
        #expect(memoryRequests.last?.url?.query() == "ifUpdatedAt=2026-12-18T09:31:00.000Z")
    }

    // Attaching again replays the stored memory event, which may be older than what the chip shows.
    @Test func aReplayedMemoryEventKeepsANewerChip() async throws {
        let server = memoryServer()
        let model = ConversationModel(device: device(server))
        model.beginTurn("Ben likes cake")
        model.apply(.start(conversationId: 7, userMessageId: 41, responseId: "r-1"))
        let saved = try decodeMemory(ChatFixtures.memory(id: 5, content: "Ben likes cake"))
        model.apply(.memory(.saved(saved)))
        await model.edit(try #require(model.entries.first?.memories.first), "Ben likes plum cake")
        model.apply(.start(conversationId: 7, userMessageId: 41, responseId: "r-1"))
        model.apply(.memory(.saved(saved)))
        let chip = try #require(model.entries.first?.memories.first)
        #expect(chip.content == "Ben likes plum cake")
        #expect(chip.updatedAt?.serverText == "2026-12-18T09:31:00.000Z")
    }

    @Test func aTimeReadFromTheServerIsSentBackUnchanged() throws {
        let style = Date.ISO8601FormatStyle(includingFractionalSeconds: true)
        for millisecond in 0..<1000 {
            let text = "2026-12-18T09:30:59." + String(format: "%03d", millisecond) + "Z"
            #expect(try style.parse(text).serverText == text)
        }
    }

    @Test func anUndoOfAMemoryThatChangedElsewhereIsRefusedAndShown() async throws {
        let server = StubProtocol.baseURL { _ in
            .response(status: 409, body: #"{"error":{"code":"changed","message":"The memory changed"}}"#)
        }
        let model = ConversationModel(device: device(server))
        model.beginTurn("Ben likes plum cake now")
        let updated = ChatFixtures.memory(id: 5, content: "Ben likes plum cake", previous: "Ben likes cake")
        model.apply(.memory(.updated(try decodeMemory(updated))))
        await model.undo(try #require(model.entries.first?.memories.first))
        let chip = try #require(model.entries.first?.memories.first)
        #expect(!chip.isUndone && chip.content == "Ben likes plum cake")
        #expect(model.error as? APIError == .server(status: 409, code: "changed"))
    }

    func decodeMemory(_ json: String) throws -> Memory {
        try APIClient.decoder.decode(Memory.self, from: Data(json.utf8))
    }

    @Test func undoingAnUpdateRestoresThePreviousText() async throws {
        let server = memoryServer()
        let model = ConversationModel(device: device(server))
        model.beginTurn("Ben likes plum cake now")
        let updated = ChatFixtures.memory(id: 5, content: "Ben likes plum cake", previous: "Ben likes cake")
        model.apply(try #require(try ChatEvent(ServerSentEvent(event: "start", data: start.1))))
        model.apply(
            try #require(
                try ChatEvent(ServerSentEvent(event: "memory", data: #"{"memory":\#(updated),"action":"updated"}"#))))
        let chip = try #require(model.entries.first?.memories.first)
        #expect(chip.action == .updated && chip.canUndo)
        await model.undo(chip)
        let request = try #require(StubProtocol.requests(to: server).last)
        #expect(request.httpMethod == "PATCH")
        let body = try JSONDecoder().decode([String: String].self, from: request.httpBody ?? Data())
        #expect(body == ["content": "Ben likes cake", "ifUpdatedAt": "2026-12-18T09:30:00.000Z"])
        #expect(model.entries.first?.memories.first?.content == "Ben likes cake")
        #expect(model.entries.first?.memories.first?.isUndone == true)
    }

    @Test func aSuggestedShareIsSharedOrKeptPrivate() async throws {
        let server = memoryServer()
        let model = ConversationModel(device: device(server))
        model.beginTurn("We are going to the lake on Sunday")
        let suggested = ChatFixtures.memory(id: 5, content: "Lake on Sunday", suggested: "family")
        model.apply(
            try #require(
                try ChatEvent(ServerSentEvent(event: "memory", data: #"{"memory":\#(suggested),"action":"saved"}"#))))
        let chip = try #require(model.entries.first?.memories.first)
        #expect(chip.suggestsSharing)
        await model.keepPrivate(chip)
        #expect(model.entries.first?.memories.first?.suggestsSharing == false)
        #expect(
            try json(StubProtocol.requests(to: server).last) == [
                "suggestedScope": NSNull(), "ifUpdatedAt": "2026-12-18T09:30:00.000Z",
            ])
    }

    // Share, Make Private and Edit name the version the chip last saw, as Undo does, so a memory changed elsewhere is
    // never shared or overwritten unseen.
    @Test func aChipsChangesNameTheVersionItSaw() async throws {
        let server = memoryServer()
        let model = ConversationModel(device: device(server))
        model.beginTurn("Ben likes cake")
        model.apply(.memory(.saved(try decodeMemory(ChatFixtures.memory(id: 5, content: "Ben likes cake")))))
        var chip = try #require(model.entries.first?.memories.first)
        #expect(chip.canShare && !chip.canMakePrivate)
        await model.edit(chip, "Ben likes plum cake")
        chip = try #require(model.entries.first?.memories.first)
        await model.share(try #require(chip.shareQuestion))
        chip = try #require(model.entries.first?.memories.first)
        #expect(chip.canMakePrivate && !chip.canShare)
        await model.makePrivate(chip)
        let patches = StubProtocol.requests(to: server).filter { $0.httpMethod == "PATCH" }
        #expect(
            try patches.map(json) == [
                ["content": "Ben likes plum cake", "ifUpdatedAt": "2026-12-18T09:30:00.000Z"],
                ["scope": "family", "ifUpdatedAt": "2026-12-18T09:31:00.000Z"],
                ["scope": "user", "ifUpdatedAt": "2026-12-18T09:30:00.000Z"],
            ])
    }

    @Test func aChipOffersOnlyWhatTheRulesAllow() async throws {
        let server = memoryServer()
        let model = ConversationModel(device: device(server))
        model.beginTurn("Remember both")
        let sensitive = MemoriesModelTests.memory(id: 6, scope: "user", sensitive: true)
        let others = MemoriesModelTests.memory(id: 7, mine: false)
        model.apply(.memory(.saved(try decodeMemory(sensitive))))
        model.apply(.memory(.saved(try decodeMemory(others))))
        let chips = try #require(model.entries.first?.memories)
        #expect(!chips[0].canShare && !chips[0].canMakePrivate)
        #expect(!chips[1].canShare && !chips[1].canMakePrivate)
        #expect(chips[0].shareQuestion == nil && chips[1].shareQuestion == nil)
        await model.makePrivate(chips[1])
        #expect(StubProtocol.requests(to: server).isEmpty)
    }

    @Test func aChipsShareOfAChangedMemorySaysSo() async throws {
        let server = StubProtocol.baseURL { _ in
            .response(status: 409, body: #"{"error":{"code":"changed","message":"Changed meanwhile"}}"#)
        }
        let model = ConversationModel(device: device(server))
        model.beginTurn("Ben likes cake")
        model.apply(.memory(.saved(try decodeMemory(ChatFixtures.memory(id: 5, content: "Ben likes cake")))))
        await model.share(try #require(model.entries.first?.memories.first?.shareQuestion))
        #expect(model.error as? APIError == .server(status: 409, code: "changed"))
        #expect(model.entries.first?.memories.first?.scope == .user)
    }

    @Test func aDeletedMemoryHasNoActions() throws {
        let model = ConversationModel(device: device(server([])))
        model.beginTurn("Forget it")
        model.apply(.memory(.deleted(id: 4)))
        let chip = try #require(model.entries.first?.memories.first)
        #expect(chip.action == .deleted)
        #expect(!chip.canUndo && !chip.canEdit && !chip.canChangeScope)
    }

    // MARK: Loading

    @Test func aFailedFirstLoadSaysSoAndCanBeTriedAgain() async throws {
        let failing = Flag()
        let server = StubProtocol.baseURL { _ in
            failing.isSet ? .response(status: 200, body: "[]") : .failure(.notConnectedToInternet)
        }
        let model = ConversationModel(device: device(server), conversationId: 7)
        await model.load()
        #expect(model.loadError as? APIError == .unreachable)
        #expect(!model.isLoaded)
        failing.set()
        await model.load()
        #expect(model.loadError == nil)
        #expect(model.isLoaded)
    }

    @Test func loadsTheNewestPageAndThenEarlierOnes() async throws {
        let server = StubProtocol.baseURL { request in
            let before = request.url?.query()?.contains("before=") == true
            let ids = before ? [10] : Array(11...60)
            let messages = ids.map {
                #"{"id":\#($0),"role":"\#($0 % 2 == 0 ? "user" : "assistant")","modality":"text","#
                    + #""content":"Message \#($0)","interrupted":false,"createdAt":"2026-12-18T09:30:00.000Z","#
                    + #""memories":[]}"#
            }
            return .response(status: 200, body: "[\(messages.joined(separator: ","))]")
        }
        let model = ConversationModel(device: device(server), conversationId: 7)
        await model.load()
        #expect(model.entries.count == 50)
        #expect(model.hasEarlier)
        await model.loadEarlier()
        #expect(model.entries.map(\.messageId).prefix(2) == [10, 11])
        #expect(!model.hasEarlier)
        let queries = StubProtocol.requests(to: server).map { $0.url?.query() }
        #expect(queries == ["limit=50", "before=11&limit=50"])
    }

    // MARK: Failures

    @Test func aFailedSendKeepsTheTypedTextAndReusesItsId() async throws {
        let server = StubProtocol.baseURL { _ in .failure(.notConnectedToInternet) }
        let model = ConversationModel(device: device(server))
        model.draft = "Are you there?"
        model.send()
        await model.streamTask?.value
        #expect(model.draft == "Are you there?")
        #expect(model.entries.isEmpty)
        #expect(model.reply == nil)
        #expect(model.error as? APIError == .unreachable)
        // The server may have stored it: the same text goes again with the same id, so it is never stored twice.
        model.send()
        await model.streamTask?.value
        let ids = try requests(server, "/api/chat").map { try json($0)["clientMessageId"] as? String }
        #expect(ids.count == 2)
        #expect(ids[0] == ids[1])
    }

    @Test func aRunningReplyElsewhereKeepsTheTypedText() async throws {
        let server = server(
            [.response(status: 409, body: #"{"error":{"code":"reply_running","message":"A reply is running"}}"#)],
            other: { _ in .response(status: 200, body: "[]") })
        let model = ConversationModel(device: device(server), conversationId: 7)
        await model.load()
        model.draft = "Hello?"
        model.send()
        await model.streamTask?.value
        #expect(model.draft == "Hello?")
        #expect(model.error as? APIError == .server(status: 409, code: "reply_running"))
    }

    @Test func a401UnpairsThroughTheSession() async throws {
        let server = StubProtocol.baseURL { _ in
            .response(status: 401, body: #"{"error":{"code":"unauthorized","message":"Missing or invalid token"}}"#)
        }
        let device = device(server)
        let model = ConversationModel(device: device)
        model.draft = "Hi"
        model.send()
        await model.streamTask?.value
        #expect(device.credentials == nil)
        #expect(device.unpairedByServer)
        #expect(model.draft == "Hi")
    }
}

/// Set once by the stub when the app sent a request, read by a stream part that waits for it.
final class Flag: Sendable {
    private let value = Mutex(false)
    var isSet: Bool { value.withLock { $0 } }
    func set() { value.withLock { $0 = true } }
}

final class Queue<Element: Sendable>: Sendable {
    private let items: Mutex<[Element]>
    init(_ items: [Element]) { self.items = Mutex(items) }
    func pop() -> Element? { items.withLock { $0.isEmpty ? nil : $0.removeFirst() } }
}
