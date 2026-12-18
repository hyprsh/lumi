import Foundation
import LumiKit
import Testing

/// The Keychain store, in the simulator inside the app, because the Keychain needs the app's entitlements. Uses its
/// own service so a paired simulator stays paired.
@MainActor
struct KeychainTokenStoreTests {
    let store = KeychainTokenStore(service: "sh.hypr.lumi.tests")
    let credentials = Credentials(server: URL(string: "https://lumi.example.ts.net")!, token: "device-token")

    @Test func savesEditsAndDeletes() throws {
        try store.delete()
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

    // After first unlock, never restored to another device, and in the group shared with the extensions.
    @Test func theItemIsAvailableAfterFirstUnlockOnThisDeviceInTheSharedGroup() throws {
        try store.save(credentials)
        defer { try? store.delete() }
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: "sh.hypr.lumi.tests",
            kSecUseDataProtectionKeychain as String: true,
            kSecReturnAttributes as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var result: AnyObject?
        #expect(SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess)
        let attributes = try #require(result as? [String: Any])
        #expect(
            attributes[kSecAttrAccessible as String] as? String == kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
                as String)
        // The team prefix is empty in an unsigned simulator build and the team ID on a phone.
        let group = try #require(attributes[kSecAttrAccessGroup as String] as? String)
        #expect(group == "sh.hypr.lumi.shared" || group.hasSuffix(".sh.hypr.lumi.shared"))
    }

    @Test func aSecondStoreSeesTheSameItem() throws {
        let service = "sh.hypr.lumi.tests.second"
        try KeychainTokenStore(service: service).save(credentials)
        #expect(try KeychainTokenStore(service: service).load() == credentials)
        try KeychainTokenStore(service: service).delete()
    }
}
