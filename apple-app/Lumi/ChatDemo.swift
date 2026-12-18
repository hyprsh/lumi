#if DEBUG
    import Foundation
    import LumiKit

    /// Shows a chat in the simulator without a server, for screenshots: launch a debug build with `-chatDemo
    /// <scenario>`. `history` is a chat opened again, with a memory chip and sources from history; `share` a chat
    /// whose reply still ran when the app started, with the question its chip asks before sharing; `long` the same with
    /// a long memory and five tags; `longTitle` the history with a title that does not fit the bar. The real chat model
    /// loads from a stand-in server in this process. Debug builds only. All content is invented.
    nonisolated enum ChatDemo: String {
        case history, share, long, longTitle

        static var current: ChatDemo? {
            UserDefaults.standard.string(forKey: "chatDemo").flatMap(ChatDemo.init)
        }

        /// `-chatDemoDelete YES` opens the delete question at once, for a screenshot (a menu cannot be opened from outside).
        static var asksToDelete: Bool { UserDefaults.standard.bool(forKey: "chatDemoDelete") }

        @MainActor static func device() -> DeviceSession {
            let configuration = URLSessionConfiguration.ephemeral
            configuration.protocolClasses = [DemoChatServer.self]
            return DeviceSession(
                store: MemoryTokenStore(Credentials(server: URL(string: "https://lumi.example")!, token: "demo")),
                deviceName: "Demo iPhone", urlSession: URLSession(configuration: configuration))
        }

        var running: String? { self == .history || self == .longTitle ? nil : "c-1" }

        var title: String {
            self == .longTitle ? "Where the spare key is and who to call if the neighbours are away" : "Spare key"
        }

        var conversations: String {
            #"[{"id":7,"title":"\#(title)","updatedAt":"2026-12-18T09:30:00.000Z","running":"#
                + (running.map { #""\#($0)""# } ?? "null") + #","preview":""}]"#
        }

        var messages: String {
            let key =
                #"{"id":40,"role":"user","modality":"text","#
                + #""content":"Remember that the spare key is with the neighbours on the second floor.","#
                + #""interrupted":false,"createdAt":"2026-12-18T09:30:00.000Z","memories":["#
            guard self == .history || self == .longTitle else { return "[" + key + "]}]" }
            return "[" + key
                + #"{"id":5,"scope":"family","mine":true,"#
                + #""content":"The spare key is with the neighbours on the second floor.","previousContent":null,"#
                + #""sensitive":false,"suggestedScope":null,"tags":["home","keys"],"createdBy":"tool","#
                + #""updatedAt":"2026-12-18T09:30:01.000Z","action":"saved","changedSince":false}]},"#
                + #"{"id":41,"role":"assistant","modality":"text","content":"Got it, I’ll remember that for the family.","#
                + #""interrupted":false,"createdAt":"2026-12-18T09:30:02.000Z","memories":[],"sources":[]},"#
                + #"{"id":42,"role":"user","modality":"text","#
                + #""content":"Which bike shops near the park are open on Saturday?","interrupted":false,"#
                + #""createdAt":"2026-12-18T09:31:00.000Z","memories":[]},"#
                + #"{"id":43,"role":"assistant","modality":"text","#
                + #""content":"Two are open on Saturday: Wheel Works until 4 pm and Pedal Point until 2 pm.","#
                + #""interrupted":false,"createdAt":"2026-12-18T09:31:05.000Z","memories":[],"#
                + #""sources":[{"query":"bike shop near the park open Saturday","items":["#
                + #"{"title":"Wheel Works – opening hours","url":"https://wheelworks.example/hours"},"#
                + #"{"title":"Pedal Point","url":"https://pedalpoint.example"}]}]}]"#
        }

        /// The reply that ran when the app started: it saves the key privately, with a suggestion to share it.
        var reply: String {
            let content =
                self == .long
                ? "The spare key is with the neighbours on the second floor, in the blue box on the shelf by their "
                    + "door. Ring twice, they know about it. Bring it back the same day, and if they are away, the "
                    + "second key is with Grandma, who lives two streets further on and is home most afternoons and evenings, too."
                : "The spare key is with the neighbours on the second floor."
            let tags = self == .long ? #"["home","keys","neighbours","grandma","emergency"]"# : #"["home","keys"]"#
            let memory =
                #"{"id":5,"scope":"user","mine":true,"#
                + #""content":"\#(content)","previousContent":null,"#
                + #""sensitive":false,"suggestedScope":"family","tags":\#(tags),"createdBy":"tool","#
                + #""updatedAt":"2026-12-18T09:30:01.000Z"}"#
            let events = [
                ("start", #"{"conversationId":7,"userMessageId":40,"responseId":"r-1"}"#),
                ("memory", #"{"memory":\#(memory),"action":"saved"}"#),
                ("delta", #"{"text":"I’ll remember that just for you."}"#),
                ("done", #"{"messageId":41,"finishReason":"stop"}"#),
            ]
            return events.map { "event: \($0)\ndata: \($1)\n\n" }.joined()
        }
    }

    /// Answers the chat list, the messages and the attach of `ChatDemo.current`.
    nonisolated final class DemoChatServer: URLProtocol {
        override class func canInit(with request: URLRequest) -> Bool { true }
        override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
        override func stopLoading() {}

        override func startLoading() {
            let url = request.url!
            let demo = ChatDemo.current ?? .history
            let (body, type) =
                switch url.path() {
                case "/api/conversations": (demo.conversations, "application/json")
                case "/api/chat": (demo.reply, "text/event-stream")
                default: (demo.messages, "application/json")
                }
            let response = HTTPURLResponse(
                url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": type])!
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: Data(body.utf8))
            client?.urlProtocolDidFinishLoading(self)
        }
    }
#endif
