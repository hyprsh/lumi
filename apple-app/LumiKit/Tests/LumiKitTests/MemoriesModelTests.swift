import Foundation
import Synchronization
import Testing

@testable import LumiKit

/// The Memories view's model against the memory routes of docs/api.md. All content is invented.
@MainActor
struct MemoriesModelTests {
    func device(_ server: URL) -> DeviceSession {
        DeviceSession(
            store: MemoryTokenStore(Credentials(server: server, token: "device-token")), deviceName: "Test Phone",
            urlSession: StubProtocol.session)
    }

    nonisolated static func memory(
        id: Int, scope: String = "family", mine: Bool = true, content: String = "Ben has swim class on Thursdays",
        sensitive: Bool = false, suggested: String? = nil, tags: [String] = ["ben"], createdBy: String? = "user",
        updated: String = "2026-12-18T09:30:00.000Z"
    ) -> String {
        let suggested = suggested.map { #""\#($0)""# } ?? "null"
        let createdBy = createdBy.map { #""\#($0)""# } ?? "null"
        let tags = tags.map { #""\#($0)""# }.joined(separator: ",")
        return #"{"id":\#(id),"scope":"\#(scope)","mine":\#(mine),"content":"\#(content)","#
            + #""previousContent":null,"sensitive":\#(sensitive),"suggestedScope":\#(suggested),"tags":[\#(tags)],"#
            + #""createdBy":\#(createdBy),"updatedAt":"\#(updated)"}"#
    }

    nonisolated static func decode(_ json: String) throws -> Memory {
        try APIClient.decoder.decode(Memory.self, from: Data(json.utf8))
    }

    /// A server with one family memory tagged `ben`; `reply` answers first where it returns a reply.
    func server(_ reply: @escaping @Sendable (URLRequest) -> StubProtocol.Reply? = { _ in nil }) -> URL {
        StubProtocol.baseURL { request in
            if let answer = reply(request) { return answer }
            switch (request.httpMethod, request.url?.path()) {
            case ("GET", "/api/memories/tags"): return .response(status: 200, body: #"[{"tag":"ben","count":1}]"#)
            case ("GET", "/api/memories"): return .response(status: 200, body: "[\(Self.memory(id: 1))]")
            case ("DELETE", _): return .response(status: 204, body: "")
            case ("POST", _): return .response(status: 201, body: Self.memory(id: 2))
            default: return .response(status: 200, body: Self.memory(id: 1, updated: "2026-12-18T09:31:00.000Z"))
            }
        }
    }

    /// The query strings of the list loads (`list`) or the tag loads, in order.
    func queries(_ server: URL, _ path: String = "/api/memories") -> [String] {
        StubProtocol.requests(to: server).filter { $0.httpMethod == "GET" && $0.url?.path() == path }
            .map { $0.url?.query() ?? "" }
    }

    func writes(_ server: URL) -> [URLRequest] {
        StubProtocol.requests(to: server).filter { $0.httpMethod != "GET" }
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

    // MARK: Loading

    @Test func loadsTheScopeTheTagsAndTheSearch() async throws {
        let server = server()
        let model = MemoriesModel(device: device(server))
        await model.load()
        #expect(model.memories?.map(\.id) == [1])
        #expect(model.tags == [TagCount(tag: "ben", count: 1)])
        model.toggle("ben")
        await model.listTask?.value
        model.toggle("swim")
        await model.listTask?.value
        model.toggle("ben")
        await model.listTask?.value
        model.searchText = " kurs "
        model.submitSearch()
        await model.listTask?.value
        model.scope = .user
        await model.listTask?.value
        await model.tagsTask?.value
        #expect(
            queries(server) == [
                "scope=family", "scope=family&tag=ben", "scope=family&tag=ben&tag=swim", "scope=family&tag=swim",
                "scope=family&tag=swim&q=kurs",
                // Tags belong to a scope; the search stays.
                "scope=user&q=kurs",
            ])
        #expect(queries(server, "/api/memories/tags") == ["scope=family", "scope=user"])
        #expect(model.selectedTags == [])
        #expect(model.isFiltered)
        model.clearFilters()
        await model.listTask?.value
        #expect(model.searchText == "")
        #expect(queries(server).last == "scope=user")
        #expect(!model.isFiltered)
    }

    @Test func searchesWhenTypingPausesAndAtOnceOnSubmit() async throws {
        let server = server()
        let gate = Gate()
        let model = MemoriesModel(device: device(server), sleep: gate.sleep)
        model.searchText = "k"
        model.searchText = "ku"
        model.searchText = "kurs"
        try await Task.sleep(for: .milliseconds(50))
        #expect(queries(server).isEmpty)
        gate.open()
        try await waitUntil { queries(server).count == 1 }
        await model.listTask?.value
        #expect(queries(server) == ["scope=family&q=kurs"])
        #expect(gate.durations.allSatisfy { $0 == .milliseconds(300) })

        gate.close()
        model.searchText = "strasse"
        model.submitSearch()
        await model.listTask?.value
        #expect(queries(server).last == "scope=family&q=strasse")
        gate.open()
        try await Task.sleep(for: .milliseconds(50))
        // The submit replaced the pending search.
        #expect(queries(server).count == 2)
    }

    @Test func aLateAnswerIsIgnored() async throws {
        let server = server { request in
            guard request.url?.path() == "/api/memories" else { return nil }
            return request.url?.query() == "scope=family&tag=ben"
                ? .response(status: 200, body: "[\(Self.memory(id: 1))]", delay: 0.3)
                : .response(status: 200, body: "[\(Self.memory(id: 2, tags: ["ben", "swim"]))]")
        }
        let model = MemoriesModel(device: device(server))
        model.toggle("ben")
        let first = model.listTask
        model.toggle("swim")
        await model.listTask?.value
        await first?.value
        #expect(model.memories?.map(\.id) == [2])
    }

    // MARK: Writing

    @Test func aNewFamilyMemoryAsksWithTheTextAndTagsItSends() async throws {
        let server = server()
        let model = MemoriesModel(device: device(server))
        await model.load()
        var draft = MemoryDraft(scope: .family)
        draft.content = "  The cats eat at six. "
        draft.addTag("Doto")
        // A tag still in the field counts, normalised as the server stores it.
        let write = MemoryWrite(memory: nil, draft: draft, pendingTag: "  Wet   Food ")
        #expect(write.sharesWithFamily)
        #expect(write.draft.content == "The cats eat at six.")
        #expect(write.draft.tags == ["doto", "wet food"])
        #expect(await model.perform(write) == .done)
        let post = try #require(writes(server).first)
        #expect(post.httpMethod == "POST")
        #expect(post.url?.path() == "/api/memories")
        #expect(
            try json(post) == ["content": "The cats eat at six.", "scope": "family", "tags": ["doto", "wet food"]])
        #expect(queries(server).count == 2)
        #expect(queries(server, "/api/memories/tags").count == 2)
    }

    @Test func aPrivateMemoryAddedOrEditedDoesNotAsk() throws {
        var draft = MemoryDraft(scope: .user)
        draft.content = "Gift idea: a star map."
        #expect(!MemoryWrite(memory: nil, draft: draft).sharesWithFamily)
        let family = try Self.decode(Self.memory(id: 1))
        var edited = MemoryDraft(family)
        edited.content = "Ben has swim class on Fridays"
        // Already the family's: the user types it for them.
        #expect(!MemoryWrite(memory: family, draft: edited).sharesWithFamily)
    }

    @Test func sharingInTheSheetAsksWithTheTextAndTagsItSends() async throws {
        let server = server()
        let model = MemoriesModel(device: device(server))
        let memory = try Self.decode(Self.memory(id: 3, scope: "user", content: "The spare key is next door"))
        var draft = MemoryDraft(memory)
        draft.scope = .family
        draft.content = "The spare key is with the neighbours"
        let write = MemoryWrite(memory: memory, draft: draft, pendingTag: "Home")
        #expect(write.sharesWithFamily)
        #expect(write.draft.content == "The spare key is with the neighbours")
        #expect(write.draft.tags == ["ben", "home"])
        #expect(await model.perform(write) == .done)
        #expect(
            try json(writes(server).first) == [
                "content": "The spare key is with the neighbours", "tags": ["ben", "home"], "scope": "family",
                "ifUpdatedAt": "2026-12-18T09:30:00.000Z",
            ])
    }

    @Test func aSuggestionIsSharedAsItWasShown() async throws {
        let server = server()
        let model = MemoriesModel(device: device(server))
        let memory = try Self.decode(Self.memory(id: 3, scope: "user", suggested: "family"))
        let write = MemoryWrite.share(memory)
        #expect(write.sharesWithFamily)
        #expect(write.draft.content == memory.content)
        #expect(write.draft.tags == memory.tags)
        #expect(await model.perform(write) == .done)
        // The version names what was shown: if the text or tags changed since, the server refuses.
        #expect(try json(writes(server).first) == ["scope": "family", "ifUpdatedAt": "2026-12-18T09:30:00.000Z"])
    }

    @Test func editsOnlyWhatChangedAndNamesTheVersion() async throws {
        let server = server()
        let model = MemoriesModel(device: device(server))
        let memory = try Self.decode(Self.memory(id: 1))
        var draft = MemoryDraft(memory)
        #expect(draft.tags == ["ben"])
        draft.content = "Ben has swim class on Fridays"
        draft.removeTag("ben")
        draft.addTag("swim")
        #expect(await model.perform(MemoryWrite(memory: memory, draft: draft)) == .done)
        // Unchanged: nothing to send.
        #expect(await model.perform(MemoryWrite(memory: memory, draft: MemoryDraft(memory))) == .done)
        let patches = writes(server)
        #expect(patches.map(\.httpMethod) == ["PATCH"])
        #expect(patches.first?.url?.path() == "/api/memories/1")
        #expect(
            try json(patches.first) == [
                "content": "Ben has swim class on Fridays", "tags": ["swim"], "ifUpdatedAt": "2026-12-18T09:30:00.000Z",
            ])
        #expect(queries(server, "/api/memories/tags").count == 1)
    }

    @Test func deletesMakesPrivateAndDismissesWithTheVersion() async throws {
        let server = server()
        let model = MemoriesModel(device: device(server))
        let family = try Self.decode(Self.memory(id: 1))
        let suggested = try Self.decode(Self.memory(id: 3, scope: "user", suggested: "family"))
        #expect(await model.delete(family) == .done)
        #expect(await model.makePrivate(family) == .done)
        #expect(await model.dismissSuggestion(suggested) == .done)
        let requests = writes(server)
        #expect(requests.map(\.httpMethod) == ["DELETE", "PATCH", "PATCH"])
        #expect(requests.map { $0.url?.path() } == ["/api/memories/1", "/api/memories/1", "/api/memories/3"])
        #expect(requests[0].url?.query() == "ifUpdatedAt=2026-12-18T09:30:00.000Z")
        let version = "2026-12-18T09:30:00.000Z"
        #expect(try json(requests[1]) == ["scope": "user", "ifUpdatedAt": version])
        #expect(try json(requests[2]) == ["suggestedScope": NSNull(), "ifUpdatedAt": version])
        // Every write reloads the list and the tags.
        #expect(queries(server).count == 3)
        #expect(queries(server, "/api/memories/tags").count == 3)
    }

    @Test func whatTheRulesForbidIsNeverSent() async throws {
        let server = server()
        let model = MemoriesModel(device: device(server))
        let others = try Self.decode(Self.memory(id: 2, mine: false))
        let sensitive = try Self.decode(Self.memory(id: 4, scope: "user", sensitive: true))
        let plain = try Self.decode(Self.memory(id: 5, scope: "user"))
        #expect(await model.makePrivate(others) == .failed)
        #expect(await model.perform(.share(sensitive)) == .failed)
        #expect(await model.dismissSuggestion(plain) == .failed)
        #expect(writes(server).isEmpty)
        // A scope the memory does not allow is left out of an edit.
        var draft = MemoryDraft(others)
        draft.scope = .user
        draft.content = "Ben has swim class on Fridays"
        #expect(await model.perform(MemoryWrite(memory: others, draft: draft)) == .done)
        #expect(
            try json(writes(server).first) == [
                "content": "Ben has swim class on Fridays", "ifUpdatedAt": "2026-12-18T09:30:00.000Z",
            ])
    }

    @Test func aMemoryThatChangedMeanwhileReloadsAndSaysSo() async throws {
        let server = server { request in
            request.httpMethod == "PATCH"
                ? .response(status: 409, body: #"{"error":{"code":"changed","message":"Changed meanwhile"}}"#) : nil
        }
        let model = MemoriesModel(device: device(server))
        let memory = try Self.decode(Self.memory(id: 1))
        var draft = MemoryDraft(memory)
        draft.content = "Ben has swim class on Fridays"
        #expect(await model.perform(MemoryWrite(memory: memory, draft: draft)) == .changed)
        #expect(model.error as? APIError == .server(status: 409, code: "changed"))
        #expect(queries(server) == ["scope=family"])
        #expect(queries(server, "/api/memories/tags") == ["scope=family"])
        #expect(model.memories?.map(\.id) == [1])
    }

    // MARK: Errors and scope

    @Test func aListThatFailedShowsItsErrorEvenWhenTheTagsCame() async throws {
        let failing = Mutex(true)
        let server = server { request in
            failing.withLock { $0 } && request.url?.path() == "/api/memories"
                ? .response(status: 500, body: "") : nil
        }
        let model = MemoriesModel(device: device(server))
        await model.load()
        #expect(model.loadError as? APIError == .server(status: 500, code: nil))
        #expect(model.memories == nil)
        #expect(model.tags.count == 1)
        failing.withLock { $0 = false }
        await model.load()
        #expect(model.loadError == nil)
        #expect(model.memories?.count == 1)
    }

    @Test func aReadNeverErasesTheErrorOfAWrite() async throws {
        let server = server { request in
            request.httpMethod == "DELETE" ? .response(status: 500, body: "") : nil
        }
        let model = MemoriesModel(device: device(server))
        #expect(await model.delete(try Self.decode(Self.memory(id: 1))) == .failed)
        await model.load()
        #expect(model.error as? APIError == .server(status: 500, code: nil))
        // The next write that succeeds clears it.
        #expect(await model.makePrivate(try Self.decode(Self.memory(id: 1))) == .done)
        #expect(model.error == nil)
    }

    @Test func aScopeSwitchNeverShowsTheOldScopesRows() async throws {
        let failing = Mutex(false)
        let server = server { request in
            guard failing.withLock({ $0 }) else {
                return request.url?.path() == "/api/memories"
                    ? .response(status: 200, body: "[\(Self.memory(id: 3, scope: "user"))]") : nil
            }
            return .response(status: 500, body: "")
        }
        let model = MemoriesModel(device: device(server), scope: .user)
        await model.load()
        #expect(model.memories?.map(\.id) == [3])
        failing.withLock { $0 = true }
        model.scope = .family
        // At once, before any answer.
        #expect(model.memories == nil)
        #expect(model.chips.isEmpty)
        await model.listTask?.value
        await model.tagsTask?.value
        #expect(model.memories == nil)
        #expect(model.chips.isEmpty)
        #expect(model.loadError != nil)
    }

    @Test func aLateTagsAnswerIsIgnored() async throws {
        let server = server { request in
            guard request.url?.path() == "/api/memories/tags" else { return nil }
            return request.url?.query() == "scope=family"
                ? .response(status: 200, body: #"[{"tag":"ben","count":1}]"#, delay: 0.3)
                : .response(status: 200, body: #"[{"tag":"gifts","count":2}]"#)
        }
        let model = MemoriesModel(device: device(server))
        model.reloadTags()
        let first = model.tagsTask
        model.scope = .user
        await model.tagsTask?.value
        await first?.value
        #expect(model.tags == [TagCount(tag: "gifts", count: 2)])
    }

    @Test func a401UnpairsThroughTheSessionAndShowsNothing() async throws {
        let server = StubProtocol.baseURL { _ in
            .response(status: 401, body: #"{"error":{"code":"unauthorized","message":"Missing or invalid token"}}"#)
        }
        let device = device(server)
        let model = MemoriesModel(device: device)
        await model.load()
        #expect(device.credentials == nil)
        #expect(device.unpairedByServer)
        #expect(model.loadError == nil)
        #expect(model.error == nil)
    }

    @Test func theEmptyStateFollowsWhatTheListWasLoadedWith() async throws {
        let server = server { request in
            request.url?.path() == "/api/memories" ? .response(status: 200, body: "[]") : nil
        }
        let model = MemoriesModel(device: device(server))
        await model.load()
        #expect(!model.isFiltered)
        model.searchText = "zebra"
        // Still being typed: the list shown was not searched.
        #expect(!model.isFiltered)
        model.submitSearch()
        await model.listTask?.value
        #expect(model.shownQuery == "zebra" && model.shownTags.isEmpty)
        model.toggle("ben")
        await model.listTask?.value
        #expect(model.shownTags == ["ben"])
        #expect(model.isFiltered)
    }

    // MARK: Review round 2

    /// Private shows memory 3 until `after` is set by a write; then every read fails.
    func failingAfterWrite(_ write: @escaping @Sendable (URLRequest) -> StubProtocol.Reply) -> URL {
        let wrote = Mutex(false)
        return server { request in
            if request.httpMethod != "GET" {
                wrote.withLock { $0 = true }
                return write(request)
            }
            if wrote.withLock({ $0 }) { return .response(status: 500, body: "") }
            return request.url?.path() == "/api/memories"
                ? .response(status: 200, body: "[\(Self.memory(id: 3, scope: "user", suggested: "family"))]") : nil
        }
    }

    @Test func aSharedRowLeavesPrivateEvenWhenTheReloadFails() async throws {
        let server = failingAfterWrite { _ in .response(status: 200, body: Self.memory(id: 3)) }
        let model = MemoriesModel(device: device(server), scope: .user)
        await model.load()
        let memory = try #require(model.memories?.first)
        #expect(await model.perform(.share(memory)) == .done)
        #expect(model.memories?.isEmpty == true)
        #expect(model.loadError != nil)
    }

    @Test func aDeletedRowGoesEvenWhenTheReloadFails() async throws {
        let server = failingAfterWrite { _ in .response(status: 204, body: "") }
        let model = MemoriesModel(device: device(server), scope: .user)
        await model.load()
        #expect(await model.delete(try #require(model.memories?.first)) == .done)
        #expect(model.memories?.isEmpty == true)
    }

    // OK on the alert clears only the error it showed: a failed list still shows its error state with Try Again.
    @Test func dismissingAWriteErrorKeepsTheListsError() async throws {
        let server = server { request in
            if request.httpMethod == "PATCH" { return .response(status: 500, body: "", delay: 0.3) }
            if request.url?.query() == "scope=family" { return .response(status: 500, body: "") }
            if request.url?.path() == "/api/memories" {
                return .response(status: 200, body: "[\(Self.memory(id: 3, scope: "user", suggested: "family"))]")
            }
            return nil
        }
        let model = MemoriesModel(device: device(server), scope: .user)
        await model.load()
        let memory = try #require(model.memories?.first)
        async let result = model.dismissSuggestion(memory)
        model.scope = .family
        await model.listTask?.value
        #expect(await result == .failed)
        #expect(model.error != nil && model.memories == nil && model.loadError != nil)
        model.dismissError()
        #expect(model.error == nil)
        #expect(model.loadError != nil)
    }

    // The chips are only a filter: without them the list still works, so a failed tags load shows no error.
    @Test func aFailedTagsLoadLeavesTheChipsEmptyAndNoError() async throws {
        let server = server { request in
            request.url?.path() == "/api/memories/tags" ? .response(status: 500, body: "") : nil
        }
        let model = MemoriesModel(device: device(server))
        await model.load()
        #expect(model.loadError == nil)
        #expect(model.chips.isEmpty)
        #expect(model.memories?.count == 1)
    }

    @Test func aSecondWriteForTheSameMemoryWaits() async throws {
        let server = server { request in
            request.httpMethod == "DELETE" ? .response(status: 500, body: "", delay: 0.3) : nil
        }
        let model = MemoriesModel(device: device(server))
        let memory = try Self.decode(Self.memory(id: 1))
        async let first = model.delete(memory)
        try await waitUntil { model.writing == [1] }
        #expect(await model.makePrivate(memory) == .failed)
        #expect(await first == .failed)
        #expect(writes(server).map(\.httpMethod) == ["DELETE"])
        #expect(model.writing.isEmpty)
    }

    @Test func aScopeSwitchClearsTheLoadError() async throws {
        let server = server { request in
            request.url?.query() == "scope=user" ? .response(status: 500, body: "") : nil
        }
        let model = MemoriesModel(device: device(server), scope: .user)
        await model.load()
        #expect(model.loadError != nil)
        model.scope = .family
        #expect(model.loadError == nil)
    }

    @Test func tagsAreFrozenAsTheServerStoresThem() {
        var draft = MemoryDraft(scope: .family)
        draft.content = "The bike is in the shed."
        let write = MemoryWrite(memory: nil, draft: draft, pendingTag: "Red;Blue, green")
        #expect(write.draft.tags == ["red blue green"])
    }

    // MARK: What is offered

    @Test func onlyTheAuthorMakesAFamilyMemoryPrivate() throws {
        let mine = try Self.decode(Self.memory(id: 1))
        #expect(mine.canMakePrivate && !mine.canShare && !mine.isFromFormerMember)
        #expect(mine.scopes == [.family, .user])
        let others = try Self.decode(Self.memory(id: 2, mine: false))
        #expect(!others.canMakePrivate)
        #expect(others.scopes == [.family])
        // The server sends `mine: false` once the author was deleted.
        let formerMember = try Self.decode(Self.memory(id: 3, mine: false, createdBy: nil))
        #expect(formerMember.isFromFormerMember && !formerMember.canMakePrivate)
        #expect(formerMember.scopes == [.family])
    }

    @Test func aSensitiveMemoryStaysPrivateAndASuggestionIsOffered() throws {
        let sensitive = try Self.decode(Self.memory(id: 1, scope: "user", sensitive: true))
        #expect(!sensitive.canShare && !sensitive.suggestsSharing)
        #expect(sensitive.scopes == [.user])
        let plain = try Self.decode(Self.memory(id: 2, scope: "user"))
        #expect(plain.canShare && !plain.suggestsSharing)
        #expect(plain.scopes == [.family, .user])
        let suggested = try Self.decode(Self.memory(id: 3, scope: "user", suggested: "family"))
        #expect(suggested.suggestsSharing)
        // The owner may share a sensitive memory elsewhere: in the family it is just marked.
        let sharedSensitive = try Self.decode(Self.memory(id: 4, sensitive: true))
        #expect(sharedSensitive.canMakePrivate && sharedSensitive.scopes == [.family, .user])
    }

    @Test func aDraftKeepsAtMostFiveTagsLowerCase() {
        var draft = MemoryDraft(scope: .user)
        for tag in ["Ben", " ben ", "Swim", "", "Swim  Pool", "Thursday", "Sport", "Extra"] { draft.addTag(tag) }
        #expect(draft.tags == ["ben", "swim", "swim pool", "thursday", "sport"])
        #expect(!draft.canAddTag)
        draft.removeTag("swim pool")
        #expect(draft.canAddTag)
        #expect(!draft.canSave)
        draft.content = "Ben swims on Thursdays."
        #expect(draft.canSave)
    }
}

/// A sleep that waits until the test opens the gate, and records what it was asked for.
final class Gate: Sendable {
    private let isOpen = Mutex(false)
    private let asked = Mutex<[Duration]>([])
    var durations: [Duration] { asked.withLock { $0 } }
    func open() { isOpen.withLock { $0 = true } }
    func close() { isOpen.withLock { $0 = false } }

    var sleep: @Sendable (Duration) async throws -> Void {
        { [self] duration in
            asked.withLock { $0.append(duration) }
            while !isOpen.withLock({ $0 }) { try await Task.sleep(for: .milliseconds(2)) }
        }
    }
}
