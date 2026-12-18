#if DEBUG
    import Foundation
    import LumiKit

    /// Shows the chat list in the simulator without a server, for screenshots: launch a debug build with `-chatsDemo
    /// 1`. The dates are counted back from now, so every section shows. Debug builds only. All content is invented.
    nonisolated enum ChatsDemo {
        static var isOn: Bool { UserDefaults.standard.bool(forKey: "chatsDemo") }

        @MainActor static func device() -> DeviceSession {
            let configuration = URLSessionConfiguration.ephemeral
            configuration.protocolClasses = [DemoChatsServer.self]
            return DeviceSession(
                store: MemoryTokenStore(Credentials(server: URL(string: "https://lumi.example")!, token: "demo")),
                deviceName: "Demo iPhone", urlSession: URLSession(configuration: configuration))
        }

        struct Item: Encodable {
            let id: Int
            let title: String?
            let updatedAt: String
            let running: String? = nil
            let preview: String
        }

        /// Hours back from now, title and preview.
        static let rows: [(Int, String?, String)] = [
            (1, "Apple cake", "Ben likes apple cake, so I would take the one with cinnamon and a little less sugar."),
            (4, "Spare key", "The spare key is with the neighbours on the second floor."),
            (
                28, "Which bike shop near the park is open late on Saturdays and has a repair stand",
                "Two are open on Saturday: Wheel Works until 4 pm and Pedal Point until 2 pm, and a third one near the station stays open until 6 pm on weekdays."
            ),
            (30, nil, ""),
            (24 * 4, "Cats’ vaccination", "The next appointment is on June 12."),
            (24 * 7, "Birthday gift for Mia", "A star map would fit her new interest."),
            (24 * 12, "Train to Bern", "The 8:12 gets there at 9:05."),
            (24 * 40, "Wet food", "The family reorders about every three weeks."),
            (24 * 75, "Swimming course", "Thursdays at 4 pm."),
            (24 * 420, "Houseplants", "Water the ficus once a week."),
        ]

        static func json(now: Date = .now) -> Data {
            let formatter = ISO8601DateFormatter()
            formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
            let items = rows.map {
                Item(
                    id: $0.0, title: $0.1,
                    updatedAt: formatter.string(from: now.addingTimeInterval(-Double($0.0) * 3600)), preview: $0.2)
            }
            return try! JSONEncoder().encode(items)
        }
    }

    nonisolated final class DemoChatsServer: URLProtocol {
        override class func canInit(with request: URLRequest) -> Bool { true }
        override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
        override func stopLoading() {}

        override func startLoading() {
            let url = request.url!
            let found = url.path() == "/api/conversations"
            let response = HTTPURLResponse(
                url: url, statusCode: found ? 200 : 404, httpVersion: "HTTP/1.1", headerFields: nil)!
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: found ? ChatsDemo.json() : Data())
            client?.urlProtocolDidFinishLoading(self)
        }
    }
#endif
