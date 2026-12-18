import LumiKit
import SwiftUI

/// Name, language, voice, the server and its status, and unpairing. The address is not editable: the token belongs
/// to that one server, so a moved server means unpairing and pairing again.
struct ProfileView: View {
    @Environment(DeviceSession.self) private var device
    @State private var user: LumiUser?
    @State private var loadError: String?
    @State private var status: Status = .checking
    @State private var confirmsUnpair = false
    @State private var unpairError: String?

    enum Status {
        case checking, online, degraded, unreachable, failed
    }

    var body: some View {
        Form {
            Section {
                LabeledContent("Name", value: user?.name ?? "")
                LabeledContent("Language", value: user.map { language($0.locale) } ?? "")
                LabeledContent("Voice", value: user.map { $0.voice ?? String(localized: "Default") } ?? "")
            } footer: {
                if let loadError { Text(loadError) }
            }
            .redacted(reason: user == nil && loadError == nil ? .placeholder : [])

            Section {
                LabeledContent("Address", value: device.credentials?.server.absoluteString ?? "")
                LabeledContent("Status") {
                    Text(statusText)
                }
            } header: {
                Text("Server")
            } footer: {
                if status == .unreachable {
                    Text("Lumi can’t reach the server. Check that Tailscale is on and connected.")
                }
            }

            Section {
                Button("Unpair This iPhone", role: .destructive) {
                    confirmsUnpair = true
                }
                .alert("Unpair This iPhone?", isPresented: $confirmsUnpair) {
                    Button("Unpair", role: .destructive, action: unpair)
                    Button("Cancel", role: .cancel) {}
                } message: {
                    Text("To use Lumi on this iPhone again, you need a new code from your admin.")
                }
            }
        }
        .navigationTitle("Profile")
        .task { await load() }
        .refreshable { await load() }
        .alert("Couldn’t Unpair", isPresented: $unpairError.isPresent(), presenting: unpairError) { _ in
            Button("OK") {}
        } message: { message in
            Text(message)
        }
    }

    private var statusText: LocalizedStringKey {
        switch status {
        case .checking: "Checking…"
        case .online: "Online"
        case .degraded: "Partly Available"
        case .unreachable: "Not Reachable"
        case .failed: "Error"
        }
    }

    private func language(_ identifier: String) -> String {
        Locale.current.localizedString(forIdentifier: identifier) ?? identifier
    }

    /// A 401 unpairs inside `DeviceSession.call`; a cancelled load (the screen closed) shows nothing.
    private func load() async {
        status = .checking
        do {
            status = try await device.health() == .ok ? .online : .degraded
        } catch .cancelled {
            return
        } catch .unreachable {
            status = .unreachable
        } catch {
            status = .failed
        }
        do {
            user = try await device.call { try await $0.me() }
            loadError = nil
        } catch APIError.cancelled, APIError.unauthorized {
            return
        } catch {
            loadError = error.userMessage
        }
    }

    private func unpair() {
        do {
            try device.unpair()
        } catch {
            unpairError = error.userMessage
        }
    }
}

extension Binding {
    /// True while the optional has a value; setting false clears it. For alerts and sheets.
    func isPresent<Wrapped>() -> Binding<Bool> where Value == Wrapped? {
        Binding<Bool>(get: { wrappedValue != nil }, set: { if !$0 { wrappedValue = nil } })
    }
}
