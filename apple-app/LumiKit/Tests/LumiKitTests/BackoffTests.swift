import Testing

@testable import LumiKit

struct BackoffTests {
    @Test func doublesUpToTheCap() {
        var backoff = Backoff(initial: .milliseconds(500), cap: .seconds(10))
        let delays = (0..<8).map { _ in backoff.next() }
        #expect(
            delays == [
                .milliseconds(500), .seconds(1), .seconds(2), .seconds(4), .seconds(8), .seconds(10), .seconds(10),
                .seconds(10),
            ])
    }

    @Test func startsOverAfterAReset() {
        var backoff = Backoff()
        for _ in 0..<5 { _ = backoff.next() }
        backoff.reset()
        #expect(backoff.next() == .milliseconds(500))
        #expect(backoff.next() == .seconds(1))
    }

    @Test func defaultsToHalfASecondAndThirtySeconds() {
        var backoff = Backoff()
        let delays = (0..<10).map { _ in backoff.next() }
        #expect(delays.first == .milliseconds(500))
        #expect(delays.last == .seconds(30))
        #expect(delays.max() == .seconds(30))
    }

    @Test func theFirstDelayIsCappedToo() {
        var backoff = Backoff(initial: .seconds(60), cap: .seconds(30))
        #expect(backoff.next() == .seconds(30))
        #expect(backoff.next() == .seconds(30))
    }

    @Test func manyFailuresDoNotOverflow() {
        var backoff = Backoff()
        for _ in 0..<10_000 { _ = backoff.next() }
        #expect(backoff.next() == .seconds(30))
    }
}
