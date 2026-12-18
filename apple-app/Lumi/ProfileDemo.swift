#if DEBUG
    import Foundation
    import LumiKit
    import SwiftUI

    /// Shows Profile in the simulator without a server, for screenshots: launch a debug build with `-profileDemo
    /// <scenario>`. The real models load from a stand-in server in this process. Debug builds only. All people,
    /// devices and codes are invented.
    nonisolated enum ProfileDemo: String {
        /// Profile as a member, as an admin, this iPhone's device page, the add sheet, a member added without a code, a
        /// member's page, the question before removing them, their pairing code (`codeEnd` scrolled to its end, for the
        /// largest text size), and a code that has expired.
        case member, admin, thisPhone, add, addNoCode, page, remove, code, codeEnd, expired

        static var current: ProfileDemo? {
            UserDefaults.standard.string(forKey: "profileDemo").flatMap(ProfileDemo.init)
        }

        static let ben = LumiUser(
            id: 3, name: "Ben", role: "member", locale: "de-CH", timeZone: "Europe/Zurich", voice: nil)

        @MainActor static func device() -> DeviceSession {
            let configuration = URLSessionConfiguration.ephemeral
            configuration.protocolClasses = [DemoProfileServer.self]
            return DeviceSession(
                store: MemoryTokenStore(Credentials(server: URL(string: "https://lumi.example")!, token: "demo")),
                deviceName: "Demo iPhone", urlSession: URLSession(configuration: configuration))
        }

        var path: [HomeView.Route] {
            switch self {
            case .member, .admin, .thisPhone, .add, .addNoCode: [.profile]
            case .page, .remove, .code, .codeEnd, .expired: [.profile, .member(Self.ben, adminId: 1)]
            }
        }

        /// Asks the scenario's question or shows its code once the member's page is there.
        @MainActor func present(model: MemberModel, code: Binding<PairingCode?>) async {
            switch self {
            case .remove: await model.askRemoval()
            case .code, .codeEnd, .expired: code.wrappedValue = await model.pairingCode()
            default: break
            }
        }

        static func user(_ id: Int, _ name: String, _ role: String, voice: String? = nil) -> [String: Any?] {
            ["id": id, "name": name, "role": role, "locale": "de-CH", "timeZone": "Europe/Zurich", "voice": voice]
        }

        /// Id, name, platform, hours since last use; the first row is the device that asks when `current` is set.
        static func devices(_ rows: [(Int, String, String, Double?)], current: Bool = false) -> [[String: Any?]] {
            let formatter = ISO8601DateFormatter()
            formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
            return rows.enumerated().map { index, row in
                let (id, name, platform, hoursAgo) = row
                return [
                    "id": id, "name": name, "platform": platform,
                    "lastSeenAt": hoursAgo.map { formatter.string(from: .now.addingTimeInterval(-$0 * 3600)) },
                    "current": current && index == 0,
                ]
            }
        }

        /// The answer to a request, as the server would give it.
        static func answer(_ method: String, _ path: String, body: Data?) -> (Int, Any) {
            let admin = current != .member
            switch (method, path) {
            case ("GET", "/api/health"): return (200, ["status": "ok"])
            case ("GET", "/api/me"):
                return (200, admin ? user(1, "Alex", "admin", voice: "jane") : user(3, "Ben", "member"))
            case ("GET", "/api/devices"):
                return (
                    200,
                    admin
                        ? devices(
                            [
                                (1, "Alex’s iPhone", "ios", 0.02), (2, "Kitchen iPad", "ios", 26),
                                (4, "Office Mac", "macos", 120),
                            ], current: true)
                        : devices([(5, "Ben’s iPhone", "ios", 0.02), (6, "Old iPod", "unknown", nil)], current: true)
                )
            case ("GET", "/api/users"):
                return (200, [user(1, "Alex", "admin"), user(2, "Mia", "member"), user(3, "Ben", "member")])
            case ("POST", "/api/users"):
                let name = (try? JSONSerialization.jsonObject(with: body ?? Data()) as? [String: Any])?["name"]
                return (201, user(9, name as? String ?? "", "member"))
            case ("GET", "/api/users/3/devices"):
                return (200, devices([(5, "Ben’s iPhone", "ios", 3), (6, "Old iPod", "unknown", nil)]))
            case ("GET", "/api/users/3/deletion"):
                return (200, ["privateMemories": 3, "familyMemories": 4, "conversations": 12, "devices": 2])
            case ("POST", _) where path.hasSuffix("/pairing-codes") && current == .addNoCode:
                return (500, ["error": ["code": "internal", "message": "Internal error"]])
            case ("POST", _) where path.hasSuffix("/pairing-codes"):
                let formatter = ISO8601DateFormatter()
                formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
                return (
                    201,
                    [
                        "code": "K7MP2QXR9T",
                        "expiresAt": formatter.string(
                            from: .now.addingTimeInterval(current == .expired ? -60 : 15 * 60)),
                        "url": "lumi://pair?server=https%3A%2F%2Flumi.example&code=K7MP2QXR9T",
                    ]
                )
            case ("PATCH", "/api/me"): return (200, user(1, "Alex", "admin", voice: "jane"))
            default: return (404, ["error": ["code": "not_found", "message": "Not found"]])
            }
        }
    }

    nonisolated final class DemoProfileServer: URLProtocol {
        override class func canInit(with request: URLRequest) -> Bool { true }
        override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
        override func stopLoading() {}

        /// URLSession moves the body into a stream before a protocol sees it.
        private func body(of request: URLRequest) -> Data? {
            guard let stream = request.httpBodyStream else { return request.httpBody }
            stream.open()
            defer { stream.close() }
            var data = Data()
            var buffer = [UInt8](repeating: 0, count: 1024)
            while stream.hasBytesAvailable {
                let count = stream.read(&buffer, maxLength: buffer.count)
                if count <= 0 { break }
                data.append(buffer, count: count)
            }
            return data
        }

        override func startLoading() {
            let url = request.url!
            let (status, value) =
                request.httpMethod == "DELETE"
                ? (204, [String: Any]())
                : ProfileDemo.answer(request.httpMethod ?? "GET", url.path(), body: body(of: request))
            let body = status == 204 ? Data() : try! JSONSerialization.data(withJSONObject: value)
            let response = HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: nil)!
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: body)
            client?.urlProtocolDidFinishLoading(self)
        }
    }
#endif
