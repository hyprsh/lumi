#if DEBUG
    import LumiKit
    import SwiftUI

    /// Every expression and extra of Lumi's face by name, each playable, for screenshots and for looking at them on a
    /// phone: launch a debug build with `-faceGallery 1`, or `-faceGallery <name>` to open one (`-faceGallery
    /// peekaboo`). `<name>@<seconds>` stops it at that moment of its movement (`-faceGallery aroundTheGlobe@0.6`). With
    /// Reduce Motion each shows its still pose. Debug builds only; the names are not translated.
    struct FaceGallery: View {
        static var argument: String? { UserDefaults.standard.string(forKey: "faceGallery") }
        static var isOn: Bool { argument != nil }

        @State private var selected: FaceShown
        @State private var since = Date.now
        private let frozenAt: Double?
        @Environment(\.accessibilityReduceMotion) private var reduceMotion

        init() {
            let parts = (Self.argument ?? "").split(separator: "@").map(String.init)
            let name = parts.first ?? ""
            _selected = State(initialValue: Self.all.first { Self.key($0) == name } ?? .expression(.waiting))
            frozenAt = parts.count > 1 ? Double(parts[1]) : nil
        }

        static let expressions = FaceExpression.allCases.map(FaceShown.expression)
        static let extras = FaceExtra.allCases.map(FaceShown.extra)
        static var all: [FaceShown] { expressions + extras }

        static func key(_ shown: FaceShown) -> String {
            switch shown {
            case .expression(let expression): expression.rawValue
            case .extra(let extra): extra.rawValue
            }
        }

        var body: some View {
            ScrollView {
                VStack(spacing: 16) {
                    TimelineView(.animation(minimumInterval: reduceMotion ? 0.25 : nil, paused: frozenAt != nil)) {
                        context in
                        stage(at: context.date)
                    }
                    .frame(width: 200, height: 200)
                    Text(verbatim: Self.key(selected))
                        .font(.headline)
                    section(Self.expressions)
                    section(Self.extras)
                }
                .padding()
            }
        }

        /// An extra plays once, rests for a moment and plays again, as in the prototype.
        private func stage(at date: Date) -> some View {
            let t = frozenAt ?? date.timeIntervalSince(since)
            var shown = selected
            var start = date.addingTimeInterval(-t)
            if case .extra(let extra) = selected, frozenAt == nil {
                let loop = t.truncatingRemainder(dividingBy: extra.duration + 1.4)
                start = date.addingTimeInterval(-loop)
                if loop > extra.duration { shown = .expression(.waiting) }
            }
            if case .extra = shown, reduceMotion { shown = .expression(.waiting) }
            return LumiFaceView(
                shown: shown, since: start, time: date, level: Self.level(t), still: reduceMotion,
                frozen: frozenAt != nil)
        }

        private func section(_ items: [FaceShown]) -> some View {
            LazyVGrid(columns: [GridItem(.adaptive(minimum: 96))], spacing: 12) {
                ForEach(items, id: \.self) { item in
                    Button {
                        selected = item
                        since = .now
                    } label: {
                        VStack(spacing: 6) {
                            LumiFaceView(shown: item, since: .distantPast, time: .now, still: true)
                                .frame(width: 64, height: 64)
                            Text(verbatim: Self.key(item))
                                .font(.caption)
                                .lineLimit(1)
                                .minimumScaleFactor(0.7)
                        }
                        .padding(8)
                        .frame(maxWidth: .infinity)
                        .background(
                            item == selected ? Color.accentColor.opacity(0.2) : .clear, in: .rect(cornerRadius: 12))
                    }
                    .buttonStyle(.plain)
                }
            }
        }

        /// A stand-in for the loudness of a voice, 0 to 1, from the prototype.
        static func level(_ t: Double) -> Double {
            min(1, abs(sin(t * 7.1) + sin(t * 11.7 + 1) + sin(t * 3.3 + 2)) / 2.2)
        }
    }
#endif
