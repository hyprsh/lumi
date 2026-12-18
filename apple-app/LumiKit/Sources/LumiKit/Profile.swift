import Foundation
import Observation

/// A device of `GET /api/devices` and `GET /api/users/:id/devices`. `platform` is what the app sent when it paired
/// (`ios`, `macos`, or `unknown`); `lastSeenAt` is nil for a device that has never called the server.
public struct PairedDevice: Decodable, Equatable, Identifiable, Sendable {
    public let id: Int
    public let name: String
    public let platform: String
    public let lastSeenAt: Date?
    /// The device whose token asked; missing from a server before the field.
    let current: Bool?

    public var isCurrent: Bool { current == true }

    public init(id: Int, name: String, platform: String, lastSeenAt: Date?, isCurrent: Bool = false) {
        self.id = id
        self.name = name
        self.platform = platform
        self.lastSeenAt = lastSeenAt
        current = isCurrent
    }
}

/// What deleting a user removes (their private memories, conversations and devices), and the family memories they
/// wrote, which stay: `GET /api/users/:id/deletion`.
public struct DeletionSummary: Decodable, Equatable, Sendable {
    public let privateMemories: Int
    public let familyMemories: Int
    public let conversations: Int
    public let devices: Int

    public init(privateMemories: Int, familyMemories: Int, conversations: Int, devices: Int) {
        self.privateMemories = privateMemories
        self.familyMemories = familyMemories
        self.conversations = conversations
        self.devices = devices
    }
}

/// A one-time code of `POST /api/users/:id/pairing-codes`. Never logged or stored: the sheet that shows it holds it.
public struct PairingCode: Decodable, Identifiable, Sendable {
    public let code: String
    public let expiresAt: Date
    public var id: String { code }
}

public enum UserRole: String, Encodable, Sendable {
    case admin, member
}

extension LumiUser: Identifiable {
    public var isAdmin: Bool { role == UserRole.admin.rawValue }
}

extension Pairing {
    /// The `lumi://pair` link the scanner and `init(link:)` read, as the server writes it (server/src/auth.ts).
    public var link: URL {
        let server = self.server.absoluteString.addingPercentEncoding(withAllowedCharacters: Self.unreserved) ?? ""
        return URL(string: "lumi://pair?server=\(server)&code=\(code)")!
    }

    /// What JavaScript's `encodeURIComponent` leaves as it is, minus `!*'()`, which no address needs.
    private static let unreserved = CharacterSet(
        charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-._~")
}

/// The Profile view: the user's language and voice, their devices, and for an admin the family. Writes run one at a
/// time; a language or voice shows at once and goes back when the server refuses it. A member never calls an admin
/// route. Requests go through `DeviceSession.call`, so a `401` unpairs.
@MainActor
@Observable
public final class ProfileModel {
    /// The languages Lumi answers and speaks in (docs/api.md: `de-CH` writes Swiss Standard German).
    public static let locales = ["de-CH", "de-DE", "en"]
    /// The Pocket TTS voices the owner chose (docs/models.md); `null` on the server is the first.
    public static let voices = ["eve", "jane", "mary"]

    public private(set) var user: LumiUser?
    /// Nil until they loaded.
    public private(set) var devices: [PairedDevice]?
    /// Every user, for an admin only.
    public private(set) var family: [LumiUser]?
    /// Why the last load failed, such as a `403` for the family. A load that succeeds clears it.
    public var loadError: (any Error)?
    /// Why the last write failed. The next write that succeeds clears it.
    public var error: (any Error)?
    /// A write runs; others wait for it.
    public private(set) var isWriting = false
    /// Counts writes, so a load that started before one drops its answer.
    private var writes = 0

    public var isAdmin: Bool { user?.isAdmin == true }
    public var voice: String { user?.voice ?? Self.voices[0] }
    /// The list, and a stored value outside it, so it shows and stays until it is changed.
    public var localeOptions: [String] { Self.options(Self.locales, user?.locale) }
    public var voiceOptions: [String] { Self.options(Self.voices, voice) }

    let device: DeviceSession

    public init(device: DeviceSession) {
        self.device = device
    }

    private static func options(_ list: [String], _ stored: String?) -> [String] {
        guard let stored, !list.contains(stored) else { return list }
        return list + [stored]
    }

    // MARK: Loading

    /// The profile and devices, then the family if the user is an admin (the role comes from the profile, so a
    /// refresh after a demotion drops the family). What loaded stays when another part fails. An answer that started
    /// before a write is dropped, so it cannot put back what the write changed.
    public func load() async {
        let number = writes
        do {
            async let me = device.call { try await $0.me() }
            async let devices = device.call { try await $0.devices() }
            // The profile counts as soon as it arrives, so a demotion shows even when the devices fail.
            let user = try await me
            guard number == writes else { return await loadAgain() }
            self.user = user
            if !user.isAdmin { family = nil }
            let list = try await devices
            guard number == writes else { return await loadAgain() }
            self.devices = thisDeviceFirst(list)
            if user.isAdmin {
                let family = try await device.call { try await $0.users() }
                guard number == writes else { return await loadAgain() }
                self.family = family
            }
            loadError = nil
        } catch {
            guard number == writes else { return await loadAgain() }
            if shows(error) { loadError = error }
        }
    }

    /// A write dropped an answer: loads again while a section would still wait for it.
    private func loadAgain() async {
        if user == nil || devices == nil || (isAdmin && family == nil) { await load() }
    }

    // MARK: Writing

    /// The language Lumi answers and speaks in. Not the interface language.
    public func setLocale(_ locale: String) async {
        guard let user, user.locale != locale else { return }
        var changed = user
        changed.locale = locale
        await save(changed, ProfileUpdate(locale: locale))
    }

    public func setVoice(_ voice: String) async {
        guard let user, self.voice != voice else { return }
        var changed = user
        changed.voice = voice
        await save(changed, ProfileUpdate(voice: voice))
    }

    /// Shows `changed` at once and puts the profile back when the server refuses it.
    private func save(_ changed: LumiUser, _ update: ProfileUpdate) async {
        guard let before = user else { return }
        let saved: LumiUser? = await write {
            user = changed
            return try await device.call { try await $0.updateMe(update) }
        }
        user = saved ?? before
    }

    /// Removes one of the user's own devices; one that is already gone counts as removed. True when it is gone.
    /// Removing this device unpairs it at once.
    public func remove(_ paired: PairedDevice) async -> Bool {
        let done: Void? = await write {
            try await goneIsDone { try await device.call { try await $0.deleteDevice(paired.id) } }
        }
        guard done != nil else { return false }
        devices?.removeAll { $0.id == paired.id }
        if paired.isCurrent { unpair(device) { self.error = $0 } }
        return true
    }

    /// Adds a family member, then asks for their pairing code at once. Nil when the member could not be added; a code
    /// that failed leaves the member added, `code` nil and the error set, so their page can ask again.
    public func addMember(name: String, role: UserRole) async -> (member: LumiUser, code: PairingCode?)? {
        let name = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard isAdmin, !name.isEmpty else { return nil }
        guard let member = await write({ try await device.call { try await $0.createUser(name: name, role: role) } })
        else { return nil }
        family?.append(member)
        let code = await write(changes: false) { try await device.call { try await $0.pairingCode(for: member.id) } }
        return (member, code)
    }

    /// Runs one write at a time; nil when another one runs or it failed. `changes: false` for a request that changes
    /// nothing shown here, such as a code: a load running meanwhile still shows.
    private func write<Value: Sendable>(changes: Bool = true, _ request: () async throws -> Value) async -> Value? {
        guard !isWriting else { return nil }
        isWriting = true
        if changes { writes += 1 }
        defer { isWriting = false }
        do {
            let value = try await request()
            error = nil
            return value
        } catch {
            if shows(error) { self.error = error }
            return nil
        }
    }
}

/// An admin's page for one family member: their devices, a pairing code, and removing them from the family after a
/// question with what goes and what stays. Shows names, roles, device names and counts, never anything they wrote.
@MainActor
@Observable
public final class MemberModel {
    public let member: LumiUser
    public private(set) var devices: [PairedDevice]?
    /// What removing the member deletes and keeps, loaded for the question; nil while it is not asked.
    public private(set) var removal: DeletionSummary?
    public var loadError: (any Error)?
    public var error: (any Error)?
    public private(set) var isWriting = false
    private var writes = 0
    /// The server refuses deleting yourself.
    public var canRemove: Bool { member.id != adminId }

    let device: DeviceSession
    private let adminId: Int

    public init(device: DeviceSession, member: LumiUser, adminId: Int) {
        self.device = device
        self.member = member
        self.adminId = adminId
    }

    /// A `403` (the admin was demoted meanwhile) drops what was shown. An answer that started before a write is dropped.
    public func load() async {
        let number = writes
        do {
            let id = member.id
            let list = try await device.call { try await $0.devices(of: id) }
            // A write dropped the answer: load again while the devices would still wait for it.
            guard number == writes else { return devices == nil ? await load() : () }
            devices = thisDeviceFirst(list)
            loadError = nil
        } catch {
            guard number == writes else { return devices == nil ? await load() : () }
            guard shows(error) else { return }
            if case .server(403, _) = error as? APIError { devices = nil }
            loadError = error
        }
    }

    /// Removes one of the member's devices, such as a lost one; one that is already gone counts as removed. True when
    /// it is gone. On the admin's own page, removing this device unpairs it at once.
    public func remove(_ paired: PairedDevice) async -> Bool {
        let id = member.id
        let done: Void? = await write {
            try await goneIsDone { try await device.call { try await $0.deleteDevice(paired.id, of: id) } }
        }
        guard done != nil else { return false }
        devices?.removeAll { $0.id == paired.id }
        if paired.isCurrent { unpair(device) { self.error = $0 } }
        return true
    }

    /// Loads what removing the member deletes and keeps; the question shows once `removal` is set.
    public func askRemoval() async {
        guard canRemove else { return }
        let id = member.id
        removal = await write(changes: false) { try await device.call { try await $0.deletionSummary(of: id) } }
    }

    public func cancelRemoval() {
        removal = nil
    }

    /// Deletes the member after the question showed `summary`. It takes the summary rather than reading `removal`,
    /// because closing the alert cancels the question before the confirm runs. A member who is already gone counts as
    /// removed. True when they are gone.
    public func confirmRemoval(_ summary: DeletionSummary) async -> Bool {
        guard canRemove else { return false }
        removal = nil
        let id = member.id
        let done: Void? = await write { try await goneIsDone { try await device.call { try await $0.deleteUser(id) } } }
        return done != nil
    }

    /// A new one-time code for the member; it replaces their older unused one. Not kept here.
    public func pairingCode() async -> PairingCode? {
        let id = member.id
        return await write(changes: false) { try await device.call { try await $0.pairingCode(for: id) } }
    }

    /// One at a time. `changes: false` for a request that changes no device, such as a code: a device load running
    /// meanwhile still shows.
    private func write<Value: Sendable>(changes: Bool = true, _ request: () async throws -> Value) async -> Value? {
        guard !isWriting else { return nil }
        isWriting = true
        if changes { writes += 1 }
        defer { isWriting = false }
        do {
            let value = try await request()
            error = nil
            return value
        } catch {
            guard shows(error) else { return nil }
            // Not allowed any more, such as after a demotion: the page shows only the error.
            if case .server(403, _) = error as? APIError {
                devices = nil
                loadError = error
            } else {
                self.error = error
            }
            return nil
        }
    }
}

/// This device first, the others in the server's order.
private func thisDeviceFirst(_ list: [PairedDevice]) -> [PairedDevice] {
    list.filter(\.isCurrent) + list.filter { !$0.isCurrent }
}

/// A delete of something that is already gone (`404`) did what it should.
@MainActor private func goneIsDone(_ request: () async throws -> Void) async throws {
    do {
        try await request()
    } catch APIError.server(404, _) {}
}

/// This device was removed on the server: unpair it now instead of at the next `401`.
@MainActor private func unpair(_ device: DeviceSession, failed: (any Error) -> Void) {
    do {
        try device.unpair()
    } catch {
        failed(error)
    }
}

/// A 401 unpaired the device inside `DeviceSession.call`, and the welcome screen replaces this one; a cancelled
/// request belongs to a screen that left. Neither is shown.
private func shows(_ error: any Error) -> Bool {
    !(error is CancellationError) && ![.cancelled, .unauthorized].contains(error as? APIError)
}

extension APIClient {
    public func devices() async throws(APIError) -> [PairedDevice] {
        try await send("GET", "/api/devices")
    }

    public func deleteDevice(_ id: Int) async throws(APIError) {
        try await perform("DELETE", "/api/devices/\(id)")
    }

    public func users() async throws(APIError) -> [LumiUser] {
        try await send("GET", "/api/users")
    }

    public func createUser(name: String, role: UserRole) async throws(APIError) -> LumiUser {
        struct Body: Encodable, Sendable {
            let name: String
            let role: UserRole
        }
        return try await send("POST", "/api/users", body: Body(name: name, role: role))
    }

    public func deleteUser(_ id: Int) async throws(APIError) {
        try await perform("DELETE", "/api/users/\(id)")
    }

    public func deletionSummary(of userId: Int) async throws(APIError) -> DeletionSummary {
        try await send("GET", "/api/users/\(userId)/deletion")
    }

    public func pairingCode(for userId: Int) async throws(APIError) -> PairingCode {
        try await send("POST", "/api/users/\(userId)/pairing-codes")
    }

    public func devices(of userId: Int) async throws(APIError) -> [PairedDevice] {
        try await send("GET", "/api/users/\(userId)/devices")
    }

    public func deleteDevice(_ id: Int, of userId: Int) async throws(APIError) {
        try await perform("DELETE", "/api/users/\(userId)/devices/\(id)")
    }
}
