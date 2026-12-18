import AVFAudio
import LumiKit
import SwiftUI
import UIKit

/// Whether Talk may use the microphone. Asked once, after the screen that says why. In the simulator the stand-in
/// engine grants it without the system's prompt.
@Observable
final class MicrophoneAccess {
    enum Status {
        case undetermined, denied, granted
    }

    private(set) var status: Status

    init(status: Status? = nil) {
        self.status = status ?? Self.current
    }

    func request() async {
        #if targetEnvironment(simulator)
            status = .granted
        #else
            status = await AVAudioApplication.requestRecordPermission() ? .granted : .denied
        #endif
    }

    /// The user may have changed it in Settings meanwhile.
    func refresh() {
        #if !targetEnvironment(simulator)
            status = Self.current
        #endif
    }

    private static var current: Status {
        #if targetEnvironment(simulator)
            .undetermined
        #else
            switch AVAudioApplication.shared.recordPermission {
            case .granted: .granted
            case .denied: .denied
            default: .undetermined
            }
        #endif
    }
}

/// The Talk tab (docs/app.md#structure): Lumi listens while it is open and stops when it is left, so there is no End
/// button. The orb, the state as text, the live transcript with its memory chips and questions, the connection
/// status, Mute and Chat.
struct TalkView: View {
    @Environment(AppState.self) private var app
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        content
            .onChange(of: isOpen, initial: true) { run() }
            .onChange(of: app.microphone.status) { run() }
            .onChange(of: app.talk.phase) { keepAwake() }
            .onChange(of: scenePhase) { _, phase in
                if phase == .active { app.microphone.refresh() }
            }
            .onDisappear {
                app.talk.close()
                UIApplication.shared.isIdleTimerDisabled = false
            }
    }

    @ViewBuilder private var content: some View {
        if Self.onMac {
            ContentUnavailableView(
                "Talk Needs an iPhone", systemImage: "iphone", description: Text("Talk needs an iPhone for now."))
        } else if app.microphone.status == .denied || app.talk.phase == .ended(.microphoneDenied) {
            ContentUnavailableView {
                Label("Lumi Can’t Hear You", systemImage: "mic.slash")
            } description: {
                Text("Allow the microphone for Lumi in Settings to talk with Lumi.")
            } actions: {
                Button("Open Settings") {
                    UIApplication.shared.open(URL(string: UIApplication.openSettingsURLString)!)
                }
            }
        } else if app.microphone.status == .undetermined {
            // In the tab, not over it: a mistaken tap on Talk can be left without the system's question.
            MicrophoneIntro { await app.microphone.request() }
        } else {
            TalkSession(talk: app.talk) { app.openChat($0) }
        }
    }

    /// An iPhone app on an Apple-silicon Mac: no voice processing there yet (docs/voice.md).
    private static let onMac = ProcessInfo.processInfo.isiOSAppOnMac

    /// The tab is shown and the app is not in the background.
    private var isOpen: Bool { app.section == .talk && scenePhase != .background }

    /// Listens while open with the microphone allowed.
    private func run() {
        if listens {
            if app.talk.phase == .idle { app.talk.open() }
        } else {
            app.talk.close()
        }
        keepAwake()
    }

    private var listens: Bool { isOpen && app.microphone.status == .granted && !Self.onMac }

    /// Awake while a session runs, not on the ended screen.
    private func keepAwake() {
        let ended = if case .ended = app.talk.phase { true } else { false }
        UIApplication.shared.isIdleTimerDisabled = listens && !ended
    }
}

/// The screen of a session: status, orb, state, transcript and the controls. At the accessibility sizes the orb is
/// smaller and scrolls with the state and the transcript.
private struct TalkSession: View {
    let talk: TalkModel
    let openChat: (Int) -> Void
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var questionOpen = false

    var body: some View {
        VStack(spacing: 12) {
            if let connection = talk.connection {
                GlassEffectContainer {
                    StatusPill(connection: connection)
                }
                .frame(maxWidth: .infinity, alignment: .trailing)
                .padding(.horizontal)
            }
            if typeSize.isAccessibilitySize {
                // The state stays in view; the orb and the notice scroll with the transcript.
                StateLine(talk: talk)
                Transcript(talk: talk) {
                    TalkFace(talk: talk)
                        .frame(width: 72, height: 72)
                    AINotice()
                }
            } else {
                TalkFace(talk: talk)
                    .frame(width: 180, height: 180)
                StateLine(talk: talk)
                AINotice()
                Transcript(talk: talk) {}
            }
            Controls(talk: talk, openChat: openChat)
        }
        .padding(.top, 8)
        .padding(.bottom, 12)
        .modifier(Announcements(talk: talk))
        .waitsForShareQuestion($questionOpen)
        .alert("Lumi Couldn’t Do That", isPresented: errorShown) {
            Button("OK") {}
        } message: {
            Text(talk.error?.userMessage ?? "")
        }
    }

    /// A 401 unpairs and the welcome screen replaces this one, so it gets no alert.
    private var errorShown: Binding<Bool> {
        Binding {
            talk.error != nil && talk.error as? APIError != .unauthorized && !questionOpen
        } set: {
            if !$0 { talk.error = nil }
        }
    }
}

/// Above the transcript, never cut: at the accessibility sizes it scrolls with it.
private struct AINotice: View {
    var body: some View {
        Text("Lumi is an AI and can make mistakes.")
            .font(.footnote)
            .foregroundStyle(.secondary)
            .multilineTextAlignment(.center)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity)
            .padding(.horizontal)
    }
}

/// VoiceOver says when the connection or the session changes, never what Lumi does turn by turn: it would talk into
/// the open microphone.
private struct Announcements: ViewModifier {
    let talk: TalkModel

    func body(content: Content) -> some View {
        content.onChange(of: text) { _, text in
            if let text { AccessibilityNotification.Announcement(text).post() }
        }
    }

    private var text: String? {
        switch talk.phase {
        case .idle: return nil
        case .ended: return String(localized: "Ended")
        case .interrupted: return String(localized: "Paused")
        case .running: break
        }
        switch talk.connection {
        case .connected?: return talk.isMuted ? String(localized: "Muted") : String(localized: "Connected")
        case .reconnecting?: return String(localized: "Reconnecting…")
        case .connecting?, nil: return nil
        }
    }
}

/// Lumi's face, the one thing on the screen that moves: its expression shows what Lumi does, the orb swells with the
/// microphone's level while Lumi hears and pulses with the reply's while it speaks. With Reduce Motion each expression
/// is a still pose and no extra plays. Dimmed while nobody listens; the state line says the same in words.
private struct TalkFace: View {
    let talk: TalkModel
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    /// What is shown and since when, so an expression's movement runs from its start.
    @State private var shown: (FaceShown, since: Date)?
    /// Counts the wake-ups of a face at rest, at the moments it changes by itself.
    @State private var wakes = 0

    var body: some View {
        let quiet = talk.isMuted || talk.phase != .running || talk.connection != .connected
        let _ = wakes
        let start = Date.now
        let rest = resting(at: start)
        let next = wake(at: start)
        // At rest nothing moves, so nothing is drawn until the inputs change or the face changes by itself.
        TimelineView(.animation(paused: rest)) { context in
            let date = rest ? start : context.date
            let look = FaceLook(talk.face, at: date)
            let now: FaceShown =
                if let extra = look.extra, !reduceMotion { .extra(extra) } else { .expression(look.expression) }
            let since =
                if case .extra = now, let start = look.extraStart {
                    start
                } else if let shown, shown.0 == now {
                    shown.since
                } else {
                    date
                }
            // At rest the level moves nothing, so it is not read.
            LumiFaceView(shown: now, since: since, time: date, level: rest ? 0 : talk.level, still: reduceMotion)
                .onChange(of: now, initial: true) { shown = (now, since) }
        }
        .task(id: next) {
            guard let next else { return }
            // The sleep may end a moment before the date: then the same wake would be asked for again and never come.
            while Date.now < next {
                do { try await Task.sleep(for: .seconds(next.timeIntervalSinceNow)) } catch { return }
            }
            wakes += 1
        }
        .saturation(quiet ? 0.2 : 1)
        .opacity(quiet ? 0.6 : 1)
    }

    /// With Reduce Motion, and once Muted's closed eyes have eased into place.
    private func resting(at date: Date) -> Bool {
        if reduceMotion { return true }
        guard let settled = mutedSettles, FaceLook(talk.face, at: date).expression == .muted else { return false }
        return date >= settled
    }

    private var mutedSettles: Date? {
        guard let shown, shown.0 == .expression(.muted) else { return nil }
        return shown.since.addingTimeInterval(0.5)
    }

    /// When a face at rest, or about to rest, must be drawn again.
    private func wake(at date: Date) -> Date? {
        if resting(at: date) { return talk.face.nextChange(after: date) }
        return mutedSettles.flatMap { $0 > date ? $0 : nil }
    }
}

/// What Lumi does, in words, never by colour or motion alone.
private struct StateLine: View {
    let talk: TalkModel

    var body: some View {
        Text(text)
            .font(.footnote.weight(.semibold))
            .textCase(.uppercase)
            .foregroundStyle(Color.accentColor)
            .multilineTextAlignment(.center)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity)
            .padding(.horizontal)
    }

    private var text: String {
        switch talk.phase {
        case .idle: return ""
        case .ended: return String(localized: "Ended")
        case .interrupted: return String(localized: "Paused")
        case .running: break
        }
        if talk.connection == .connecting || talk.connection == nil { return String(localized: "Connecting…") }
        // Mute is kept across a reconnect.
        if talk.isMuted { return String(localized: "Muted") }
        if talk.connection == .reconnecting { return String(localized: "Reconnecting…") }
        if talk.isHearing, talk.voiceState == .listening { return String(localized: "Hearing you") }
        switch talk.voiceState {
        case .listening?, nil: return String(localized: "Listening")
        case .thinking?: return String(localized: "Thinking")
        case .speaking?: return String(localized: "Speaking")
        case .confirming?: return String(localized: "Waiting for your answer")
        }
    }
}

/// The connection in plain words, never the chip's or the model's name. Not a button; hidden once the session ended,
/// where the state line says so.
private struct StatusPill: View {
    let connection: TalkModel.Connection

    var body: some View {
        Text(text)
            .font(.subheadline)
            .padding(.horizontal, 12)
            .padding(.vertical, 6)
            .glassEffect()
    }

    private var text: LocalizedStringKey {
        switch connection {
        case .connected: "Connected"
        case .reconnecting: "Reconnecting…"
        case .connecting: "Connecting…"
        }
    }
}

/// The user's words and Lumi's spoken sentences, newest at the bottom, with the turn's chips and questions. It follows
/// new lines only while its end is in view, as the chat does. `header` scrolls with it.
private struct Transcript<Header: View>: View {
    let talk: TalkModel
    @ViewBuilder let header: Header
    @State private var position = ScrollPosition()
    @State private var atBottom = true

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                VStack(spacing: 8) { header }
                    .frame(maxWidth: .infinity)
                ForEach(talk.entries) { entry in
                    TalkLine(entry: entry, talk: talk)
                }
                if let activity = talk.activity {
                    HStack(spacing: 8) {
                        ProgressView()
                        Text(activityText(activity))
                    }
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .accessibilityElement(children: .combine)
                }
                if let notice = talk.notice {
                    Label(voiceErrorMessage(notice), systemImage: "exclamationmark.triangle")
                        .font(.subheadline)
                }
                if case .ended(let reason) = talk.phase {
                    VStack(alignment: .leading, spacing: 8) {
                        Text(reason.userMessage)
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                        Button("Start Again") { talk.open() }
                            .buttonStyle(.bordered)
                            .controlSize(.large)
                    }
                }
            }
            .padding(.horizontal)
        }
        .scrollPosition($position)
        .defaultScrollAnchor(.bottom, for: .initialOffset)
        .defaultScrollAnchor(.bottom, for: .sizeChanges)
        .scrollEdgeEffectStyle(.soft, for: .top)
        .onScrollGeometryChange(for: Bool.self) { geometry in
            geometry.contentOffset.y + geometry.containerSize.height >= geometry.contentSize.height - 40
        } action: { _, isAtBottom in
            atBottom = isAtBottom
        }
        .onChange(of: talk.entries, initial: true) {
            guard atBottom else { return }
            position.scrollTo(edge: .bottom)
            // Once more after the new lines' layout, which the first scroll may not know yet (as the chat does).
            Task {
                try? await Task.sleep(for: .milliseconds(100))
                position.scrollTo(edge: .bottom)
            }
        }
        // Links in sources open in the in-app browser, as in the chat.
        .environment(
            \.openURL,
            OpenURLAction { url in WebLink.check(url) == nil ? .discarded : .systemAction(prefersInApp: true) }
        )
    }
}

/// One line of the transcript: the user's words on the trailing side, Lumi's sentences on the leading side. Chips and
/// cards take the full width.
private struct TalkLine: View {
    let entry: ChatEntry
    let talk: TalkModel

    var body: some View {
        switch entry.role {
        case .user:
            VStack(alignment: .trailing, spacing: 8) {
                if !entry.text.isEmpty {
                    Text(entry.text)
                        .foregroundStyle(.secondary)
                        .multilineTextAlignment(.trailing)
                        .padding(.leading, 40)
                        .accessibilityLabel(Text("You: \(entry.text)"))
                }
                ForEach(entry.memories) { chip in
                    MemoryChipView(chip: chip, model: talk)
                }
            }
            .frame(maxWidth: .infinity, alignment: .trailing)
        case .assistant:
            VStack(alignment: .leading, spacing: 8) {
                if !entry.text.isEmpty {
                    Text(entry.text)
                        .font(.title3)
                        .accessibilityLabel(Text("Lumi: \(entry.text)"))
                }
                if entry.interrupted {
                    Text("Stopped")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                }
                ForEach(entry.confirmations) { confirmation in
                    ConfirmationCard(confirmation: confirmation, model: talk, ended: false)
                }
                ForEach(entry.sources.indices, id: \.self) { index in
                    SourcesView(sources: entry.sources[index])
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}

/// Mute and Chat, on glass, side by side at every size. No End button: leaving the tab ends the session.
private struct Controls: View {
    let talk: TalkModel
    let openChat: (Int) -> Void

    var body: some View {
        GlassEffectContainer {
            HStack(alignment: .top, spacing: 16) {
                control(
                    talk.isMuted ? "Unmute" : "Mute", symbol: talk.isMuted ? "mic.slash.fill" : "mic.fill"
                ) {
                    talk.setMuted(!talk.isMuted)
                }
                // Kept across a reconnect, so usable then; not while nothing listens.
                .disabled(talk.phase != .running)
                control("Chat", symbol: "bubble.left.fill") {
                    if let id = talk.conversationId { openChat(id) }
                }
                .disabled(talk.conversationId == nil)
            }
            .padding(.horizontal)
        }
    }

    private func control(_ title: LocalizedStringKey, symbol: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            VStack(spacing: 6) {
                ControlSymbol(symbol: symbol)
                Text(title)
                    .font(.footnote)
                    .multilineTextAlignment(.center)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .frame(maxWidth: .infinity)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityShowsLargeContentViewer {
            Label(title, systemImage: symbol)
        }
    }
}

/// The symbol of a control, at a fixed size inside its 64 pt circle (the label below scales), dimmed when disabled.
private struct ControlSymbol: View {
    let symbol: String
    @Environment(\.isEnabled) private var isEnabled

    var body: some View {
        Image(systemName: symbol)
            .font(.system(size: 22))
            .opacity(isEnabled ? 1 : 0.4)
            .frame(width: 64, height: 64)
            .glassEffect(.regular.interactive(), in: .circle)
    }
}

/// Before the first Talk: why Lumi needs the microphone, with one button that leads to the system's question.
private struct MicrophoneIntro: View {
    let request: () async -> Void
    @State private var asking = false

    var body: some View {
        GeometryReader { geometry in
            ScrollView {
                VStack(spacing: 16) {
                    Spacer(minLength: 40)
                    Image("LumiFace")
                        .resizable()
                        .scaledToFit()
                        .frame(width: 160, height: 160)
                        .accessibilityHidden(true)
                    Text("Talk with Lumi")
                        .font(.largeTitle.bold())
                    Text(
                        "Lumi needs the microphone to hear you. Lumi listens only while Talk is open and stops when you leave."
                    )
                    .foregroundStyle(.secondary)
                    Spacer(minLength: 24)
                    Button {
                        asking = true
                        Task {
                            await request()
                            asking = false
                        }
                    } label: {
                        Text("Continue")
                            .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(Color("AccentFill"))
                    .foregroundStyle(Color("OnAccent"))
                    .controlSize(.large)
                    .disabled(asking)
                }
                .multilineTextAlignment(.center)
                .padding(24)
                .frame(minHeight: geometry.size.height)
            }
            .scrollBounceBehavior(.basedOnSize)
        }
    }
}
