import Foundation
import Security
import Synchronization

/// What pairing gives a device: the server's base URL and the device token. Neither changes until the next pairing.
public struct Credentials: Codable, Equatable, Sendable {
    public var server: URL
    public var token: String

    public init(server: URL, token: String) {
        self.server = server
        self.token = token
    }
}

public protocol TokenStore: Sendable {
    func load() throws -> Credentials?
    func save(_ credentials: Credentials) throws
    func delete() throws
}

/// For tests and previews.
public final class MemoryTokenStore: TokenStore {
    private let credentials = Mutex<Credentials?>(nil)

    public init(_ credentials: Credentials? = nil) {
        self.credentials.withLock { $0 = credentials }
    }

    public func load() throws -> Credentials? { credentials.withLock { $0 } }
    public func save(_ credentials: Credentials) throws { self.credentials.withLock { $0 = credentials } }
    public func delete() throws { credentials.withLock { $0 = nil } }
}

public struct KeychainError: Error, Equatable {
    public let status: OSStatus
}

/// One generic password item holding the credentials as JSON. Readable after the first unlock, so the notification
/// extension can use it while the phone is locked, and never moved to another device by a backup, because the token
/// belongs to this device. Without `accessGroup` the item goes to the first group of the app's
/// `keychain-access-groups` entitlement, which the app and its extensions share.
public struct KeychainTokenStore: TokenStore {
    let service: String
    let accessGroup: String?

    public init(service: String = "sh.hypr.lumi", accessGroup: String? = nil) {
        self.service = service
        self.accessGroup = accessGroup
    }

    private var query: [String: Any] {
        var query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: "device",
            kSecUseDataProtectionKeychain as String: true,
        ]
        if let accessGroup { query[kSecAttrAccessGroup as String] = accessGroup }
        return query
    }

    public func load() throws -> Credentials? {
        var query = query
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: AnyObject?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let data = result as? Data else { throw KeychainError(status: status) }
        return try JSONDecoder().decode(Credentials.self, from: data)
    }

    public func save(_ credentials: Credentials) throws {
        let data = try JSONEncoder().encode(credentials)
        let attributes: [String: Any] = [
            kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        ]
        var status = SecItemUpdate(query as CFDictionary, attributes as CFDictionary)
        if status == errSecItemNotFound {
            status = SecItemAdd(query.merging(attributes) { $1 } as CFDictionary, nil)
        }
        guard status == errSecSuccess else { throw KeychainError(status: status) }
    }

    public func delete() throws {
        let status = SecItemDelete(query as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else { throw KeychainError(status: status) }
    }
}
