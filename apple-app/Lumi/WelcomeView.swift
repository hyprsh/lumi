import LumiKit
import SwiftUI

/// The first screen: what Lumi is, and the two ways to pair. Opening a `lumi://pair` link pairs too.
struct WelcomeView: View {
    @Environment(DeviceSession.self) private var device
    @Environment(\.legibilityWeight) private var legibilityWeight
    @State private var showsScanner = false
    @State private var showsManualEntry = false
    @State private var linkError: String?

    var body: some View {
        // One scroll view for text and buttons, so the largest text sizes still fit; the buttons stay at the bottom
        // while everything fits on the screen.
        GeometryReader { geometry in
            ScrollView {
                VStack(spacing: 16) {
                    Spacer(minLength: 40)
                    Image("LumiFace")
                        .accessibilityHidden(true)
                    // The brand font, on this title only (DESIGN.md#typography). It follows Dynamic Type and Bold Text.
                    Text("Welcome to Lumi")
                        .font(
                            .custom(
                                legibilityWeight == .bold ? "Manrope-ExtraBold" : "Manrope-Bold", size: 34,
                                relativeTo: .largeTitle))
                    Text("Pair this iPhone with your family’s Lumi server. Your admin has the code.")
                        .foregroundStyle(.secondary)
                    Text("Lumi is an AI and can make mistakes.")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                    Spacer(minLength: 24)
                    if device.isPairing {
                        ProgressView("Pairing…")
                    }
                    buttons
                }
                .multilineTextAlignment(.center)
                .padding(24)
                .frame(minHeight: geometry.size.height)
            }
            .scrollBounceBehavior(.basedOnSize)
        }
        .sheet(isPresented: $showsScanner) {
            QRScannerSheet { pairing in
                showsScanner = false
                device.pair(pairing)
            }
        }
        .sheet(isPresented: $showsManualEntry) {
            ManualEntrySheet()
        }
        // The manual sheet shows its own pairing errors while it is open.
        .alert(
            notice?.title ?? "", isPresented: noticeShown, presenting: notice
        ) { _ in
            Button("OK") {}
        } message: { notice in
            Text(notice.message)
        }
        .onOpenURL { url in
            showsScanner = false
            showsManualEntry = false
            do {
                device.pair(try Pairing(link: url))
            } catch {
                linkError = error.userMessage
            }
        }
    }

    private var buttons: some View {
        VStack(spacing: 12) {
            Button {
                showsScanner = true
            } label: {
                Label("Scan QR Code", systemImage: "qrcode.viewfinder")
                    .frame(maxWidth: .infinity)
            }
            .buttonStyle(.borderedProminent)
            .tint(Color("AccentFill"))
            .foregroundStyle(Color("OnAccent"))
            Button {
                showsManualEntry = true
            } label: {
                Text("Enter Code Manually")
                    .frame(maxWidth: .infinity)
            }
            .buttonStyle(.bordered)
        }
        .controlSize(.large)
        .disabled(device.isPairing)
    }

    private struct Notice {
        let title: String
        let message: String
    }

    private var notice: Notice? {
        if let error = device.storeError {
            Notice(title: String(localized: "Couldn’t Use the Pairing"), message: error.userMessage)
        } else if device.unpairedByServer {
            Notice(
                title: String(localized: "Pair This iPhone Again"),
                message: String(localized: "The server no longer accepts this iPhone. Ask your admin for a new code."))
        } else if let error = device.pairingError {
            Notice(title: String(localized: "Couldn’t Pair"), message: error.userMessage)
        } else if let linkError {
            Notice(title: String(localized: "Couldn’t Pair"), message: linkError)
        } else {
            nil
        }
    }

    private var noticeShown: Binding<Bool> {
        Binding(
            get: { notice != nil && !showsScanner && !showsManualEntry },
            set: { shown in
                guard !shown else { return }
                device.storeError = nil
                device.unpairedByServer = false
                device.pairingError = nil
                linkError = nil
            })
    }
}

/// Server address and code, typed by hand.
struct ManualEntrySheet: View {
    @Environment(DeviceSession.self) private var device
    @Environment(\.dismiss) private var dismiss
    @State private var server = ""
    @State private var code = ""
    @State private var inputError: String?
    /// The attempt this sheet started, cancelled when the sheet goes away however it goes (Cancel, swipe, a link).
    @State private var attempt: Int?

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("Server Address", text: $server, prompt: Text(verbatim: "lumi.example.ts.net"))
                        .accessibilityLabel("Server Address")
                        .keyboardType(.URL)
                        .textContentType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                } header: {
                    Text("Server Address")
                }
                Section {
                    TextField("Code", text: $code, prompt: Text(verbatim: "ABCD-EFGH-23"))
                        .accessibilityLabel("Code")
                        .textInputAutocapitalization(.characters)
                        .autocorrectionDisabled()
                        .font(.body.monospaced())
                        .submitLabel(.go)
                        .onSubmit(pair)
                } header: {
                    Text("Code")
                } footer: {
                    Text("Your admin can give you the server address and a code.")
                }
            }
            .navigationTitle("Enter Code")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    if device.isPairing {
                        ProgressView()
                            .accessibilityLabel("Pairing…")
                    } else {
                        // The one tinted control of the sheet, once the form is complete.
                        Button("Pair", role: .confirm, action: pair)
                            .disabled(!isComplete)
                    }
                }
            }
            .alert("Couldn’t Pair", isPresented: errorShown, presenting: errorMessage) { _ in
                Button("OK") {}
            } message: { message in
                Text(message)
            }
        }
        .onDisappear {
            if let attempt { device.cancelPairing(attempt) }
        }
    }

    private var isComplete: Bool {
        !server.trimmingCharacters(in: .whitespaces).isEmpty && !code.trimmingCharacters(in: .whitespaces).isEmpty
    }

    private var errorMessage: String? {
        inputError ?? device.pairingError?.userMessage
    }

    private var errorShown: Binding<Bool> {
        Binding(
            get: { errorMessage != nil },
            set: { shown in
                guard !shown else { return }
                inputError = nil
                device.pairingError = nil
            })
    }

    private func pair() {
        guard isComplete else { return }
        do {
            attempt = device.pair(try Pairing(server: server, code: code))
        } catch {
            inputError = error.userMessage
        }
    }
}
