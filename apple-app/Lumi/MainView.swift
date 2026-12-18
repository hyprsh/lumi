import LumiKit
import SwiftUI

/// Which tab is open, the chats of this session, and the conversation Talk continues. Talk itself comes with #21.
@Observable
final class AppState {
    /// One model per chat, so a chat left while its reply runs shows the same reply when it is opened again.
    let chats: ConversationModels

    init(chats: ConversationModels) {
        self.chats = chats
    }

    enum Section: Hashable {
        case home, chats, talk
    }

    var section = Section.home
    /// The conversation the voice button handed to Talk; nil starts a new one.
    var talkConversationId: Int?

    func talk(in conversationId: Int?) {
        talkConversationId = conversationId
        section = .talk
    }
}

/// The tabs of docs/app.md#structure. Reminders comes in M3.
struct MainView: View {
    @State private var alreadyPaired = false
    @State private var state: AppState

    init(device: DeviceSession) {
        _state = State(initialValue: AppState(chats: ConversationModels(device: device)))
    }

    var body: some View {
        TabView(selection: $state.section) {
            Tab("Home", systemImage: "house.fill", value: .home) {
                HomeView()
            }
            Tab("Chats", systemImage: "bubble.left.and.bubble.right.fill", value: .chats) {
                ChatsView()
            }
            Tab("Talk", systemImage: "waveform", value: .talk, role: .prominent) {
                NavigationStack {
                    Placeholder(text: "Talk with Lumi here, hands free.")
                        .navigationTitle("Talk")
                }
            }
        }
        .environment(state)
        // Only unpairing removes this view: its chats stop listening.
        .onDisappear { state.chats.removeAll() }
        .onOpenURL { url in
            if url.scheme?.lowercased() == "lumi", url.host()?.lowercased() == "pair" { alreadyPaired = true }
        }
        .alert("Already Paired", isPresented: $alreadyPaired) {
            Button("OK") {}
        } message: {
            Text("To pair this iPhone again, unpair it in Profile first.")
        }
    }
}

struct HomeView: View {
    var body: some View {
        NavigationStack {
            Placeholder(text: "Your briefing and what’s next will appear here.")
                .navigationTitle("Home")
                .toolbar {
                    ToolbarItem(placement: .topBarTrailing) {
                        NavigationLink {
                            ProfileView()
                        } label: {
                            Label("Profile", systemImage: "person.crop.circle")
                        }
                    }
                }
        }
    }
}

/// A screen that later issues fill.
struct Placeholder: View {
    let text: LocalizedStringKey

    var body: some View {
        ScrollView {
            Text(text)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
                .frame(maxWidth: .infinity)
                .padding()
        }
    }
}
