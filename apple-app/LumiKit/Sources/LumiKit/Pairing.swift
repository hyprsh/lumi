import Foundation

public enum PairingError: Error, Equatable, Sendable {
    case notAPairingLink
    case invalidServer
    case invalidCode
    case needsHTTPS
}

/// The server address and one-time code of a pairing (docs/api.md): from a `lumi://pair?server=…&code=…` link, or
/// typed by hand.
public struct Pairing: Equatable, Sendable {
    public let server: URL
    public let code: String

    /// The alphabet and length of the server's codes (server/src/auth.ts): no I, L, O, U, 0 or 1.
    static let codeAlphabet = Set("ABCDEFGHJKMNPQRSTVWXYZ23456789")
    static let codeLength = 10

    public init(link: URL) throws(PairingError) {
        guard link.scheme?.lowercased() == "lumi", link.host()?.lowercased() == "pair",
            let items = URLComponents(url: link, resolvingAgainstBaseURL: false)?.queryItems,
            let server = items.first(where: { $0.name == "server" })?.value,
            let code = items.first(where: { $0.name == "code" })?.value
        else { throw .notAPairingLink }
        try self.init(server: server, code: code)
    }

    public init(server: String, code: String) throws(PairingError) {
        self.server = try Self.serverURL(server)
        // The server ignores case, spaces and dashes (server/src/auth.ts), so a typed code may have them.
        let normalized = code.uppercased().filter { !$0.isWhitespace && $0 != "-" }
        guard normalized.count == Self.codeLength, normalized.allSatisfy(Self.codeAlphabet.contains) else {
            throw .invalidCode
        }
        self.code = normalized
    }

    /// The server's base URL from a typed address: `https://` when no scheme is given, no trailing slash. Plain
    /// `http` only inside the home network, because App Transport Security lets local addresses through unencrypted.
    public static func serverURL(_ address: String) throws(PairingError) -> URL {
        var text = address.trimmingCharacters(in: .whitespacesAndNewlines)
        if !text.contains("://") { text = "https://" + text }
        guard var components = URLComponents(string: text),
            let scheme = components.scheme?.lowercased(), scheme == "https" || scheme == "http",
            let host = components.host, !host.isEmpty,
            components.query == nil, components.fragment == nil, components.user == nil, components.password == nil,
            (1...65535).contains(components.port ?? 443)
        else { throw .invalidServer }
        if scheme == "http", !isHomeNetwork(host) { throw .needsHTTPS }
        components.scheme = scheme
        let path = components.path
        if let last = path.lastIndex(where: { $0 != "/" }) {
            components.path = String(path[...last])
        } else {
            components.path = ""
        }
        guard let url = components.url else { throw .invalidServer }
        return url
    }

    /// Loopback, private and link-local addresses, Tailscale's 100.64/10, `.local` names and names without a dot. A
    /// host in any numeric IPv4 spelling (`127.1`, `0x7f.0.0.1`, `2130706433`) is judged by the address it is, never
    /// as a name; a bracketed host is judged as IPv6 without its zone, and refused when it does not parse.
    static func isHomeNetwork(_ host: String) -> Bool {
        let host = host.lowercased()
        if host.hasPrefix("[") || host.contains(":") {
            let address =
                host.trimmingCharacters(in: CharacterSet(charactersIn: "[]"))
                .split(separator: "%", maxSplits: 1, omittingEmptySubsequences: false).first.map(String.init) ?? ""
            var v6 = in6_addr()
            guard inet_pton(AF_INET6, address, &v6) == 1 else { return false }
            let a = withUnsafeBytes(of: v6) { Array($0) }
            let loopback = a.dropLast().allSatisfy { $0 == 0 } && a[15] == 1
            return loopback || (a[0] == 0xFE && a[1] & 0xC0 == 0x80) || a[0] & 0xFE == 0xFC
        }
        var v4 = in_addr()
        if inet_aton(host, &v4) == 1 {
            let a = withUnsafeBytes(of: v4) { Array($0) }
            return a[0] == 127 || a[0] == 10 || (a[0] == 172 && (16...31).contains(a[1]))
                || (a[0] == 192 && a[1] == 168) || (a[0] == 169 && a[1] == 254)
                || (a[0] == 100 && (64...127).contains(a[1]))
        }
        return host.hasSuffix(".local") || !host.contains(".")
    }
}
