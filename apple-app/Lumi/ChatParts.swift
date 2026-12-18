import LumiKit
import SwiftUI

/// What memory chips and question cards ask of their screen's model: the chat's or Talk's.
protocol TurnActions: AnyObject {
    func undo(_ chip: MemoryChip) async
    func share(_ question: ShareQuestion) async
    func makePrivate(_ chip: MemoryChip) async
    func edit(_ chip: MemoryChip, _ content: String) async
    func keepPrivate(_ chip: MemoryChip) async
    func answer(_ confirmation: Confirmation, approve: Bool) async
}

extension ConversationModel: TurnActions {}
extension TalkModel: TurnActions {}

/// A message: the user's in a soft tinted bubble on the trailing side, Lumi's as plain text on the leading side.
struct EntryView: View {
    let entry: ChatEntry
    let model: ConversationModel

    var body: some View {
        switch entry.role {
        case .user:
            VStack(alignment: .trailing, spacing: 8) {
                Text(entry.text)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 10)
                    .background(Color.accentColor.opacity(0.16), in: .rect(cornerRadius: 20))
                    .accessibilityLabel(Text("You: \(entry.text)"))
                ForEach(entry.memories) { chip in
                    MemoryChipView(chip: chip, model: model)
                }
            }
            .padding(.leading, 40)
            .frame(maxWidth: .infinity, alignment: .trailing)
        case .assistant:
            VStack(alignment: .leading, spacing: 8) {
                // Each question stays where it came in the answer.
                let pieces = answerPieces(entry.text, at: entry.confirmations.map(\.offset))
                ForEach(pieces.indices, id: \.self) { index in
                    if index > 0 {
                        ConfirmationCard(confirmation: entry.confirmations[index - 1], model: model, ended: true)
                    }
                    AnswerText(lines: AnswerFormat(pieces[index]).lines)
                }
                if entry.interrupted {
                    Text("Stopped")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                }
                ForEach(entry.sources.indices, id: \.self) { index in
                    SourcesView(sources: entry.sources[index])
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}

/// Lumi's text as lines: list items with a hanging indent, headings in bold, inline Markdown inside each line.
struct AnswerText: View {
    let lines: [AnswerLine]

    var body: some View {
        // Blank lines at the start come from text that followed a question.
        let shown = lines.drop { $0.kind == .blank }
        if !shown.isEmpty {
            VStack(alignment: .leading, spacing: 2) {
                ForEach(shown.indices, id: \.self) { index in
                    line(shown[index])
                }
            }
            .textSelection(.enabled)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(Text("Lumi: \(shown.map { String($0.text.characters) }.joined(separator: "\n"))"))
        }
    }

    @ViewBuilder private func line(_ line: AnswerLine) -> some View {
        switch line.kind {
        case .text:
            Text(line.text)
        case .heading:
            Text(line.text).font(.headline)
        case .code:
            Text(line.text).font(.callout.monospaced())
        case .blank:
            Color.clear.frame(height: 8)
        case .bullet:
            item("•", line.text)
        case .number(let number):
            item(number, line.text)
        }
    }

    private func item(_ marker: String, _ text: AttributedString) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            Text(verbatim: marker).monospacedDigit()
            Text(text)
        }
        .padding(.leading, 4)
    }
}

/// The reply as it streams, with what Lumi is doing, its questions and sources, and how it ended if it failed.
struct ReplyView: View {
    let reply: StreamingReply
    let model: ConversationModel
    let follow: () -> Void
    let reveal: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            // The text before each question is finished; only the text after the last one grows.
            let finished = answerPieces(reply.text, at: reply.confirmations.map(\.offset)).dropLast()
            ForEach(reply.confirmations.indices, id: \.self) { index in
                AnswerText(lines: AnswerFormat(finished[index]).lines)
                ConfirmationCard(confirmation: reply.confirmations[index], model: model, ended: false)
            }
            AnswerText(lines: reply.format.lines)
            if reply.phase == .streaming, reply.text.isEmpty || reply.activity != nil,
                reply.confirmations.allSatisfy(\.isFinal)
            {
                HStack(spacing: 8) {
                    ProgressView()
                    Text(activityText(reply.activity))
                }
                .font(.subheadline)
                .foregroundStyle(.secondary)
                .accessibilityElement(children: .combine)
            }
            ForEach(reply.sources.indices, id: \.self) { index in
                SourcesView(sources: reply.sources[index])
            }
            if reply.phase != .streaming {
                VStack(alignment: .leading, spacing: 4) {
                    // The icon above the text, so the text gets the full width at large sizes.
                    VStack(alignment: .leading, spacing: 4) {
                        Image(systemName: "exclamationmark.triangle")
                            .accessibilityHidden(true)
                        Text(reply.endMessage ?? "")
                    }
                    Button {
                        model.retry()
                    } label: {
                        Text(reply.phase == .lost ? "Show Answer" : "Try Again")
                            .frame(minHeight: 44)
                            .contentShape(.rect)
                    }
                }
                .font(.subheadline)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .onChange(of: reply.text) { follow() }
        .onChange(of: reply.confirmations.count) { reveal() }
        // A chat opened again with its question still open.
        .onAppear {
            if !reply.confirmations.allSatisfy(\.isFinal) { reveal() }
        }
        .onChange(of: reply.phase) { follow() }
    }

}

/// One quiet line for the running tool.
func activityText(_ activity: String?) -> LocalizedStringKey {
    switch activity {
    case nil: "Thinking…"
    case "web_search": "Searching the web…"
    case "web_fetch": "Reading a web page…"
    case "search_memory": "Checking what I remember…"
    case "search_conversations": "Looking through your chats…"
    case "save_memory", "update_memory", "share_memory", "delete_memory": "Updating memories…"
    default: "Working on it…"
    }
}

extension StreamingReply {
    /// Why the reply stopped early, in plain words; nil while it streams.
    var endMessage: String? {
        switch phase {
        case .streaming: nil
        case .lost: String(localized: "The connection was lost. Lumi may still be answering.")
        case .failed("llm_unavailable"): String(localized: "Lumi couldn’t answer just now. Try again in a moment.")
        case .failed("llm_timeout"): String(localized: "Lumi took too long to answer. Try again.")
        case .failed("tool_limit"): String(localized: "Lumi needed too many steps for this. Try asking more simply.")
        case .failed: String(localized: "Something went wrong. Try again.")
        }
    }
}

/// The fill of chips and cards. With it, the accent text keeps 5.8:1 in light and 9.2:1 in dark.
private let cardFill = Color(uiColor: .secondarySystemBackground)

/// What a turn saved or changed, with Undo, Edit and the scope; a suggestion to share has its own two actions. Anything
/// that puts the memory into the family asks first, as the Memories view does.
struct MemoryChipView: View {
    let chip: MemoryChip
    let model: any TurnActions
    @State private var question: ShareQuestion?
    @State private var editing = false
    @State private var editedText = ""
    @State private var busy = false

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Label(title, systemImage: symbol)
                .font(.subheadline.weight(.semibold))
            if let content = chip.content {
                Text(content)
                    .font(.subheadline)
                    .strikethrough(chip.isUndone && chip.action == .saved)
            }
            actions
        }
        .padding(.horizontal, 12)
        .padding(.top, 10)
        .padding(.bottom, hasActions ? 0 : 10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .multilineTextAlignment(.leading)
        .background(cardFill, in: .rect(cornerRadius: 14))
        .disabled(busy)
        .alert("Edit Memory", isPresented: $editing) {
            TextField("Memory", text: $editedText)
            Button("Cancel", role: .cancel) {}
            Button("Save") { run { await model.edit(chip, editedText) } }
        }
        .shareQuestion($question, write: \.write) { question in
            busy = true
            await model.share(question)
            busy = false
        }
        .accessibilityElement(children: .contain)
        #if DEBUG
            .task {
                if [.share, .long].contains(ChatDemo.current) || TalkDemo.current == .share {
                    question = chip.shareQuestion
                }
            }
        #endif
    }

    private var hasActions: Bool {
        (chip.suggestsSharing && !chip.isUndone) || chip.canUndo || chip.canEdit || chip.canShare
            || chip.canMakePrivate
    }

    @ViewBuilder private var actions: some View {
        if hasActions {
            ViewThatFits {
                HStack(spacing: 16) { buttons }
                VStack(alignment: .leading, spacing: 0) { buttons }
            }
        }
    }

    @ViewBuilder private var buttons: some View {
        if chip.suggestsSharing, !chip.isUndone {
            ask("Share With Family", chip.shareQuestion)
            action("Keep Private") { await model.keepPrivate(chip) }
        } else {
            if chip.undoShares {
                ask("Undo", chip.undoQuestion)
            } else if chip.canUndo {
                action("Undo") { await model.undo(chip) }
            }
            if chip.canEdit {
                Button {
                    editedText = chip.content ?? ""
                    editing = true
                } label: {
                    actionLabel("Edit")
                }
            }
            if chip.showsShare {
                ask("Share With Family", chip.shareQuestion)
            } else if chip.canMakePrivate {
                action("Make Private") { await model.makePrivate(chip) }
            }
        }
    }

    /// A button that opens the question; none without one.
    @ViewBuilder private func ask(_ title: LocalizedStringKey, _ question: ShareQuestion?) -> some View {
        if let question {
            Button {
                self.question = question
            } label: {
                actionLabel(title)
            }
        }
    }

    private func action(_ title: LocalizedStringKey, _ work: @escaping () async -> Void) -> some View {
        Button {
            run(work)
        } label: {
            actionLabel(title)
        }
    }

    /// At least 44 by 44 pt, all of it tappable.
    private func actionLabel(_ title: LocalizedStringKey) -> some View {
        Text(title)
            .multilineTextAlignment(.leading)
            .frame(minWidth: 44, minHeight: 44, alignment: .leading)
            .contentShape(.rect)
    }

    private func run(_ action: @escaping () async -> Void) {
        busy = true
        Task {
            await action()
            busy = false
        }
    }

    private var title: LocalizedStringKey {
        if chip.isUndone { return chip.action == .saved ? "Not saved" : "Change undone" }
        if chip.suggestsSharing { return "Share with the family?" }
        switch (chip.action, chip.scope) {
        case (.saved, .family): return "Saved for the family"
        case (.saved, _): return "Saved just for you"
        case (.updated, _): return "Memory updated"
        case (.shared, .family): return "Shared with the family"
        case (.shared, _): return "Made private"
        case (.deleted, _): return "Memory deleted"
        }
    }

    private var symbol: String {
        if chip.isUndone { return "arrow.uturn.backward" }
        switch chip.action {
        case .deleted: return "trash"
        case .shared, .saved, .updated: return chip.scope == .family ? "person.2.fill" : "lock.fill"
        }
    }
}

/// A question before Lumi does something, with the server's summary and the answer buttons; afterwards the outcome.
struct ConfirmationCard: View {
    let confirmation: Confirmation
    let model: any TurnActions
    /// The reply ended: an answered question whose outcome never came says only that it was answered.
    let ended: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Label(
                confirmation.keepsPrivateOnNo ? "Share with the family?" : "Confirm", systemImage: "questionmark.bubble"
            )
            .font(.subheadline.weight(.semibold))
            Text(confirmation.summary)
            switch confirmation.state {
            case .open:
                ViewThatFits {
                    HStack(spacing: 12) { buttons }
                    VStack(spacing: 8) { buttons }
                }
            case .answering where ended || confirmation.isEnded:
                outcome("Answered", "checkmark.bubble")
            case .answering:
                ProgressView()
                    .frame(minHeight: 44)
            case .approved:
                outcome(doneText, "checkmark.circle")
            case .keptPrivate:
                outcome("Kept private", "lock.fill")
            case .declined, .unanswered:
                outcome("Not done", "xmark.circle")
            case .failed:
                outcome("That didn’t work.", "exclamationmark.triangle")
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(cardFill, in: .rect(cornerRadius: 14))
        .accessibilityElement(children: .contain)
    }

    /// A no to a family save still saves it, for the user alone, so its button says so instead of "Cancel".
    @ViewBuilder private var buttons: some View {
        Button(confirmation.keepsPrivateOnNo ? "Keep Private" : "Cancel") { answer(false) }
            .buttonStyle(CardButtonStyle(label: .primary))
        Button(verb, role: isDestructive ? .destructive : nil) { answer(true) }
            .buttonStyle(CardButtonStyle(label: isDestructive ? .destructiveText : .accentColor))
    }

    /// In the primary colour: 18.8:1 on the card in light, 17.0:1 in dark.
    private func outcome(_ text: LocalizedStringKey, _ symbol: String) -> some View {
        Label(text, systemImage: symbol)
            .font(.subheadline.weight(.semibold))
            .frame(minHeight: 44, alignment: .leading)
    }

    private func answer(_ approve: Bool) {
        Task { await model.answer(confirmation, approve: approve) }
    }

    private var isDestructive: Bool { confirmation.tool.hasPrefix("delete_") }

    /// The yes button says what happens, and a delete names the thing.
    private var verb: LocalizedStringKey {
        if confirmation.keepsPrivateOnNo { return "Share" }
        return switch confirmation.tool {
        case "save_memory": "Save"
        case "update_memory": "Change"
        case "share_memory": "Share"
        case "delete_memory": "Delete Memory"
        case "web_search": "Search"
        case let tool where tool.hasPrefix("delete_"): "Delete"
        default: "Allow"
        }
    }

    private var doneText: LocalizedStringKey {
        if confirmation.keepsPrivateOnNo { return "Shared with the family" }
        return switch confirmation.tool {
        case "save_memory": "Saved"
        case "update_memory": "Changed"
        case "share_memory": "Shared"
        case "web_search": "Searched"
        case let tool where tool.hasPrefix("delete_"): "Deleted"
        default: "Done"
        }
    }
}

/// An outlined button on the card, never filled: the composer's Send or Stop is the view's one filled control. The
/// fill is the page's background, so the labels keep their contrast: primary 21:1, accent 6.4:1 in light and 11.3:1
/// in dark, the destructive red 5.7:1 and 7.5:1.
struct CardButtonStyle: ButtonStyle {
    let label: Color
    /// Not a capsule: a label wrapped to two lines at large sizes would distort it.
    private let shape = RoundedRectangle(cornerRadius: 14, style: .continuous)

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.body.weight(.semibold))
            .foregroundStyle(label)
            .padding(.horizontal, 16)
            .frame(maxWidth: .infinity, minHeight: 44)
            .background(Color(uiColor: .systemBackground), in: shape)
            .overlay(shape.strokeBorder(.separator))
            .contentShape(shape)
            .opacity(configuration.isPressed ? 0.6 : 1)
    }
}

extension Color {
    /// A red that keeps 4.5:1 on the page background: systemRed has only 3.6:1 on white.
    static let destructiveText = Color(
        uiColor: UIColor { traits in
            traits.userInterfaceStyle == .dark
                ? UIColor(red: 1, green: 0x69 / 255, blue: 0x61 / 255, alpha: 1)
                : UIColor(red: 0xC4 / 255, green: 0x28 / 255, blue: 0x1C / 255, alpha: 1)
        })
}

/// What a web search asked and found, or the page Lumi read, as links.
struct SourcesView: View {
    let sources: Sources

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Group {
                if let query = sources.query {
                    Text("Searched for “\(query)”")
                } else {
                    Text("Read")
                }
            }
            .font(.footnote)
            .foregroundStyle(.secondary)
            if sources.items.isEmpty {
                Text("Nothing found.")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }
            ForEach(sources.items, id: \.self) { item in
                if let link = item.link {
                    Link(destination: link) {
                        Label(item.title.isEmpty ? item.url : item.title, systemImage: "link")
                            // Space between rows that wrap at large sizes.
                            .padding(.vertical, 4)
                            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                            .contentShape(.rect)
                    }
                    .font(.subheadline)
                } else {
                    Text(item.title.isEmpty ? item.url : item.title)
                        .font(.subheadline)
                }
            }
        }
    }
}
