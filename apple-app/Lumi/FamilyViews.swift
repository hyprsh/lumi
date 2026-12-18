import CoreImage.CIFilterBuiltins
import LumiKit
import SwiftUI

/// An admin's page for one family member: their devices (remove a lost device), a pairing code, and removing them from
/// the family. Names, roles, device names and counts only, never anything they wrote (docs/architecture.md).
struct MemberView: View {
    @Environment(DeviceSession.self) private var device
    @State private var model: MemberModel
    /// Held only while the sheet shows it.
    @State private var code: PairingCode?
    @Environment(\.dismiss) private var dismiss

    init(device: DeviceSession, member: LumiUser, adminId: Int) {
        _model = State(initialValue: MemberModel(device: device, member: member, adminId: adminId))
    }

    var body: some View {
        Form {
            Section {
                LabeledContent("Role", value: roleName(model.member))
            }
            if model.devices == nil, let error = model.loadError {
                // Such as a 403 after the admin was demoted: nothing of before, and no controls.
                Section {
                    Text(error.userMessage).foregroundStyle(.secondary)
                }
            } else {
                Section {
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
                    Button {
                        Task { code = await model.pairingCode() }
                    } label: {
                        Label("Show Pairing Code", systemImage: "qrcode")
                    }
                    .disabled(model.isWriting)
                } header: {
                    Text("Devices")
                } footer: {
                    Text(
                        "Tap a device to remove it. It will need a new pairing code to use Lumi again. Showing a new code replaces any unused code."
                    )
                }
                if model.canRemove {
                    Section {
                        Button("Remove From Family", role: .destructive) {
                            Task { await model.askRemoval() }
                        }
                        .disabled(model.isWriting)
                    }
                }
            }
        }
        .navigationTitle(Text(verbatim: model.member.name))
        .task { await model.load() }
        .refreshable { await model.load() }
        .sheet(item: $code, onDismiss: { code = nil }) { shown in
            PairingCodeSheet(code: shown, name: model.member.name, server: device.credentials?.server)
        }
        // The button gets the summary it shows: closing the alert cancels the question before the confirm runs.
        .alert(
            Text("Remove \(model.member.name) From the Family?"),
            isPresented: Binding {
                model.removal != nil
            } set: {
                if !$0 { model.cancelRemoval() }
            },
            presenting: model.removal
        ) { summary in
            Button("Cancel", role: .cancel) {}
            Button(role: .destructive) {
                Task { if await model.confirmRemoval(summary) { dismiss() } }
            } label: {
                Text("Remove \(model.member.name)")
            }
        } message: { summary in
            Text(removalMessage(summary, name: model.member.name))
        }
        .alert("Lumi Couldn’t Do That", isPresented: $model.error.isPresent()) {
            Button("OK") {}
        } message: {
            Text(model.error?.userMessage ?? "")
        }
        #if DEBUG
            .task { await ProfileDemo.current?.present(model: model, code: $code) }
        #endif
    }
}

/// What removing a member does, in plain words, with the numbers of the question; a count of zero leaves its part out.
func removalMessage(_ summary: DeletionSummary, name: String) -> String {
    var sentences = [
        summary.devices > 0
            ? String(localized: "\(name) will be removed and their \(summary.devices) devices unpaired.")
            : String(localized: "\(name) will be removed.")
    ]
    switch (summary.privateMemories, summary.conversations) {
    case (0, 0): break
    case (let memories, 0):
        sentences.append(String(localized: "Their \(memories) private memories will be permanently deleted."))
    case (0, let conversations):
        sentences.append(String(localized: "Their \(conversations) conversations will be permanently deleted."))
    case (let memories, let conversations):
        let memoriesText = String(localized: "\(memories) private memories")
        let conversationsText = String(localized: "\(conversations) conversations")
        sentences.append(
            String(localized: "Their \(memoriesText) and \(conversationsText) will be permanently deleted."))
    }
    if summary.familyMemories > 0 {
        sentences.append(
            String(localized: "The family keeps the \(summary.familyMemories) family memories they wrote."))
    }
    sentences.append(String(localized: "This can’t be undone."))
    return sentences.joined(separator: " ")
}

/// A new family member: name and role, then at once their pairing code, in the same sheet.
struct AddMemberSheet: View {
    let model: ProfileModel
    let server: URL?
    @State private var name = ""
    @State private var role = UserRole.member
    @State private var added: (member: LumiUser, code: PairingCode?)?
    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        NavigationStack {
            Group {
                if let added {
                    if let code = added.code {
                        PairingCodeContent(code: code, name: added.member.name, server: server)
                    } else {
                        Form {
                            Section {
                                Text(
                                    "\(added.member.name) was added. Lumi couldn’t create a pairing code. Open their page to try again."
                                )
                            } footer: {
                                if let error = model.error { Text(error.userMessage) }
                            }
                        }
                        .navigationTitle("Family Member Added")
                    }
                } else {
                    form
                }
            }
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                if added == nil {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("Cancel") { dismiss() }
                            .disabled(model.isWriting)
                    }
                    ToolbarItem(placement: .confirmationAction) {
                        Button("Add") {
                            Task { added = await model.addMember(name: name, role: role) }
                        }
                        .disabled(name.trimmingCharacters(in: .whitespaces).isEmpty || model.isWriting)
                    }
                } else {
                    ToolbarItem(placement: .confirmationAction) {
                        Button("Done") { dismiss() }
                    }
                }
            }
        }
        .interactiveDismissDisabled(model.isWriting)
        #if DEBUG
            .task {
                guard ProfileDemo.current == .add || ProfileDemo.current == .addNoCode else { return }
                name = "Cleo"
                guard ProfileDemo.current == .addNoCode else { return }
                while !model.isAdmin { try? await Task.sleep(for: .milliseconds(50)) }
                added = await model.addMember(name: name, role: role)
            }
        #endif
    }

    private var form: some View {
        Form {
            Section {
                LabeledContent("Name") {
                    TextField("Required", text: $name)
                        // Stacked under its label at the accessibility sizes, where it starts at the left.
                        .multilineTextAlignment(typeSize.isAccessibilitySize ? .leading : .trailing)
                        .textContentType(.name)
                        .submitLabel(.done)
                }
                Picker("Role", selection: $role) {
                    Text("Member").tag(UserRole.member)
                    Text("Admin").tag(UserRole.admin)
                }
            } footer: {
                VStack(alignment: .leading, spacing: 8) {
                    if let error = model.error { Text(error.userMessage) }
                    Text("An admin can also add and remove family members and their devices.")
                }
            }
        }
        .navigationTitle("Add Family Member")
    }
}

/// A pairing code in its own sheet, from a member's page.
struct PairingCodeSheet: View {
    let code: PairingCode
    let name: String
    let server: URL?
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            PairingCodeContent(code: code, name: name, server: server)
                .toolbar {
                    ToolbarItem(placement: .confirmationAction) {
                        Button("Done") { dismiss() }
                    }
                }
        }
    }
}

/// The code as a QR code with the `lumi://pair` link the scanner reads, and as text for manual entry. The QR code keeps
/// its size and a white quiet zone at every text size and in dark mode, so it stays scannable. The code is in memory
/// only while the sheet shows it, never logged or stored, and not selectable, so it never reaches the pasteboard. While
/// the app is not active (the app switcher takes its snapshot) and once it has expired, neither QR code nor code shows.
struct PairingCodeContent: View {
    let code: PairingCode
    let name: String
    let server: URL?
    /// Drawn once, not on every update.
    private let qrImage: UIImage?
    @State private var expired = false
    @Environment(\.scenePhase) private var scenePhase

    init(code: PairingCode, name: String, server: URL?) {
        self.code = code
        self.name = name
        self.server = server
        qrImage = server.flatMap { Self.qrImage(server: $0, code: code.code) }
    }

    var body: some View {
        Group {
            if expired || code.expiresAt <= .now {
                ContentUnavailableView(
                    "Code Expired", systemImage: "clock",
                    description: Text("Tap Done, then show a new code on \(name)’s page."))
            } else {
                ScrollView {
                    VStack(alignment: .leading, spacing: 16) {
                        if scenePhase == .active { shown }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding()
                }
                #if DEBUG
                    .defaultScrollAnchor(ProfileDemo.current == .codeEnd ? .bottom : nil)
                #endif
            }
        }
        .navigationTitle(Text("Pairing Code for \(name)"))
        .navigationBarTitleDisplayMode(.inline)
        .task(id: code.code) {
            let wait = code.expiresAt.timeIntervalSinceNow
            if wait > 0 { try? await Task.sleep(for: .seconds(wait)) }
            expired = code.expiresAt <= .now
        }
    }

    @ViewBuilder private var shown: some View {
        if let qrImage {
            Image(uiImage: qrImage)
                .interpolation(.none)
                .resizable()
                .scaledToFit()
                .frame(width: 220, height: 220)
                .padding(32)
                .background(.white, in: .rect(cornerRadius: 12))
                .frame(maxWidth: .infinity)
                .accessibilityLabel(Text("Pairing QR code for \(name)"))
        }
        Text("Open Lumi on \(name)’s device and scan this code.")
        VStack(alignment: .leading, spacing: 12) {
            Text("Or tap Enter Code Manually and type:")
            // Label above value: beside its label the code would be cut at large text sizes. Both are typed, so both are
            // monospaced (DESIGN.md).
            if let server {
                VStack(alignment: .leading, spacing: 2) {
                    Text("Address").font(.subheadline).foregroundStyle(.secondary)
                    // One line: a wrapped address gets a hyphen that is not part of it.
                    Text(verbatim: server.absoluteString)
                        .font(.body.monospaced())
                        .lineLimit(1)
                        .minimumScaleFactor(0.5)
                }
                .accessibilityElement(children: .combine)
            }
            VStack(alignment: .leading, spacing: 2) {
                Text("Code").font(.subheadline).foregroundStyle(.secondary)
                Text(verbatim: grouped)
                    .font(.body.monospaced())
                    .lineLimit(1)
                    .minimumScaleFactor(0.7)
                    .accessibilityHidden(true)
            }
            .accessibilityElement(children: .combine)
            .accessibilityValue(Text(spelled))
        }
        Text("This code works once and expires at \(code.expiresAt, format: .dateTime.hour().minute()).")
            .font(.footnote)
            .foregroundStyle(.secondary)
    }

    /// In two groups for reading; pairing ignores the dash.
    private var grouped: String {
        code.code.count == 10 ? "\(code.code.prefix(5))-\(code.code.suffix(5))" : code.code
    }

    /// VoiceOver reads the code character by character.
    private var spelled: AttributedString {
        var text = AttributedString(code.code)
        text.accessibilitySpeechSpellsOutCharacters = true
        return text
    }

    /// The link of `LumiKit.Pairing`, the format the scanner reads, drawn by CoreImage with sharp modules.
    private static func qrImage(server: URL, code: String) -> UIImage? {
        guard let link = try? Pairing(server: server.absoluteString, code: code).link else { return nil }
        let filter = CIFilter.qrCodeGenerator()
        filter.message = Data(link.absoluteString.utf8)
        filter.correctionLevel = "M"
        guard let output = filter.outputImage?.transformed(by: CGAffineTransform(scaleX: 8, y: 8)),
            let image = CIContext().createCGImage(output, from: output.extent)
        else { return nil }
        return UIImage(cgImage: image)
    }
}
