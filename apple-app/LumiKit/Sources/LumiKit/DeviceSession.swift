import Foundation
import Observation

/// Whether this device is paired, and with which server. Owns pairing (one attempt at a time) and the rule for a
/// refused token. The server address cannot change while paired, because the token belongs to that one server.
@MainActor
@Observable
public final class DeviceSession {
    public private(set) var credentials: Credentials?
    public private(set) var isPairing = false
    /// Why the last pairing failed, for the screen to show.
    public var pairingError: (any Error)?
    /// Reading or deleting the stored credentials failed.
    public var storeError: (any Error)?
    /// The server refused the token, so this device was unpaired.
    public var unpairedByServer = false

    private let store: any TokenStore
    private let deviceName: String
    private let urlSession: URLSession
    /// The running or last pairing attempt; a new number makes a late result be dropped.
    private(set) var attempt: Task<Void, Never>?
    private var attemptNumber = 0

    public init(store: any TokenStore, deviceName: String, urlSession: URLSession = .shared) {
        self.store = store
        self.deviceName = deviceName
        self.urlSession = urlSession
        // Builds from before the server sent `Cache-Control: no-store` left answers in the session's cache.
        urlSession.configuration.urlCache?.removeAllCachedResponses()
        do {
            credentials = try store.load()
        } catch {
            storeError = error
        }
    }

    /// Starts pairing, unless the device is paired or an attempt is running.
    @discardableResult
    public func pair(_ pairing: Pairing) -> Int? {
        guard credentials == nil, !isPairing else { return nil }
        isPairing = true
        pairingError = nil
        unpairedByServer = false
        attemptNumber += 1
        let number = attemptNumber
        let client = APIClient(baseURL: pairing.server, session: urlSession)
        let deviceName = deviceName
        attempt = Task {
            let result: Result<APIClient.Paired, APIError>
            do throws(APIError) {
                result = .success(try await client.pair(code: pairing.code, deviceName: deviceName))
            } catch {
                result = .failure(error)
            }
            guard number == attemptNumber else { return }
            isPairing = false
            switch result {
            case .success(let paired):
                let credentials = Credentials(server: pairing.server, token: paired.token)
                do {
                    try store.save(credentials)
                    self.credentials = credentials
                } catch {
                    pairingError = error
                }
            case .failure(let error):
                pairingError = error
            }
        }
        return number
    }

    /// Drops the running attempt, or with `number` only that attempt (the one `pair` returned): a result that still
    /// arrives changes nothing.
    public func cancelPairing(_ number: Int? = nil) {
        guard isPairing, number == nil || number == attemptNumber else { return }
        attemptNumber += 1
        attempt?.cancel()
        isPairing = false
    }

    /// Removes the token from this device. The server keeps the device until an admin removes it.
    public func unpair() throws {
        cancelPairing()
        try store.delete()
        credentials = nil
    }

    /// Runs `request` with the token. A 401 unpairs, but only if the credentials are still the ones it was made with.
    public func call<Value: Sendable>(_ request: (APIClient) async throws -> Value) async throws -> Value {
        guard let used = credentials else { throw APIError.unauthorized }
        do {
            return try await request(APIClient(baseURL: used.server, token: used.token, session: urlSession))
        } catch APIError.unauthorized {
            refused(used)
            throw APIError.unauthorized
        }
    }

    /// The server refused `used`: a 401, or a voice socket that ended `.unauthorized`. Unpairs, but only if the
    /// credentials are still the ones that were refused.
    public func refused(_ used: Credentials) {
        guard credentials == used else { return }
        // The token is gone either way; when the Keychain fails, the welcome screen shows the storage error.
        credentials = nil
        do {
            try store.delete()
            unpairedByServer = true
        } catch {
            storeError = error
        }
    }

    /// `GET /api/health` of the paired server, without the token.
    public func health() async throws(APIError) -> ServerHealth {
        guard let server = credentials?.server else { throw .unauthorized }
        return try await APIClient(baseURL: server, session: urlSession).health()
    }
}
