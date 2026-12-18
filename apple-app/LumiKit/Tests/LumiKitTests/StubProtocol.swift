import Foundation
import Synchronization
import Testing

/// Answers requests of a `URLSession` made with `StubProtocol.session(_:)`. Each session gets its own host, so tests
/// can run in parallel.
final class StubProtocol: URLProtocol {
    enum Reply: Sendable {
        case response(status: Int, body: String, contentType: String = "application/json", delay: Double = 0)
        case failure(URLError.Code)
        /// A 307 to `location`.
        case redirect(to: URL)
        /// A 200 whose body arrives in parts, such as a server-sent event stream. Each part waits until its `ready`
        /// says so, so a test can hold the stream until the app did something.
        case stream(parts: [Part], contentType: String = "text/event-stream")
        /// A response held while `gate` is closed, so a test decides when it arrives instead of a delay racing it. One
        /// still held after 10 seconds fails with a timeout, so a test that never opens the gate does not hang.
        case held(status: Int, body: String, gate: Gate)
    }

    /// Holds `held` replies while closed. Open at the start when a test's first requests should pass.
    final class Gate: Sendable {
        private let isOpen: Mutex<Bool>

        init(open: Bool = false) {
            isOpen = Mutex(open)
        }

        var opened: Bool { isOpen.withLock { $0 } }
        func open() { isOpen.withLock { $0 = true } }
        func close() { isOpen.withLock { $0 = false } }
    }

    struct Part: Sendable {
        let text: String
        let ready: @Sendable () -> Bool

        init(_ text: String, when ready: @escaping @Sendable () -> Bool = { true }) {
            self.text = text
            self.ready = ready
        }
    }

    struct Stub: Sendable {
        let reply: @Sendable (URLRequest) -> Reply
    }

    private static let stubs = Mutex<[String: Stub]>([:])
    private static let requests = Mutex<[String: [URLRequest]]>([:])

    /// A base URL whose requests `reply` answers.
    static func baseURL(_ reply: @escaping @Sendable (URLRequest) -> Reply) -> URL {
        let host = "stub-\(UUID().uuidString.lowercased()).example"
        stubs.withLock { $0[host] = Stub(reply: reply) }
        return URL(string: "https://\(host)")!
    }

    static func requests(to url: URL) -> [URLRequest] {
        requests.withLock { $0[url.host() ?? ""] ?? [] }
    }

    static let session: URLSession = {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [StubProtocol.self]
        return URLSession(configuration: configuration)
    }()

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let host = request.url?.host() ?? ""
        var recorded = request
        // URLSession moves the body into a stream before a protocol sees it.
        if recorded.httpBody == nil, let stream = request.httpBodyStream {
            stream.open()
            var body = Data()
            var buffer = [UInt8](repeating: 0, count: 4096)
            while stream.hasBytesAvailable {
                let count = stream.read(&buffer, maxLength: buffer.count)
                if count <= 0 { break }
                body.append(buffer, count: count)
            }
            stream.close()
            recorded.httpBody = body
        }
        Self.requests.withLock { $0[host, default: []].append(recorded) }
        guard let stub = Self.stubs.withLock({ $0[host] }) else {
            client?.urlProtocol(self, didFailWithError: URLError(.cannotFindHost))
            return
        }
        switch stub.reply(recorded) {
        case .failure(let code):
            client?.urlProtocol(self, didFailWithError: URLError(code))
        case .redirect(let location):
            let response = HTTPURLResponse(
                url: request.url!, statusCode: 307, httpVersion: "HTTP/1.1",
                headerFields: ["Location": location.absoluteString, "Content-Length": "0"])!
            var next = request
            next.url = location
            client?.urlProtocol(self, wasRedirectedTo: next, redirectResponse: response)
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocolDidFinishLoading(self)
        case .response(let status, let body, let contentType, let delay):
            let response = HTTPURLResponse(
                url: request.url!, statusCode: status, httpVersion: "HTTP/1.1",
                headerFields: ["Content-Type": contentType])!
            nonisolated(unsafe) let loader = self
            let answer = {
                loader.client?.urlProtocol(loader, didReceive: response, cacheStoragePolicy: .notAllowed)
                loader.client?.urlProtocol(loader, didLoad: Data(body.utf8))
                loader.client?.urlProtocolDidFinishLoading(loader)
            }
            if delay > 0 {
                DispatchQueue.global().asyncAfter(deadline: .now() + delay, execute: answer)
            } else {
                answer()
            }
        case .held(let status, let body, let gate):
            let response = HTTPURLResponse(
                url: request.url!, statusCode: status, httpVersion: "HTTP/1.1",
                headerFields: ["Content-Type": "application/json"])!
            nonisolated(unsafe) let loader = self
            DispatchQueue.global().async {
                let deadline = Date.now.addingTimeInterval(10)
                while !gate.opened, Date.now < deadline {
                    if loader.stopped.withLock({ $0 }) { return }
                    Thread.sleep(forTimeInterval: 0.005)
                }
                guard gate.opened else {
                    loader.client?.urlProtocol(loader, didFailWithError: URLError(.timedOut))
                    return
                }
                loader.client?.urlProtocol(loader, didReceive: response, cacheStoragePolicy: .notAllowed)
                loader.client?.urlProtocol(loader, didLoad: Data(body.utf8))
                loader.client?.urlProtocolDidFinishLoading(loader)
            }
        case .stream(let parts, let contentType):
            let response = HTTPURLResponse(
                url: request.url!, statusCode: 200, httpVersion: "HTTP/1.1",
                headerFields: ["Content-Type": contentType])!
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            nonisolated(unsafe) let loader = self
            DispatchQueue.global().async {
                // A part that is never ready ends the stream after 5 seconds, so a failing test does not hang.
                let deadline = Date.now.addingTimeInterval(5)
                for part in parts {
                    while !part.ready(), Date.now < deadline {
                        if loader.stopped.withLock({ $0 }) { return }
                        Thread.sleep(forTimeInterval: 0.005)
                    }
                    guard part.ready() else { break }
                    loader.client?.urlProtocol(loader, didLoad: Data(part.text.utf8))
                }
                loader.client?.urlProtocolDidFinishLoading(loader)
            }
        }
    }

    private let stopped = Mutex(false)

    override func stopLoading() {
        stopped.withLock { $0 = true }
    }
}

struct WaitTimedOut: Error {}

/// Waits until `condition` holds, such as a request the stub received or a state the model shows. Polling only finds
/// out when; it decides nothing. Fails the test with `what` after `timeout` instead of hanging.
@MainActor func waitUntil(
    _ what: String, timeout: Duration = .seconds(10), sourceLocation: SourceLocation = #_sourceLocation,
    _ condition: () -> Bool
) async throws {
    let end = ContinuousClock.now + timeout
    while !condition() {
        guard ContinuousClock.now < end else {
            Issue.record("Timed out waiting until \(what)", sourceLocation: sourceLocation)
            throw WaitTimedOut()
        }
        try await Task.sleep(for: .milliseconds(5))
    }
}
