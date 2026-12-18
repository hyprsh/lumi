import Foundation

/// One line of Lumi's answer: a list item, a heading or plain text, with inline Markdown inside.
public struct AnswerLine: Equatable, Sendable {
    public enum Kind: Equatable, Sendable {
        case text, heading, bullet, blank
        /// A line between code fences, shown as written.
        case code
        /// A numbered item; the number as written, such as "2.".
        case number(String)
    }

    public let kind: Kind
    public let text: AttributedString
}

/// Lumi's answer as lines, without a Markdown library: `- ` and `* ` items, `1. ` items and `#` headings become their
/// own lines, lines between ``` fences stay as written; links, bold, italics and code stay inline Markdown. A finished line is parsed once, so a streamed token
/// costs only the unfinished last line.
public struct AnswerFormat: Equatable, Sendable {
    public private(set) var lines: [AnswerLine] = []
    /// The finished lines and the text they came from, up to and including the last line break.
    private var finished: [AnswerLine] = []
    private var finishedText = ""
    /// Whether the finished lines end inside a code block.
    private var inCode = false
    /// How many lines were parsed, for the test that a finished line is not parsed again.
    private(set) var parses = 0

    public init() {}

    public init(_ text: String) {
        update(text)
    }

    public mutating func update(_ text: String) {
        // Bytes, not characters: comparing and skipping characters would cost more with every token.
        if !text.utf8.starts(with: finishedText.utf8) {
            finished = []
            finishedText = ""
            inCode = false
        }
        var rest = text[text.utf8.index(text.startIndex, offsetBy: finishedText.utf8.count)...]
        // By byte: "\r\n" is one Character, so a search for the character "\n" would not find it.
        var finishedInCode = inCode
        while let newline = rest.utf8.firstIndex(of: UInt8(ascii: "\n")) {
            if let line = parse(rest[..<newline], inCode: &finishedInCode) { finished.append(line) }
            let next = rest.utf8.index(after: newline)
            finishedText += rest[..<next]
            rest = rest[next...]
        }
        inCode = finishedInCode
        var tailInCode = inCode
        let tail = rest.isEmpty ? nil : parse(rest, inCode: &tailInCode)
        lines = tail.map { finished + [$0] } ?? finished
    }

    /// Nil for a code fence, which is not shown.
    private mutating func parse(_ raw: Substring, inCode: inout Bool) -> AnswerLine? {
        parses += 1
        let line = raw.utf8.last == UInt8(ascii: "\r") ? raw[..<raw.utf8.index(before: raw.endIndex)] : raw
        if line.trimmingCharacters(in: .whitespaces).hasPrefix("```") {
            inCode.toggle()
            return nil
        }
        if inCode { return AnswerLine(kind: .code, text: AttributedString(line)) }
        let kind: AnswerLine.Kind
        var content = line
        if line.trimmingCharacters(in: .whitespaces).isEmpty {
            return AnswerLine(kind: .blank, text: AttributedString())
        } else if let marker = line.firstMatch(of: #/^#{1,6} /#) {
            kind = .heading
            content = line[marker.range.upperBound...]
        } else if line.hasPrefix("- ") || line.hasPrefix("* ") {
            kind = .bullet
            content = line.dropFirst(2)
        } else if let marker = line.firstMatch(of: #/^(\d{1,3}\.) /#) {
            kind = .number(String(marker.1))
            content = line[marker.range.upperBound...]
        } else {
            kind = .text
        }
        let text =
            (try? AttributedString(
                markdown: String(content), options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace)))
            ?? AttributedString(content)
        return AnswerLine(kind: kind, text: text)
    }
}

/// The text of an answer cut at the UTF-8 offsets where its questions came: one piece more than offsets.
public func answerPieces(_ text: String, at offsets: [Int]) -> [String] {
    var pieces: [String] = []
    var start = 0
    for offset in offsets {
        let end = min(max(offset, start), text.utf8.count)
        pieces.append(String(decoding: text.utf8.dropFirst(start).prefix(end - start), as: UTF8.self))
        start = end
    }
    pieces.append(String(decoding: text.utf8.dropFirst(start), as: UTF8.self))
    return pieces
}

/// Which addresses may be opened from the app: web pages only. Answer text can be steered by web pages, so a `tel:`,
/// `javascript:` or app link in it must not open.
public enum WebLink {
    public static func check(_ url: URL) -> URL? {
        guard ["http", "https"].contains(url.scheme?.lowercased()), url.host()?.isEmpty == false,
            // `https://bank.example@evil.example` goes to evil.example.
            url.user() == nil, url.password() == nil
        else { return nil }
        return url
    }
}
