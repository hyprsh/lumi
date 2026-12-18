import Foundation
import Testing

@testable import LumiKit

struct APIClientTests {
    let userJSON = #"{"id":1,"name":"Alex","role":"admin","locale":"en-US","timeZone":"Europe/Berlin","voice":null}"#
    let user = LumiUser(id: 1, name: "Alex", role: "admin", locale: "en-US", timeZone: "Europe/Berlin", voice: nil)

    func client(token: String? = "device-token", _ reply: @escaping @Sendable (URLRequest) -> StubProtocol.Reply)
        -> APIClient
    {
        APIClient(baseURL: StubProtocol.baseURL(reply), token: token, session: StubProtocol.session)
    }

    @Test func pairsAndSendsTheCodeAndDevice() async throws {
        let json = userJSON
        let api = client(token: nil) { _ in .response(status: 200, body: #"{"token":"abc","user":\#(json)}"#) }
        let paired = try await api.pair(code: "ABCDEFGH23", deviceName: "Test Phone")
        #expect(paired.token == "abc")
        #expect(paired.user == user)

        let request = try #require(StubProtocol.requests(to: api.baseURL).first)
        #expect(request.httpMethod == "POST")
        #expect(request.url?.path() == "/api/pair")
        #expect(request.value(forHTTPHeaderField: "Content-Type") == "application/json")
        #expect(request.value(forHTTPHeaderField: "Authorization") == nil)
        let body = try JSONSerialization.jsonObject(with: try #require(request.httpBody)) as? [String: String]
        #expect(body == ["code": "ABCDEFGH23", "deviceName": "Test Phone", "platform": APIClient.platform])
    }

    // The server answers a wrong and an expired code the same way (server/src/routes.ts).
    @Test(arguments: ["wrong", "expired"])
    func aRefusedCodeIsInvalidCode(_ kind: String) async {
        let api = client(token: nil) { _ in
            .response(status: 401, body: #"{"error":{"code":"unauthorized","message":"Invalid or expired code"}}"#)
        }
        await #expect(throws: APIError.invalidCode) { try await api.pair(code: "ABCDEFGH23", deviceName: "Phone") }
    }

    @Test func tooManyAttemptsKeepsTheServerCode() async {
        let api = client(token: nil) { _ in
            .response(status: 429, body: #"{"error":{"code":"too_many_attempts","message":"Too many attempts"}}"#)
        }
        await #expect(throws: APIError.server(status: 429, code: "too_many_attempts")) {
            try await api.pair(code: "ABCDEFGH23", deviceName: "Phone")
        }
    }

    @Test func loadsTheProfileWithTheToken() async throws {
        let json = userJSON
        let api = client { _ in .response(status: 200, body: json) }
        #expect(try await api.me() == user)
        let request = try #require(StubProtocol.requests(to: api.baseURL).first)
        #expect(request.httpMethod == "GET")
        #expect(request.url?.path() == "/api/me")
        #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer device-token")
    }

    @Test func updatesOnlyTheGivenFields() async throws {
        let json = userJSON.replacingOccurrences(of: "Alex", with: "Sam")
        let api = client { _ in .response(status: 200, body: json) }
        #expect(try await api.updateMe(ProfileUpdate(name: "Sam")).name == "Sam")
        let request = try #require(StubProtocol.requests(to: api.baseURL).first)
        #expect(request.httpMethod == "PATCH")
        #expect(request.url?.path() == "/api/me")
        #expect(String(decoding: try #require(request.httpBody), as: UTF8.self) == #"{"name":"Sam"}"#)
    }

    @Test func aRefusedTokenIsUnauthorized() async {
        let api = client { _ in
            .response(status: 401, body: #"{"error":{"code":"unauthorized","message":"Missing or invalid token"}}"#)
        }
        await #expect(throws: APIError.unauthorized) { try await api.me() }
    }

    @Test(arguments: [URLError.Code.cannotConnectToHost, .cannotFindHost, .timedOut, .notConnectedToInternet])
    func networkFailuresAreUnreachable(_ code: URLError.Code) async {
        let api = client { _ in .failure(code) }
        await #expect(throws: APIError.unreachable) { try await api.me() }
    }

    @Test func aServerErrorKeepsStatusAndCode() async {
        let api = client { _ in .response(status: 500, body: #"{"error":{"code":"internal","message":"Boom"}}"#) }
        await #expect(throws: APIError.server(status: 500, code: "internal")) { try await api.me() }
    }

    @Test func aServerErrorWithoutJSONStillHasItsStatus() async {
        let api = client { _ in .response(status: 502, body: "Bad Gateway", contentType: "text/plain") }
        await #expect(throws: APIError.server(status: 502, code: nil)) { try await api.me() }
    }

    @Test(arguments: ["{", #"{"id":"one"}"#, ""])
    func malformedJSONIsMalformedResponse(_ body: String) async {
        let api = client { _ in .response(status: 200, body: body) }
        await #expect(throws: APIError.malformedResponse) { try await api.me() }
    }

    @Test func healthIsOkOrDegraded() async throws {
        let ok = client(token: nil) { _ in .response(status: 200, body: #"{"status":"ok"}"#) }
        #expect(try await ok.health() == .ok)
        let degraded = client(token: nil) { _ in .response(status: 503, body: #"{"status":"degraded"}"#) }
        #expect(try await degraded.health() == .degraded)
        let down = client(token: nil) { _ in .failure(.cannotConnectToHost) }
        await #expect(throws: APIError.unreachable) { try await down.health() }
    }

    // Public routes never get the token, even from a client that has one.
    @Test func healthAndPairSendNoToken() async throws {
        let json = userJSON
        let api = client(token: "device-token") { request in
            request.url?.path() == "/api/health"
                ? .response(status: 200, body: #"{"status":"ok"}"#)
                : .response(status: 200, body: #"{"token":"abc","user":\#(json)}"#)
        }
        _ = try await api.health()
        _ = try await api.pair(code: "ABCDEFGH23", deviceName: "Phone")
        let requests = StubProtocol.requests(to: api.baseURL)
        #expect(requests.count == 2)
        #expect(requests.allSatisfy { $0.value(forHTTPHeaderField: "Authorization") == nil })
    }

    @Test func a503WithoutTheHealthBodyIsAServerError() async {
        let api = client(token: nil) { _ in
            .response(status: 503, body: "Service Unavailable", contentType: "text/plain")
        }
        await #expect(throws: APIError.server(status: 503, code: nil)) { try await api.health() }
    }

    // Leaving a screen cancels its requests; that is not "can't reach the server".
    @Test func aCancelledRequestIsCancelledNotUnreachable() async {
        let api = client { _ in .failure(.cancelled) }
        await #expect(throws: APIError.cancelled) { try await api.me() }

        let slow = client { _ in .response(status: 200, body: "{}", delay: 5) }
        let task = Task { try await slow.me() }
        while StubProtocol.requests(to: slow.baseURL).isEmpty { try? await Task.sleep(for: .milliseconds(5)) }
        task.cancel()
        await #expect(throws: APIError.cancelled) { try await task.value }
    }

    // Lumi's API never redirects; following one would send the code or the token to another server.
    @Test func aRedirectIsNeverFollowed() async throws {
        let json = userJSON
        let other = StubProtocol.baseURL { _ in .response(status: 200, body: #"{"token":"abc","user":\#(json)}"#) }
        let api = client(token: "device-token") { request in
            .redirect(to: other.appending(path: request.url!.path()))
        }
        await #expect(throws: APIError.malformedResponse) {
            try await api.pair(code: "ABCDEFGH23", deviceName: "Phone")
        }
        await #expect(throws: APIError.malformedResponse) { try await api.me() }
        await #expect(throws: APIError.malformedResponse) {
            _ = try await api.events(path: "/api/chat", body: ["text": "Hello"])
        }
        #expect(StubProtocol.requests(to: api.baseURL).count == 3)
        #expect(StubProtocol.requests(to: other).isEmpty)
    }

    // Only a request that carried the token can learn that the token is refused.
    @Test func a401OnAPublicRouteIsNotUnauthorized() async {
        let api = client(token: "device-token") { _ in
            .response(status: 401, body: #"{"error":{"code":"unauthorized","message":"x"}}"#)
        }
        await #expect(throws: APIError.server(status: 401, code: "unauthorized")) { try await api.health() }
    }

    @Test func streamsServerSentEvents() async throws {
        let stream =
            "event: start\ndata: {\"responseId\":7}\n\n: keep-alive\n\nevent: delta\ndata: {\"text\":\"Hi\"}\n\n"
        let api = client { _ in .response(status: 200, body: stream, contentType: "text/event-stream") }
        var events: [ServerSentEvent] = []
        for try await event in try await api.events(path: "/api/chat", body: ["text": "Hello"]) {
            events.append(event)
        }
        #expect(
            events == [
                ServerSentEvent(event: "start", data: #"{"responseId":7}"#),
                ServerSentEvent(event: "delta", data: #"{"text":"Hi"}"#),
            ])
        let request = try #require(StubProtocol.requests(to: api.baseURL).first)
        #expect(request.httpMethod == "POST")
        #expect(request.value(forHTTPHeaderField: "Accept") == "text/event-stream")
        #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer device-token")
    }

    @Test func aRefusedStreamThrowsBeforeAnyEvent() async {
        let api = client { _ in
            .response(status: 409, body: #"{"error":{"code":"reply_running","message":"A reply is running"}}"#)
        }
        await #expect(throws: APIError.server(status: 409, code: "reply_running")) {
            _ = try await api.events(path: "/api/chat", body: ["text": "Hello"])
        }
    }
}
