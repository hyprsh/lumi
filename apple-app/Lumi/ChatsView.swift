import LumiKit
import SwiftUI

/// The Chats tab: the conversations, newest first, and the button for a new one.
struct ChatsView: View {
    @Environment(DeviceSession.self) private var device
    @Environment(AppState.self) private var app
    @Environment(\.calendar) private var calendar
    @Environment(\.locale) private var locale
    @State private var conversations: [ConversationSummary]?
    @State private var loadError: String?
    @State private var pendingDelete: ConversationSummary?
    /// A refresh or delete that failed while the list is shown.
    @State private var failure: Failure?

    struct Failure {
        let title: String
        let message: String
    }

    enum Route: Hashable {
        /// `running`: the message whose reply still ran when the list loaded, to attach to (after a relaunch).
        case conversation(id: Int, title: String?, running: String? = nil)
        /// A chat without a conversation yet; the server creates it with the first message.
        case new(UUID)
    }

    var body: some View {
        @Bindable var app = app
        NavigationStack(path: $app.chatsPath) {
            List {
                ForEach(ChatSection.sections(conversations ?? [], now: .now, calendar: calendar)) { section in
                    Section {
                        ForEach(section.conversations) { conversation in
                            NavigationLink(
                                value: Route.conversation(
                                    id: conversation.id, title: conversation.title, running: conversation.running)
                            ) {
                                ChatRow(conversation: conversation)
                            }
                            // Not the destructive role: that removes the row before the question is answered.
                            .swipeActions {
                                Button {
                                    pendingDelete = conversation
                                } label: {
                                    Label("Delete", systemImage: "trash")
                                }
                                .tint(.red)
                            }
                        }
                    } header: {
                        title(of: section.period)
                    }
                }
            }
            .overlay { emptyState }
            .navigationTitle("Chats")
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button {
                        app.chatsPath.append(.new(UUID()))
                    } label: {
                        Label("New Chat", systemImage: "square.and.pencil")
                    }
                }
            }
            .task { await load() }
            .refreshable { await load() }
            .confirmationDialog(
                "Delete This Chat?", isPresented: $pendingDelete.isPresent(), titleVisibility: .visible,
                presenting: pendingDelete
            ) { conversation in
                Button("Delete Chat", role: .destructive) {
                    Task { await delete(conversation) }
                }
                Button("Cancel", role: .cancel) {}
            } message: { _ in
                Text("The chat and its messages will be gone. What Lumi remembered from it stays in Memories.")
            }
            .alert(failure?.title ?? "", isPresented: $failure.isPresent(), presenting: failure) { _ in
                Button("OK") {}
            } message: { failure in
                Text(failure.message)
            }
            .navigationDestination(for: Route.self) { route in
                switch route {
                case .conversation(let id, let title, let running):
                    ChatView(model: app.chats.chat(id), title: title, running: running)
                case .new(let key):
                    ChatView(model: app.chats.newChat(key), title: nil, running: nil)
                }
            }
        }
    }

    private func title(of period: ChatSection.Period) -> Text {
        switch period {
        case .today: return Text("Today")
        case .yesterday: return Text("Yesterday")
        case .previous7Days: return Text("Previous 7 Days")
        case .previous30Days: return Text("Previous 30 Days")
        case .month(let start):
            // The year only when it is not this one.
            var format = Date.FormatStyle().month(.wide)
            if !calendar.isDate(start, equalTo: .now, toGranularity: .year) { format = format.year() }
            format.locale = locale
            format.calendar = calendar
            format.timeZone = calendar.timeZone
            return Text(start, format: format)
        }
    }

    @ViewBuilder private var emptyState: some View {
        if conversations?.isEmpty == true {
            ContentUnavailableView {
                Label("No Chats Yet", systemImage: "bubble.left.and.bubble.right")
            } description: {
                Text("Start a chat with Lumi, and it will appear here.")
            } actions: {
                Button("New Chat") { app.chatsPath.append(.new(UUID())) }
            }
        } else if conversations == nil, let loadError {
            ContentUnavailableView {
                Label("Can’t Load Chats", systemImage: "wifi.exclamationmark")
            } description: {
                Text(loadError)
            } actions: {
                Button("Try Again") { Task { await load() } }
            }
        } else if conversations == nil {
            ProgressView()
        }
    }

    /// A 401 unpairs inside `DeviceSession.call`; a cancelled load (the screen closed) shows nothing.
    private func load() async {
        do {
            conversations = try await device.call { try await $0.conversations() }
            loadError = nil
        } catch APIError.cancelled, APIError.unauthorized {
            return
        } catch {
            loadError = error.userMessage
            if conversations != nil {
                failure = Failure(title: String(localized: "Can’t Load Chats"), message: error.userMessage)
            }
        }
    }

    private func delete(_ conversation: ConversationSummary) async {
        do {
            try await device.call { try await $0.deleteConversation(conversation.id) }
            app.chats.remove(conversation.id)
            if app.talk.conversationId == conversation.id { app.talk.show(conversation: nil) }
            conversations?.removeAll { $0.id == conversation.id }
        } catch APIError.cancelled, APIError.unauthorized {
            return
        } catch {
            failure = Failure(title: String(localized: "Couldn’t Delete the Chat"), message: error.userMessage)
        }
    }
}

/// A row of text, as in Notes: the title and time, and a line of the last message.
private struct ChatRow: View {
    let conversation: ConversationSummary
    @Environment(\.calendar) private var calendar
    @Environment(\.locale) private var locale
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        let time = Text(ChatSection.rowTime(conversation.updatedAt, now: .now, calendar: calendar, locale: locale))
            .lineLimit(1)
        let title = Text(conversation.title ?? String(localized: "New Chat")).font(.headline)
        VStack(alignment: .leading, spacing: 2) {
            if typeSize.isAccessibilitySize {
                title.lineLimit(3)
                time.font(.subheadline).foregroundStyle(.secondary)
                if !conversation.preview.isEmpty {
                    Text(conversation.preview).font(.subheadline).foregroundStyle(.secondary).lineLimit(2)
                }
            } else {
                title.lineLimit(1)
                // The time stays whole; a chat without a preview keeps this line, so rows are equally high.
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    time.fixedSize()
                    Text(conversation.preview).lineLimit(1)
                }
                .font(.subheadline)
                .foregroundStyle(.secondary)
            }
        }
        .padding(.vertical, 2)
    }
}
