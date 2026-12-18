import Foundation

/// One event of a `text/event-stream`. `event` is `message` when the server named none.
public struct ServerSentEvent: Equatable, Sendable {
    public let event: String
    public let data: String

    public init(event: String, data: String) {
        self.event = event
        self.data = data
    }
}

/// Reads server-sent events from bytes in any chunking, as the HTML standard describes: lines end with CRLF, LF or CR,
/// lines starting with `:` are comments (the server's keep-alives), `id` and `retry` are ignored, and an unfinished
/// event at the end of the stream is dropped.
public struct ServerSentEventParser: Sendable {
    private var line: [UInt8] = []
    private var afterCR = false
    private var atStart = true
    private var event = ""
    private var data: [String] = []

    public init() {}

    public mutating func feed(_ bytes: some Sequence<UInt8>) -> [ServerSentEvent] {
        bytes.compactMap { push($0) }
    }

    /// Takes one byte and returns the event it completed, if any.
    public mutating func push(_ byte: UInt8) -> ServerSentEvent? {
        if afterCR {
            afterCR = false
            if byte == 0x0A { return nil }
        }
        switch byte {
        case 0x0D:
            afterCR = true
            return endLine()
        case 0x0A:
            return endLine()
        default:
            line.append(byte)
            if atStart, line.count == 3 {
                atStart = false
                if line == [0xEF, 0xBB, 0xBF] { line = [] }
            }
            return nil
        }
    }

    private mutating func endLine() -> ServerSentEvent? {
        atStart = false
        defer { line = [] }
        if line.isEmpty {
            defer {
                event = ""
                data = []
            }
            guard !data.isEmpty else { return nil }
            return ServerSentEvent(event: event.isEmpty ? "message" : event, data: data.joined(separator: "\n"))
        }
        // A comment line (`:` first) has an empty field name, which the switch below ignores.
        let text = String(decoding: line, as: UTF8.self)
        let name: Substring
        var value: Substring = ""
        if let colon = text.firstIndex(of: ":") {
            name = text[..<colon]
            value = text[text.index(after: colon)...]
            if value.hasPrefix(" ") { value = value.dropFirst() }
        } else {
            name = text[...]
        }
        switch name {
        case "event": event = String(value)
        case "data": data.append(String(value))
        default: break
        }
        return nil
    }
}

/// The events of a byte stream, such as `URLSession.AsyncBytes`.
public struct ServerSentEvents<Bytes: AsyncSequence>: AsyncSequence where Bytes.Element == UInt8 {
    public typealias Element = ServerSentEvent
    let bytes: Bytes

    public init(bytes: Bytes) {
        self.bytes = bytes
    }

    public func makeAsyncIterator() -> AsyncIterator {
        AsyncIterator(bytes: bytes.makeAsyncIterator())
    }

    public struct AsyncIterator: AsyncIteratorProtocol {
        var bytes: Bytes.AsyncIterator
        var parser = ServerSentEventParser()

        public mutating func next() async throws -> ServerSentEvent? {
            while let byte = try await bytes.next() {
                if let event = parser.push(byte) { return event }
            }
            return nil
        }
    }
}
