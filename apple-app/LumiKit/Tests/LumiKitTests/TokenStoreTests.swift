import Foundation
import Testing

@testable import LumiKit

struct TokenStoreTests {
    let credentials = Credentials(server: URL(string: "https://lumi.example.ts.net")!, token: "device-token")

    @Test func memoryStoreSavesEditsAndDeletes() throws {
        let store = MemoryTokenStore()
        #expect(try store.load() == nil)
        try store.save(credentials)
        #expect(try store.load() == credentials)

        var moved = credentials
        moved.server = URL(string: "https://lumi.example.com")!
        try store.save(moved)
        #expect(try store.load() == moved)

        try store.delete()
        #expect(try store.load() == nil)
        try store.delete()
    }

    @Test func credentialsRoundTripThroughJSON() throws {
        let data = try JSONEncoder().encode(credentials)
        #expect(try JSONDecoder().decode(Credentials.self, from: data) == credentials)
    }
}
