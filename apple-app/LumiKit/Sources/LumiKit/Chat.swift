import Foundation

/// A conversation in the list: `GET /api/conversations`, newest first.
public struct ConversationSummary: Decodable, Identifiable, Equatable, Sendable {
    public let id: Int
    /// Nil for a conversation that has no message yet.
    public let title: String?
    public let updatedAt: Date
    /// The `clientMessageId` of the message whose chat reply still runs, to attach to after a relaunch.
    public let running: String?
    /// The start of the newest message as one plain line; empty without one (and on an older server).
    public let preview: String

    public init(id: Int, title: String?, updatedAt: Date, running: String? = nil, preview: String = "") {
        self.id = id
        self.title = title
        self.updatedAt = updatedAt
        self.running = running
        self.preview = preview
    }

    private enum CodingKeys: String, CodingKey { case id, title, updatedAt, running, preview }

    public init(from decoder: any Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        id = try values.decode(Int.self, forKey: .id)
        title = try values.decodeIfPresent(String.self, forKey: .title)
        updatedAt = try values.decode(Date.self, forKey: .updatedAt)
        running = try values.decodeIfPresent(String.self, forKey: .running)
        preview = try values.decodeIfPresent(String.self, forKey: .preview) ?? ""
    }
}

public enum MemoryScope: String, Codable, Sendable {
    case family
    /// The caller's own private memory.
    case user
}

/// A memory as the memory routes and the `memory` event give it (docs/api.md).
public struct Memory: Decodable, Identifiable, Equatable, Sendable {
    public let id: Int
    public let scope: MemoryScope
    public let mine: Bool
    public let content: String
    /// The text before the last update, which makes it undoable.
    public let previousContent: String?
    public let sensitive: Bool
    /// `.family` while the extractor suggests sharing it.
    public let suggestedScope: MemoryScope?
    public let tags: [String]
    /// `user`, `tool` or `extractor`; nil once its author was deleted.
    public let createdBy: String?
    public let updatedAt: Date
}

/// A user or assistant message of `GET /api/conversations/:id/messages`.
public struct ChatMessage: Decodable, Identifiable, Equatable, Sendable {
    public enum Role: String, Decodable, Sendable {
        case user, assistant
    }

    /// A memory saved from this message that the caller can see.
    public struct SavedMemory: Decodable, Equatable, Sendable {
        public let id: Int
        public let scope: MemoryScope
        public let content: String
        /// What the message did to it last: `saved`, `updated` or `shared`. An older server names none.
        public let action: String?
        /// The whole memory with its version; nil from an older server, which sends only id, scope and text.
        public let memory: Memory?

        private enum Keys: String, CodingKey {
            case id, scope, content, action, updatedAt
        }

        public init(from decoder: any Decoder) throws {
            let container = try decoder.container(keyedBy: Keys.self)
            id = try container.decode(Int.self, forKey: .id)
            scope = try container.decode(MemoryScope.self, forKey: .scope)
            content = try container.decode(String.self, forKey: .content)
            action = try container.decodeIfPresent(String.self, forKey: .action)
            memory = container.contains(.updatedAt) ? try Memory(from: decoder) : nil
        }
    }

    public let id: Int
    public let role: Role
    /// `text` or `voice`.
    public let modality: String
    public let content: String
    /// Stopped before it was finished.
    public let interrupted: Bool
    public let createdAt: Date
    public let memories: [SavedMemory]
    /// On an assistant message: what its turn searched and read. Nil from an older server.
    public let sources: [Sources]?
}

/// A page a web search found or `web_fetch` read.
public struct WebSource: Decodable, Equatable, Hashable, Sendable {
    public let title: String
    public let url: String

    /// The address, if it may be opened: http and https only.
    public var link: URL? {
        URL(string: url).flatMap(WebLink.check)
    }
}

/// What a web search asked and found, or without `query` the page `web_fetch` read.
public struct Sources: Decodable, Equatable, Sendable {
    public let query: String?
    public let items: [WebSource]
}

/// What a memory tool changed, from a `memory` event.
public enum MemoryChange: Equatable, Sendable {
    case saved(Memory)
    case updated(Memory)
    /// Shared with the family, or made private again: the memory's scope says which.
    case shared(Memory)
    case deleted(id: Int)

    public var memoryId: Int {
        switch self {
        case .saved(let memory), .updated(let memory), .shared(let memory): memory.id
        case .deleted(let id): id
        }
    }
}

/// One event of the chat stream (docs/api.md#chat-stream).
public enum ChatEvent: Equatable, Sendable {
    /// `responseId` is nil when no reply is generated.
    case start(conversationId: Int, userMessageId: Int, responseId: String?)
    case delta(String)
    /// `status` is `running`, `waiting`, `done`, `error` or `declined`.
    case tool(id: String, name: String, status: String)
    /// `keepsPrivateOnNo`: a no saves the memory for the user alone (`decline: keep_private`); else a no does nothing.
    case confirm(confirmationId: String, tool: String, summary: String, keepsPrivateOnNo: Bool = false)
    case memory(MemoryChange)
    case sources(Sources)
    /// `finishReason` is `stop`, `cancelled`, `none` or what the model reported.
    case done(messageId: Int?, finishReason: String)
    case error(code: String, message: String)

    /// Nil for an event or memory action this app does not know, so a newer server does not break it.
    public init?(_ event: ServerSentEvent) throws(APIError) {
        func decode<Value: Decodable>(_ type: Value.Type) throws(APIError) -> Value {
            do {
                return try APIClient.decoder.decode(Value.self, from: Data(event.data.utf8))
            } catch {
                throw .malformedResponse
            }
        }
        switch event.event {
        case "start":
            struct Start: Decodable {
                let conversationId: Int
                let userMessageId: Int
                let responseId: String?
            }
            let start = try decode(Start.self)
            self = .start(
                conversationId: start.conversationId, userMessageId: start.userMessageId,
                responseId: start.responseId)
        case "delta":
            struct Delta: Decodable { let text: String }
            self = .delta(try decode(Delta.self).text)
        case "tool":
            struct Tool: Decodable {
                let id: String
                let name: String
                let status: String
            }
            let tool = try decode(Tool.self)
            self = .tool(id: tool.id, name: tool.name, status: tool.status)
        case "confirm":
            struct Confirm: Decodable {
                let confirmationId: String
                let tool: String
                let summary: String
                let decline: String?
            }
            let confirm = try decode(Confirm.self)
            self = .confirm(
                confirmationId: confirm.confirmationId, tool: confirm.tool, summary: confirm.summary,
                keepsPrivateOnNo: confirm.decline == "keep_private")
        case "memory":
            struct Action: Decodable {
                struct Deleted: Decodable { let id: Int }
                let action: String
                let memory: Deleted
            }
            struct Changed: Decodable { let memory: Memory }
            let action = try decode(Action.self)
            switch action.action {
            case "deleted": self = .memory(.deleted(id: action.memory.id))
            case "saved": self = .memory(.saved(try decode(Changed.self).memory))
            case "updated": self = .memory(.updated(try decode(Changed.self).memory))
            case "shared": self = .memory(.shared(try decode(Changed.self).memory))
            default: return nil
            }
        case "sources":
            self = .sources(try decode(Sources.self))
        case "done":
            struct Done: Decodable {
                let messageId: Int?
                let finishReason: String
            }
            let done = try decode(Done.self)
            self = .done(messageId: done.messageId, finishReason: done.finishReason)
        case "error":
            struct Failure: Decodable {
                let code: String
                let message: String
            }
            let failure = try decode(Failure.self)
            self = .error(code: failure.code, message: failure.message)
        default:
            return nil
        }
    }
}

/// The changes of one `PATCH /api/memories/:id`. Fields left `nil` are not sent.
public struct MemoryUpdate: Encodable, Equatable, Sendable {
    public var content: String?
    public var tags: [String]?
    public var scope: MemoryScope?
    /// Dismisses the suggestion to share it.
    public var dismissesSuggestion = false

    public init(
        content: String? = nil, tags: [String]? = nil, scope: MemoryScope? = nil, dismissesSuggestion: Bool = false
    ) {
        self.content = content
        self.tags = tags
        self.scope = scope
        self.dismissesSuggestion = dismissesSuggestion
    }

    public static func content(_ content: String) -> Self { Self(content: content) }
    public static func scope(_ scope: MemoryScope) -> Self { Self(scope: scope) }
    public static let dismissSuggestion = Self(dismissesSuggestion: true)

    public var isEmpty: Bool { self == Self() }

    private enum Keys: String, CodingKey {
        case content, tags, scope, suggestedScope
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: Keys.self)
        try container.encodeIfPresent(content, forKey: .content)
        try container.encodeIfPresent(tags, forKey: .tags)
        try container.encodeIfPresent(scope, forKey: .scope)
        if dismissesSuggestion { try container.encodeNil(forKey: .suggestedScope) }
    }
}

extension APIClient {
    public func conversations() async throws(APIError) -> [ConversationSummary] {
        try await send("GET", "/api/conversations")
    }

    /// Also cancels the conversation's running reply without storing it.
    public func deleteConversation(_ id: Int) async throws(APIError) {
        try await perform("DELETE", "/api/conversations/\(id)")
    }

    /// The newest `limit` messages before the message `before`, oldest first.
    public func messages(in conversationId: Int, before: Int? = nil, limit: Int) async throws(APIError)
        -> [ChatMessage]
    {
        let query =
            (before.map { [URLQueryItem(name: "before", value: String($0))] } ?? [])
            + [URLQueryItem(name: "limit", value: String(limit))]
        return try await send("GET", "/api/conversations/\(conversationId)/messages", query: query)
    }

    /// Sends a message, or with a `clientMessageId` sent before attaches to its reply or replays it; `text` may then be
    /// nil. Without `conversationId` the server starts a new conversation.
    public func chat(conversationId: Int?, clientMessageId: String, text: String?) async throws(APIError)
        -> ServerSentEvents<URLSession.AsyncBytes>
    {
        struct Body: Encodable, Sendable {
            let conversationId: Int?
            let clientMessageId: String
            let text: String?
        }
        return try await events(
            path: "/api/chat", body: Body(conversationId: conversationId, clientMessageId: clientMessageId, text: text))
    }

    /// Stops a reply. The stream then ends with `done` and `finishReason` `cancelled`.
    public func cancelReply(_ responseId: String) async throws(APIError) {
        try await perform("POST", "/api/responses/\(responseId)/cancel")
    }

    public func answerConfirmation(_ id: String, approve: Bool) async throws(APIError) {
        try await perform("POST", "/api/confirmations/\(id)", body: ["approve": approve])
    }

    /// With `ifUpdatedAt`, the `updatedAt` the caller last saw, the server refuses with `changed` if the memory changed
    /// since. An Undo sends it, so it never overwrites what someone changed or shared meanwhile (docs/api.md).
    public func updateMemory(_ id: Int, _ update: MemoryUpdate, ifUpdatedAt: Date? = nil) async throws(APIError)
        -> Memory
    {
        struct Body: Encodable, Sendable {
            let update: MemoryUpdate
            let ifUpdatedAt: String?

            private enum Keys: String, CodingKey {
                case ifUpdatedAt
            }

            func encode(to encoder: any Encoder) throws {
                try update.encode(to: encoder)
                var container = encoder.container(keyedBy: Keys.self)
                try container.encodeIfPresent(ifUpdatedAt, forKey: .ifUpdatedAt)
            }
        }
        return try await send(
            "PATCH", "/api/memories/\(id)", body: Body(update: update, ifUpdatedAt: ifUpdatedAt?.serverText))
    }

    public func deleteMemory(_ id: Int, ifUpdatedAt: Date? = nil) async throws(APIError) {
        let query = ifUpdatedAt.map { [URLQueryItem(name: "ifUpdatedAt", value: $0.serverText)] } ?? []
        try await perform("DELETE", "/api/memories/\(id)", query: query)
    }
}

extension Date {
    /// The time as the server writes it, such as `2026-12-18T09:30:00.123Z`. `ISO8601FormatStyle` cuts the fraction
    /// instead of rounding it, so a time read from the server would come back a millisecond early.
    var serverText: String {
        let milliseconds = Int((timeIntervalSince1970 * 1000).rounded())
        let seconds = Date(timeIntervalSince1970: TimeInterval(milliseconds / 1000)).formatted(.iso8601)
        return seconds.dropLast() + String(format: ".%03dZ", milliseconds % 1000)
    }
}
