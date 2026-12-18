import Foundation
import Observation

/// A memory a turn saved or changed, shown under the user's message with change and undo (docs/memory.md).
public struct MemoryChip: Identifiable, Equatable, Sendable {
    public enum Action: String, Sendable {
        case saved, updated, shared, deleted
    }

    public let id: String
    public let memoryId: Int
    public internal(set) var action: Action
    /// Nil only for a memory deleted before this app saw it.
    public internal(set) var scope: MemoryScope?
    public internal(set) var content: String?
    public internal(set) var previousContent: String?
    /// When the memory last changed, as far as this chip knows: Undo is refused if it changed since.
    public internal(set) var updatedAt: Date?
    /// The extractor suggests sharing it with the family.
    public internal(set) var suggestsSharing = false
    public internal(set) var isUndone = false
    /// Loaded with the conversation, not saved in this session: it may be weeks old or the family's, so only its text
    /// changes here. Undo and the scope live in the Memories view.
    public internal(set) var isFromHistory = false

    /// Saved: delete it. Updated: restore the earlier text. Shared: set the scope back, into the family only where it
    /// may be shared.
    public var canUndo: Bool {
        guard !isUndone, !isFromHistory else { return false }
        switch action {
        case .saved: return true
        case .shared: return !undoShares || canShare
        case .updated: return previousContent != nil
        case .deleted: return false
        }
    }

    /// Undo would put the memory back into the family: the turn made it private. It asks first (`undoQuestion`).
    public var undoShares: Bool { action == .shared && scope == .user }
    /// Offers Share With Family: an Undo that would share is that Share already.
    public var showsShare: Bool { canShare && !undoShares }

    /// Needs the memory's version: a chip from an older server's history has none and offers nothing.
    public var canEdit: Bool { !isUndone && action != .deleted && content != nil && memory != nil }
    /// Share it with the family or make it private.
    public var canChangeScope: Bool { canEdit && !isFromHistory }
    /// By the rules on `Memory`: never a sensitive memory.
    public var canShare: Bool { canChangeScope && memory?.canShare == true }
    /// By the rules on `Memory`: only its author.
    public var canMakePrivate: Bool { canChangeScope && memory?.canMakePrivate == true }
    /// The memory as this chip last saw it; nil for a memory deleted before this app saw it, and for a chip from an
    /// older server's history.
    var memory: Memory?

    /// The question before Share and a suggestion's Share With Family.
    public var shareQuestion: ShareQuestion? { question(undoes: false) }
    /// The question before an Undo that would share.
    public var undoQuestion: ShareQuestion? { undoShares && canUndo ? question(undoes: true) : nil }

    private func question(undoes: Bool) -> ShareQuestion? {
        guard canShare, let memory else { return nil }
        return ShareQuestion(chip: self, write: .share(memory), undoes: undoes)
    }
}

/// The question before a chip puts its memory into the family, as in the Memories view: the text and tags the family
/// will get, from the memory as the chip last saw it. Confirming sends that version, so a memory changed meanwhile is
/// refused (`changed`).
public struct ShareQuestion: Equatable, Sendable {
    /// The chip as it was when the question was asked.
    public let chip: MemoryChip
    public let write: MemoryWrite
    /// Confirming undoes the chip's change, which had made the memory private.
    public let undoes: Bool
}

/// A question before a tool runs, with the server's summary. Its outcome is what the server reported.
public struct Confirmation: Identifiable, Equatable, Sendable {
    public enum State: Equatable, Sendable {
        case open
        /// Answered; the server has not reported the outcome yet.
        case answering(approve: Bool)
        case approved
        case declined
        /// A no to a family save: the server saved it for the user alone (docs/memory.md).
        case keptPrivate
        case failed
        /// No answer before the question ended: timed out, stopped or the reply ended.
        case unanswered
    }

    /// The confirmation id.
    public let id: String
    public let tool: String
    public let summary: String
    public internal(set) var state: State
    /// The tool call whose `tool` events tell the outcome.
    var callId: String?
    /// Where the question came in the answer's text, in UTF-8 bytes: the card stays between the text before and after.
    public internal(set) var offset = 0
    /// Its reply or voice connection ended: an answer whose outcome never came stays answered, without a spinner.
    public internal(set) var isEnded = false
    /// A no saves the memory for the user alone instead of nothing, as the server says in `decline`; the card's buttons
    /// and outcome say so.
    public internal(set) var keepsPrivateOnNo = false
    /// A private memory was saved while this question waited for its outcome: a spoken no.
    var savedPrivately = false

    public var isFinal: Bool {
        switch state {
        case .approved, .declined, .keptPrivate, .failed, .unanswered: true
        case .open, .answering: false
        }
    }
}

/// A message of the conversation, with what its turn showed.
public struct ChatEntry: Identifiable, Equatable, Sendable {
    public let id: String
    /// Nil until the server named the message.
    public internal(set) var messageId: Int?
    public let role: ChatMessage.Role
    public internal(set) var text: String
    public internal(set) var interrupted = false
    /// On the user's message: what its turn saved or changed.
    public internal(set) var memories: [MemoryChip] = []
    /// On an answer: what it searched and read.
    public internal(set) var sources: [Sources] = []
    public internal(set) var confirmations: [Confirmation] = []

    init(id: String, role: ChatMessage.Role, text: String) {
        self.id = id
        self.role = role
        self.text = text
    }

    init(_ message: ChatMessage) {
        id = "m\(message.id)"
        messageId = message.id
        role = message.role
        text = message.content
        interrupted = message.interrupted
        sources = message.sources ?? []
        // An action this build does not know gives no chip, as in the stream.
        memories = message.memories.compactMap {
            guard let action = $0.chipAction else { return nil }
            var chip = MemoryChip(
                id: "m\(message.id)/\($0.id)", memoryId: $0.id, action: action, scope: $0.scope, content: $0.content)
            chip.isFromHistory = true
            if let memory = $0.memory { chip.show(memory) }
            return chip
        }
    }
}

/// The reply being streamed. Its own object, so a token redraws only the reply, not the conversation.
@MainActor
@Observable
public final class StreamingReply {
    public enum Phase: Equatable, Sendable {
        case streaming
        /// The connection ended before the reply did; the server finishes it anyway, so attaching again shows it.
        case lost
        /// An `error` event: the message stays and a retry generates the reply again.
        case failed(code: String)
    }

    public internal(set) var phase = Phase.streaming
    public internal(set) var text = "" {
        didSet { format.update(String(decoding: text.utf8.dropFirst(formatStart), as: UTF8.self)) }
    }
    /// The text after the last question as lines, parsed as it grows. The text before a question is finished.
    public private(set) var format = AnswerFormat()
    private var formatStart = 0
    /// The name of the tool that is running, until the reply goes on.
    public internal(set) var activity: String?
    public internal(set) var sources: [Sources] = []
    public internal(set) var confirmations: [Confirmation] = []
    public internal(set) var responseId: String?
    /// The call waiting for the next `confirm`.
    var waitingCall: String?
}

/// One conversation: its messages, the reply being streamed, sending, stopping, attaching again, confirmations and
/// memory chips. The single place the chat screen reads from. Requests go through `DeviceSession.call`, so a `401`
/// unpairs.
@MainActor
@Observable
public final class ConversationModel: MemoryChipHost {
    public static let pageSize = 50

    /// Nil for a new chat until the server named it.
    public private(set) var conversationId: Int?
    public private(set) var entries: [ChatEntry] = []
    /// While a turn runs, and after it failed or lost its connection.
    public private(set) var reply: StreamingReply?
    public private(set) var isLoaded: Bool
    /// Why the first page could not be loaded; the screen offers to try again.
    public private(set) var loadError: (any Error)?
    public private(set) var hasEarlier = false
    /// The answer the last turn added, for VoiceOver to read once; nil when it added none.
    public private(set) var answerOfLastTurn: String?
    /// The text field. Sending empties it; a send that fails puts the text back.
    public var draft = ""
    /// The last failure, for the screen to show.
    public var error: (any Error)?

    public var isReplying: Bool { reply?.phase == .streaming }
    /// A turn that has not ended: it can be retried or attached to again.
    public var canRetry: Bool { turn != nil && !isReplying }

    let device: DeviceSession
    private var turn: Turn?
    /// The id of a send that failed before the server answered, reused for the same text: the server may have stored
    /// it, and the same id is never stored twice.
    private var failedSend: (text: String, clientMessageId: String)?
    private var isLoadingEarlier = false
    /// Numbers the history loads: only the answer to the newest one is applied.
    private var loadNumber = 0
    /// The chat was opened again while its turn ran: the newest page loads once the turn has ended.
    private var loadsAfterTurn = false
    /// A new number makes the events of an older stream be dropped.
    private var generation = 0
    private(set) var chipEpoch = 0
    /// Tells the store a new chat's conversation id, once the server named it.
    var named: ((Int) -> Void)?
    private(set) var streamTask: Task<Void, Never>?

    private struct Turn {
        let clientMessageId: String
        /// Nil when attaching to a reply that ran when the chat was opened.
        let text: String?
        /// The user's message; for an attached reply known from `start`.
        var entryID: String?
        var started = false
    }
    /// The `clientMessageId` of the last turn this model sent or attached to: the chat list may still name it as
    /// running, and it is never attached to again.
    private var followedMessageId: String?

    public init(device: DeviceSession, conversationId: Int? = nil) {
        self.device = device
        self.conversationId = conversationId
        isLoaded = conversationId == nil
    }

    // MARK: Messages

    /// Loads the newest messages; again when the chat is opened again, because another device may have added to it.
    /// `running` is the `clientMessageId` the chat list names as still being answered: without a turn of its own, the
    /// model then attaches to that reply, once (after a relaunch).
    public func load(running: String? = nil) async {
        let generation = generation
        await loadNewest()
        // A turn that started meanwhile is newer than the list's name.
        guard let running, isLoaded, turn == nil, generation == self.generation, running != followedMessageId
        else { return }
        followedMessageId = running
        answerOfLastTurn = nil
        turn = Turn(clientMessageId: running, text: nil)
        reply = StreamingReply()
        stream()
    }

    private func loadNewest() async {
        guard let conversationId else { return }
        guard !isLoaded || turn == nil else {
            loadsAfterTurn = true
            return
        }
        let generation = generation
        loadNumber += 1
        let number = loadNumber
        do {
            let page = try await device.call { try await $0.messages(in: conversationId, limit: Self.pageSize) }
            guard number == loadNumber else { return }
            // A turn that ran meanwhile is newer than this page (a first load has nothing newer to keep). A page that
            // shows what is shown keeps the entries, with what the chips and questions of this session show.
            guard turn == nil, generation == self.generation || !isLoaded else {
                if turn != nil { loadsAfterTurn = true }
                return
            }
            guard !isLoaded || !shows(page) else { return }
            entries = page.map(ChatEntry.init)
            hasEarlier = page.count == Self.pageSize
            isLoaded = true
            loadError = nil
        } catch APIError.cancelled {
            return
        } catch {
            if isLoaded { fail(error) } else { loadError = error }
        }
    }

    /// The entries show this page and nothing more: the same messages, text and sources, and chips for the same
    /// memories in the same versions. Older pages loaded since are dropped, so nothing there stays unchecked.
    private func shows(_ page: [ChatMessage]) -> Bool {
        guard entries.count == page.count else { return false }
        return zip(entries, page).allSatisfy { entry, message in
            entry.messageId == message.id && entry.text == message.content && entry.interrupted == message.interrupted
                && entry.sources == message.sources ?? []
                && entry.memories.map(\.shown).sorted() == message.memories.compactMap(\.shown).sorted()
        }
    }

    public func loadEarlier() async {
        guard let conversationId, hasEarlier, !isLoadingEarlier, let first = entries.first?.messageId else { return }
        isLoadingEarlier = true
        defer { isLoadingEarlier = false }
        let number = loadNumber
        do {
            let page = try await device.call {
                try await $0.messages(in: conversationId, before: first, limit: Self.pageSize)
            }
            // The list was loaded again meanwhile: this page may not fit in front of it.
            guard number == loadNumber else { return }
            entries.insert(contentsOf: page.map(ChatEntry.init), at: 0)
            hasEarlier = page.count == Self.pageSize
        } catch {
            fail(error)
        }
    }

    // MARK: Turns

    /// The history is there, the draft has text, and no reply runs or may still run on the server.
    public var canSend: Bool {
        guard isLoaded, !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return false }
        if case .failed = reply?.phase { return true }
        return turn == nil
    }

    /// Sends the draft. A reply that failed is given up: the server answers only the newest message.
    public func send() {
        guard canSend else { return }
        let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        draft = ""
        if turn != nil {
            turn = nil
            reply = nil
        }
        error = nil
        beginTurn(text)
        stream()
    }

    /// Attaches again to the turn's reply after a lost connection, or generates it again after an error. Both use the
    /// same `clientMessageId`, so the message is never stored twice.
    public func retry() {
        guard canRetry else { return }
        error = nil
        // The server writes a failed reply again from the start; a lost one it attaches to.
        if case .failed = reply?.phase { reply = StreamingReply() }
        stream()
    }

    /// Attaches again to a reply that is still streaming, such as when the app comes back: a suspended connection may
    /// be dead without saying so.
    public func reattach() {
        guard turn?.started == true, reply?.phase == .streaming || reply?.phase == .lost else { return }
        stream()
    }

    /// Stops listening, such as when the chat was deleted or the device unpaired. The server finishes the reply anyway.
    public func close() {
        chipEpoch += 1
        generation += 1
        streamTask?.cancel()
    }

    /// Stops the reply. The server stores what came so far as interrupted and ends the stream.
    public func stop() async {
        guard isReplying, let responseId = reply?.responseId else { return }
        do {
            try await device.call { try await $0.cancelReply(responseId) }
        } catch APIError.server(404, _) {
            // It ended meanwhile.
        } catch {
            fail(error)
        }
    }

    func beginTurn(_ text: String) {
        let clientMessageId =
            failedSend?.text == text ? failedSend?.clientMessageId ?? UUID().uuidString : UUID().uuidString
        failedSend = nil
        answerOfLastTurn = nil
        let entryID = "c\(clientMessageId)"
        followedMessageId = clientMessageId
        turn = Turn(clientMessageId: clientMessageId, text: text, entryID: entryID)
        entries.append(ChatEntry(id: entryID, role: .user, text: text))
        reply = StreamingReply()
    }

    private func stream() {
        guard let turn, let reply else { return }
        generation += 1
        let generation = generation
        streamTask?.cancel()
        reply.phase = .streaming
        reply.activity = nil
        streamTask = Task {
            do {
                try await device.call { client in
                    let events = try await client.chat(
                        conversationId: conversationId, clientMessageId: turn.clientMessageId, text: turn.text)
                    for try await event in events {
                        guard generation == self.generation else { return }
                        if let event = try ChatEvent(event) { apply(event) }
                    }
                }
                guard generation == self.generation else { return }
                // The stream ended without `done` or `error`.
                if self.reply?.phase == .streaming { self.reply?.phase = .lost }
            } catch {
                guard generation == self.generation else { return }
                if self.turn?.started == false, self.turn?.text == nil {
                    await failAttach(error)
                } else if self.turn?.started == false {
                    failSend(error)
                } else if !(error is CancellationError || error as? APIError == .cancelled) {
                    self.reply?.phase = .lost
                }
            }
            // Opened again while the turn ran: now its history shows.
            if self.turn == nil, loadsAfterTurn {
                loadsAfterTurn = false
                await loadNewest()
            }
        }
    }

    /// Attaching to the reply the chat list named failed: `400` (an id the server does not know) or `404` (another or a
    /// deleted conversation) load the messages again. Any other failure is no answer: opening the chat again attaches
    /// again.
    private func failAttach(_ error: any Error) async {
        turn = nil
        reply = nil
        switch error {
        case APIError.server(400, _), APIError.server(404, _): await loadNewest()
        default:
            followedMessageId = nil
            fail(error)
        }
    }

    /// Nothing of the turn reached the server, or the server refused it: the text goes back into the field.
    private func failSend(_ error: any Error) {
        guard let turn, let text = turn.text else { return }
        entries.removeAll { $0.id == turn.entryID }
        reply = nil
        self.turn = nil
        if draft.isEmpty { draft = text }
        failedSend = (text, turn.clientMessageId)
        // The server may have stored it and be answering: the chat list may name it as running.
        followedMessageId = nil
        fail(error)
    }

    /// Applies one event of the running turn's stream.
    func apply(_ event: ChatEvent) {
        guard var turn, let reply else { return }
        switch event {
        case .start(let conversationId, let userMessageId, let responseId):
            if self.conversationId == nil { named?(conversationId) }
            self.conversationId = conversationId
            // An attached reply belongs to a loaded message.
            if turn.entryID == nil { turn.entryID = entries.last { $0.messageId == userMessageId }?.id }
            updateEntry(turn.entryID) { $0.messageId = userMessageId }
            turn.started = true
            self.turn = turn
            reply.responseId = responseId
            // Attaching and replaying send the text so far again.
            reply.text = ""
        case .delta(let text):
            reply.text += text
            reply.activity = nil
        case .tool(let id, let name, let status):
            switch status {
            case "running": reply.activity = name
            case "waiting":
                reply.waitingCall = id
                reply.activity = nil
            default: reply.activity = nil
            }
            if let index = reply.confirmations.firstIndex(where: { $0.callId == id }) {
                reply.confirmations[index].settle(status)
            }
        case .confirm(let id, let tool, let summary, let keepsPrivate):
            // Attaching again repeats an open question.
            if let index = reply.confirmations.firstIndex(where: { $0.id == id }) {
                reply.confirmations[index].callId = reply.waitingCall
            } else {
                var confirmation = Confirmation(
                    id: id, tool: tool, summary: summary, state: .open, callId: reply.waitingCall)
                confirmation.keepsPrivateOnNo = keepsPrivate
                confirmation.offset = reply.text.utf8.count
                reply.confirmations.append(confirmation)
                reply.startFormat(at: confirmation.offset)
            }
        case .memory(let change):
            updateEntry(turn.entryID) { $0.add(change) }
            reply.confirmations.noteSaved(change)
        case .sources(let sources):
            // Attaching replays the sources so far (an older server does not): each shows once.
            if !reply.sources.contains(sources) { reply.sources.append(sources) }
        case .done(let messageId, let finishReason):
            finish(messageId: messageId, cancelled: finishReason == "cancelled")
        case .error(let code, _):
            reply.phase = .failed(code: code)
            reply.activity = nil
            reply.endQuestions()
        }
    }

    private func finish(messageId: Int?, cancelled: Bool) {
        guard let turn, let reply else { return }
        reply.endQuestions()
        let answerID = messageId.map { "m\($0)" } ?? "r\(turn.clientMessageId)"
        // An attached reply that ended before the messages loaded is there already.
        if !entries.contains(where: { $0.id == answerID }),
            messageId != nil || !reply.text.isEmpty || !reply.sources.isEmpty || !reply.confirmations.isEmpty
        {
            var answer = ChatEntry(id: answerID, role: .assistant, text: reply.text)
            answer.messageId = messageId
            answer.interrupted = cancelled
            answer.sources = reply.sources
            answer.confirmations = reply.confirmations
            entries.append(answer)
            if !reply.text.isEmpty { answerOfLastTurn = reply.text }
        }
        self.reply = nil
        self.turn = nil
    }

    // MARK: Confirmations

    public func answer(_ confirmation: Confirmation, approve: Bool) async {
        guard let reply, let index = reply.confirmations.firstIndex(where: { $0.id == confirmation.id }),
            reply.confirmations[index].state == .open
        else { return }
        reply.confirmations[index].state = .answering(approve: approve)
        let result: Confirmation.State?
        do {
            try await device.call { try await $0.answerConfirmation(confirmation.id, approve: approve) }
            result = nil
        } catch APIError.server(404, _) {
            // Answered, timed out or ended meanwhile.
            result = .unanswered
        } catch {
            result = .open
            fail(error)
        }
        // The outcome may have arrived while the answer was on its way; it wins.
        if let result, let index = self.reply?.confirmations.firstIndex(where: { $0.id == confirmation.id }),
            self.reply?.confirmations[index].state == .answering(approve: approve)
        {
            self.reply?.confirmations[index].state = result
        }
    }

    // MARK: Memory chips

    /// An Undo that would share needs its question: `share(_:)` with the chip's `undoQuestion`.
    public func undo(_ chip: MemoryChip) async { await undoChip(chip) }
    /// Shares it, or undoes a change that made it private, once the question was answered with Share.
    public func share(_ question: ShareQuestion) async { await shareChip(question) }
    public func makePrivate(_ chip: MemoryChip) async { await makeChipPrivate(chip) }
    public func edit(_ chip: MemoryChip, _ content: String) async { await editChip(chip, content) }
    /// Dismisses the suggestion to share it.
    public func keepPrivate(_ chip: MemoryChip) async { await keepChipPrivate(chip) }

    func updateChip(_ id: String, _ memory: Memory?, _ update: (inout MemoryChip) -> Void) {
        entries.updateChip(id, memory, update)
    }

    // MARK: Helpers

    private func updateEntry(_ id: String?, _ change: (inout ChatEntry) -> Void) {
        guard let index = entries.firstIndex(where: { $0.id == id }) else { return }
        change(&entries[index])
    }

    /// A 401 unpaired the device inside `DeviceSession.call`, and a cancelled request belongs to a screen that left:
    /// neither is shown here.
    func fail(_ error: any Error) {
        if error as? APIError == .cancelled || error is CancellationError { return }
        self.error = error
    }
}

/// A model that shows memory chips: the chat's and Talk's. Undo, scope and edit are requests through the device
/// session, applied to the chip the same way on both screens.
@MainActor protocol MemoryChipHost: AnyObject {
    var device: DeviceSession { get }
    /// Changes when the screen's model is closed: a request that finishes after that changes nothing.
    var chipEpoch: Int { get }
    /// Applies the memory a request returned, if any, then `update`, to the chip with this id.
    func updateChip(_ id: String, _ memory: Memory?, _ update: (inout MemoryChip) -> Void)
    func fail(_ error: any Error)
}

extension MemoryChipHost {
    /// Saved: delete it. Updated: restore the earlier text. Shared: set the scope back. Sends `ifUpdatedAt`, so a
    /// memory that changed elsewhere since is left alone (`changed`).
    func undoChip(_ chip: MemoryChip) async {
        guard chip.canUndo else { return }
        switch chip.action {
        case .saved:
            await change(chip) {
                try await $0.deleteMemory(chip.memoryId, ifUpdatedAt: chip.updatedAt)
                return nil
            } update: {
                $0.isUndone = true
            }
        case .updated:
            guard let previous = chip.previousContent else { return }
            await change(chip) {
                try await $0.updateMemory(chip.memoryId, .content(previous), ifUpdatedAt: chip.updatedAt)
            } update: {
                $0.isUndone = true
            }
        case .shared:
            // Back into the family only after the question (`shareChip`).
            guard !chip.undoShares else { return }
            await change(chip) {
                try await $0.updateMemory(chip.memoryId, .scope(.user), ifUpdatedAt: chip.updatedAt)
            } update: {
                $0.isUndone = true
            }
        case .deleted:
            return
        }
    }

    /// Sends the version the question showed, so a memory changed since is never shared unseen (`changed`).
    func shareChip(_ question: ShareQuestion) async {
        let chip = question.chip
        guard let memory = question.write.memory, memory.id == chip.memoryId,
            question.undoes ? chip.undoShares && chip.canUndo : chip.canShare
        else { return }
        await change(chip) {
            try await $0.updateMemory(memory.id, .scope(.family), ifUpdatedAt: memory.updatedAt)
        } update: {
            if question.undoes { $0.isUndone = true }
        }
    }

    /// Like Undo, every change names the version the chip last saw, so a memory changed elsewhere is never overwritten
    /// unseen (`changed`).
    func makeChipPrivate(_ chip: MemoryChip) async {
        guard chip.canMakePrivate else { return }
        await change(chip) { try await $0.updateMemory(chip.memoryId, .scope(.user), ifUpdatedAt: chip.updatedAt) }
    }

    func editChip(_ chip: MemoryChip, _ content: String) async {
        let content = content.trimmingCharacters(in: .whitespacesAndNewlines)
        guard chip.canEdit, !content.isEmpty, content != chip.content else { return }
        await change(chip) {
            try await $0.updateMemory(chip.memoryId, .content(content), ifUpdatedAt: chip.updatedAt)
        }
    }

    func keepChipPrivate(_ chip: MemoryChip) async {
        guard chip.suggestsSharing else { return }
        await change(chip) {
            try await $0.updateMemory(chip.memoryId, .dismissSuggestion, ifUpdatedAt: chip.updatedAt)
        }
    }

    /// Runs a memory request and applies the memory it returns, then `update`, to the chip.
    private func change(
        _ chip: MemoryChip, _ request: (APIClient) async throws -> Memory?,
        update: (inout MemoryChip) -> Void = { _ in }
    ) async {
        let epoch = chipEpoch
        do {
            let memory = try await device.call(request)
            guard epoch == chipEpoch else { return }
            updateChip(chip.id, memory, update)
        } catch {
            guard epoch == chipEpoch else { return }
            fail(error)
        }
    }
}

extension [ChatEntry] {
    mutating func updateChip(_ id: String, _ memory: Memory?, _ update: (inout MemoryChip) -> Void) {
        for entryIndex in indices {
            guard let index = self[entryIndex].memories.firstIndex(where: { $0.id == id }) else { continue }
            if let memory { self[entryIndex].memories[index].show(memory) }
            update(&self[entryIndex].memories[index])
        }
    }
}

extension StreamingReply {
    func startFormat(at offset: Int) {
        formatStart = offset
        format = AnswerFormat(String(decoding: text.utf8.dropFirst(offset), as: UTF8.self))
    }

    /// The reply ended: an open question can no longer be answered. An answered one keeps `.answering`, because
    /// attaching again does not repeat the outcome.
    func endQuestions() {
        confirmations.end()
    }
}

extension [Confirmation] {
    /// The question can no longer be answered: an open one is unanswered, an answered one stays answered.
    mutating func end() {
        for index in indices {
            if self[index].state == .open { self[index].state = .unanswered }
            self[index].isEnded = true
        }
    }

    /// A private save while a family save waits for its outcome is that save, kept private.
    mutating func noteSaved(_ change: MemoryChange) {
        guard case .saved(let memory) = change, memory.scope == .user else { return }
        for index in indices where self[index].keepsPrivateOnNo && !self[index].isFinal {
            self[index].savedPrivately = true
        }
    }
}

extension Confirmation {
    /// Applies the `status` of the call's `tool` event.
    mutating func settle(_ status: String) {
        switch (status, state) {
        // A no to a family save, tapped or spoken, saves it privately and ends with `done`.
        case ("done", .answering(false)) where keepsPrivateOnNo, ("done", _) where savedPrivately: state = .keptPrivate
        case ("done", .answering(false)): state = .declined
        case ("running", _), ("done", _): state = .approved
        case ("declined", .answering(false)): state = .declined
        // Declined without an answer: the question timed out.
        case ("declined", _): state = .unanswered
        case ("error", _): state = .failed
        default: break
        }
    }
}

extension ChatEntry {
    /// One chip per memory and turn: a later change of the same memory updates it.
    mutating func add(_ change: MemoryChange) {
        let memoryId: Int
        let action: MemoryChip.Action
        var memory: Memory?
        switch change {
        case .saved(let changed): (memoryId, action, memory) = (changed.id, .saved, changed)
        case .updated(let changed): (memoryId, action, memory) = (changed.id, .updated, changed)
        case .shared(let changed): (memoryId, action, memory) = (changed.id, .shared, changed)
        case .deleted(let id): (memoryId, action) = (id, .deleted)
        }
        if !memories.contains(where: { $0.memoryId == memoryId }) {
            memories.append(MemoryChip(id: "\(id)/\(memoryId)", memoryId: memoryId, action: action))
        }
        guard let index = memories.firstIndex(where: { $0.memoryId == memoryId }) else { return }
        // Undoing a save deletes the memory, whatever this chat changed after it.
        if memories[index].action != .saved || action == .deleted { memories[index].action = action }
        // Attaching again replays stored events, which may be older than a change made on the chip since.
        if let memory, memory.updatedAt >= memories[index].updatedAt ?? .distantPast { memories[index].show(memory) }
    }
}

extension ChatMessage.SavedMemory {
    /// `saved` from an older server that names none; nil for an action this build does not know.
    var chipAction: MemoryChip.Action? { action.map(MemoryChip.Action.init) ?? .saved }

    /// What a chip of it shows, to tell whether a page shows the same as the chips do.
    var shown: String? {
        chipAction == nil ? nil : "\(id) \(memory?.updatedAt.serverText ?? "") \(scope) \(content)"
    }
}

extension MemoryChip {
    /// What it shows, as `ChatMessage.SavedMemory.shown` says it.
    var shown: String { "\(memoryId) \(updatedAt?.serverText ?? "") \(scope.map { "\($0)" } ?? "") \(content ?? "")" }

    init(id: String, memoryId: Int, action: Action, scope: MemoryScope? = nil, content: String? = nil) {
        self.id = id
        self.memoryId = memoryId
        self.action = action
        self.scope = scope
        self.content = content
    }

    mutating func show(_ memory: Memory) {
        scope = memory.scope
        content = memory.content
        previousContent = memory.previousContent
        updatedAt = memory.updatedAt
        // A chip from history offers only Edit.
        suggestsSharing = !isFromHistory && memory.suggestsSharing
        self.memory = memory
    }
}

/// The chats of this app session, one model per conversation, so a chat left while its reply runs shows the same reply,
/// chips and open question when it is opened again.
@MainActor
public final class ConversationModels {
    private let device: DeviceSession
    private var byId: [Int: ConversationModel] = [:]
    /// New chats by the key of their screen.
    private var new: [UUID: ConversationModel] = [:]

    public init(device: DeviceSession) {
        self.device = device
    }

    public func chat(_ id: Int) -> ConversationModel {
        if let model = byId[id] ?? new.values.first(where: { $0.conversationId == id }) {
            byId[id] = model
            return model
        }
        let model = ConversationModel(device: device, conversationId: id)
        byId[id] = model
        return model
    }

    /// The screen of a new chat keeps its model also after the server named the conversation.
    public func newChat(_ key: UUID) -> ConversationModel {
        if let model = new[key] { return model }
        let model = ConversationModel(device: device)
        new[key] = model
        // The list may have opened the conversation before the server named it; from now on it opens this model.
        model.named = { [weak self, weak model] id in
            guard let self, let model, self.byId[id] !== model else { return }
            self.byId[id]?.close()
            self.byId[id] = model
        }
        return model
    }

    /// Deletes the conversation on the server, then drops its model. A chat the server no longer knows (404) counts as
    /// deleted; any other failure keeps the model.
    public func delete(_ id: Int) async throws {
        do {
            try await device.call { try await $0.deleteConversation(id) }
        } catch APIError.server(404, _) {
            // Already gone: a second tap, or an answer that was lost.
        }
        remove(id)
    }

    /// The chat was deleted: stop listening to it.
    public func remove(_ id: Int) {
        byId.removeValue(forKey: id)?.close()
        for (key, model) in new where model.conversationId == id {
            model.close()
            new[key] = nil
        }
    }

    /// The device unpaired.
    public func removeAll() {
        for model in Array(byId.values) + Array(new.values) { model.close() }
        byId = [:]
        new = [:]
    }
}
