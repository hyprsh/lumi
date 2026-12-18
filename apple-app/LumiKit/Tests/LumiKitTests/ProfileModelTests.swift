import Foundation
import Synchronization
import Testing

@testable import LumiKit

/// The Profile view's models against the profile, device and user routes of docs/api.md. The JSON is written from
/// docs/api.md and server/src/routes.ts, not from the Swift types. All names are invented.
@MainActor
struct ProfileModelTests {
    nonisolated static func user(
        id: Int = 1, name: String = "Alex", role: String = "admin", locale: String = "de-CH", voice: String? = nil
    ) -> String {
        let voice = voice.map { #""\#($0)""# } ?? "null"
        return #"{"id":\#(id),"name":"\#(name)","role":"\#(role)","locale":"\#(locale)","#
            + #""timeZone":"Europe/Zurich","voice":\#(voice)}"#
    }

    nonisolated static let devices =
        #"[{"id":3,"name":"Alex’s iPhone","platform":"ios","lastSeenAt":"2026-12-18T09:30:00.000Z","current":false},"#
        + #"{"id":5,"name":"Old iPad","platform":"unknown","lastSeenAt":null,"current":false}]"#
    /// The calling device last, as the server lists by id; the model puts it first.
    nonisolated static let devicesWithThisOne =
        #"[{"id":3,"name":"Alex’s iPhone","platform":"ios","lastSeenAt":"2026-12-18T09:30:00.000Z","current":false},"#
        + #"{"id":8,"name":"Alex’s new iPhone","platform":"ios","lastSeenAt":"2026-12-18T09:40:00.000Z","current":true}]"#
    /// From a server before the `current` field.
    nonisolated static let olderDevices =
        #"[{"id":3,"name":"Alex’s iPhone","platform":"ios","lastSeenAt":"2026-12-18T09:30:00.000Z"}]"#
    nonisolated static let family = "[\(user()),\(user(id: 2, name: "Ben", role: "member", locale: "de-DE"))]"
    nonisolated static let summary = #"{"privateMemories":3,"familyMemories":4,"conversations":12,"devices":2}"#
    nonisolated static let code =
        #"{"code":"ABCDEFGH23","expiresAt":"2026-12-18T09:45:00.000Z","#
        + #""url":"lumi://pair?server=https%3A%2F%2Flumi.example&code=ABCDEFGH23"}"#

    func device(_ server: URL) -> DeviceSession {
        DeviceSession(
            store: MemoryTokenStore(Credentials(server: server, token: "device-token")), deviceName: "Test Phone",
            urlSession: StubProtocol.session)
    }

    /// A server whose signed-in user is `me`; `reply` answers first where it returns a reply.
    func server(
        me: String = Self.user(), _ reply: @escaping @Sendable (URLRequest) -> StubProtocol.Reply? = { _ in nil }
    ) -> URL {
        StubProtocol.baseURL { request in
            if let answer = reply(request) { return answer }
            let path = request.url?.path() ?? ""
            switch (request.httpMethod, path) {
            case ("GET", "/api/me"): return .response(status: 200, body: me)
            case ("PATCH", "/api/me"):
                let body = (try? JSONSerialization.jsonObject(with: request.httpBody ?? Data())) as? [String: String]
                var user = me
                if let locale = body?["locale"] { user = user.replacingOccurrences(of: "de-CH", with: locale) }
                if let voice = body?["voice"] {
                    user = user.replacingOccurrences(of: #""voice":null"#, with: #""voice":"\#(voice)""#)
                }
                return .response(status: 200, body: user)
            case ("GET", "/api/devices"), ("GET", "/api/users/2/devices"):
                return .response(status: 200, body: Self.devices)
            case ("GET", "/api/users"): return .response(status: 200, body: Self.family)
            case ("POST", "/api/users"):
                return .response(status: 201, body: Self.user(id: 7, name: "Cleo", role: "member", locale: "de-DE"))
            case ("GET", "/api/users/2/deletion"): return .response(status: 200, body: Self.summary)
            case ("POST", _) where path.hasSuffix("/pairing-codes"): return .response(status: 201, body: Self.code)
            case ("DELETE", _): return .response(status: 204, body: "")
            default: return .response(status: 404, body: #"{"error":{"code":"not_found","message":"Not found"}}"#)
            }
        }
    }

    func requests(_ server: URL) -> [String] {
        StubProtocol.requests(to: server).map { "\($0.httpMethod ?? "") \($0.url?.path() ?? "")" }
    }

    /// Waits until the stub received `request`, such as "GET /api/devices", `times` times in all.
    func sent(
        _ request: String, to server: URL, times: Int = 1, sourceLocation: SourceLocation = #_sourceLocation
    ) async throws {
        try await waitUntil("\(request) was sent \(times) times", sourceLocation: sourceLocation) {
            requests(server).filter { $0 == request }.count >= times
        }
    }

    func body(_ request: URLRequest?) throws -> [String: String] {
        let data = try #require(request?.httpBody)
        return try #require(try JSONSerialization.jsonObject(with: data) as? [String: String])
    }

    nonisolated static let forbidden = StubProtocol.Reply.response(
        status: 403, body: #"{"error":{"code":"forbidden","message":"Forbidden"}}"#)
    nonisolated static let failure = StubProtocol.Reply.response(
        status: 500, body: #"{"error":{"code":"internal","message":"Internal error"}}"#)

    // MARK: Decoding

    @Test func decodesEachResponse() throws {
        let decoder = APIClient.decoder
        let devices = try decoder.decode([PairedDevice].self, from: Data(Self.devices.utf8))
        #expect(devices.map(\.id) == [3, 5])
        #expect(devices[0].name == "Alex’s iPhone")
        #expect(devices[0].platform == "ios")
        #expect(devices[0].lastSeenAt == Date(timeIntervalSince1970: 1_797_586_200))
        #expect(devices[1].lastSeenAt == nil)
        #expect(devices.map(\.isCurrent) == [false, false])
        let marked = try decoder.decode([PairedDevice].self, from: Data(Self.devicesWithThisOne.utf8))
        #expect(marked.map(\.isCurrent) == [false, true])
        let older = try decoder.decode([PairedDevice].self, from: Data(Self.olderDevices.utf8))
        #expect(older.map(\.isCurrent) == [false])

        let users = try decoder.decode([LumiUser].self, from: Data(Self.family.utf8))
        #expect(users.map(\.name) == ["Alex", "Ben"])
        #expect(users.map(\.isAdmin) == [true, false])

        let summary = try decoder.decode(DeletionSummary.self, from: Data(Self.summary.utf8))
        #expect(summary == DeletionSummary(privateMemories: 3, familyMemories: 4, conversations: 12, devices: 2))

        let code = try decoder.decode(PairingCode.self, from: Data(Self.code.utf8))
        #expect(code.code == "ABCDEFGH23")
        #expect(code.expiresAt == Date(timeIntervalSince1970: 1_797_587_100))
    }

    // MARK: Language and voice

    @Test func aChangeSendsThePatch() async throws {
        let server = server()
        let model = ProfileModel(device: device(server))
        await model.load()
        #expect(model.user?.locale == "de-CH")
        // `null` on the server is Eve.
        #expect(model.voice == "eve")

        await model.setLocale("en")
        #expect(model.user?.locale == "en")
        await model.setVoice("mary")
        #expect(model.voice == "mary")

        let patches = StubProtocol.requests(to: server).filter { $0.httpMethod == "PATCH" }
        #expect(patches.map { $0.url?.path() } == ["/api/me", "/api/me"])
        #expect(try body(patches.first) == ["locale": "en"])
        #expect(try body(patches.last) == ["voice": "mary"])
        #expect(model.error == nil)
    }

    @Test func aFailedChangeRollsBackAndShowsTheError() async throws {
        let server = server { $0.httpMethod == "PATCH" ? Self.failure : nil }
        let model = ProfileModel(device: device(server))
        await model.load()
        await model.setLocale("en")
        #expect(model.user?.locale == "de-CH")
        #expect(model.error as? APIError == .server(status: 500, code: "internal"))
        await model.setVoice("jane")
        #expect(model.voice == "eve")
    }

    @Test func aChangeShowsAtOnceAndWaitsForTheLastOne() async throws {
        let gate = StubProtocol.Gate()
        let server = server { request in
            request.httpMethod == "PATCH" ? .held(status: 200, body: Self.user(locale: "en"), gate: gate) : nil
        }
        let model = ProfileModel(device: device(server))
        await model.load()
        let change = Task { await model.setLocale("en") }
        try await sent("PATCH /api/me", to: server)
        #expect(model.user?.locale == "en")
        #expect(model.isWriting)
        // A second write while one runs is refused, not sent.
        await model.setVoice("jane")
        gate.open()
        await change.value
        #expect(StubProtocol.requests(to: server).filter { $0.httpMethod == "PATCH" }.count == 1)
        #expect(model.voice == "eve")
        #expect(!model.isWriting)
    }

    @Test func aStoredVoiceOutsideTheListIsKept() async throws {
        let server = server(me: Self.user(locale: "fr-CH", voice: "alba"))
        let model = ProfileModel(device: device(server))
        await model.load()
        #expect(model.voice == "alba")
        #expect(model.voiceOptions == ["eve", "jane", "mary", "alba"])
        #expect(model.localeOptions == ["de-CH", "de-DE", "en", "fr-CH"])
        // Choosing what is already stored sends nothing.
        await model.setVoice("alba")
        await model.setLocale("fr-CH")
        #expect(!requests(server).contains("PATCH /api/me"))

        let usual = ProfileModel(device: device(self.server()))
        await usual.load()
        #expect(usual.voiceOptions == ["eve", "jane", "mary"])
        #expect(usual.localeOptions == ["de-CH", "de-DE", "en"])
    }

    // MARK: Devices

    @Test func removingADeviceSendsTheDeleteAndDropsTheRow() async throws {
        let server = server()
        let model = ProfileModel(device: device(server))
        await model.load()
        #expect(model.devices?.map(\.id) == [3, 5])
        let removed = await model.remove(try #require(model.devices?.last))
        #expect(removed)
        #expect(model.devices?.map(\.id) == [3])
        #expect(requests(server).contains("DELETE /api/devices/5"))
    }

    @Test func aFailedRemovalKeepsTheDevice() async throws {
        let server = server { $0.httpMethod == "DELETE" ? Self.failure : nil }
        let model = ProfileModel(device: device(server))
        await model.load()
        let removed = await model.remove(try #require(model.devices?.last))
        #expect(!removed)
        #expect(model.devices?.map(\.id) == [3, 5])
        #expect(model.error as? APIError == .server(status: 500, code: "internal"))
    }

    // MARK: Admin

    @Test func aMemberNeverCallsAnAdminRoute() async throws {
        let server = server(me: Self.user(id: 2, name: "Ben", role: "member"))
        let model = ProfileModel(device: device(server))
        await model.load()
        #expect(!model.isAdmin)
        #expect(model.family == nil)
        #expect(await model.addMember(name: "Cleo", role: .member) == nil)
        #expect(requests(server).allSatisfy { !$0.contains("/api/users") })
        #expect(requests(server).sorted() == ["GET /api/devices", "GET /api/me"])
    }

    @Test func anAdminLoadsTheFamily() async throws {
        let server = server()
        let model = ProfileModel(device: device(server))
        await model.load()
        #expect(model.isAdmin)
        #expect(model.family?.map(\.name) == ["Alex", "Ben"])
    }

    @Test func aForbiddenFamilyShows() async throws {
        let server = server { $0.url?.path() == "/api/users" ? Self.forbidden : nil }
        let model = ProfileModel(device: device(server))
        await model.load()
        #expect(model.family == nil)
        #expect(model.loadError as? APIError == .server(status: 403, code: "forbidden"))
        // What did load stays.
        #expect(model.devices?.count == 2)
    }

    @Test func addingSendsTheBodyAndThenAsksForAPairingCode() async throws {
        let server = server()
        let model = ProfileModel(device: device(server))
        await model.load()
        let added = try #require(await model.addMember(name: "  Cleo ", role: .member))
        #expect(added.member.name == "Cleo")
        #expect(added.code?.code == "ABCDEFGH23")
        #expect(model.family?.map(\.name) == ["Alex", "Ben", "Cleo"])
        let writes = StubProtocol.requests(to: server).filter { $0.httpMethod == "POST" }
        #expect(writes.map { $0.url?.path() } == ["/api/users", "/api/users/7/pairing-codes"])
        #expect(try body(writes.first) == ["name": "Cleo", "role": "member"])
    }

    @Test func aMemberAddedWithoutACodeStays() async throws {
        let server = server { $0.url?.path().hasSuffix("/pairing-codes") == true ? Self.failure : nil }
        let model = ProfileModel(device: device(server))
        await model.load()
        let added = try #require(await model.addMember(name: "Cleo", role: .admin))
        #expect(added.member.id == 7)
        #expect(added.code == nil)
        #expect(model.error as? APIError == .server(status: 500, code: "internal"))
        let post = StubProtocol.requests(to: server).first { $0.httpMethod == "POST" }
        #expect(try body(post) == ["name": "Cleo", "role": "admin"])
    }

    @Test func anEmptyNameIsNotSent() async throws {
        let server = server()
        let model = ProfileModel(device: device(server))
        await model.load()
        #expect(await model.addMember(name: "  ", role: .member) == nil)
        #expect(!requests(server).contains("POST /api/users"))
    }

    func member(_ server: URL, me: Int = 1) -> MemberModel {
        MemberModel(
            device: device(server),
            member: LumiUser(
                id: 2, name: "Ben", role: "member", locale: "de-DE", timeZone: "Europe/Zurich", voice: nil),
            adminId: me)
    }

    @Test func aMembersPageLoadsAndRemovesTheirDevices() async throws {
        let server = server()
        let model = member(server)
        await model.load()
        #expect(model.devices?.map(\.id) == [3, 5])
        #expect(await model.remove(try #require(model.devices?.first)))
        #expect(model.devices?.map(\.id) == [5])
        #expect(requests(server) == ["GET /api/users/2/devices", "DELETE /api/users/2/devices/3"])
    }

    @Test func removingAMemberLoadsTheSummaryFirstAndDeletesOnlyAfterTheConfirm() async throws {
        let server = server()
        let model = member(server)
        #expect(model.canRemove)
        await model.askRemoval()
        #expect(model.removal == DeletionSummary(privateMemories: 3, familyMemories: 4, conversations: 12, devices: 2))
        #expect(requests(server) == ["GET /api/users/2/deletion"])

        model.cancelRemoval()
        #expect(model.removal == nil)
        #expect(requests(server) == ["GET /api/users/2/deletion"])

        await model.askRemoval()
        let summary = try #require(model.removal)
        #expect(await model.confirmRemoval(summary))
        #expect(model.removal == nil)
        #expect(requests(server).last == "DELETE /api/users/2")
        #expect(requests(server).filter { $0.hasPrefix("DELETE") }.count == 1)
    }

    /// What the alert does: its button queues the confirm with the summary it shows, and closing it cancels the
    /// question in the same turn, before the confirm runs.
    @Test func theAlertsConfirmSendsTheDeleteOnceAlthoughClosingCancels() async throws {
        let server = server()
        let model = member(server)
        await model.askRemoval()
        let summary = try #require(model.removal)
        let confirm = Task { await model.confirmRemoval(summary) }
        model.cancelRemoval()
        #expect(await confirm.value)
        #expect(requests(server).filter { $0.hasPrefix("DELETE") } == ["DELETE /api/users/2"])
    }

    @Test func aConfirmForYourselfSendsNothing() async throws {
        let server = server()
        let model = member(server, me: 2)
        let summary = DeletionSummary(privateMemories: 0, familyMemories: 0, conversations: 0, devices: 1)
        #expect(!(await model.confirmRemoval(summary)))
        #expect(requests(server).isEmpty)
    }

    @Test func anAdminCannotRemoveThemselves() async throws {
        let server = server()
        let model = member(server, me: 2)
        #expect(!model.canRemove)
        await model.askRemoval()
        #expect(model.removal == nil)
        #expect(requests(server).isEmpty)
    }

    @Test func aForbiddenAnswerOnTheMembersPageShows() async throws {
        let server = server { _ in Self.forbidden }
        let model = member(server)
        await model.load()
        #expect(model.loadError as? APIError == .server(status: 403, code: "forbidden"))
        await model.askRemoval()
        #expect(model.removal == nil)
        // A 403 replaces the page's contents with the error instead of an alert.
        #expect(model.loadError as? APIError == .server(status: 403, code: "forbidden"))
        #expect(model.devices == nil)
        #expect(await model.pairingCode() == nil)
        #expect(requests(server).allSatisfy { !$0.hasPrefix("DELETE") })
    }

    @Test func aFailedRemovalKeepsTheMember() async throws {
        let server = server { $0.httpMethod == "DELETE" ? Self.failure : nil }
        let model = member(server)
        await model.askRemoval()
        #expect(!(await model.confirmRemoval(try #require(model.removal))))
        #expect(model.error as? APIError == .server(status: 500, code: "internal"))
    }

    @Test func showsAPairingCode() async throws {
        let server = server()
        let model = member(server)
        let code = try #require(await model.pairingCode())
        #expect(code.code == "ABCDEFGH23")
        #expect(requests(server) == ["POST /api/users/2/pairing-codes"])
    }

    // MARK: Pairing link

    @Test(arguments: ["https://lumi.example", "https://lumi.example:8443/lumi", "http://192.168.1.20:3000"])
    func theLinkForTheQRCodeReadsBack(_ address: String) throws {
        let pairing = try Pairing(server: address, code: "ABCDEFGH23")
        let read = try Pairing(link: pairing.link)
        #expect(read == pairing)
        #expect(read.server.absoluteString == address)
        #expect(read.code == "ABCDEFGH23")
        #expect(pairing.link.absoluteString.hasPrefix("lumi://pair?server="))
    }

    @Test func theLinkReadsLikeTheServersOwn() throws {
        let pairing = try Pairing(server: "https://lumi.example", code: "ABCDEFGH23")
        #expect(pairing.link.absoluteString == "lumi://pair?server=https%3A%2F%2Flumi.example&code=ABCDEFGH23")
    }

    // MARK: Round 1

    /// A server whose answers to `GET /api/me` switch between admin and member when `role` is set.
    final class Role: Sendable {
        let value = Mutex("admin")
    }

    @Test func aLoadThatStartedBeforeARemovalDoesNotBringTheRowBack() async throws {
        let gate = StubProtocol.Gate(open: true)
        let server = server { request in
            request.httpMethod == "GET" && request.url?.path() == "/api/devices"
                ? .held(status: 200, body: Self.devices, gate: gate) : nil
        }
        let model = ProfileModel(device: device(server))
        await model.load()
        gate.close()
        let reload = Task { await model.load() }
        try await sent("GET /api/devices", to: server, times: 2)
        #expect(await model.remove(try #require(model.devices?.first)))
        gate.open()
        await reload.value
        #expect(model.devices?.map(\.id) == [5])
    }

    @Test func aLoadThatStartedBeforeAChangeDoesNotPutTheOldLanguageBack() async throws {
        let gate = StubProtocol.Gate(open: true)
        let server = server { request in
            request.httpMethod == "GET" && request.url?.path() == "/api/me"
                ? .held(status: 200, body: Self.user(), gate: gate) : nil
        }
        let model = ProfileModel(device: device(server))
        await model.load()
        gate.close()
        let reload = Task { await model.load() }
        try await sent("GET /api/me", to: server, times: 2)
        await model.setLocale("en")
        #expect(model.user?.locale == "en")
        gate.open()
        await reload.value
        #expect(model.user?.locale == "en")
    }

    @Test func aMembersLoadThatStartedBeforeARemovalDoesNotBringTheRowBack() async throws {
        let gate = StubProtocol.Gate(open: true)
        let server = server { request in
            request.httpMethod == "GET" && request.url?.path() == "/api/users/2/devices"
                ? .held(status: 200, body: Self.devices, gate: gate) : nil
        }
        let model = member(server)
        await model.load()
        gate.close()
        let reload = Task { await model.load() }
        try await sent("GET /api/users/2/devices", to: server, times: 2)
        #expect(await model.remove(try #require(model.devices?.first)))
        gate.open()
        await reload.value
        #expect(model.devices?.map(\.id) == [5])
    }

    nonisolated static let gone = StubProtocol.Reply.response(
        status: 404, body: #"{"error":{"code":"not_found","message":"Not found"}}"#)

    @Test func aMemberWhoIsAlreadyGoneCountsAsRemoved() async throws {
        let server = server { $0.httpMethod == "DELETE" ? Self.gone : nil }
        let model = member(server)
        await model.askRemoval()
        #expect(await model.confirmRemoval(try #require(model.removal)))
        #expect(model.error == nil)
    }

    @Test func aDeviceThatIsAlreadyGoneCountsAsRemoved() async throws {
        let server = server { $0.httpMethod == "DELETE" ? Self.gone : nil }
        let model = ProfileModel(device: device(server))
        await model.load()
        #expect(await model.remove(try #require(model.devices?.last)))
        #expect(model.devices?.map(\.id) == [3])
        #expect(model.error == nil)

        let page = member(server)
        await page.load()
        #expect(await page.remove(try #require(page.devices?.last)))
        #expect(page.devices?.map(\.id) == [3])
        #expect(page.error == nil)
    }

    @Test func aLaterSuccessClearsAnEarlierError() async throws {
        let server = server { $0.httpMethod == "PATCH" ? Self.failure : nil }
        let model = ProfileModel(device: device(server))
        await model.load()
        await model.setLocale("en")
        #expect(model.error != nil)
        #expect(await model.remove(try #require(model.devices?.last)))
        #expect(model.error == nil)

        let page = member(self.server { $0.url?.path() == "/api/users/2/deletion" ? Self.failure : nil })
        await page.askRemoval()
        #expect(page.error != nil)
        #expect(await page.pairingCode() != nil)
        #expect(page.error == nil)
    }

    @Test func aMembersPageThatTurnsForbiddenDropsWhatItShowed() async throws {
        let forbidden = Mutex(false)
        let server = server { _ in forbidden.withLock { $0 } ? Self.forbidden : nil }
        let model = member(server)
        await model.load()
        #expect(model.devices?.count == 2)
        forbidden.withLock { $0 = true }
        await model.load()
        #expect(model.devices == nil)
        #expect(model.loadError as? APIError == .server(status: 403, code: "forbidden"))
    }

    @Test func aRefreshTakesTheRoleFromTheProfile() async throws {
        let role = Role()
        let server = server { request in
            guard request.url?.path() == "/api/me" else { return nil }
            return .response(status: 200, body: Self.user(role: role.value.withLock { $0 }))
        }
        let model = ProfileModel(device: device(server))
        await model.load()
        #expect(model.family?.count == 2)

        // Demoted elsewhere: the family goes and no admin route is called.
        role.value.withLock { $0 = "member" }
        let before = requests(server).filter { $0 == "GET /api/users" }.count
        await model.load()
        #expect(!model.isAdmin)
        #expect(model.family == nil)
        #expect(requests(server).filter { $0 == "GET /api/users" }.count == before)

        // Promoted again: it comes back.
        role.value.withLock { $0 = "admin" }
        await model.load()
        #expect(model.isAdmin)
        #expect(model.family?.count == 2)
    }

    @Test func aSecondWriteWhileOneRunsIsRefusedAndNotSent() async throws {
        let gate = StubProtocol.Gate()
        let server = server { request in
            request.httpMethod == "PATCH" ? .held(status: 200, body: Self.user(locale: "en"), gate: gate) : nil
        }
        let model = ProfileModel(device: device(server))
        await model.load()
        let change = Task { await model.setLocale("en") }
        try await sent("PATCH /api/me", to: server)
        #expect(model.isWriting)
        #expect(!(await model.remove(try #require(model.devices?.last))))
        #expect(await model.addMember(name: "Cleo", role: .member) == nil)
        gate.open()
        await change.value
        #expect(model.devices?.count == 2)
        #expect(!requests(server).contains { $0.hasPrefix("DELETE") || $0 == "POST /api/users" })

        let codeGate = StubProtocol.Gate()
        let pageServer = self.server { request in
            request.httpMethod == "POST" ? .held(status: 201, body: Self.code, gate: codeGate) : nil
        }
        let page = member(pageServer)
        let code = Task { await page.pairingCode() }
        try await sent("POST /api/users/2/pairing-codes", to: pageServer)
        #expect(page.isWriting)
        await page.askRemoval()
        #expect(page.removal == nil)
        codeGate.open()
        #expect(await code.value != nil)
    }

    @Test func aMemberAddedWithoutACodeIsInTheFamilyAndTheirPageAsksOnlyForACode() async throws {
        let failing = Mutex(true)
        let server = server { request in
            request.url?.path().hasSuffix("/pairing-codes") == true && failing.withLock({ $0 }) ? Self.failure : nil
        }
        let model = ProfileModel(device: device(server))
        await model.load()
        let added = try #require(await model.addMember(name: "Cleo", role: .member))
        #expect(added.code == nil)
        #expect(model.family?.map(\.name) == ["Alex", "Ben", "Cleo"])

        failing.withLock { $0 = false }
        let page = MemberModel(device: device(server), member: added.member, adminId: 1)
        #expect(await page.pairingCode() != nil)
        #expect(
            requests(server).filter { $0.hasPrefix("POST") } == [
                "POST /api/users", "POST /api/users/7/pairing-codes", "POST /api/users/7/pairing-codes",
            ])
    }

    @Test func thisDeviceStandsFirstAndRemovingItUnpairs() async throws {
        let server = server { request in
            request.httpMethod == "GET" && request.url?.path() == "/api/devices"
                ? .response(status: 200, body: Self.devicesWithThisOne) : nil
        }
        let session = device(server)
        let model = ProfileModel(device: session)
        await model.load()
        #expect(model.devices?.map(\.id) == [8, 3])
        #expect(model.devices?.first?.isCurrent == true)
        #expect(await model.remove(try #require(model.devices?.last)))
        #expect(session.credentials != nil)
        #expect(await model.remove(try #require(model.devices?.first)))
        #expect(requests(server).contains("DELETE /api/devices/8"))
        #expect(session.credentials == nil)
    }

    @Test func removingThisDeviceFromTheAdminsOwnPageUnpairs() async throws {
        let server = server { request in
            request.httpMethod == "GET" && request.url?.path() == "/api/users/1/devices"
                ? .response(status: 200, body: Self.devicesWithThisOne) : nil
        }
        let session = device(server)
        let page = MemberModel(
            device: session,
            member: LumiUser(
                id: 1, name: "Alex", role: "admin", locale: "de-CH", timeZone: "Europe/Zurich", voice: nil),
            adminId: 1)
        await page.load()
        #expect(page.devices?.map(\.id) == [8, 3])
        #expect(await page.remove(try #require(page.devices?.first)))
        #expect(requests(server).contains("DELETE /api/users/1/devices/8"))
        #expect(session.credentials == nil)
    }

    /// Asking for the summary or a code changes no device, so a device load running meanwhile still shows.
    @Test func readsAndCodesDoNotDropALoadOfTheDevices() async throws {
        let gate = StubProtocol.Gate()
        let server = server { request in
            request.httpMethod == "GET" && request.url?.path() == "/api/users/2/devices"
                ? .held(status: 200, body: Self.devices, gate: gate) : nil
        }
        let model = member(server)
        let load = Task { await model.load() }
        try await sent("GET /api/users/2/devices", to: server)
        await model.askRemoval()
        _ = await model.pairingCode()
        gate.open()
        await load.value
        #expect(model.devices?.map(\.id) == [3, 5])
    }

    // MARK: Round 2

    /// The first load's family request is still out when the admin removes a device: the family still shows.
    @Test func aFamilyAnswerDroppedForAWriteLoadsAgain() async throws {
        let gate = StubProtocol.Gate()
        let server = server { request in
            request.httpMethod == "GET" && request.url?.path() == "/api/users"
                ? .held(status: 200, body: Self.family, gate: gate) : nil
        }
        let model = ProfileModel(device: device(server))
        let load = Task { await model.load() }
        // The family is asked for once the profile and the devices are shown.
        try await sent("GET /api/users", to: server)
        #expect(model.isAdmin)
        #expect(model.family == nil)
        #expect(await model.remove(try #require(model.devices?.last)))
        gate.open()
        await load.value
        #expect(model.family != nil)
        #expect(model.loadError == nil)
    }

    /// Add while the first family load is out: the load runs again and gets the list with the new member, as the
    /// server would give it.
    @Test func addingWhileTheFamilyLoadsShowsTheNewMember() async throws {
        let added = Mutex(false)
        let gate = StubProtocol.Gate()
        let server = server { request in
            switch (request.httpMethod, request.url?.path()) {
            case ("POST", "/api/users"):
                added.withLock { $0 = true }
                return nil
            case ("GET", "/api/users"):
                let cleo = Self.user(id: 7, name: "Cleo", role: "member", locale: "de-DE")
                let body = added.withLock { $0 } ? Self.family.dropLast() + ",\(cleo)]" : Self.family
                return .held(status: 200, body: String(body), gate: gate)
            default: return nil
            }
        }
        let model = ProfileModel(device: device(server))
        let load = Task { await model.load() }
        try await sent("GET /api/users", to: server)
        _ = await model.addMember(name: "Cleo", role: .member)
        gate.open()
        await load.value
        #expect(model.family?.map(\.name) == ["Alex", "Ben", "Cleo"])
    }

    /// A member page's first load is out; a confirm that fails drops its answer: the page loads again.
    @Test func aMembersFirstLoadDroppedForAFailedConfirmLoadsAgain() async throws {
        let gate = StubProtocol.Gate()
        let server = server { request in
            if request.httpMethod == "GET" && request.url?.path() == "/api/users/2/devices" {
                return .held(status: 200, body: Self.devices, gate: gate)
            }
            return request.httpMethod == "DELETE" ? Self.failure : nil
        }
        let model = member(server)
        let load = Task { await model.load() }
        try await sent("GET /api/users/2/devices", to: server)
        await model.askRemoval()
        #expect(!(await model.confirmRemoval(try #require(model.removal))))
        gate.open()
        await load.value
        #expect(model.devices?.count == 2)
    }

    /// A refresh that starts while a member is created keeps its answer: the code request after it is no write.
    @Test func theCodeAfterAddingDoesNotDropARefresh() async throws {
        let renamed = Mutex(false)
        let created = StubProtocol.Gate()
        let refreshed = StubProtocol.Gate()
        let server = server { request in
            switch (request.httpMethod, request.url?.path()) {
            case ("POST", "/api/users"):
                return .held(
                    status: 201, body: Self.user(id: 7, name: "Cleo", role: "member", locale: "de-DE"), gate: created)
            case ("GET", "/api/me") where renamed.withLock({ $0 }):
                return .held(status: 200, body: Self.user(name: "Alexandra"), gate: refreshed)
            default: return nil
            }
        }
        let model = ProfileModel(device: device(server))
        await model.load()
        let adding = Task { await model.addMember(name: "Cleo", role: .member) }
        try await sent("POST /api/users", to: server)
        renamed.withLock { $0 = true }
        let refresh = Task { await model.load() }
        try await sent("GET /api/me", to: server, times: 2)
        // The member is created and the code requested while the refresh is out; then the refresh answers.
        created.open()
        #expect(await adding.value?.code != nil)
        refreshed.open()
        await refresh.value
        #expect(model.user?.name == "Alexandra")
    }

    @Test func aFailedRemovalOfThisDeviceKeepsThePairing() async throws {
        let server = server { request in
            if request.httpMethod == "DELETE" { return Self.failure }
            return request.httpMethod == "GET" && request.url?.path() == "/api/devices"
                ? .response(status: 200, body: Self.devicesWithThisOne) : nil
        }
        let session = device(server)
        let model = ProfileModel(device: session)
        await model.load()
        #expect(!(await model.remove(try #require(model.devices?.first))))
        #expect(session.credentials != nil)
    }

    @Test func aFailedRemovalOfThisDeviceOnTheAdminsPageKeepsThePairing() async throws {
        let server = server { request in
            if request.httpMethod == "DELETE" { return Self.failure }
            return request.httpMethod == "GET" && request.url?.path() == "/api/users/1/devices"
                ? .response(status: 200, body: Self.devicesWithThisOne) : nil
        }
        let session = device(server)
        let page = MemberModel(
            device: session,
            member: LumiUser(
                id: 1, name: "Alex", role: "admin", locale: "de-CH", timeZone: "Europe/Zurich", voice: nil),
            adminId: 1)
        await page.load()
        #expect(!(await page.remove(try #require(page.devices?.first))))
        #expect(session.credentials != nil)
    }

    /// A refresh's family answer that started before an add does not drop the new member.
    @Test func anOldFamilyAnswerDoesNotReplaceANewerList() async throws {
        let gate = StubProtocol.Gate(open: true)
        let server = server { request in
            request.httpMethod == "GET" && request.url?.path() == "/api/users"
                ? .held(status: 200, body: Self.family, gate: gate) : nil
        }
        let model = ProfileModel(device: device(server))
        await model.load()
        gate.close()
        let refresh = Task { await model.load() }
        try await sent("GET /api/users", to: server, times: 2)
        _ = await model.addMember(name: "Cleo", role: .member)
        gate.open()
        await refresh.value
        #expect(model.family?.map(\.name) == ["Alex", "Ben", "Cleo"])
    }

    @Test func aFailedLoadThatStartedBeforeAWriteShowsNoError() async throws {
        let failing = Mutex(false)
        let gate = StubProtocol.Gate()
        let server = server { request in
            guard failing.withLock({ $0 }), request.httpMethod == "GET" else { return nil }
            let path = request.url?.path()
            return path == "/api/devices" || path == "/api/users/2/devices"
                ? .held(status: 500, body: #"{"error":{"code":"internal","message":"x"}}"#, gate: gate) : nil
        }
        let model = ProfileModel(device: device(server))
        let page = member(server)
        await model.load()
        await page.load()
        failing.withLock { $0 = true }
        let refresh = Task { await model.load() }
        let pageRefresh = Task { await page.load() }
        try await sent("GET /api/devices", to: server, times: 2)
        try await sent("GET /api/users/2/devices", to: server, times: 2)
        #expect(await model.remove(try #require(model.devices?.last)))
        #expect(await page.remove(try #require(page.devices?.last)))
        gate.open()
        await refresh.value
        await pageRefresh.value
        #expect(model.loadError == nil)
        #expect(page.loadError == nil)
    }

    @Test func aGoodRefreshClearsTheLoadError() async throws {
        let failing = Mutex(true)
        let server = server { request in
            request.httpMethod == "GET" && failing.withLock({ $0 }) ? Self.failure : nil
        }
        let model = ProfileModel(device: device(server))
        let page = member(server)
        await model.load()
        await page.load()
        #expect(model.loadError != nil)
        #expect(page.loadError != nil)
        failing.withLock { $0 = false }
        await model.load()
        await page.load()
        #expect(model.loadError == nil)
        #expect(page.loadError == nil)
    }

    @Test(arguments: ["code", "summary", "removal", "device"])
    func aForbiddenWriteOnAMembersPageLeavesOnlyTheError(_ request: String) async throws {
        let forbidden = Mutex(false)
        let server = server { _ in forbidden.withLock { $0 } ? Self.forbidden : nil }
        let model = member(server)
        await model.load()
        await model.askRemoval()
        let summary = try #require(model.removal)
        model.cancelRemoval()
        forbidden.withLock { $0 = true }
        switch request {
        case "code": _ = await model.pairingCode()
        case "summary": await model.askRemoval()
        case "removal": _ = await model.confirmRemoval(summary)
        default: _ = await model.remove(try #require(model.devices?.first))
        }
        #expect(model.devices == nil)
        #expect(model.loadError as? APIError == .server(status: 403, code: "forbidden"))
        #expect(model.error == nil)
    }

    @Test func aDemotionCountsWhenAnotherRequestOfTheRefreshFails() async throws {
        let demoted = Mutex(false)
        let server = server { request in
            guard demoted.withLock({ $0 }) else { return nil }
            switch request.url?.path() {
            case "/api/me": return .response(status: 200, body: Self.user(role: "member"))
            case "/api/devices": return Self.failure
            default: return nil
            }
        }
        let model = ProfileModel(device: device(server))
        await model.load()
        #expect(model.family != nil)
        demoted.withLock { $0 = true }
        await model.load()
        #expect(!model.isAdmin)
        #expect(model.family == nil)
        #expect(model.loadError as? APIError == .server(status: 500, code: "internal"))
    }
}
