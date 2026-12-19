import Foundation
import Testing

@testable import LumiKit

@MainActor
struct DeviceSessionTests {
    nonisolated static let userJSON =
        #"{"id":1,"name":"Alex","role":"admin","locale":"en-US","timeZone":"UTC","voice":null}"#

    /// A server that pairs with `token` after `delay` seconds.
    func pairingServer(token: String = "new-token", delay: Double = 0) -> URL {
        StubProtocol.baseURL { _ in
            .response(status: 200, body: #"{"token":"\#(token)","user":\#(Self.userJSON)}"#, delay: delay)
        }
    }

    func pairing(_ server: URL) throws -> Pairing {
        try Pairing(server: server.absoluteString, code: "ABCDEFGH23")
    }

    func session(_ store: any TokenStore = MemoryTokenStore()) -> DeviceSession {
        DeviceSession(store: store, deviceName: "Test Phone", urlSession: StubProtocol.session)
    }

    @Test(arguments: [nil, Credentials(server: URL(string: "https://lumi.example")!, token: "old")])
    func aNewSessionClearsTheCacheOfItsURLSession(credentials: Credentials?) {
        let cache = URLCache(memoryCapacity: 1_000_000, diskCapacity: 0)
        let configuration = URLSessionConfiguration.ephemeral
        configuration.urlCache = cache
        let request = URLRequest(url: URL(string: "https://lumi.example/api/memories")!)
        let response = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
        cache.storeCachedResponse(CachedURLResponse(response: response, data: Data("[]".utf8)), for: request)
        #expect(cache.cachedResponse(for: request) != nil)
        _ = DeviceSession(
            store: MemoryTokenStore(credentials), deviceName: "Test Phone",
            urlSession: URLSession(configuration: configuration))
        #expect(cache.cachedResponse(for: request) == nil)
    }

    @Test func pairsAndStoresTheCredentials() async throws {
        let store = MemoryTokenStore()
        let device = session(store)
        let server = pairingServer()
        device.pair(try pairing(server))
        #expect(device.isPairing)
        await device.attempt?.value
        #expect(!device.isPairing)
        #expect(device.credentials == Credentials(server: server, token: "new-token"))
        #expect(try store.load() == device.credentials)
    }

    @Test func aSecondPairingWhileOneRunsIsIgnored() async throws {
        let device = session()
        let first = pairingServer(delay: 0.3)
        let second = pairingServer()
        device.pair(try pairing(first))
        device.pair(try pairing(second))
        device.pair(try pairing(first))
        await device.attempt?.value
        #expect(StubProtocol.requests(to: first).count == 1)
        #expect(StubProtocol.requests(to: second).isEmpty)
        #expect(device.credentials?.server == first)
    }

    @Test func aResultAfterCancelChangesNothing() async throws {
        let store = MemoryTokenStore()
        let device = session(store)
        let server = pairingServer(delay: 0.3)
        device.pair(try pairing(server))
        let attempt = device.attempt
        while StubProtocol.requests(to: server).isEmpty { try await Task.sleep(for: .milliseconds(5)) }
        device.cancelPairing()
        #expect(!device.isPairing)
        await attempt?.value
        try await Task.sleep(for: .milliseconds(400))
        #expect(device.credentials == nil)
        #expect(device.pairingError == nil)
        #expect(try store.load() == nil)
    }

    @Test func aRefusedCodeIsThePairingError() async throws {
        let device = session()
        let server = StubProtocol.baseURL { _ in
            .response(status: 401, body: #"{"error":{"code":"unauthorized","message":"Invalid or expired code"}}"#)
        }
        device.pair(try pairing(server))
        await device.attempt?.value
        #expect(device.pairingError as? APIError == .invalidCode)
        #expect(device.credentials == nil)
    }

    // The token belongs to one server: while paired, nothing changes the server or the token.
    @Test func pairingWhilePairedChangesNothing() async throws {
        let old = Credentials(server: URL(string: "https://lumi.example.ts.net")!, token: "old-token")
        let device = session(MemoryTokenStore(old))
        let server = pairingServer()
        device.pair(try pairing(server))
        await device.attempt?.value
        #expect(StubProtocol.requests(to: server).isEmpty)
        #expect(device.credentials == old)
    }

    @Test func a401UnpairsAndSaysSo() async throws {
        let refusing = StubProtocol.baseURL { _ in
            .response(status: 401, body: #"{"error":{"code":"unauthorized","message":"Missing or invalid token"}}"#)
        }
        let store = MemoryTokenStore(Credentials(server: refusing, token: "old-token"))
        let device = session(store)
        await #expect(throws: APIError.unauthorized) { try await device.call { try await $0.me() } }
        #expect(device.credentials == nil)
        #expect(device.unpairedByServer)
        #expect(try store.load() == nil)
    }

    @Test func aLate401DoesNotUnpairANewPairing() async throws {
        let refusing = StubProtocol.baseURL { _ in
            .response(status: 401, body: #"{"error":{"code":"unauthorized","message":"x"}}"#, delay: 0.5)
        }
        let store = MemoryTokenStore(Credentials(server: refusing, token: "old-token"))
        let device = session(store)
        let call = Task { try await device.call { try await $0.me() } }
        while StubProtocol.requests(to: refusing).isEmpty { try await Task.sleep(for: .milliseconds(5)) }
        try device.unpair()
        let server = pairingServer()
        device.pair(try pairing(server))
        await device.attempt?.value
        _ = await call.result
        #expect(device.credentials == Credentials(server: server, token: "new-token"))
        #expect(!device.unpairedByServer)
        #expect(try store.load()?.token == "new-token")
    }

    @Test func callsSendTheTokenAndHealthDoesNot() async throws {
        let json = Self.userJSON
        let server = StubProtocol.baseURL { request in
            request.url?.path() == "/api/health"
                ? .response(status: 200, body: #"{"status":"ok"}"#) : .response(status: 200, body: json)
        }
        let device = session(MemoryTokenStore(Credentials(server: server, token: "device-token")))
        _ = try await device.call { try await $0.me() }
        #expect(try await device.health() == .ok)
        let requests = StubProtocol.requests(to: server)
        #expect(requests.map { $0.value(forHTTPHeaderField: "Authorization") } == ["Bearer device-token", nil])
    }

    @Test func aRedirectedPairingStoresNoToken() async throws {
        let store = MemoryTokenStore()
        let device = session(store)
        let other = pairingServer()
        let server = StubProtocol.baseURL { _ in .redirect(to: other.appending(path: "/api/pair")) }
        device.pair(try pairing(server))
        await device.attempt?.value
        #expect(device.pairingError as? APIError == .malformedResponse)
        #expect(device.credentials == nil)
        #expect(try store.load() == nil)
        #expect(StubProtocol.requests(to: other).isEmpty)
    }

    @Test func a401OnACallWithoutTheTokenDoesNotUnpair() async throws {
        let refusing = StubProtocol.baseURL { _ in
            .response(status: 401, body: #"{"error":{"code":"unauthorized","message":"x"}}"#)
        }
        let paired = Credentials(server: refusing, token: "device-token")
        let device = session(MemoryTokenStore(paired))
        await #expect(throws: APIError.self) { try await device.call { try await $0.health() } }
        await #expect(throws: APIError.self) { try await device.health() }
        #expect(device.credentials == paired)
        #expect(!device.unpairedByServer)
    }

    @Test func a401UnpairsInMemoryEvenWhenTheKeychainFails() async throws {
        let refusing = StubProtocol.baseURL { _ in
            .response(status: 401, body: #"{"error":{"code":"unauthorized","message":"x"}}"#)
        }
        let device = session(FailingDeleteStore(Credentials(server: refusing, token: "old-token")))
        await #expect(throws: APIError.unauthorized) { try await device.call { try await $0.me() } }
        #expect(device.credentials == nil)
        #expect(device.storeError as? KeychainError == KeychainError(status: -1))
    }

    // The manual sheet cancels the attempt it started when it goes away, however it goes away; that must not cancel
    // a newer attempt, such as one from a pairing link that closed the sheet.
    @Test func cancellingAnOldAttemptLeavesTheNewOne() async throws {
        let device = session()
        let first = pairingServer(delay: 0.3)
        let number = try #require(device.pair(try pairing(first)))
        device.cancelPairing(number)
        let second = pairingServer()
        let newer = try #require(device.pair(try pairing(second)))
        device.cancelPairing(number)
        #expect(device.isPairing)
        await device.attempt?.value
        #expect(device.credentials?.server == second)
        device.cancelPairing(newer)
        #expect(device.credentials?.server == second)
    }

    @Test func unpairingDeletesTheCredentials() throws {
        let store = MemoryTokenStore(Credentials(server: URL(string: "https://lumi.example.ts.net")!, token: "t"))
        let device = session(store)
        try device.unpair()
        #expect(device.credentials == nil)
        #expect(try store.load() == nil)
    }
}

/// A store whose delete fails, like a Keychain that refuses.
final class FailingDeleteStore: TokenStore {
    let stored: Credentials

    init(_ stored: Credentials) {
        self.stored = stored
    }

    func load() throws -> Credentials? { stored }
    func save(_ credentials: Credentials) throws {}
    func delete() throws { throw KeychainError(status: -1) }
}
