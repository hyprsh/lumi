import LumiKit
import SwiftUI

/// Which tab is open, the chats of this session, and Talk, whose conversation a chat can hand over and take back.
@Observable
final class AppState {
    /// One model per chat, so a chat left while its reply runs shows the same reply when it is opened again.
    let chats: ConversationModels
    let talk: TalkModel
    let microphone: MicrophoneAccess

    init(chats: ConversationModels, talk: TalkModel, microphone: MicrophoneAccess) {
        self.chats = chats
        self.talk = talk
        self.microphone = microphone
    }

    enum Section: Hashable {
        case home, chats, talk
    }

    var section = Section.home
    /// The screens open in the Chats tab.
    var chatsPath: [ChatsView.Route] = []

    /// A chat's Talk button: Talk continues this conversation, or starts a new one for nil.
    func talk(in conversationId: Int?) {
        talk.show(conversation: conversationId)
        section = .talk
    }

    /// Talk's Chat button: the same conversation as text.
    func openChat(_ conversationId: Int) {
        chatsPath = [.conversation(id: conversationId, title: nil)]
        section = .chats
    }
}

/// The tabs of docs/app.md#structure. Reminders comes in M3.
struct MainView: View {
    @State private var alreadyPaired = false
    @State private var state: AppState

    init(device: DeviceSession) {
        #if DEBUG
            if let demo = TalkDemo.current {
                _state = State(initialValue: demo.state(device: device))
                return
            }
        #endif
        // Never voice processing in the simulator or on a Mac: it hung the Mac's audio for every program
        // (docs/voice.md).
        #if targetEnvironment(simulator)
            let engine: any VoiceEngine = SilentAudioEngine()
        #else
            let engine: any VoiceEngine =
                ProcessInfo.processInfo.isiOSAppOnMac ? SilentAudioEngine() : AudioEngine()
        #endif
        _state = State(
            initialValue: AppState(
                chats: ConversationModels(device: device), talk: TalkModel(device: device, engine: engine),
                microphone: MicrophoneAccess()))
    }

    var body: some View {
        TabView(selection: $state.section) {
            Tab("Home", systemImage: "house.fill", value: .home) {
                HomeView()
            }
            Tab("Chats", systemImage: "bubble.left.and.bubble.right.fill", value: .chats) {
                ChatsView()
            }
            Tab("Talk", image: "TalkFace", value: .talk, role: .prominent) {
                TalkView()
            }
        }
        .environment(state)
        // Only unpairing removes this view: its chats stop listening.
        .onDisappear {
            state.chats.removeAll()
            state.talk.close()
        }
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
