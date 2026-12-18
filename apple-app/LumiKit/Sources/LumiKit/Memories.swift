import Foundation
import Observation

/// A tag of `GET /api/memories/tags` with how many visible memories carry it.
public struct TagCount: Decodable, Equatable, Sendable {
    public let tag: String
    public let count: Int

    public init(tag: String, count: Int) {
        self.tag = tag
        self.count = count
    }
}

/// What the Memories view offers for a memory, by the rules of docs/memory.md and docs/api.md.
extension Memory {
    /// Its author was deleted: the app shows "former member".
    public var isFromFormerMember: Bool { createdBy == nil }
    /// Only its author makes a family memory private; the server refuses everyone else with `403`. `mine` is false
    /// once the author was deleted.
    public var canMakePrivate: Bool { scope == .family && mine }
    /// A sensitive memory stays private.
    public var canShare: Bool { scope == .user && !sensitive }
    /// The extractor suggests sharing it: offer Share and Keep Private.
    public var suggestsSharing: Bool { canShare && suggestedScope == .family }
    /// The scopes the edit sheet offers, its own included.
    public var scopes: [MemoryScope] {
        [MemoryScope.family, .user].filter { $0 == scope || ($0 == .user ? canMakePrivate : canShare) }
    }
}

/// The edit sheet's text, tags and scope, for a new memory or one being changed.
public struct MemoryDraft: Equatable, Sendable {
    public static let maxTags = 5

    public var content: String
    public private(set) var tags: [String]
    public var scope: MemoryScope

    public init(scope: MemoryScope) {
        content = ""
        tags = []
        self.scope = scope
    }

    public init(_ memory: Memory) {
        content = memory.content
        tags = memory.tags
        scope = memory.scope
    }

    /// Lower-case with single spaces, as the server stores it; at most five, each once. A "ß" stays as typed: the
    /// server folds it only for a Swiss user, the same word either way.
    public mutating func addTag(_ text: String) {
        // Commas and semicolons become spaces, as on the server, so "Tags: a, b" never shows one tag as two.
        let tag = text.split { $0.isWhitespace || $0 == "," || $0 == ";" }.joined(separator: " ").lowercased()
        guard !tag.isEmpty, canAddTag, !tags.contains(tag) else { return }
        tags.append(tag)
    }

    public mutating func removeTag(_ tag: String) {
        tags.removeAll { $0 == tag }
    }

    public var canAddTag: Bool { tags.count < Self.maxTags }
    public var canSave: Bool { !content.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
}

/// One add or change, frozen when Save or Share is tapped: the question before sharing shows exactly this text and
/// these tags, and the request sends exactly them.
public struct MemoryWrite: Equatable, Sendable {
    /// Nil for a new memory.
    public let memory: Memory?
    /// Completed and normalised as it will be sent.
    public let draft: MemoryDraft

    /// `pendingTag` is a tag still in the field: it counts.
    public init(memory: Memory?, draft: MemoryDraft, pendingTag: String = "") {
        var draft = draft
        draft.content = draft.content.trimmingCharacters(in: .whitespacesAndNewlines)
        draft.addTag(pendingTag)
        self.memory = memory
        self.draft = draft
    }

    /// Shares a private memory as it was shown.
    public static func share(_ memory: Memory) -> Self {
        var draft = MemoryDraft(memory)
        draft.scope = .family
        return Self(memory: memory, draft: draft)
    }

    /// The text goes to the family where it was not before: a new family memory, or a private one shared. Editing a
    /// memory that is already the family's does not ask: the user types it for them.
    public var sharesWithFamily: Bool { draft.scope == .family && memory?.scope != .family }
}

/// How a write ended. After `changed` the list was reloaded and `error` says the memory changed meanwhile.
public enum WriteResult: Sendable {
    case done, changed, failed
}

/// The Memories view: one scope's memories, filtered by tags (all must match) and a search, with the scope's tags, and
/// add, edit, scope change and delete. Writes to an existing memory name the version they change (`ifUpdatedAt`), and
/// every write reloads the list and the tags. Requests go through `DeviceSession.call`, so a `401` unpairs.
@MainActor
@Observable
public final class MemoriesModel {
    public static let searchDelay = Duration.milliseconds(300)

    /// Changing it drops the old scope's rows and tags at once, clears the selected tags, which belong to a scope, and
    /// loads the new one.
    public var scope: MemoryScope {
        didSet {
            guard scope != oldValue else { return }
            selectedTags = []
            memories = nil
            tags = []
            loadError = nil
            reloadNow()
            reloadTags()
        }
    }
    /// The search field. Searches once typing paused for `searchDelay`, or at once on `submitSearch()`.
    public var searchText = "" {
        didSet {
            guard searchText != oldValue else { return }
            debounce?.cancel()
            debounce = Task { [weak self, sleep] in
                do { try await sleep(Self.searchDelay) } catch { return }
                guard !Task.isCancelled else { return }
                self?.reloadNow()
            }
        }
    }
    public private(set) var selectedTags: [String] = []
    /// Newest first, or best match first for a search; nil until the scope's first answer.
    public private(set) var memories: [Memory]?
    public private(set) var tags: [TagCount] = []
    /// The search and tags `memories` was loaded with.
    public private(set) var shownQuery = ""
    public private(set) var shownTags: [String] = []
    /// Why the last load of the list failed. A list that loads clears it.
    public var loadError: (any Error)?
    /// Why the last write failed. The next write that succeeds clears it; reads never do.
    public var error: (any Error)?
    /// The memories a write runs for, so their actions wait.
    public private(set) var writing: Set<Int> = []

    /// The scope's tags, and the selected ones it no longer has, so they can be turned off.
    public var chips: [TagCount] {
        tags + selectedTags.filter { tag in !tags.contains { $0.tag == tag } }.map { TagCount(tag: $0, count: 0) }
    }
    /// The list shown was searched or filtered by tags.
    public var isFiltered: Bool { !shownTags.isEmpty || !shownQuery.isEmpty }

    let device: DeviceSession
    private let sleep: @Sendable (Duration) async throws -> Void
    private var debounce: Task<Void, Never>?
    /// The newest list and tag loads; a new number makes an older answer be dropped.
    private(set) var listTask: Task<Void, Never>?
    private(set) var tagsTask: Task<Void, Never>?
    private var listNumber = 0
    private var tagsNumber = 0

    /// `sleep` waits out the typing pause; tests pass their own.
    public init(
        device: DeviceSession, scope: MemoryScope = .family,
        sleep: @escaping @Sendable (Duration) async throws -> Void = { try await Task.sleep(for: $0) }
    ) {
        self.device = device
        self.scope = scope
        self.sleep = sleep
    }

    private var query: String { searchText.trimmingCharacters(in: .whitespacesAndNewlines) }

    // MARK: Loading

    /// The list and the tags; when the screen appears and on pull to refresh.
    public func load() async {
        reloadNow()
        reloadTags()
        await listTask?.value
        await tagsTask?.value
    }

    public func toggle(_ tag: String) {
        if selectedTags.contains(tag) { selectedTags.removeAll { $0 == tag } } else { selectedTags.append(tag) }
        reloadNow()
    }

    public func submitSearch() { reloadNow() }

    public func clearFilters() {
        selectedTags = []
        searchText = ""
        reloadNow()
    }

    private func reloadNow() {
        debounce?.cancel()
        listNumber += 1
        let number = listNumber
        let (scope, tags, query) = (scope, selectedTags, query)
        listTask = Task {
            do {
                let list = try await device.call { try await $0.memories(scope: scope, tags: tags, query: query) }
                guard number == listNumber else { return }
                memories = list
                (shownQuery, shownTags) = (query, tags)
                loadError = nil
            } catch {
                guard number == listNumber, Self.shows(error) else { return }
                loadError = error
            }
        }
    }

    func reloadTags() {
        tagsNumber += 1
        let number = tagsNumber
        let scope = scope
        tagsTask = Task {
            do {
                let list = try await device.call { try await $0.memoryTags(scope: scope) }
                guard number == tagsNumber else { return }
                tags = list
            } catch {
                // The chips are only a filter: without them the list still works, so this shows no error.
                guard number == tagsNumber else { return }
                tags = []
            }
        }
    }

    // MARK: Writing

    /// Adds a new memory, or sends what the draft changed in an existing one, nothing when it changed nothing. A scope
    /// the memory does not allow is never sent.
    public func perform(_ write: MemoryWrite) async -> WriteResult {
        let draft = write.draft
        guard draft.canSave else { return .failed }
        guard let memory = write.memory else {
            return await run(nil) {
                try await $0.createMemory(content: draft.content, scope: draft.scope, tags: draft.tags)
            }
        }
        // Only a scope the memory does not allow: refused.
        if !memory.scopes.contains(draft.scope), draft.content == memory.content, draft.tags == memory.tags {
            return .failed
        }
        let update = MemoryUpdate(
            content: draft.content == memory.content ? nil : draft.content,
            tags: draft.tags == memory.tags ? nil : draft.tags,
            scope: draft.scope == memory.scope || !memory.scopes.contains(draft.scope) ? nil : draft.scope)
        guard !update.isEmpty else { return .done }
        return await run(memory.id) {
            try await $0.updateMemory(memory.id, update, ifUpdatedAt: memory.updatedAt)
        }
    }

    /// Only its author makes a family memory private (docs/memory.md). Does not ask.
    public func makePrivate(_ memory: Memory) async -> WriteResult {
        guard memory.canMakePrivate else { return .failed }
        return await run(memory.id) {
            try await $0.updateMemory(memory.id, .scope(.user), ifUpdatedAt: memory.updatedAt)
        }
    }

    /// Keeps a memory the extractor suggested sharing private.
    public func dismissSuggestion(_ memory: Memory) async -> WriteResult {
        guard memory.suggestsSharing else { return .failed }
        return await run(memory.id) {
            try await $0.updateMemory(memory.id, .dismissSuggestion, ifUpdatedAt: memory.updatedAt)
        }
    }

    public func delete(_ memory: Memory) async -> WriteResult {
        await run(memory.id) {
            try await $0.deleteMemory(memory.id, ifUpdatedAt: memory.updatedAt)
            return nil
        }
    }

    /// The error the alert shows goes when it is dismissed: a write's, or else the list's.
    public func dismissError() {
        if error != nil { error = nil } else { loadError = nil }
    }

    /// Runs a write for the memory `id` (nil for a new one), one at a time per memory, then reloads the list and the
    /// tags. `request` returns the memory as it is now, nil when it is gone: a row that left the scope shown goes at
    /// once, also if the reload fails. A memory that changed meanwhile (`changed`) reloads too, and the error says so.
    private func run(_ id: Int?, _ request: (APIClient) async throws -> Memory?) async -> WriteResult {
        if let id {
            guard writing.insert(id).inserted else { return .failed }
        }
        defer { if let id { writing.remove(id) } }
        do {
            let changed = try await device.call(request)
            error = nil
            if let id, changed?.scope != scope { memories?.removeAll { $0.id == id } }
            await load()
            return .done
        } catch APIError.server(409, "changed") {
            await load()
            error = APIError.server(status: 409, code: "changed")
            return .changed
        } catch {
            if Self.shows(error) { self.error = error }
            return .failed
        }
    }

    /// A 401 unpaired the device inside `DeviceSession.call`, and the welcome screen replaces this one; a cancelled
    /// request belongs to a screen that left. Neither is shown.
    private static func shows(_ error: any Error) -> Bool {
        !(error is CancellationError) && ![.cancelled, .unauthorized].contains(error as? APIError)
    }
}

extension APIClient {
    /// One scope's memories; every tag must match, and `query` searches by keyword when it is not empty.
    public func memories(scope: MemoryScope, tags: [String] = [], query: String = "") async throws(APIError)
        -> [Memory]
    {
        let items =
            [URLQueryItem(name: "scope", value: scope.rawValue)] + tags.map { URLQueryItem(name: "tag", value: $0) }
            + (query.isEmpty ? [] : [URLQueryItem(name: "q", value: query)])
        return try await send("GET", "/api/memories", query: items)
    }

    /// The tags of one scope with their counts, most used first.
    public func memoryTags(scope: MemoryScope) async throws(APIError) -> [TagCount] {
        try await send("GET", "/api/memories/tags", query: [URLQueryItem(name: "scope", value: scope.rawValue)])
    }

    public func createMemory(content: String, scope: MemoryScope, tags: [String]) async throws(APIError) -> Memory {
        struct Body: Encodable, Sendable {
            let content: String
            let scope: MemoryScope
            let tags: [String]
        }
        return try await send("POST", "/api/memories", body: Body(content: content, scope: scope, tags: tags))
    }
}
