import Foundation

public enum VoiceSocketError: Error, Equatable, Sendable {
    case notConnected
}

/// The transport of the voice socket `WS /api/voice` (docs/api.md): connects with the device token, sends and receives
/// text and binary frames. A transport failure reconnects with backoff; a close from the server or a refused upgrade ends
/// the socket, because the server does both on purpose (another session replaced this one, revoked, failed, or not
/// found). Ends too on `stop()` and when nothing holds the socket any more.
public actor VoiceSocket {
    public enum State: Equatable, Sendable {
        case connecting
        case connected
        /// Reconnects after this delay.
        case waiting(Duration)
        /// The server refused the token or revoked the device: pair again. The socket stays closed.
        case unauthorized
        case closed
    }

    public enum Frame: Equatable, Sendable {
        case text(String)
        case binary(Data)
    }

    public nonisolated let states: AsyncStream<State>
    public nonisolated let frames: AsyncStream<Frame>
    nonisolated let request: URLRequest
    private let stateSink: AsyncStream<State>.Continuation
    private let frameSink: AsyncStream<Frame>.Continuation
    private let session: URLSession
    private let sleep: @Sendable (Duration) async throws -> Void
    private var backoff: Backoff
    private var task: URLSessionWebSocketTask?
    private var connected = false
    private var loop: Task<Void, Never>?

    public init(
        server: URL, token: String, conversationId: Int? = nil, session: URLSession = .shared,
        backoff: Backoff = Backoff(),
        sleep: @escaping @Sendable (Duration) async throws -> Void = { try await Task.sleep(for: $0) }
    ) {
        var request = URLRequest(url: Self.url(server: server, conversationId: conversationId))
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        self.request = request
        self.session = session
        self.backoff = backoff
        self.sleep = sleep
        (states, stateSink) = AsyncStream.makeStream(bufferingPolicy: .unbounded)
        (frames, frameSink) = AsyncStream.makeStream(bufferingPolicy: .unbounded)
    }

    public static func url(server: URL, conversationId: Int?) -> URL {
        var components = URLComponents(url: server.appending(path: "/api/voice"), resolvingAgainstBaseURL: false)!
        components.scheme = components.scheme == "http" ? "ws" : "wss"
        if let conversationId {
            components.queryItems = [URLQueryItem(name: "conversationId", value: String(conversationId))]
        }
        return components.url!
    }

    deinit {
        loop?.cancel()
        task?.cancel(with: .goingAway, reason: nil)
        stateSink.finish()
        frameSink.finish()
    }

    public func start() {
        guard loop == nil else { return }
        // The loop holds the socket only weakly between steps, so a socket nobody holds is freed and stops.
        loop = Task { [weak self, sleep] in
            while !Task.isCancelled {
                guard let task = await self?.connect() else { return }
                do {
                    try await Self.ping(task)
                    guard await self?.connected(task) != nil else { return task.cancel() }
                    while true {
                        let message = try await task.receive()
                        guard await self?.deliver(message) != nil else { return task.cancel() }
                    }
                } catch {
                    guard let delay = await self?.failed(task) else { return }
                    do { try await sleep(delay) } catch { return }
                }
            }
        }
    }

    public func send(_ frame: Frame) async throws {
        guard connected, let task else { throw VoiceSocketError.notConnected }
        switch frame {
        case .text(let text): try await task.send(.string(text))
        case .binary(let data): try await task.send(.data(data))
        }
    }

    /// Closes the socket for good.
    public func stop() {
        loop?.cancel()
        task?.cancel(with: .normalClosure, reason: nil)
        finish(.closed)
    }

    private func connect() -> URLSessionWebSocketTask {
        stateSink.yield(.connecting)
        let task = session.webSocketTask(with: request)
        task.delegate = NoRedirects.shared
        self.task = task
        task.resume()
        return task
    }

    /// A pong proves the upgrade succeeded.
    private static func ping(_ task: URLSessionWebSocketTask) async throws {
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, any Error>) in
            task.sendPing { error in
                if let error { continuation.resume(throwing: error) } else { continuation.resume() }
            }
        }
    }

    private func connected(_ task: URLSessionWebSocketTask) {
        connected = true
        backoff.reset()
        stateSink.yield(.connected)
    }

    private func deliver(_ message: URLSessionWebSocketTask.Message) {
        switch message {
        case .string(let text): frameSink.yield(.text(text))
        case .data(let data): frameSink.yield(.binary(data))
        @unknown default: break
        }
    }

    /// Returns the delay before the next attempt, or nil when the socket ends: the server answered the upgrade with
    /// anything but a switch of protocols (401 means a refused token; a redirect is not followed), or it sent a close
    /// frame (1008 means revoked). Only a transport failure reconnects.
    private func failed(_ task: URLSessionWebSocketTask) -> Duration? {
        connected = false
        self.task = nil
        task.cancel()
        let status = (task.response as? HTTPURLResponse)?.statusCode
        if status == 401 || task.closeCode == .policyViolation {
            finish(.unauthorized)
            return nil
        }
        if let status, status != 101 {
            finish(.closed)
            return nil
        }
        if task.closeCode != .invalid {
            finish(.closed)
            return nil
        }
        let delay = backoff.next()
        stateSink.yield(.waiting(delay))
        return delay
    }

    private func finish(_ state: State) {
        connected = false
        task = nil
        stateSink.yield(state)
        stateSink.finish()
        frameSink.finish()
    }
}
