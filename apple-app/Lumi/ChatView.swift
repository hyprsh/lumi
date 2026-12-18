import LumiKit
import SwiftUI

/// One chat, as in Messages: the user on the trailing side, Lumi on the leading side, the reply as it streams, and
/// the composer with Send, or Stop while a reply runs.
struct ChatView: View {
    @State private var model: ConversationModel
    let title: String?
    /// The message whose reply ran when the chat list loaded.
    let running: String?
    /// Called after this chat was deleted from its menu; the chat then closes itself.
    let onDeleted: (Int) -> Void
    @Environment(AppState.self) private var app
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @State private var position = ScrollPosition()
    /// Whether the list shows its end. Only then does it follow a streaming reply.
    @State private var atBottom = true
    @State private var questionOpen = false
    @State private var pendingDelete: Int?

    init(model: ConversationModel, title: String?, running: String?, onDeleted: @escaping (Int) -> Void) {
        _model = State(initialValue: model)
        self.title = title
        self.running = running
        self.onDeleted = onDeleted
    }

    var body: some View {
        content
    }

    @ViewBuilder private var content: some View {
        if let loadError = model.loadError, !model.isLoaded {
            ContentUnavailableView {
                Label("Can’t Load the Chat", systemImage: "wifi.exclamationmark")
            } description: {
                Text(loadError.userMessage)
            } actions: {
                Button("Try Again") { Task { await model.load(running: running) } }
            }
            .navigationTitle(navigationTitle)
            .navigationBarTitleDisplayMode(.inline)
        } else {
            messages
        }
    }

    private var messages: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 16) {
                if model.hasEarlier {
                    ProgressView()
                        .frame(maxWidth: .infinity)
                        .task { await model.loadEarlier() }
                }
                Text("Lumi is an AI and can make mistakes.")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .frame(maxWidth: .infinity)
                    .multilineTextAlignment(.center)
                ForEach(model.entries) { entry in
                    EntryView(entry: entry, model: model)
                }
                if let reply = model.reply {
                    ReplyView(reply: reply, model: model, follow: follow, reveal: reveal)
                }
            }
            .scrollTargetLayout()
            .padding(.horizontal)
            .padding(.vertical, 12)
        }
        .scrollPosition($position)
        .defaultScrollAnchor(.bottom, for: .initialOffset)
        .defaultScrollAnchor(.bottom, for: .sizeChanges)
        .scrollDismissesKeyboard(.interactively)
        .onScrollGeometryChange(for: Bool.self) { geometry in
            geometry.contentOffset.y + geometry.containerSize.height >= geometry.contentSize.height - 40
        } action: { _, isAtBottom in
            atBottom = isAtBottom
        }
        .safeAreaInset(edge: .bottom) {
            Composer(model: model) {
                atBottom = true
                position.scrollTo(edge: .bottom)
            }
        }
        // Web links open in the in-app browser; any other address in an answer is dropped, because web pages can
        // steer what Lumi writes.
        .environment(
            \.openURL,
            OpenURLAction { url in WebLink.check(url) == nil ? .discarded : .systemAction(prefersInApp: true) }
        )
        .navigationTitle(navigationTitle)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .principal) {
                // The plain navigationTitle above stays for the back button's menu and VoiceOver's screen name.
                HStack(spacing: 8) {
                    // Past the largest standard text size the bar has no room for the face.
                    if !dynamicTypeSize.isAccessibilitySize {
                        Image("LumiFace")
                            .resizable()
                            .frame(width: 28, height: 28)
                            .accessibilityHidden(true)
                    }
                    Text(navigationTitle)
                        .font(.headline)
                        .lineLimit(1)
                        .accessibilityAddTraits(.isHeader)
                }
            }
            // A chat the server does not know yet has nothing to delete.
            if let id = model.conversationId {
                ToolbarItem(placement: .topBarTrailing) {
                    Menu {
                        Button("Delete Chat", systemImage: "trash", role: .destructive) { pendingDelete = id }
                    } label: {
                        Label("More", systemImage: "ellipsis")
                    }
                    // On the button's own view: a question on the Menu itself does not open.
                    .background {
                        Color.clear.chatDeletion($pendingDelete) { id in
                            onDeleted(id)
                            dismiss()
                        }
                    }
                }
            }
            ToolbarItem(placement: .topBarTrailing) {
                Button {
                    app.talk(in: model.conversationId)
                } label: {
                    Label("Talk", image: "TalkFace")
                }
            }
        }
        .task {
            // A kept model's reply may have lost its connection while the app was in the background.
            model.reattach()
            await model.load(running: running)
            #if DEBUG
                if ChatDemo.asksToDelete {
                    try? await Task.sleep(for: .seconds(2))
                    pendingDelete = model.conversationId
                }
            #endif
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active { model.reattach() }
        }
        .onChange(of: model.isReplying) { wasReplying, isReplying in
            if wasReplying, !isReplying { announceEnd() }
        }
        .waitsForShareQuestion($questionOpen)
        .alert("Lumi Couldn’t Do That", isPresented: errorShown) {
            Button("OK") {}
        } message: {
            Text(model.error?.userMessage ?? "")
        }
    }

    private var navigationTitle: String {
        if let title { return title }
        if let first = model.entries.first(where: { $0.role == .user }) { return String(first.text.prefix(60)) }
        return String(localized: "New Chat")
    }

    /// A 401 unpairs and the welcome screen replaces this one, so it gets no alert.
    private var errorShown: Binding<Bool> {
        Binding {
            model.error != nil && model.error as? APIError != .unauthorized && !questionOpen
        } set: {
            if !$0 { model.error = nil }
        }
    }

    /// Keeps the end of a growing reply in view, unless the user scrolled up to read.
    private func follow() {
        if atBottom { position.scrollTo(edge: .bottom) }
    }

    /// Shows a new question with its buttons above the composer, also when the user had scrolled up.
    private func reveal() {
        atBottom = true
        position.scrollTo(edge: .bottom)
        // Once more after the card's layout, which the first scroll may not know yet.
        Task {
            try? await Task.sleep(for: .milliseconds(100))
            position.scrollTo(edge: .bottom)
        }
    }

    /// VoiceOver hears a reply once, when it is finished, not token by token, and only an answer this turn added.
    private func announceEnd() {
        guard let text = model.reply?.endMessage ?? model.answerOfLastTurn else { return }
        AccessibilityNotification.Announcement(text).post()
    }
}

/// The text field with Send, or Stop while a reply runs.
private struct Composer: View {
    @Bindable var model: ConversationModel
    let didSend: () -> Void

    var body: some View {
        HStack(alignment: .bottom, spacing: 8) {
            TextField("Message", text: $model.draft, axis: .vertical)
                .lineLimit(1...6)
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
                .frame(minHeight: 44)
                .background(.background, in: .rect(cornerRadius: 22))
                .overlay(RoundedRectangle(cornerRadius: 22).strokeBorder(.separator))
            if model.isReplying {
                Button {
                    Task { await model.stop() }
                } label: {
                    Label("Stop", systemImage: "stop.circle.fill")
                        .font(.largeTitle)
                        .frame(minWidth: 44, minHeight: 44)
                        .contentShape(.rect)
                }
                .disabled(model.reply?.responseId == nil)
            } else {
                Button {
                    model.send()
                    didSend()
                } label: {
                    Label("Send", systemImage: "arrow.up.circle.fill")
                        .font(.largeTitle)
                        .frame(minWidth: 44, minHeight: 44)
                        .contentShape(.rect)
                }
                .disabled(!model.canSend)
            }
        }
        .labelStyle(.iconOnly)
        .buttonStyle(.borderless)
        .padding(.horizontal)
        .padding(.vertical, 8)
        .background(.bar)
    }
}
