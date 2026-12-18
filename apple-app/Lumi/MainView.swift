import SwiftUI

/// The tabs of docs/app.md#structure. Reminders comes in M3.
struct MainView: View {
    @State private var alreadyPaired = false

    var body: some View {
        TabView {
            Tab("Home", systemImage: "house.fill") {
                HomeView()
            }
            Tab("Chats", systemImage: "bubble.left.and.bubble.right.fill") {
                NavigationStack {
                    Placeholder(text: "Your chats with Lumi will appear here.")
                        .navigationTitle("Chats")
                }
            }
            Tab("Talk", systemImage: "waveform", role: .prominent) {
                NavigationStack {
                    Placeholder(text: "Talk with Lumi here, hands free.")
                        .navigationTitle("Talk")
                }
            }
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
