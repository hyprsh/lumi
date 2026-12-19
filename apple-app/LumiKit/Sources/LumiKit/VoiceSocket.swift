import Foundation

public enum VoiceSocketError: Error, Equatable, Sendable {
    case notConnected
}

/// What the Talk model uses of the voice socket, so its tests can pass a fake.
public protocol VoiceConnection: AnyObject, Sendable {
    var events: AsyncStream<VoiceSocket.Event> { get }
    func start() async
    /// Sends on the `connection`-th connection (counted by its `connected` states from 1), and on no other.
    func send(_ frame: VoiceSocket.Frame, connection: Int?) async throws
    func stop() async
}

/// The transport of the voice socket `WS /api/voice` (docs/api.md): connects with the device token, sends and receives
/// text and binary frames. A transport failure reconnects with backoff; a close from the server or a refused upgrade ends
/// the socket, because the server does both on purpose (another session replaced this one, revoked, failed, or not
/// found). Ends too on `stop()` and when nothing holds the socket any more.
public actor VoiceSocket: VoiceConnection {
    public enum State: Equatable, Sendable {
        case connecting
        case connected
        /// Reconnects after this delay.
        case waiting(Duration)
        /// The server refused the token or revoked the device: pair again. The socket stays closed.
        case unauthorized
        /// The upgrade was answered 404: the conversation was deleted. The socket stays closed.
        case notFound
        case closed
    }

    public enum Frame: Equatable, Sendable {
        case text(String)
        case binary(Data)
    }

    /// What happens to the socket and what it receives, in one stream, so the frames of a connection always come
    /// between its `connected` and the state that ends it.
    public enum Event: Equatable, Sendable {
        case state(State)
        case frame(Frame)
    }

    public nonisolated let events: AsyncStream<Event>
    nonisolated let request: URLRequest
    private let sink: AsyncStream<Event>.Continuation
    private let session: URLSession
    private let sleep: @Sendable (Duration) async throws -> Void
    private var backoff: Backoff
    private var task: URLSessionWebSocketTask?
    private var connected = false
    /// The number of the current connection, counted by its `connected` states.
    private var connection = 0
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
        (events, sink) = AsyncStream.makeStream(bufferingPolicy: .unbounded)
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
        sink.finish()
    }

    public func start() {
        guard loop == nil else { return }
        // The loop holds the socket only weakly between steps, so a socket nobody holds is freed and stops.
        loop = Task { [weak self, sleep] in
            while !Task.isCancelled {
                guard let (task, upgrade) = await self?.connect() else { return }
                do {
                    var opened = upgrade.opened.makeAsyncIterator()
                    guard await opened.next() != nil else { throw VoiceSocketError.notConnected }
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

    /// `connection` nil sends on the current one.
    public func send(_ frame: Frame, connection: Int? = nil) async throws {
        guard connected, let task, connection == nil || connection == self.connection else {
            throw VoiceSocketError.notConnected
        }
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

    private func connect() -> (URLSessionWebSocketTask, Upgrade) {
        sink.yield(.state(.connecting))
        let task = session.webSocketTask(with: request)
        let upgrade = Upgrade()
        task.delegate = upgrade
        self.task = task
        task.resume()
        return (task, upgrade)
    }

    private func connected(_ task: URLSessionWebSocketTask) {
        connected = true
        connection += 1
        backoff.reset()
        sink.yield(.state(.connected))
    }

    private func deliver(_ message: URLSessionWebSocketTask.Message) {
        switch message {
        case .string(let text): sink.yield(.frame(.text(text)))
        case .data(let data): sink.yield(.frame(.binary(data)))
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
        if status == 404 {
            finish(.notFound)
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
        sink.yield(.state(.waiting(delay)))
        return delay
    }

    private func finish(_ state: State) {
        connected = false
        task = nil
        sink.yield(.state(state))
        sink.finish()
    }
}

/// Tells when the server accepted the upgrade: `opened` yields once then, and ends without it when the task failed.
/// A ping would not do: URLSession hands out its pong only after every message that arrived before it was received,
/// and the server sends `ready` first. Refuses redirects, as `NoRedirects` does.
private final class Upgrade: NSObject, URLSessionWebSocketDelegate, Sendable {
    let opened: AsyncStream<Void>
    private let sink: AsyncStream<Void>.Continuation

    override init() {
        (opened, sink) = AsyncStream.makeStream()
    }

    func urlSession(
        _ session: URLSession, webSocketTask: URLSessionWebSocketTask, didOpenWithProtocol protocol: String?
    ) {
        sink.yield()
        sink.finish()
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: (any Error)?) {
        sink.finish()
    }

    func urlSession(
        _ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest
    ) async -> URLRequest? {
        nil
    }
}
