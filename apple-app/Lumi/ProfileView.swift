import LumiKit
import SwiftUI

/// Name, the language and voice Lumi answers in, the user's devices, the server and its status, and unpairing. An
/// admin also sees the family and adds members. The address is not editable: the token belongs to that one server, so
/// a moved server means unpairing and pairing again.
struct ProfileView: View {
    @Environment(DeviceSession.self) private var device
    @State private var model: ProfileModel
    @State private var status: Status = .checking
    @State private var confirmsUnpair = false
    @State private var unpairError: String?
    @State private var adding = false
    #if DEBUG
        @State private var demoDevice = false
    #endif

    enum Status {
        case checking, online, degraded, unreachable, failed
    }

    init(device: DeviceSession) {
        _model = State(initialValue: ProfileModel(device: device))
    }

    var body: some View {
        Form {
            profile
            // An admin comes here mostly for the family, so it is near the top.
            if model.isAdmin { family }
            devices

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
                    Text("To use Lumi on this iPhone again, you need a new pairing code.")
                }
            }
        }
        .navigationTitle("Profile")
        // Each time it appears, so a member removed on their page is gone from the family.
        .task { await load() }
        .refreshable { await load() }
        // The sheet shows its own errors; they don't come back as an alert here.
        .sheet(isPresented: $adding, onDismiss: { model.error = nil }) {
            AddMemberSheet(model: model, server: device.credentials?.server)
        }
        .alert("Couldn’t Unpair", isPresented: $unpairError.isPresent(), presenting: unpairError) { _ in
            Button("OK") {}
        } message: { message in
            Text(message)
        }
        .alert("Lumi Couldn’t Do That", isPresented: errorShown) {
            Button("OK") {}
        } message: {
            Text(model.error?.userMessage ?? "")
        }
        #if DEBUG
            .task {
                switch ProfileDemo.current {
                case .add, .addNoCode: adding = true
                case .thisPhone:
                    while model.devices == nil { try? await Task.sleep(for: .milliseconds(50)) }
                    demoDevice = true
                default: break
                }
            }
            .navigationDestination(isPresented: $demoDevice) {
                if let paired = model.devices?.first {
                    DeviceDetail(paired: paired, busy: model.isWriting) { await model.remove(paired) }
                }
            }
        #endif
    }

    @ViewBuilder private var profile: some View {
        Section {
            if let user = model.user {
                LabeledContent("Name") { Text(verbatim: user.name) }
                Picker(
                    "Language",
                    selection: Binding {
                        user.locale
                    } set: { locale in
                        Task { await model.setLocale(locale) }
                    }
                ) {
                    ForEach(model.localeOptions, id: \.self) { locale in
                        Text(verbatim: language(locale)).tag(locale)
                    }
                }
                // A list of its own, so "German (Switzerland)" is not cut at large text sizes.
                .pickerStyle(.navigationLink)
                Picker(
                    "Voice",
                    selection: Binding {
                        model.voice
                    } set: { voice in
                        Task { await model.setVoice(voice) }
                    }
                ) {
                    ForEach(model.voiceOptions, id: \.self) { voice in
                        Text(verbatim: voice.capitalized).tag(voice)
                    }
                }
                .pickerStyle(.navigationLink)
            } else {
                // Placeholder text, so the redacted bars have a width.
                LabeledContent("Name") { Text(verbatim: "Alex Example") }
                LabeledContent("Language") { Text(verbatim: "German") }
                LabeledContent("Voice") { Text(verbatim: "Eve") }
            }
        } footer: {
            VStack(alignment: .leading, spacing: 8) {
                if let error = model.loadError { Text(error.userMessage) }
                Text("Lumi answers and speaks in this language and voice. The app’s own language follows your iPhone.")
            }
        }
        .disabled(model.isWriting)
        .redacted(reason: model.user == nil && model.loadError == nil ? .placeholder : [])
    }

    /// Hidden when the first load failed: the error shows above.
    @ViewBuilder private var devices: some View {
        if model.devices != nil || model.loadError == nil {
            Section("Devices") {
                if let devices = model.devices {
                    ForEach(devices) { paired in
                        DeviceLink(paired: paired, busy: model.isWriting) { await model.remove(paired) }
                    }
                    if devices.isEmpty {
                        Text("No devices.").foregroundStyle(.secondary)
                    }
                } else {
                    ProgressView().frame(maxWidth: .infinity)
                }
            }
        }
    }

    private var family: some View {
        Section {
            if model.family == nil, model.loadError == nil {
                ProgressView().frame(maxWidth: .infinity)
            }
            ForEach(model.family ?? []) { member in
                NavigationLink(value: HomeView.Route.member(member, adminId: model.user?.id ?? 0)) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(verbatim: member.name)
                        Text(
                            verbatim: member.id == model.user?.id
                                ? String(localized: "\(roleName(member)), You") : roleName(member)
                        )
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                    }
                }
            }
            Button {
                adding = true
            } label: {
                Label("Add Family Member", systemImage: "person.badge.plus")
            }
            .disabled(model.isWriting)
        } header: {
            Text("Family")
        } footer: {
            Text("You see names and devices here, never what anyone told Lumi.")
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

    /// The alert shows write errors; load errors stay in the footer.
    private var errorShown: Binding<Bool> {
        Binding {
            model.error != nil && !adding
        } set: {
            if !$0 { model.error = nil }
        }
    }

    /// A 401 unpairs inside `DeviceSession.call`; a cancelled load (the screen closed) shows nothing.
    private func load() async {
        async let profile: Void = model.load()
        status = .checking
        do {
            status = try await device.health() == .ok ? .online : .degraded
        } catch .cancelled {
        } catch .unreachable {
            status = .unreachable
        } catch {
            status = .failed
        }
        await profile
    }

    private func unpair() {
        do {
            try device.unpair()
        } catch {
            unpairError = error.userMessage
        }
    }
}

func roleName(_ user: LumiUser) -> String {
    user.isAdmin ? String(localized: "Admin") : String(localized: "Member")
}

/// A device: its name, platform and when it was last used. A swipe or its page removes it, after a question.
struct DeviceLink: View {
    let paired: PairedDevice
    let busy: Bool
    let remove: () async -> Bool
    @State private var asks = false

    var body: some View {
        NavigationLink {
            DeviceDetail(paired: paired, busy: busy, remove: remove)
        } label: {
            VStack(alignment: .leading, spacing: 2) {
                Text(verbatim: paired.name)
                Text(deviceDetails(paired).joined(separator: " · "))
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }
            // Commas, not the dot, which VoiceOver would read out.
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(Text(verbatim: ([paired.name] + deviceDetails(paired)).joined(separator: ", ")))
        }
        // Not the destructive role: that removes the row before the question is answered.
        .swipeActions {
            Button {
                asks = true
            } label: {
                if paired.isCurrent {
                    Label("Unpair This iPhone", systemImage: "iphone.slash")
                } else {
                    Label("Remove", systemImage: "trash")
                }
            }
            .tint(.red)
            .disabled(busy)
        }
        .deviceRemoval(paired, isPresented: $asks) { _ = await remove() }
    }
}

/// A device's page, with the button that does what the row's swipe does.
private struct DeviceDetail: View {
    let paired: PairedDevice
    let busy: Bool
    let remove: () async -> Bool
    @State private var asks = false
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        Form {
            Section {
                LabeledContent("Name") { Text(verbatim: paired.name) }
                if let platform = platformName(paired.platform) {
                    LabeledContent("Platform") { Text(verbatim: platform) }
                }
                LabeledContent("Last Used") { Text(lastUsed(paired)) }
            }
            Section {
                Button(role: .destructive) {
                    asks = true
                } label: {
                    if paired.isCurrent { Text("Unpair This iPhone") } else { Text("Remove Device") }
                }
                .disabled(busy)
            } footer: {
                if paired.isCurrent {
                    Text(
                        "Unpairing signs this iPhone out of Lumi. To use Lumi on this iPhone again, you need a new pairing code."
                    )
                } else {
                    Text("A removed device needs a new pairing code to use Lumi again.")
                }
            }
        }
        .navigationTitle(Text(verbatim: paired.name))
        .deviceRemoval(paired, isPresented: $asks) {
            if await remove() { dismiss() }
        }
    }
}

extension View {
    /// Asks before a device is removed, with Cancel and a button that names what it does. Removing this iPhone is
    /// unpairing it, and asks the same question as Unpair This iPhone.
    @ViewBuilder func deviceRemoval(
        _ paired: PairedDevice, isPresented: Binding<Bool>, remove: @escaping @MainActor () async -> Void
    ) -> some View {
        if paired.isCurrent {
            alert("Unpair This iPhone?", isPresented: isPresented) {
                Button("Unpair", role: .destructive) { Task { await remove() } }
                Button("Cancel", role: .cancel) {}
            } message: {
                Text("To use Lumi on this iPhone again, you need a new pairing code.")
            }
        } else {
            alert(Text("Remove “\(paired.name)”?"), isPresented: isPresented) {
                Button("Cancel", role: .cancel) {}
                Button("Remove Device", role: .destructive) { Task { await remove() } }
            } message: {
                Text("It will need a new pairing code to use Lumi again.")
            }
        }
    }
}

/// The platform the device named when it paired, nil when it named none.
private func platformName(_ platform: String) -> String? {
    switch platform {
    case "ios": "iOS"
    case "macos": "macOS"
    case "unknown": nil
    default: platform
    }
}

private func lastUsed(_ paired: PairedDevice) -> String {
    guard let seen = paired.lastSeenAt else { return String(localized: "Not yet") }
    return seen.formatted(.relative(presentation: .named))
}

/// The row's second line in parts: "This iPhone" for this device, else the platform and the last use.
private func deviceDetails(_ paired: PairedDevice) -> [String] {
    if paired.isCurrent { return [String(localized: "This iPhone")] }
    let used =
        paired.lastSeenAt == nil
        ? String(localized: "Not used yet") : String(localized: "Last used \(lastUsed(paired))")
    return [platformName(paired.platform), used].compactMap(\.self)
}

extension Binding {
    /// True while the optional has a value; setting false clears it. For alerts and sheets.
    func isPresent<Wrapped>() -> Binding<Bool> where Value == Wrapped? {
        Binding<Bool>(get: { wrappedValue != nil }, set: { if !$0 { wrappedValue = nil } })
    }
}
