import LumiKit
import SwiftUI

extension View {
    /// The question before a chat is deleted, the delete itself and its error: the same for the swipe in the chat list
    /// and the menu inside the chat. Setting `pending` to a conversation id asks.
    func chatDeletion(_ pending: Binding<Int?>, onDeleted: @escaping (Int) -> Void) -> some View {
        modifier(ChatDeletion(pending: pending, onDeleted: onDeleted))
    }
}

private struct ChatDeletion: ViewModifier {
    @Binding var pending: Int?
    let onDeleted: (Int) -> Void
    @Environment(AppState.self) private var app
    @State private var failure: String?

    func body(content: Content) -> some View {
        content
            .confirmationDialog(
                "Delete This Chat?", isPresented: $pending.isPresent(), titleVisibility: .visible, presenting: pending
            ) { id in
                Button("Delete Chat", role: .destructive) {
                    Task { await delete(id) }
                }
                Button("Cancel", role: .cancel) {}
            } message: { _ in
                Text("The chat and its messages will be gone. What Lumi remembered from it stays in Memories.")
            }
            .alert("Couldn’t Delete the Chat", isPresented: $failure.isPresent(), presenting: failure) { _ in
                Button("OK") {}
            } message: { message in
                Text(message)
            }
    }

    /// A 401 unpairs inside `DeviceSession.call`; a cancelled call shows nothing.
    private func delete(_ id: Int) async {
        do {
            try await app.delete(chat: id)
            onDeleted(id)
        } catch APIError.cancelled, APIError.unauthorized {
            return
        } catch {
            failure = error.userMessage
        }
    }
}
