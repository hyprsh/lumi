import Foundation
import Network
import Synchronization
import Testing

@testable import LumiKit

struct VoiceSocketTests {
    @Test func buildsTheSocketURLFromTheBaseURL() {
        #expect(
            VoiceSocket.url(server: URL(string: "https://lumi.example.ts.net")!, conversationId: nil)
                == URL(string: "wss://lumi.example.ts.net/api/voice")!)
        #expect(
            VoiceSocket.url(server: URL(string: "http://127.0.0.1:3118")!, conversationId: 42)
                == URL(string: "ws://127.0.0.1:3118/api/voice?conversationId=42")!)
    }

    @Test func sendsTheTokenAsBearerHeader() {
        let socket = VoiceSocket(server: URL(string: "https://lumi.example.ts.net")!, token: "device-token")
        #expect(socket.request.value(forHTTPHeaderField: "Authorization") == "Bearer device-token")
    }

    @Test(.timeLimit(.minutes(1)))
    func sendsAndReceivesFramesAndReconnectsAfterADrop() async throws {
        let server = try await EchoServer.start()
        let sleeps = Mutex<[Duration]>([])
        let socket = VoiceSocket(
            server: server.url, token: "device-token",
            sleep: { delay in sleeps.withLock { $0.append(delay) } })
        var states = socket.events.makeAsyncIterator()
        await socket.start()
        #expect(await states.nextState() == .connecting)
        #expect(await states.nextState() == .connected)
        #expect(server.authorizations.first == "Bearer device-token")

        try await socket.send(.text(#"{"type":"mute","muted":true}"#))
        #expect(await states.nextFrame() == .text(#"{"type":"mute","muted":true}"#))
        try await socket.send(.binary(Data([1, 2, 3, 4])))
        #expect(await states.nextFrame() == .binary(Data([1, 2, 3, 4])))

        server.dropConnections()
        #expect(await states.nextState() == .waiting(.milliseconds(500)))
        #expect(await states.nextState() == .connecting)
        #expect(await states.nextState() == .connected)
        // What was meant for the first connection is not sent on the second.
        await #expect(throws: VoiceSocketError.notConnected) { try await socket.send(.text("old"), connection: 1) }
        try await socket.send(.text("again"), connection: 2)
        #expect(await states.nextFrame() == .text("again"))

        // A successful connect starts the backoff over.
        server.dropConnections()
        #expect(await states.nextState() == .waiting(.milliseconds(500)))
        #expect(await states.nextState() == .connecting)
        #expect(await states.nextState() == .connected)

        await socket.stop()
        #expect(await states.nextState() == .closed)
        #expect(await states.nextState() == nil)
        #expect(await states.nextFrame() == nil)
        #expect(sleeps.withLock { $0 } == [.milliseconds(500), .milliseconds(500)])
        server.stop()
    }

    // docs/api.md: the server closes with 1000 (replaced or ended), 1008 (revoked) or 1011 (unavailable, not found).
    @Test(
        .timeLimit(.minutes(1)),
        arguments: [
            (NWProtocolWebSocket.CloseCode.Defined.normalClosure, VoiceSocket.State.closed),
            (.policyViolation, .unauthorized),
            (.internalServerError, .closed),
        ])
    func aCloseFromTheServerEndsTheSocket(_ code: NWProtocolWebSocket.CloseCode.Defined, _ end: VoiceSocket.State)
        async throws
    {
        let server = try await EchoServer.start()
        let socket = VoiceSocket(server: server.url, token: "device-token", sleep: { _ in })
        var states = socket.events.makeAsyncIterator()
        await socket.start()
        #expect(await states.nextState() == .connecting)
        #expect(await states.nextState() == .connected)
        server.close(code)
        #expect(await states.nextState() == end)
        #expect(await states.nextState() == nil)
        try await Task.sleep(for: .milliseconds(300))
        #expect(server.connectionCount == 1)
        server.stop()
    }

    @Test(.timeLimit(.minutes(1)))
    func doesNotReconnectAfterStop() async throws {
        let server = try await EchoServer.start()
        let socket = VoiceSocket(server: server.url, token: "device-token", sleep: { _ in })
        var states = socket.events.makeAsyncIterator()
        await socket.start()
        #expect(await states.nextState() == .connecting)
        #expect(await states.nextState() == .connected)
        await socket.stop()
        try await Task.sleep(for: .milliseconds(300))
        #expect(server.connectionCount == 1)
        server.stop()
    }

    @Test(.timeLimit(.minutes(1)))
    func doesNotReconnectAfterStopWhileConnecting() async throws {
        // Accepts TCP and never answers, so the socket stays in `connecting`.
        let parameters = NWParameters.tcp
        parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
        let listener = try NWListener(using: parameters)
        let connections = Authorizations()
        let ready = AsyncStream<UInt16> { continuation in
            listener.stateUpdateHandler = { if case .ready = $0 { continuation.yield(listener.port!.rawValue) } }
        }
        listener.newConnectionHandler = { connection in
            connections.values.withLock { $0.append("connection") }
            connection.start(queue: .global())
        }
        listener.start(queue: .global())
        var ports = ready.makeAsyncIterator()
        let port = try #require(await ports.next())
        let socket = VoiceSocket(server: URL(string: "http://127.0.0.1:\(port)")!, token: "t", sleep: { _ in })
        await socket.start()
        while connections.values.withLock({ $0.isEmpty }) { try await Task.sleep(for: .milliseconds(5)) }
        await socket.stop()
        try await Task.sleep(for: .milliseconds(300))
        #expect(connections.values.withLock { $0.count } == 1)
        listener.cancel()
    }

    @Test(.timeLimit(.minutes(1)))
    func aSocketNobodyHoldsStops() async throws {
        let server = try await EchoServer.start()
        weak var freed: VoiceSocket?
        do {
            let socket = VoiceSocket(server: server.url, token: "device-token", sleep: { _ in })
            freed = socket
            var states = socket.events.makeAsyncIterator()
            await socket.start()
            #expect(await states.nextState() == .connecting)
            #expect(await states.nextState() == .connected)
        }
        for _ in 0..<100 where freed != nil { try await Task.sleep(for: .milliseconds(10)) }
        #expect(freed == nil)
        server.dropConnections()
        try await Task.sleep(for: .milliseconds(300))
        #expect(server.connectionCount == 1)
        server.stop()
    }

    @Test(.timeLimit(.minutes(1)))
    func backsOffWhileTheServerCannotBeReached() async throws {
        // A port that nothing listens on: bind one, then close it.
        let server = try await EchoServer.start()
        server.stop()
        let socket = VoiceSocket(server: server.url, token: "device-token", sleep: { _ in })
        var states = socket.events.makeAsyncIterator()
        await socket.start()
        var seen: [VoiceSocket.State] = []
        while seen.count < 6, let state = await states.nextState() { seen.append(state) }
        await socket.stop()
        #expect(
            seen == [
                .connecting, .waiting(.milliseconds(500)), .connecting, .waiting(.seconds(1)), .connecting,
                .waiting(.seconds(2)),
            ])
    }

    // The Lumi server sends `ready` as soon as the socket is open.
    @Test(.timeLimit(.minutes(1)))
    func connectsWhenTheServerSpeaksFirst() async throws {
        let server = try await EchoServer.start(greeting: #"{"type":"ready"}"#)
        let socket = VoiceSocket(server: server.url, token: "device-token", sleep: { _ in })
        var states = socket.events.makeAsyncIterator()
        await socket.start()
        #expect(await states.nextState() == .connecting)
        #expect(await states.nextState() == .connected)
        #expect(await states.nextFrame() == .text(#"{"type":"ready"}"#))
        await socket.stop()
        server.stop()
    }

    @Test func sendingWhileNotConnectedThrows() async {
        let socket = VoiceSocket(server: URL(string: "https://lumi.example.ts.net")!, token: "device-token")
        await #expect(throws: VoiceSocketError.notConnected) { try await socket.send(.text("hello")) }
    }
}

/// A WebSocket server on 127.0.0.1 that echoes every frame.
final class EchoServer: Sendable {
    private let listener: NWListener
    private let port = Mutex<UInt16>(0)
    private let connections = Mutex<[NWConnection]>([])
    private let accepted = Mutex(0)
    /// Connections accepted since the start.
    var connectionCount: Int { accepted.withLock { $0 } }
    private let seenAuthorizations: Authorizations
    private let greeting: String?

    var url: URL { URL(string: "http://127.0.0.1:\(port.withLock { $0 })")! }
    var authorizations: [String] { seenAuthorizations.values.withLock { $0 } }

    private init(greeting: String?) throws {
        self.greeting = greeting
        let options = NWProtocolWebSocket.Options()
        options.autoReplyPing = true
        let seen = Authorizations()
        options.setClientRequestHandler(.global()) { _, headers in
            if let value = headers.first(where: { $0.name.lowercased() == "authorization" })?.value {
                seen.values.withLock { $0.append(value) }
            }
            return NWProtocolWebSocket.Response(status: .accept, subprotocol: nil)
        }
        let parameters = NWParameters.tcp
        parameters.defaultProtocolStack.applicationProtocols.insert(options, at: 0)
        parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
        listener = try NWListener(using: parameters)
        seenAuthorizations = seen
    }

    /// `greeting` is sent on every connection as soon as it is open.
    static func start(greeting: String? = nil) async throws -> EchoServer {
        let server = try EchoServer(greeting: greeting)
        let ready = AsyncStream<UInt16?> { continuation in
            server.listener.stateUpdateHandler = { [listener = server.listener] state in
                switch state {
                case .ready: continuation.yield(listener.port?.rawValue)
                case .failed, .cancelled: continuation.yield(nil)
                default: break
                }
            }
        }
        server.listener.newConnectionHandler = { connection in server.accept(connection) }
        server.listener.start(queue: .global())
        var states = ready.makeAsyncIterator()
        guard let port = await states.next() ?? nil else { throw URLError(.cannotConnectToHost) }
        server.port.withLock { $0 = port }
        return server
    }

    private func accept(_ connection: NWConnection) {
        accepted.withLock { $0 += 1 }
        connections.withLock { $0.append(connection) }
        if let greeting {
            connection.stateUpdateHandler = { state in
                guard case .ready = state else { return }
                let context = NWConnection.ContentContext(
                    identifier: "greeting", metadata: [NWProtocolWebSocket.Metadata(opcode: .text)])
                connection.send(
                    content: Data(greeting.utf8), contentContext: context, isComplete: true, completion: .idempotent)
            }
        }
        connection.start(queue: .global())
        receive(on: connection)
    }

    private func receive(on connection: NWConnection) {
        connection.receiveMessage { [self] data, context, _, error in
            guard error == nil,
                let metadata = context?.protocolMetadata(definition: NWProtocolWebSocket.definition)
                    as? NWProtocolWebSocket.Metadata
            else { return }
            let reply = NWProtocolWebSocket.Metadata(opcode: metadata.opcode)
            let context = NWConnection.ContentContext(identifier: "echo", metadata: [reply])
            connection.send(content: data, contentContext: context, isComplete: true, completion: .idempotent)
            receive(on: connection)
        }
    }

    /// Sends a close frame with `code` on every open connection.
    func close(_ code: NWProtocolWebSocket.CloseCode.Defined) {
        for connection in connections.withLock({ $0 }) {
            let metadata = NWProtocolWebSocket.Metadata(opcode: .close)
            metadata.closeCode = .protocolCode(code)
            let context = NWConnection.ContentContext(identifier: "close", metadata: [metadata])
            connection.send(content: nil, contentContext: context, isComplete: true, completion: .idempotent)
        }
    }

    func dropConnections() {
        for connection in connections.withLock({ list in
            defer { list = [] }
            return list
        }) {
            connection.cancel()
        }
    }

    func stop() {
        listener.cancel()
        dropConnections()
    }
}

final class Authorizations: Sendable {
    let values = Mutex<[String]>([])
}

extension AsyncStream<VoiceSocket.Event>.Iterator {
    /// The next state, skipping frames.
    mutating func nextState() async -> VoiceSocket.State? {
        while let event = await next() { if case .state(let state) = event { return state } }
        return nil
    }

    /// The next frame, skipping states.
    mutating func nextFrame() async -> VoiceSocket.Frame? {
        while let event = await next() { if case .frame(let frame) = event { return frame } }
        return nil
    }
}
