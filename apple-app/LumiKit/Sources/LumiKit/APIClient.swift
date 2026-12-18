import Foundation

/// The signed-in user, as `GET /api/me` returns it.
public struct LumiUser: Codable, Equatable, Sendable {
    public var id: Int
    public var name: String
    public var role: String
    public var locale: String
    public var timeZone: String
    public var voice: String?

    public init(id: Int, name: String, role: String, locale: String, timeZone: String, voice: String?) {
        self.id = id
        self.name = name
        self.role = role
        self.locale = locale
        self.timeZone = timeZone
        self.voice = voice
    }
}

/// The fields `PATCH /api/me` changes. Fields left `nil` are not sent.
public struct ProfileUpdate: Encodable, Equatable, Sendable {
    public var name: String?
    public var locale: String?
    public var timeZone: String?
    public var voice: String?

    public init(name: String? = nil, locale: String? = nil, timeZone: String? = nil, voice: String? = nil) {
        self.name = name
        self.locale = locale
        self.timeZone = timeZone
        self.voice = voice
    }
}

public enum ServerHealth: Equatable, Sendable {
    case ok
    /// A model server or the voice worker is down.
    case degraded
}

public enum APIError: Error, Equatable, Sendable {
    /// `POST /api/pair` refused the code: wrong, expired or already used.
    case invalidCode
    /// The device token is missing, revoked or its user was deleted: pair again.
    case unauthorized
    /// No answer from the server: offline, Tailscale off, or a wrong address.
    case unreachable
    /// Any other error answer. `code` is the error code of docs/api.md, if the body had one.
    case server(status: Int, code: String?)
    /// An answer the app cannot read.
    case malformedResponse
    /// The caller stopped waiting, such as when a screen closed.
    case cancelled
    /// The request body could not be encoded.
    case invalidRequest
}

/// The HTTP API of docs/api.md over `URLSession`.
public struct APIClient: Sendable {
    public let baseURL: URL
    public let token: String?
    let session: URLSession

    #if os(iOS)
        static let platform = "ios"
    #else
        static let platform = "macos"
    #endif

    public init(baseURL: URL, token: String? = nil, session: URLSession = .shared) {
        self.baseURL = baseURL
        self.token = token
        self.session = session
    }

    public struct Paired: Decodable, Sendable {
        public let token: String
        public let user: LumiUser
    }

    /// Exchanges a pairing code for this device's token.
    public func pair(code: String, deviceName: String) async throws(APIError) -> Paired {
        let body = ["code": code, "deviceName": deviceName, "platform": Self.platform]
        do {
            return try await send("POST", "/api/pair", body: body, authorized: false)
        } catch .server(401, _) {
            throw .invalidCode
        }
    }

    public func me() async throws(APIError) -> LumiUser {
        try await send("GET", "/api/me")
    }

    public func updateMe(_ update: ProfileUpdate) async throws(APIError) -> LumiUser {
        try await send("PATCH", "/api/me", body: update)
    }

    public func health() async throws(APIError) -> ServerHealth {
        let request = try request("GET", "/api/health", authorized: false)
        let (data, response) = try await load(request)
        struct Health: Decodable { let status: String }
        switch (response.statusCode, try? JSONDecoder().decode(Health.self, from: data).status) {
        case (200, "ok"): return .ok
        case (503, "degraded"): return .degraded
        case (200..<300, _): throw .malformedResponse
        default: throw error(response.statusCode, data, request)
        }
    }

    /// POSTs `body` and returns the server-sent events of the answer, such as the chat stream. An error answer throws
    /// before any event.
    public func events(path: String, body: some Encodable & Sendable) async throws(APIError)
        -> ServerSentEvents<URLSession.AsyncBytes>
    {
        var request = try request("POST", path, body: body)
        request.setValue("text/event-stream", forHTTPHeaderField: "Accept")
        let bytes: URLSession.AsyncBytes
        let response: URLResponse
        do {
            (bytes, response) = try await session.bytes(for: request, delegate: NoRedirects.shared)
        } catch {
            throw Self.transportError(error)
        }
        guard let http = response as? HTTPURLResponse, !(300..<400).contains(http.statusCode) else {
            throw .malformedResponse
        }
        guard (200..<300).contains(http.statusCode) else {
            var data = Data()
            do {
                for try await byte in bytes { data.append(byte) }
            } catch {}
            throw self.error(http.statusCode, data, request)
        }
        return ServerSentEvents(bytes: bytes)
    }

    func send<Result: Decodable>(
        _ method: String, _ path: String, query: [URLQueryItem] = [],
        body: (some Encodable & Sendable)? = nil as Never?,
        authorized: Bool = true
    ) async throws(APIError) -> Result {
        let data = try await perform(method, path, query: query, body: body, authorized: authorized)
        do {
            return try Self.decoder.decode(Result.self, from: data)
        } catch {
            throw .malformedResponse
        }
    }

    /// Sends a request and returns the body of a successful answer, such as the empty one of a `204`.
    @discardableResult
    func perform(
        _ method: String, _ path: String, query: [URLQueryItem] = [],
        body: (some Encodable & Sendable)? = nil as Never?,
        authorized: Bool = true
    ) async throws(APIError) -> Data {
        var request = try request(method, path, body: body, authorized: authorized)
        if !query.isEmpty { request.url?.append(queryItems: query) }
        let (data, response) = try await load(request)
        guard (200..<300).contains(response.statusCode) else { throw error(response.statusCode, data, request) }
        return data
    }

    /// Times are ISO 8601 in UTC, with milliseconds as JavaScript writes them.
    static let decoder: JSONDecoder = {
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .custom { decoder in
            let text = try decoder.singleValueContainer().decode(String.self)
            let withMilliseconds = Date.ISO8601FormatStyle(includingFractionalSeconds: true)
            if let date = (try? withMilliseconds.parse(text)) ?? (try? Date.ISO8601FormatStyle().parse(text)) {
                return date
            }
            throw DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath, debugDescription: "Not a date"))
        }
        return decoder
    }()

    /// `authorized: false` for the public routes, which never get the token.
    private func request(
        _ method: String, _ path: String, body: (some Encodable)? = nil as Never?, authorized: Bool = true
    ) throws(APIError) -> URLRequest {
        var request = URLRequest(url: baseURL.appending(path: path))
        request.httpMethod = method
        if authorized, let token { request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        if let body {
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            do {
                request.httpBody = try JSONEncoder().encode(body)
            } catch {
                throw .invalidRequest
            }
        }
        return request
    }

    private func load(_ request: URLRequest) async throws(APIError) -> (Data, HTTPURLResponse) {
        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await session.data(for: request, delegate: NoRedirects.shared)
        } catch {
            throw Self.transportError(error)
        }
        // A redirect is refused, so its 3xx arrives here: Lumi's API never redirects.
        guard let http = response as? HTTPURLResponse, !(300..<400).contains(http.statusCode) else {
            throw .malformedResponse
        }
        return (data, http)
    }

    /// A 401 is `.unauthorized` only for a request that carried the token; on a public route it says nothing about it.
    private func error(_ status: Int, _ data: Data, _ request: URLRequest) -> APIError {
        struct Body: Decodable {
            struct Detail: Decodable { let code: String }
            let error: Detail
        }
        if status == 401, request.value(forHTTPHeaderField: "Authorization") != nil { return .unauthorized }
        return .server(status: status, code: try? JSONDecoder().decode(Body.self, from: data).error.code)
    }

    /// Any failure before an answer means the server could not be reached, unless the caller cancelled.
    private static func transportError(_ error: any Error) -> APIError {
        if error is CancellationError || (error as? URLError)?.code == .cancelled { return .cancelled }
        return .unreachable
    }
}

/// Refuses every redirect: following one would send the pairing code or the token to another server.
final class NoRedirects: NSObject, URLSessionTaskDelegate, Sendable {
    static let shared = NoRedirects()

    func urlSession(
        _ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest
    ) async -> URLRequest? {
        nil
    }
}
