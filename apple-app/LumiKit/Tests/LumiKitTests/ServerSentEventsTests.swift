import Foundation
import Testing

@testable import LumiKit

struct ServerSentEventsTests {
    // Shaped like the chat stream of docs/api.md: comments as keep-alives, multi-line data, CRLF and lone CR line
    // ends, a field without a space, a UTF-8 character of several bytes, an unknown field, an event without data, and
    // an unfinished event at the end.
    let stream = Data(
        [
            ": connected\n\n",
            "event: start\ndata: {\"conversationId\":1}\n\n",
            ": keep-alive\n",
            "event: delta\r\ndata: {\"text\":\"Grüße 👋\"}\r\n\r\n",
            "event:delta\rdata:line one\rdata: line two\r\r",
            "id: 3\nretry: 100\nunknown: x\nevent: ping\n\n",
            "data: no event name\n\n",
            "event: done\ndata: {\"messageId\":2}\n\n",
            "event: error\ndata: cut off",
        ].joined().utf8)

    let expected = [
        ServerSentEvent(event: "start", data: #"{"conversationId":1}"#),
        ServerSentEvent(event: "delta", data: #"{"text":"Grüße 👋"}"#),
        ServerSentEvent(event: "delta", data: "line one\nline two"),
        ServerSentEvent(event: "message", data: "no event name"),
        ServerSentEvent(event: "done", data: #"{"messageId":2}"#),
    ]

    @Test func readsTheWholeStream() {
        var parser = ServerSentEventParser()
        #expect(parser.feed(stream) == expected)
    }

    @Test func readsTheStreamCutAtEveryBytePosition() {
        for cut in 0...stream.count {
            var parser = ServerSentEventParser()
            let events = parser.feed(stream.prefix(cut)) + parser.feed(stream.dropFirst(cut))
            #expect(events == expected, "cut at \(cut)")
        }
    }

    @Test func readsTheStreamOneByteAtATime() {
        var parser = ServerSentEventParser()
        #expect(stream.flatMap { parser.feed(Data([$0])) } == expected)
    }

    @Test func readsFromAnAsyncByteSequence() async throws {
        var events: [ServerSentEvent] = []
        for try await event in ServerSentEvents(bytes: stream.async) { events.append(event) }
        #expect(events == expected)
    }

    @Test func skipsALeadingByteOrderMark() {
        var parser = ServerSentEventParser()
        #expect(
            parser.feed(Data([0xEF, 0xBB]) + Data([0xBF]) + Data("data: x\n\n".utf8)) == [
                .init(event: "message", data: "x")
            ])
    }
}

extension Data {
    /// The bytes as an async sequence, like `URLSession.AsyncBytes`.
    var async: AsyncStream<UInt8> {
        AsyncStream { continuation in
            for byte in self { continuation.yield(byte) }
            continuation.finish()
        }
    }
}
