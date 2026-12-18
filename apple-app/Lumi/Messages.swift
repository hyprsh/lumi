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
        case APIError.server(403, _):
            String(localized: "You’re not allowed to do this.")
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

/// An `error` of the voice socket, by its code (docs/api.md#voice-socket).
func voiceErrorMessage(_ code: String) -> String {
    switch code {
    case "llm_unavailable": String(localized: "Lumi couldn’t answer just now. Try again in a moment.")
    case "llm_timeout": String(localized: "Lumi took too long to answer. Try again.")
    case "tool_limit": String(localized: "Lumi needed too many steps for this. Try asking more simply.")
    case "reply_running": String(localized: "Lumi is still answering in this chat. Ask again when the answer is there.")
    case "voice_unavailable": String(localized: "Lumi can’t listen right now. Try again later.")
    case "not_found": String(localized: "This chat was deleted. Start Again begins a new one.")
    default: String(localized: "Something went wrong. Try again.")
    }
}

extension TalkModel.EndReason {
    /// Why Talk stopped, in plain words.
    var userMessage: String {
        switch self {
        case .interrupted: String(localized: "Talk ended because of a call or another app.")
        case .audioFailed: String(localized: "Talk ended because the microphone or speaker was not available.")
        case .microphoneDenied: String(localized: "Lumi can’t hear you. Allow the microphone in Settings.")
        case .closed: String(localized: "Talk ended, maybe because you started talking on another device.")
        case .failed(let code): voiceErrorMessage(code)
        case .unauthorized: APIError.unauthorized.userMessage
        }
    }
}
