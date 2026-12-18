import Foundation
import Testing

@testable import LumiKit

struct PairingTests {
    // What the server prints (server/src/auth.ts): the server address percent-encoded, a 10-character code.
    let link = URL(string: "lumi://pair?server=https%3A%2F%2Flumi.example.ts.net&code=ABCDEFGH23")!

    @Test func readsAValidLink() throws {
        let pairing = try Pairing(link: link)
        #expect(pairing.server == URL(string: "https://lumi.example.ts.net")!)
        #expect(pairing.code == "ABCDEFGH23")
    }

    @Test func manualEntryGivesTheSameValue() throws {
        #expect(try Pairing(server: "https://lumi.example.ts.net", code: "ABCDEFGH23") == Pairing(link: link))
        #expect(try Pairing(server: " lumi.example.ts.net/ ", code: "abcd-efgh 23") == Pairing(link: link))
    }

    @Test(arguments: [
        "lumi://pair?code=ABCDEFGH23",
        "lumi://pair?server=https%3A%2F%2Flumi.example.ts.net",
        "lumi://pair",
        "lumi://other?server=https%3A%2F%2Flumi.example.ts.net&code=ABCDEFGH23",
        "https://pair?server=https%3A%2F%2Flumi.example.ts.net&code=ABCDEFGH23",
        "https://lumi.example.ts.net/pair?server=https%3A%2F%2Flumi.example.ts.net&code=ABCDEFGH23",
    ])
    func rejectsLinksWithoutThePairParts(_ text: String) {
        #expect(throws: PairingError.notAPairingLink) { try Pairing(link: URL(string: text)!) }
    }

    @Test func addsHTTPSToAnAddressWithoutScheme() throws {
        let pairing = try Pairing(link: URL(string: "lumi://pair?server=lumi.example.ts.net&code=ABCDEFGH23")!)
        #expect(pairing.server == URL(string: "https://lumi.example.ts.net")!)
        #expect(try Pairing.serverURL("lumi.example.ts.net:8443") == URL(string: "https://lumi.example.ts.net:8443")!)
    }

    // Plain http only inside the home network (loopback, private and link-local ranges, Tailscale's 100.64/10,
    // .local names and names without a dot); everything else needs https.
    @Test(arguments: [
        "http://127.0.0.1:3118", "http://10.1.2.3", "http://172.16.0.1", "http://172.31.255.255", "http://192.168.1.20",
        "http://169.254.1.1", "http://100.64.0.1", "http://100.100.1.2:3000", "http://100.127.255.255",
        "http://[::1]:3000",
        "http://[fe80::1]", "http://[fd12:3456::1]", "http://lumi.local", "http://Lumi.Local:3000", "http://lumi:3000",
        "http://localhost:3000",
        // Numeric spellings are judged by the address they are: 127.0.0.1, and a zoned link-local IPv6 address.
        "http://127.1", "http://0x7f.0.0.1", "http://2130706433", "http://[fe80::1%25en0]",
    ])
    func acceptsHTTPInsideTheHomeNetwork(_ address: String) throws {
        #expect(try Pairing.serverURL(address).scheme == "http")
    }

    @Test(arguments: [
        "http://remote.example", "http://192.0.2.1", "http://8.8.8.8", "http://172.32.0.1", "http://100.128.0.1",
        "http://11.0.0.1", "http://[2001:db8::1]", "http://lumi.example.ts.net", "http://lumi.local.example.com",
        // 8.8.8.8 written as one number and in hex: not a name without a dot.
        "http://134744072", "http://0x08080808", "http://[2001:db8::1%25en0]",
        "http://172.15.255.255", "http://100.63.255.255", "http://[fe7f::1]", "http://[fec0::1]",
    ])
    func needsHTTPSOutsideTheHomeNetwork(_ address: String) {
        #expect(throws: PairingError.needsHTTPS) { try Pairing.serverURL(address) }
    }

    @Test(arguments: [
        "https://alice:secret@host.example", "https://alice@host.example", "https://host.example:0",
        "https://host.example:65536", "https://host.example#x",
    ])
    func rejectsUserInfoBadPortsAndFragments(_ address: String) {
        #expect(throws: PairingError.invalidServer) { try Pairing.serverURL(address) }
    }

    @Test func refusesABracketedHostThatIsNoIPv6Address() {
        #expect(throws: PairingError.self) { try Pairing.serverURL("http://[lumi]") }
        #expect(!Pairing.isHomeNetwork("[lumi]"))
    }

    @Test func normalisesTheScheme() throws {
        #expect(try Pairing.serverURL("HTTPS://host.example") == URL(string: "https://host.example")!)
        #expect(try Pairing.serverURL("https://host.example:65535").port == 65535)
    }

    @Test func dropsManyTrailingSlashesQuickly() throws {
        let address = "https://host.example/" + String(repeating: "/", count: 100_000)
        #expect(try Pairing.serverURL(address) == URL(string: "https://host.example")!)
    }

    @Test func dropsTrailingSlashes() throws {
        #expect(try Pairing.serverURL("https://lumi.example.ts.net/") == URL(string: "https://lumi.example.ts.net")!)
        #expect(try Pairing.serverURL("https://example.com/lumi//") == URL(string: "https://example.com/lumi")!)
    }

    @Test func ignoresExtraQueryItems() throws {
        let extra = URL(string: "lumi://pair?v=2&server=https%3A%2F%2Flumi.example.ts.net&code=ABCDEFGH23&x=y")!
        #expect(try Pairing(link: extra) == Pairing(link: link))
    }

    @Test(arguments: [
        "", "   ", "https://", "ftp://lumi.example.ts.net", "https://lumi.example.ts.net?x=1", "not a host",
    ])
    func rejectsInvalidServers(_ address: String) {
        #expect(throws: PairingError.invalidServer) { try Pairing(server: address, code: "ABCDEFGH23") }
    }

    @Test(arguments: [
        "", "ABCDEFGH2", "ABCDEFGH234",
        // Not in the server's alphabet: I, L, O, U, 0 and 1 look like other characters.
        "ABCDEFGHI2", "ABCDEFGHL2", "ABCDEFGHO2", "ABCDEFGHU2", "ABCDEFGH02", "ABCDEFGH12", "ABCDEFGH!2",
    ])
    func rejectsCodesTheServerCannotMake(_ code: String) {
        #expect(throws: PairingError.invalidCode) { try Pairing(server: "https://lumi.example.ts.net", code: code) }
    }

    @Test func acceptsEveryCharacterOfTheServerAlphabet() throws {
        for chunk in ["ABCDEFGHJK", "MNPQRSTVWX", "YZ23456789"] {
            #expect(try Pairing(server: "lumi.example.ts.net", code: chunk.lowercased()).code == chunk)
        }
    }
}
