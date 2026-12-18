import LumiKit
import SwiftUI

extension Error {
    /// What went wrong, in plain words for the user.
    var userMessage: String {
        switch self as any Error {
        case PairingError.notAPairingLink:
            String(localized: "This isn’t a Lumi pairing code.")
        case PairingError.invalidServer:
            String(localized: "Enter the server address from your admin, such as lumi.example.ts.net.")
        case PairingError.needsHTTPS:
            String(localized: "This address needs https.")
        case PairingError.invalidCode:
            String(localized: "A code has 10 letters and digits. Check it and try again.")
        case APIError.invalidCode:
            String(localized: "This code is wrong or has expired. Ask your admin for a new one.")
        case APIError.unreachable:
            String(localized: "Lumi can’t reach the server. Check that Tailscale is on and connected.")
        case APIError.unauthorized:
            String(localized: "The server no longer accepts this iPhone. Ask your admin for a new code.")
        case APIError.server(_, "reply_running"):
            String(localized: "Lumi is still answering in this chat. Send again when the answer is there.")
        case APIError.server(_, "changed"):
            String(localized: "This memory has changed since then, so Lumi left it as it is.")
        case APIError.server(_, "too_many_attempts"):
            String(localized: "Too many tries. Wait a minute, then try again.")
        case APIError.server(let status, _):
            String(localized: "The server had a problem (error \(status)). Try again later.")
        case APIError.malformedResponse:
            String(localized: "The server sent an answer Lumi can’t read. Check the server address.")
        case is KeychainError:
            String(localized: "Lumi couldn’t use the secure storage on this iPhone. Restart it and try again.")
        default:
            String(localized: "Something went wrong. Try again.")
        }
    }
}
