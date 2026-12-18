import LumiKit
import SwiftUI

/// What Lumi knows: one scope's memories with search and tag chips, newest first. A tap edits, a swipe edits or
/// deletes, and the plus adds one in the scope shown. Sharing with the family asks first with the exact text and tags
/// (docs/memory.md).
struct MemoriesView: View {
    @State private var model: MemoriesModel
    @State private var editing: Editing?
    @State private var pendingDelete: Memory?
    /// A suggestion to share, frozen for the question with the exact text and tags.
    @State private var pendingShare: MemoryWrite?
    @State private var questionOpen = false

    enum Editing: Identifiable {
        case new(MemoryScope)
        case memory(Memory)

        var id: String {
            switch self {
            case .new: "new"
            case .memory(let memory): "\(memory.id)"
            }
        }
    }

    init(device: DeviceSession) {
        _model = State(initialValue: MemoriesModel(device: device))
    }

    var body: some View {
        @Bindable var model = model
        ScrollViewReader { proxy in
            list
                #if DEBUG
                    .task { await MemoriesDemo.current?.scroll(model: model, proxy: proxy) }
                #endif
        }
        // The scope and the chips stay in view, so it is always clear whose memories these are.
        .safeAreaBar(edge: .top, spacing: 0) { header }
        .navigationTitle("Memories")
        .searchable(
            text: $model.searchText, placement: .navigationBarDrawer(displayMode: .automatic), prompt: "Search Memories"
        )
        .onSubmit(of: .search) { model.submitSearch() }
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button {
                    editing = .new(model.scope)
                } label: {
                    Label("Add Memory", systemImage: "plus")
                }
            }
        }
        // Each time it appears, so a change made in a chat meanwhile shows.
        .task { await model.load() }
        .refreshable { await model.load() }
        .sheet(item: $editing) { editing in
            switch editing {
            case .new(let scope): MemoryEditor(model: model, memory: nil, draft: MemoryDraft(scope: scope))
            case .memory(let memory): MemoryEditor(model: model, memory: memory, draft: MemoryDraft(memory))
            }
        }
        .alert("Delete This Memory?", isPresented: $pendingDelete.isPresent(), presenting: pendingDelete) { memory in
            Button("Cancel", role: .cancel) {}
            Button("Delete Memory", role: .destructive) {
                Task { _ = await model.delete(memory) }
            }
        } message: { memory in
            Text(deleteMessage(memory))
        }
        .shareQuestion($pendingShare, write: { $0 }) { _ = await model.perform($0) }
        .waitsForShareQuestion($questionOpen)
        .alert("Lumi Couldn’t Do That", isPresented: errorShown) {
            Button("OK") {}
        } message: {
            Text(shownError?.userMessage ?? "")
        }
        #if DEBUG
            .task {
                await MemoriesDemo.current?.present(
                    model: model, editing: $editing, delete: $pendingDelete, share: $pendingShare)
            }
        #endif
    }

    private var list: some View {
        List {
            if let memories = model.memories, !memories.isEmpty {
                Section {
                    ForEach(memories) { memory in
                        row(memory)
                    }
                }
            } else {
                emptyState
                    .frame(maxWidth: .infinity)
                    .listRowBackground(Color.clear)
            }
        }
        .listStyle(.insetGrouped)
        // A clean edge under the pinned scope and chips.
        .scrollEdgeEffectStyle(.soft, for: .top)
    }

    private var header: some View {
        @Bindable var model = model
        return VStack(spacing: 8) {
            Picker("Visible To", selection: $model.scope) {
                Text("Family").tag(MemoryScope.family)
                Text("Private").tag(MemoryScope.user)
            }
            .pickerStyle(.segmented)
            .padding(.horizontal)
            if !model.chips.isEmpty {
                TagChips(chips: model.chips, selected: model.selectedTags, toggle: model.toggle)
            }
        }
        .padding(.vertical, 8)
    }

    private func row(_ memory: Memory) -> some View {
        MemoryRow(memory: memory) {
            editing = .memory(memory)
        } share: {
            pendingShare = .share(memory)
        } keepPrivate: {
            Task { _ = await model.dismissSuggestion(memory) }
        }
        // Not the destructive role: that removes the row before the question is answered.
        .swipeActions {
            Button {
                pendingDelete = memory
            } label: {
                Label("Delete", systemImage: "trash")
            }
            .tint(.red)
            Button {
                editing = .memory(memory)
            } label: {
                Label("Edit", systemImage: "pencil")
            }
        }
        // After the swipe actions, so they wait for a running write too.
        .disabled(model.writing.contains(memory.id))
    }

    @ViewBuilder private var emptyState: some View {
        if model.memories == nil, let error = model.loadError {
            ContentUnavailableView {
                Label("Can’t Load Memories", systemImage: "wifi.exclamationmark")
            } description: {
                Text(error.userMessage)
            } actions: {
                Button("Try Again") { Task { await model.load() } }
            }
        } else if model.memories == nil {
            ProgressView()
        } else if model.isFiltered {
            ContentUnavailableView {
                Label("No Results", systemImage: "magnifyingglass")
            } description: {
                switch (model.shownQuery.isEmpty, model.shownTags.isEmpty) {
                case (false, true): Text("No memories match this search.")
                case (true, false): Text("No memories match these tags.")
                default: Text("No memories match this search and these tags.")
                }
            } actions: {
                switch (model.shownQuery.isEmpty, model.shownTags.isEmpty) {
                case (false, true): Button("Clear Search") { model.clearFilters() }
                case (true, false): Button("Clear Tags") { model.clearFilters() }
                default: Button("Clear Search and Tags") { model.clearFilters() }
                }
            }
        } else {
            ContentUnavailableView {
                Label("No Memories Yet", systemImage: "bookmark")
            } description: {
                Text(
                    model.scope == .family
                        ? "Lumi saves what you tell it to remember for the family. You can also add a memory here."
                        : "Lumi saves what you tell it to remember just for you. You can also add a memory here.")
            } actions: {
                Button("Add Memory") { editing = .new(model.scope) }
            }
        }
    }

    /// A write's error, or a load's while a list is shown; a failed first load shows in place of the list. The sheet
    /// shows its own.
    private var shownError: (any Error)? {
        model.error ?? (model.memories == nil ? nil : model.loadError)
    }

    private var errorShown: Binding<Bool> {
        Binding {
            shownError != nil && editing == nil && !questionOpen
        } set: {
            if !$0 { model.dismissError() }
        }
    }
}

extension View {
    /// The question before text goes to the family, in the Memories view and on the chips of Chat and Talk: a sheet
    /// with the exact text and tags they will see, Cancel and Share. A sheet, not an alert: an alert cuts a long text
    /// and hides the tags at large text sizes. `share` runs before it closes; `onDismiss` after. While it is open,
    /// until it has gone, it sets `ShareQuestionOpen`.
    func shareQuestion<Item: Sendable>(
        _ item: Binding<Item?>, write: @escaping (Item) -> MemoryWrite, onDismiss: (() -> Void)? = nil,
        share: @escaping @MainActor (Item) async -> Void
    ) -> some View {
        modifier(ShareQuestion(item: item, write: write, onDismiss: onDismiss, share: share))
    }

    /// An error alert waits until the question sheet has gone: presented while the sheet closes, it would not show.
    func waitsForShareQuestion(_ open: Binding<Bool>) -> some View {
        onPreferenceChange(ShareQuestionOpen.self) { value in
            Task { @MainActor in open.wrappedValue = value }
        }
    }
}

/// A share question is open on this screen, from the moment it is asked until its sheet has gone.
struct ShareQuestionOpen: PreferenceKey {
    static let defaultValue = false
    static func reduce(value: inout Bool, nextValue: () -> Bool) { value = value || nextValue() }
}

private struct ShareQuestion<Item: Sendable>: ViewModifier {
    @Binding var item: Item?
    let write: (Item) -> MemoryWrite
    let onDismiss: (() -> Void)?
    let share: @MainActor (Item) async -> Void
    @State private var isOpen = false

    func body(content: Content) -> some View {
        content
            .sheet(
                item: Binding {
                    item.map(Presented.init)
                } set: {
                    item = $0?.value
                },
                onDismiss: {
                    isOpen = false
                    onDismiss?()
                }
            ) { presented in
                ShareQuestionSheet(write: write(presented.value)) { await share(presented.value) }
            }
            .onChange(of: item != nil) { _, asked in
                if asked { isOpen = true }
            }
            .preference(key: ShareQuestionOpen.self, value: isOpen)
    }
}

/// One question at a time, kept by the sheet while it closes.
private struct Presented<Value>: Identifiable {
    let value: Value
    var id: Int { 0 }
}

/// The text and tags as they will be sent, scrollable, with Cancel and Share in the bar as the edit sheet has them.
/// It opens at half height and grows to full height once when the text needs it; at the accessibility text sizes it
/// is full height. Lines in the primary colour, so they stay readable on the sheet's glass.
private struct ShareQuestionSheet: View {
    let write: MemoryWrite
    let share: @MainActor () async -> Void
    @State private var sharing = false
    @State private var detent = PresentationDetent.medium
    @State private var grew = false
    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 8) {
                    // In the content, not the bar: an inline title is cut at large text sizes.
                    Text("Share With the Family?")
                        .font(.title2.weight(.bold))
                        .accessibilityAddTraits(.isHeader)
                        .padding(.bottom, 4)
                    Text("Everyone in the family will see:")
                        .font(.subheadline)
                    Text(verbatim: write.draft.content)
                    if !write.draft.tags.isEmpty {
                        Text("Tags: \(write.draft.tags.joined(separator: ", "))")
                            .font(.subheadline)
                            .padding(.top, 12)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding()
            }
            .scrollIndicators(.visible)
            .scrollIndicatorsFlash(onAppear: true)
            .onScrollGeometryChange(for: Bool.self) { geometry in
                geometry.containerSize.height > 0 && geometry.contentSize.height > geometry.containerSize.height
            } action: { _, overflows in
                // Once: dragged down again, it stays where it was put.
                guard overflows, !grew else { return }
                grew = true
                detent = .large
            }
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                        // Closing would not stop the request.
                        .disabled(sharing)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Share") {
                        sharing = true
                        Task {
                            await share()
                            dismiss()
                        }
                    }
                    .disabled(sharing)
                }
            }
        }
        .presentationDetents(dynamicTypeSize.isAccessibilitySize ? [.large] : [.medium, .large], selection: $detent)
        .interactiveDismissDisabled(sharing)
    }
}

/// Names the memory, cut after a few lines.
func deleteMessage(_ memory: Memory) -> String {
    let text = memory.content.count > 160 ? memory.content.prefix(160) + "…" : memory.content
    return memory.scope == .family
        ? String(localized: "Lumi will forget “\(text)” for everyone in the family.")
        : String(localized: "Lumi will forget “\(text)”.")
}

/// A memory: its text, its tags and date, a mark for sensitive, "Former member" where its author was deleted, and a
/// suggestion to share with its two answers.
private struct MemoryRow: View {
    let memory: Memory
    let edit: () -> Void
    let share: () -> Void
    let keepPrivate: () -> Void
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Button(action: edit) {
                VStack(alignment: .leading, spacing: 4) {
                    // Plain colours: the button would tint them.
                    Text(memory.content)
                        .foregroundStyle(Color.primary)
                        .lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : 4)
                    Text(verbatim: details)
                        .font(.footnote)
                        .foregroundStyle(Color.secondary)
                    if memory.sensitive {
                        mark(memory.scope == .family ? "Sensitive" : "Sensitive, stays private", "hand.raised.fill")
                    }
                    if memory.isFromFormerMember {
                        mark("Former member", "person.fill.questionmark")
                    }
                }
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                .contentShape(.rect)
            }
            .accessibilityElement(children: .combine)
            .accessibilityHint(Text("Opens the memory to edit it."))
            if memory.suggestsSharing {
                Text("Lumi suggests sharing this with the family.")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .padding(.top, 4)
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: 20) { buttons.fixedSize() }
                    VStack(alignment: .leading, spacing: 0) { buttons }
                }
                .buttonStyle(.borderless)
            }
        }
        .padding(.vertical, 2)
    }

    /// Symbol and text side by side: a `Label` would move the row's separator to its text.
    private func mark(_ text: LocalizedStringKey, _ symbol: String) -> some View {
        HStack(spacing: 4) {
            Image(systemName: symbol)
                .accessibilityHidden(true)
            Text(text)
        }
        .font(.footnote)
        .foregroundStyle(Color.secondary)
    }

    @ViewBuilder private var buttons: some View {
        Button(action: share) {
            Text("Share With Family").frame(minHeight: 44).contentShape(.rect)
        }
        Button(action: keepPrivate) {
            Text("Keep Private").frame(minHeight: 44).contentShape(.rect)
        }
        .foregroundStyle(Color.secondary)
    }

    /// Tags and the day of the last change, as the server sends them: lower-case.
    private var details: String {
        (memory.tags + [memory.updatedAt.formatted(.dateTime.month(.abbreviated).day())]).joined(separator: " · ")
    }
}

/// The scope's tags with their counts, in one row that scrolls from edge to edge. A tap turns a tag on or off; all that
/// are on must match.
private struct TagChips: View {
    let chips: [TagCount]
    let selected: [String]
    let toggle: (String) -> Void

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(chips, id: \.tag) { chip in
                    let isOn = selected.contains(chip.tag)
                    Button {
                        toggle(chip.tag)
                    } label: {
                        HStack(spacing: 6) {
                            Text(verbatim: chip.tag)
                            Text(chip.count, format: .number)
                                .opacity(0.7)
                        }
                        .font(.subheadline)
                        .foregroundStyle(isOn ? Color(uiColor: .systemBackground) : .primary)
                        .padding(.horizontal, 14)
                        .padding(.vertical, 8)
                        .frame(minHeight: 44)
                        .background(
                            isOn ? Color.primary : Color(uiColor: .tertiarySystemFill), in: .capsule
                        )
                        .contentShape(.capsule)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(Text("\(chip.tag), \(chip.count) memories"))
                    .accessibilityHint(Text("Shows only memories with this tag."))
                    .accessibilityAddTraits(isOn ? .isSelected : [])
                }
            }
        }
        .contentMargins(.horizontal, 16, for: .scrollContent)
    }
}

/// The sheet for a new memory or a change: text, who sees it, tags, with Save and Cancel, and Delete for an existing
/// one. The scopes offered follow docs/memory.md; going to the family asks first with the exact text and tags.
private struct MemoryEditor: View {
    let model: MemoriesModel
    let memory: Memory?
    @State var draft: MemoryDraft
    #if DEBUG
        @State private var newTag = MemoriesDemo.current == .edit ? "vet" : ""
    #else
        @State private var newTag = ""
    #endif
    /// Frozen when Save is tapped: the question shows it, and Share sends it.
    @State private var pendingShare: MemoryWrite?
    /// The question's Share went through: the sheet closes once the question has.
    @State private var shared = false
    @State private var questionOpen = false
    @State private var confirmsDelete = false
    @State private var saving = false
    /// This sheet's own write failed: only then does it show the error, never one of a write started in the list.
    @State private var failed = false
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("Memory", text: $draft.content, axis: .vertical)
                        .lineLimit(3...12)
                }
                Section {
                    let scopes = memory?.scopes ?? [.family, .user]
                    if scopes.count > 1 {
                        Picker("Visible To", selection: $draft.scope) {
                            ForEach(scopes, id: \.self) { scope in
                                Text(scope == .family ? "Family" : "Private").tag(scope)
                            }
                        }
                        .pickerStyle(.segmented)
                        .listRowInsets(EdgeInsets())
                        .listRowBackground(Color.clear)
                    } else {
                        Text(draft.scope == .family ? "Family" : "Private")
                    }
                } header: {
                    Text("Visible To")
                } footer: {
                    Text(scopeFooter)
                }
                .environment(\.defaultMinListRowHeight, 0)
                Section {
                    ForEach(draft.tags, id: \.self) { tag in
                        HStack {
                            Text(verbatim: tag)
                            Spacer()
                            Button {
                                draft.removeTag(tag)
                            } label: {
                                Label("Remove \(tag)", systemImage: "minus.circle.fill")
                                    .labelStyle(.iconOnly)
                                    .foregroundStyle(Color(uiColor: .secondaryLabel))
                                    .frame(minWidth: 44, minHeight: 44)
                                    .contentShape(.rect)
                            }
                            .buttonStyle(.borderless)
                        }
                    }
                    if draft.canAddTag {
                        HStack {
                            TextField("Add Tag", text: $newTag)
                                .textInputAutocapitalization(.never)
                                .autocorrectionDisabled()
                                .submitLabel(.done)
                                .onSubmit(addTag)
                            if !newTag.trimmingCharacters(in: .whitespaces).isEmpty {
                                Button(action: addTag) {
                                    Text("Add")
                                        .frame(minWidth: 44, minHeight: 44)
                                        .contentShape(.rect)
                                }
                                .buttonStyle(.borderless)
                            }
                        }
                        // The same height with and without Add, so the row does not jump.
                        .frame(minHeight: 44)
                    }
                } header: {
                    Text("Tags")
                } footer: {
                    Text("Up to 5 tags.")
                }
                if memory != nil {
                    Section {
                        Button("Delete Memory", role: .destructive) { confirmsDelete = true }
                    }
                }
            }
            .navigationTitle(memory == nil ? "New Memory" : "Edit Memory")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save", action: save)
                        .disabled(!draft.canSave || saving)
                }
            }
            .disabled(saving)
            .shareQuestion($pendingShare, write: { $0 }, onDismiss: { if shared { dismiss() } }) { write in
                shared = await perform { await model.perform(write) }
            }
            .waitsForShareQuestion($questionOpen)
            .alert("Delete This Memory?", isPresented: $confirmsDelete) {
                Button("Cancel", role: .cancel) {}
                Button("Delete Memory", role: .destructive) {
                    guard let memory else { return }
                    run { await model.delete(memory) }
                }
            } message: {
                if let memory { Text(deleteMessage(memory)) }
            }
            .alert("Lumi Couldn’t Do That", isPresented: errorShown) {
                Button("OK") {}
            } message: {
                Text(model.error?.userMessage ?? "")
            }
        }
        .interactiveDismissDisabled(draft != (memory.map(MemoryDraft.init) ?? MemoryDraft(scope: draft.scope)))
    }

    private var scopeFooter: LocalizedStringKey {
        guard let memory, memory.scopes.count == 1 else {
            return "Family memories are seen by everyone in the family, private ones only by you."
        }
        if memory.sensitive, memory.scope == .user { return "Sensitive memories stay private." }
        if memory.isFromFormerMember { return "Its author has left, so it stays with the family." }
        return "Only the person who wrote it can make it private."
    }

    private func addTag() {
        draft.addTag(newTag)
        newTag = ""
    }

    /// Freezes what will be sent, a tag still in the field included; going to the family asks first.
    private func save() {
        let write = MemoryWrite(memory: memory, draft: draft, pendingTag: newTag)
        draft = write.draft
        newTag = ""
        if write.sharesWithFamily {
            pendingShare = write
        } else {
            run { await model.perform(write) }
        }
    }

    /// Closes the sheet when the write went through, or when the memory changed meanwhile: the list then shows it
    /// reloaded and says so. Otherwise it stays with what was typed, and the error shows here.
    private func run(_ write: @escaping () async -> WriteResult) {
        Task { if await perform(write) { dismiss() } }
    }

    /// True when the sheet may close.
    private func perform(_ write: () async -> WriteResult) async -> Bool {
        saving = true
        let result = await write()
        saving = false
        if result == .failed { failed = model.error != nil }
        return result != .failed
    }

    private var errorShown: Binding<Bool> {
        Binding {
            failed && model.error != nil && !questionOpen
        } set: {
            if !$0 {
                failed = false
                model.error = nil
            }
        }
    }
}
