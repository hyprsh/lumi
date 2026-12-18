import Foundation
import Testing

@testable import LumiKit

/// The chat routes of docs/api.md, with bodies as the server sends them.
struct ChatAPITests {
    func client(_ reply: @escaping @Sendable (URLRequest) -> StubProtocol.Reply) -> APIClient {
        APIClient(baseURL: StubProtocol.baseURL(reply), token: "device-token", session: StubProtocol.session)
    }

    func body(_ request: URLRequest?) -> String {
        String(decoding: request?.httpBody ?? Data(), as: UTF8.self)
    }

    @Test func listsConversationsWithTheirDates() async throws {
        let api = client { _ in
            .response(
                status: 200,
                body: #"[{"id":3,"title":"Apple cake","updatedAt":"2026-12-18T09:30:00.250Z"},"#
                    + #"{"id":2,"title":null,"updatedAt":"2026-12-17T20:00:00Z"}]"#)
        }
        let conversations = try await api.conversations()
        #expect(conversations.map(\.id) == [3, 2])
        #expect(conversations[1].title == nil)
        #expect(conversations[0].updatedAt == Date(timeIntervalSince1970: 1_797_586_200.25))
        // An older server names no running reply.
        #expect(conversations.map(\.running) == [nil, nil])
        #expect(conversations.map(\.preview) == ["", ""])
        let request = StubProtocol.requests(to: api.baseURL).first
        #expect(request?.url?.path() == "/api/conversations")
        #expect(request?.value(forHTTPHeaderField: "Authorization") == "Bearer device-token")
    }

    // As docs/api.md lists it: `running` names the message whose reply still runs.
    @Test func listsConversationsWithTheirRunningReply() async throws {
        let api = client { _ in
            .response(
                status: 200,
                body: #"[{"id":3,"title":"Apple cake","updatedAt":"2026-12-18T09:30:00.250Z","running":"c-9","#
                    + #""preview":"Ben likes apple cake"},"#
                    + #"{"id":2,"title":null,"updatedAt":"2026-12-17T20:00:00.000Z","running":null,"preview":""}]"#)
        }
        let listed = try await api.conversations()
        #expect(listed.map(\.running) == ["c-9", nil])
        #expect(listed.map(\.preview) == ["Ben likes apple cake", ""])
    }

    @Test func deletesAConversation() async throws {
        let api = client { _ in .response(status: 204, body: "") }
        try await api.deleteConversation(3)
        let request = StubProtocol.requests(to: api.baseURL).first
        #expect(request?.httpMethod == "DELETE")
        #expect(request?.url?.path() == "/api/conversations/3")
    }

    @Test func loadsAPageOfMessagesWithTheirMemories() async throws {
        let api = client { _ in
            .response(
                status: 200,
                body: #"[{"id":40,"role":"user","modality":"voice","content":"Ben likes apple cake","#
                    + #""interrupted":false,"createdAt":"2026-12-18T09:30:00.000Z","#
                    + #""memories":[{"id":5,"scope":"user","content":"Ben likes apple cake"}]},"#
                    + #"{"id":41,"role":"assistant","modality":"text","content":"Noted.","interrupted":true,"#
                    + #""createdAt":"2026-12-18T09:30:02.000Z","memories":[]}]"#)
        }
        let messages = try await api.messages(in: 3, before: 60, limit: 50)
        #expect(messages.map(\.role) == [.user, .assistant])
        let memory = try #require(messages[0].memories.first)
        #expect(memory.id == 5 && memory.scope == .user && memory.content == "Ben likes apple cake")
        // An older server sends neither the action, nor the whole memory, nor the sources.
        #expect(memory.action == nil && memory.memory == nil)
        #expect(messages.map(\.sources) == [nil, nil])
        #expect(messages[1].interrupted)
        let url = try #require(StubProtocol.requests(to: api.baseURL).first?.url)
        #expect(url.path() == "/api/conversations/3/messages")
        #expect(url.query() == "before=60&limit=50")
    }

    // As docs/api.md describes the route: each memory in full with `action`, `changedSince` and `previousContent`,
    // and `sources` on assistant messages.
    @Test func loadsAPageWithWholeMemoriesAndSources() async throws {
        let api = client { _ in
            .response(
                status: 200,
                body: #"[{"id":40,"role":"user","modality":"text","content":"Ben likes plum cake now","#
                    + #""interrupted":false,"createdAt":"2026-12-18T09:30:00.000Z","memories":[{"id":5,"#
                    + #""scope":"family","mine":false,"content":"Ben likes plum cake","#
                    + #""previousContent":"Ben likes apple cake","sensitive":false,"suggestedScope":null,"#
                    + #""tags":["ben","cake"],"createdBy":null,"updatedAt":"2026-12-18T09:30:00.250Z","#
                    + #""action":"updated","changedSince":false}]},"#
                    + #"{"id":41,"role":"assistant","modality":"text","content":"Noted.","interrupted":false,"#
                    + #""createdAt":"2026-12-18T09:30:02.000Z","memories":[],"sources":[{"query":"plum cake","#
                    + #""items":[{"title":"Plum cake","url":"https://example.org/plum"}]},{"items":[]}]}]"#)
        }
        let messages = try await api.messages(in: 3, limit: 50)
        let saved = try #require(messages[0].memories.first)
        #expect(saved.action == "updated")
        let memory = try #require(saved.memory)
        #expect(memory.id == 5 && memory.scope == .family && !memory.mine && memory.createdBy == nil)
        #expect(memory.previousContent == "Ben likes apple cake" && memory.tags == ["ben", "cake"])
        #expect(memory.updatedAt == Date(timeIntervalSince1970: 1_797_586_200.25))
        #expect(
            messages[1].sources == [
                Sources(query: "plum cake", items: [WebSource(title: "Plum cake", url: "https://example.org/plum")]),
                Sources(query: nil, items: []),
            ])
    }

    @Test func attachesWithoutText() async throws {
        let api = client { _ in .response(status: 200, body: "", contentType: "text/event-stream") }
        for try await _ in try await api.chat(conversationId: 3, clientMessageId: "c-9", text: nil) {}
        let request = try #require(StubProtocol.requests(to: api.baseURL).first)
        let body = try JSONSerialization.jsonObject(with: try #require(request.httpBody)) as? NSDictionary
        #expect(body == ["conversationId": 3, "clientMessageId": "c-9"])
    }

    @Test func sendsAMessageAndOmitsAMissingConversation() async throws {
        let api = client { _ in .response(status: 200, body: "", contentType: "text/event-stream") }
        for try await _ in try await api.chat(conversationId: nil, clientMessageId: "c-1", text: "Hi") {}
        for try await _ in try await api.chat(conversationId: 3, clientMessageId: "c-2", text: "Hi") {}
        let requests = StubProtocol.requests(to: api.baseURL)
        #expect(requests.map { $0.url?.path() } == ["/api/chat", "/api/chat"])
        let first = try JSONSerialization.jsonObject(with: try #require(requests[0].httpBody)) as? [String: String]
        #expect(first == ["clientMessageId": "c-1", "text": "Hi"])
        let second = try JSONSerialization.jsonObject(with: try #require(requests[1].httpBody)) as? NSDictionary
        #expect(second == ["conversationId": 3, "clientMessageId": "c-2", "text": "Hi"])
    }

    @Test func stopsAReplyAndAnswersAConfirmation() async throws {
        let api = client { _ in .response(status: 204, body: "") }
        try await api.cancelReply("r-1")
        try await api.answerConfirmation("f-1", approve: false)
        let requests = StubProtocol.requests(to: api.baseURL)
        #expect(requests.map { $0.httpMethod } == ["POST", "POST"])
        #expect(requests.map { $0.url?.path() } == ["/api/responses/r-1/cancel", "/api/confirmations/f-1"])
        #expect(body(requests[1]) == #"{"approve":false}"#)
    }

    @Test func changesAndDeletesAMemory() async throws {
        let api = client { request in
            request.httpMethod == "DELETE"
                ? .response(status: 204, body: "")
                : .response(status: 200, body: ChatFixtures.memory(id: 5, scope: "family", content: "Ben likes cake"))
        }
        let memory = try await api.updateMemory(5, .scope(.family))
        #expect(memory.scope == .family)
        #expect(memory.updatedAt == Date(timeIntervalSince1970: 1_797_586_200))
        _ = try await api.updateMemory(5, .content("Ben likes plum cake"))
        _ = try await api.updateMemory(5, .dismissSuggestion)
        try await api.deleteMemory(5)
        let requests = StubProtocol.requests(to: api.baseURL)
        #expect(requests.map { $0.httpMethod } == ["PATCH", "PATCH", "PATCH", "DELETE"])
        #expect(requests.allSatisfy { $0.url?.path() == "/api/memories/5" })
        #expect(
            requests.prefix(3).map(body) == [
                #"{"scope":"family"}"#, #"{"content":"Ben likes plum cake"}"#, #"{"suggestedScope":null}"#,
            ])
    }

    @Test func readsEveryEventOfTheChatStream() throws {
        let events = try ChatFixtures.everyEvent.map { try ChatEvent(ServerSentEvent(event: $0, data: $1)) }
        #expect(
            events == [
                .start(conversationId: 7, userMessageId: 41, responseId: "r-1"),
                .delta("Let me look. "),
                .tool(id: "c1", name: "web_search", status: "running"),
                .sources(Sources(query: "apple cake", items: [WebSource(title: "Cake", url: "https://example.org/c")])),
                .tool(id: "c1", name: "web_search", status: "done"),
                .delta("Here is one."),
                .tool(id: "c2", name: "save_memory", status: "running"),
                .memory(.saved(ChatFixtures.decodedMemory)),
                .tool(id: "c2", name: "save_memory", status: "done"),
                .tool(id: "c3", name: "delete_memory", status: "waiting"),
                .confirm(confirmationId: "f-1", tool: "delete_memory", summary: #"Delete memory #4: "Old note""#),
                .tool(id: "c3", name: "delete_memory", status: "declined"),
                .delta("\n\nOkay, I’ll leave it."),
                .done(messageId: 42, finishReason: "stop"),
            ])
    }

    @Test func aConfirmSaysWhatANoDoes() throws {
        func confirm(_ decline: String) throws -> ChatEvent? {
            try ChatEvent(
                ServerSentEvent(
                    event: "confirm",
                    data:
                        #"{"confirmationId":"f-1","tool":"save_memory","summary":"Save memory (family): \"Bins\""\#(decline)}"#
                ))
        }
        #expect(
            try confirm(#","decline":"keep_private""#)
                == .confirm(
                    confirmationId: "f-1", tool: "save_memory", summary: #"Save memory (family): "Bins""#,
                    keepsPrivateOnNo: true))
        #expect(
            try confirm(#","decline":"nothing""#)
                == .confirm(confirmationId: "f-1", tool: "save_memory", summary: #"Save memory (family): "Bins""#))
        // An older server sends no field: the plain question.
        #expect(
            try confirm("")
                == .confirm(confirmationId: "f-1", tool: "save_memory", summary: #"Save memory (family): "Bins""#))
    }

    @Test func readsTheOtherEventShapes() throws {
        func event(_ name: String, _ data: String) throws -> ChatEvent? {
            try ChatEvent(ServerSentEvent(event: name, data: data))
        }
        #expect(
            try event("start", #"{"conversationId":7,"userMessageId":41,"responseId":null}"#)
                == .start(
                    conversationId: 7, userMessageId: 41, responseId: nil))
        #expect(
            try event("done", #"{"messageId":null,"finishReason":"none"}"#)
                == .done(
                    messageId: nil, finishReason: "none"))
        #expect(try event("memory", #"{"memory":{"id":4},"action":"deleted"}"#) == .memory(.deleted(id: 4)))
        #expect(try event("sources", #"{"items":[]}"#) == .sources(Sources(query: nil, items: [])))
        #expect(
            try event("error", #"{"code":"llm_timeout","message":"Slow"}"#)
                == .error(
                    code: "llm_timeout", message: "Slow"))
        // A newer server must not break the app: unknown events and memory actions are skipped.
        #expect(try event("thinking", #"{"text":"Hm"}"#) == nil)
        #expect(try event("memory", #"{"memory":{"id":4},"action":"merged"}"#) == nil)
        #expect(throws: APIError.malformedResponse) { try event("delta", #"{"txt":"Hi"}"#) }
    }

    // Answer text can be steered by web pages, so a link in it opens only on the web.
    @Test(arguments: [
        ("https://example.org/a", true), ("http://example.org", true), ("HTTPS://EXAMPLE.ORG", true),
        ("tel:+15550100", false), ("javascript:alert(1)", false), ("lumi://pair?code=X", false),
        ("mailto:a@example.org", false), ("https:///nohost", false), ("file:///etc/hosts", false),
        // A user name or password before the host hides the real one.
        ("https://bank.example@evil.example", false), ("https://user:pw@evil.example/x", false),
    ])
    func onlyWebAddressesOpen(_ address: String, _ opens: Bool) throws {
        let url = try #require(URL(string: address))
        #expect((WebLink.check(url) != nil) == opens)
    }

    // The visible text of a Markdown link may name another address; the address is what is checked and opened.
    @Test func aLinkIsJudgedByItsAddressNotItsText() throws {
        let text = try AttributedString(
            markdown: "[https://example.org](tel:+15550100) and [tel:1](https://example.net)")
        let links = text.runs.compactMap(\.link)
        #expect(links.map { WebLink.check($0) } == [nil, URL(string: "https://example.net")])
    }

    @Test func onlyWebLinksBecomeLinks() {
        #expect(WebSource(title: "A", url: "https://example.org/a").link == URL(string: "https://example.org/a"))
        #expect(WebSource(title: "B", url: "javascript:alert(1)").link == nil)
        #expect(WebSource(title: "C", url: "not a url").link == nil)
    }
}

/// Bodies and event sequences in the shapes of docs/api.md and the server's tests. All content is invented.
enum ChatFixtures {
    static func memory(
        id: Int, scope: String = "user", content: String, previous: String? = nil, suggested: String? = nil,
        updated: String = "2026-12-18T09:30:00.000Z"
    ) -> String {
        let previous = previous.map { #""\#($0)""# } ?? "null"
        let suggested = suggested.map { #""\#($0)""# } ?? "null"
        return #"{"id":\#(id),"scope":"\#(scope)","mine":true,"content":"\#(content)","#
            + #""previousContent":\#(previous),"sensitive":false,"suggestedScope":\#(suggested),"tags":["ben"],"#
            + #""createdBy":"tool","updatedAt":"\#(updated)"}"#
    }

    static let decodedMemory = Memory(
        id: 5, scope: .user, mine: true, content: "Ben likes apple cake", previousContent: nil, sensitive: false,
        suggestedScope: nil, tags: ["ben"], createdBy: "tool", updatedAt: Date(timeIntervalSince1970: 1_797_586_200))

    /// Every event type in the order a reply with a web search, a save and a confirmation left open sends them.
    static let everyEvent: [(String, String)] = [
        ("start", #"{"conversationId":7,"userMessageId":41,"responseId":"r-1"}"#),
        ("delta", #"{"text":"Let me look. "}"#),
        ("tool", #"{"id":"c1","name":"web_search","status":"running"}"#),
        ("sources", #"{"query":"apple cake","items":[{"title":"Cake","url":"https://example.org/c"}]}"#),
        ("tool", #"{"id":"c1","name":"web_search","status":"done"}"#),
        ("delta", #"{"text":"Here is one."}"#),
        ("tool", #"{"id":"c2","name":"save_memory","status":"running"}"#),
        ("memory", #"{"memory":\#(memory(id: 5, content: "Ben likes apple cake")),"action":"saved"}"#),
        ("tool", #"{"id":"c2","name":"save_memory","status":"done"}"#),
        ("tool", #"{"id":"c3","name":"delete_memory","status":"waiting"}"#),
        ("confirm", #"{"confirmationId":"f-1","tool":"delete_memory","summary":"Delete memory #4: \"Old note\""}"#),
        ("tool", #"{"id":"c3","name":"delete_memory","status":"declined"}"#),
        ("delta", #"{"text":"\n\nOkay, I’ll leave it."}"#),
        ("done", #"{"messageId":42,"finishReason":"stop"}"#),
    ]

    /// A `text/event-stream` body.
    static func stream(_ events: [(String, String)]) -> String {
        events.map { "event: \($0)\ndata: \($1)\n\n" }.joined()
    }
}
