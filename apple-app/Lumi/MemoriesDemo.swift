#if DEBUG
    import Foundation
    import LumiKit
    import SwiftUI

    /// Shows the Memories view in the simulator without a server, for screenshots: launch a debug build with
    /// `-memoriesDemo <scenario>`. The real model loads from a stand-in server in this process. Debug builds only. All
    /// content is invented.
    nonisolated enum MemoriesDemo: String {
        case home, family, `private`, search, nothing, empty, edit, share, delete, scrolled

        static var current: MemoriesDemo? {
            UserDefaults.standard.string(forKey: "memoriesDemo").flatMap(MemoriesDemo.init)
        }

        @MainActor static func device() -> DeviceSession {
            let configuration = URLSessionConfiguration.ephemeral
            configuration.protocolClasses = [DemoMemoryServer.self]
            return DeviceSession(
                store: MemoryTokenStore(Credentials(server: URL(string: "https://lumi.example")!, token: "demo")),
                deviceName: "Demo iPhone", urlSession: URLSession(configuration: configuration))
        }

        /// Sets the scenario's scope, filter, sheet or question once the screen is there.
        @MainActor func present(
            model: MemoriesModel, editing: Binding<MemoriesView.Editing?>, delete: Binding<Memory?>,
            share: Binding<MemoryWrite?>
        ) async {
            switch self {
            case .family: model.toggle("cats")
            case .private, .share: model.scope = .user
            case .search: model.searchText = "kurs"
            case .nothing: model.searchText = "zebra"
            default: break
            }
            await model.load()
            let first = model.memories?.first
            switch self {
            case .edit: editing.wrappedValue = first.map { .memory($0) }
            case .delete: delete.wrappedValue = first
            case .share: share.wrappedValue = model.memories?.first(where: \.suggestsSharing).map(MemoryWrite.share)
            default: break
            }
        }

        /// Scrolls the list to its end, to show that the scope and chips stay.
        @MainActor func scroll(model: MemoriesModel, proxy: ScrollViewProxy) async {
            guard self == .scrolled else { return }
            try? await Task.sleep(for: .seconds(1))
            guard let last = model.memories?.last?.id else { return }
            withAnimation { proxy.scrollTo(last, anchor: .bottom) }
        }

        struct Item: Encodable {
            let id: Int
            let scope: String
            var mine = true
            let content: String
            var sensitive = false
            var suggestedScope: String?
            let tags: [String]
            var createdBy: String? = "user"
            let updatedAt: String
        }

        static let items = [
            Item(
                id: 10, scope: "family", content: "The cats’ next vaccination is on June 12.",
                tags: ["cats", "health"],
                updatedAt: "2026-12-17T09:00:00.000Z"),
            Item(
                id: 9, scope: "family", mine: false, content: "Ben hat donnerstags um 16 Uhr Schwimmkurs.",
                tags: ["ben", "sport"], updatedAt: "2026-12-12T09:00:00.000Z"),
            Item(
                id: 8, scope: "family", content: "The family reorders wet food about every three weeks.",
                tags: ["cats", "shopping"], updatedAt: "2026-12-04T09:00:00.000Z"),
            Item(
                id: 7, scope: "family", mine: false, content: "Doto and Momo eat wet food twice a day.", tags: ["cats"],
                createdBy: nil, updatedAt: "2026-11-20T09:00:00.000Z"),
            Item(
                id: 6, scope: "family", mine: false, content: "Der Erste-Hilfe-Kurs ist am 14. März im Gemeindehaus.",
                tags: ["health"], updatedAt: "2026-11-02T09:00:00.000Z"),
            Item(
                id: 5, scope: "family", content: "Mia has practice on Fridays.", tags: ["mia", "sport"],
                updatedAt: "2026-10-28T09:00:00.000Z"),
            Item(
                id: 4, scope: "user", content: "The spare key is with the neighbours on the second floor.",
                suggestedScope: "family", tags: ["home"], updatedAt: "2026-12-16T09:00:00.000Z"),
            Item(
                id: 3, scope: "user", content: "My back hurts after long runs.", sensitive: true, tags: ["health"],
                updatedAt: "2026-12-10T09:00:00.000Z"),
            Item(
                id: 2, scope: "user", content: "Gift idea for Mia: a star map.", tags: ["gifts", "mia"],
                updatedAt: "2026-12-01T09:00:00.000Z"),
        ]
    }

    /// Answers the memory routes from `MemoriesDemo.items`, with the scope, tags and a plain text search applied.
    nonisolated final class DemoMemoryServer: URLProtocol {
        override class func canInit(with request: URLRequest) -> Bool { true }
        override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
        override func stopLoading() {}

        override func startLoading() {
            let url = request.url!
            let query = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
            let scope = query.first { $0.name == "scope" }?.value
            let tags = query.filter { $0.name == "tag" }.compactMap(\.value)
            let search = query.first { $0.name == "q" }?.value
            let shown = (MemoriesDemo.current == .empty ? [] : MemoriesDemo.items).filter { item in
                item.scope == scope && tags.allSatisfy(item.tags.contains)
                    && (search.map { item.content.localizedStandardContains($0) } ?? true)
            }
            let body: Data
            if url.path() == "/api/memories/tags" {
                let counts = Dictionary(shown.flatMap(\.tags).map { ($0, 1) }, uniquingKeysWith: +)
                let sorted = counts.sorted { ($1.value, $0.key) < ($0.value, $1.key) }
                struct Count: Encodable {
                    let tag: String
                    let count: Int
                }
                body = try! JSONEncoder().encode(sorted.map { Count(tag: $0.key, count: $0.value) })
            } else {
                body = try! JSONEncoder().encode(shown)
            }
            let response = HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: nil)!
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: body)
            client?.urlProtocolDidFinishLoading(self)
        }
    }
#endif
