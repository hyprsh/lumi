import Foundation
import Network
import Synchronization
import Testing

@testable import LumiKit

/// A 401 answer to the upgrade ends the socket as `.unauthorized` and it does not reconnect.
struct VoiceSocketUnauthorizedTests {
    @Test(.timeLimit(.minutes(1))) func a401UpgradeIsUnauthorized() async throws {
        let parameters = NWParameters.tcp
        parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
        let listener = try NWListener(using: parameters)
        let connections = Authorizations()
        let ready = AsyncStream<UInt16> { c in
            listener.stateUpdateHandler = { if case .ready = $0 { c.yield(listener.port!.rawValue) } }
        }
        listener.newConnectionHandler = { conn in
            connections.values.withLock { $0.append("connection") }
            conn.start(queue: .global())
            conn.receive(minimumIncompleteLength: 1, maximumLength: 65536) { _, _, _, _ in
                let body = #"{"error":{"code":"unauthorized","message":"x"}}"#
                let reply =
                    "HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nContent-Length: \(body.utf8.count)\r\nConnection: close\r\n\r\n\(body)"
                conn.send(content: Data(reply.utf8), completion: .contentProcessed { _ in conn.cancel() })
            }
        }
        listener.start(queue: .global())
        var it = ready.makeAsyncIterator()
        let port = await it.next()!
        let socket = VoiceSocket(server: URL(string: "http://127.0.0.1:\(port)")!, token: "t", sleep: { _ in })
        var states = socket.events.makeAsyncIterator()
        await socket.start()
        var seen: [VoiceSocket.State] = []
        while let state = await states.nextState() { seen.append(state) }
        #expect(seen == [.connecting, .unauthorized])
        try await Task.sleep(for: .milliseconds(300))
        #expect(connections.values.withLock { $0.count } == 1)
        listener.cancel()
    }
}

/// An HTTP answer to the upgrade that is not a switch of protocols is final: the socket ends and does not reconnect.
struct VoiceSocketRefusedUpgradeTests {
    @Test(.timeLimit(.minutes(1)), arguments: [(403, VoiceSocket.State.closed), (404, .notFound), (500, .closed)])
    func aRefusedUpgradeEndsTheSocket(_ status: Int, _ end: VoiceSocket.State) async throws {
        let server = try await RawServer.start(
            reply: "HTTP/1.1 \(status) Refused\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
        let socket = VoiceSocket(server: server.url, token: "t", sleep: { _ in })
        var states = socket.events.makeAsyncIterator()
        await socket.start()
        var seen: [VoiceSocket.State] = []
        while let state = await states.nextState() { seen.append(state) }
        #expect(seen == [.connecting, end])
        try await Task.sleep(for: .milliseconds(300))
        #expect(server.connectionCount == 1)
        server.stop()
    }

    @Test(.timeLimit(.minutes(1)))
    func aRedirectedUpgradeIsNotFollowed() async throws {
        let other = try await RawServer.start(reply: "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n")
        let server = try await RawServer.start(
            reply: "HTTP/1.1 307 Temporary Redirect\r\nLocation: \(other.url.absoluteString)/api/voice\r\n"
                + "Content-Length: 0\r\nConnection: close\r\n\r\n")
        let socket = VoiceSocket(server: server.url, token: "t", sleep: { _ in })
        var states = socket.events.makeAsyncIterator()
        await socket.start()
        var seen: [VoiceSocket.State] = []
        while let state = await states.nextState() { seen.append(state) }
        #expect(seen == [.connecting, .closed])
        #expect(other.connectionCount == 0)
        server.stop()
        other.stop()
    }
}

/// A TCP server on 127.0.0.1 that answers every connection with `reply` and closes it.
final class RawServer: Sendable {
    private let listener: NWListener
    private let port = Mutex<UInt16>(0)
    private let accepted = Mutex(0)
    var url: URL { URL(string: "http://127.0.0.1:\(port.withLock { $0 })")! }
    var connectionCount: Int { accepted.withLock { $0 } }

    private init() throws {
        let parameters = NWParameters.tcp
        parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
        listener = try NWListener(using: parameters)
    }

    static func start(reply: String) async throws -> RawServer {
        let server = try RawServer()
        let ready = AsyncStream<UInt16?> { continuation in
            server.listener.stateUpdateHandler = { [listener = server.listener] state in
                switch state {
                case .ready: continuation.yield(listener.port?.rawValue)
                case .failed, .cancelled: continuation.yield(nil)
                default: break
                }
            }
        }
        server.listener.newConnectionHandler = { connection in
            server.accepted.withLock { $0 += 1 }
            connection.start(queue: .global())
            connection.receive(minimumIncompleteLength: 1, maximumLength: 65536) { _, _, _, _ in
                connection.send(content: Data(reply.utf8), completion: .contentProcessed { _ in connection.cancel() })
            }
        }
        server.listener.start(queue: .global())
        var states = ready.makeAsyncIterator()
        guard let port = await states.next() ?? nil else { throw URLError(.cannotConnectToHost) }
        server.port.withLock { $0 = port }
        return server
    }

    func stop() {
        listener.cancel()
    }
}
