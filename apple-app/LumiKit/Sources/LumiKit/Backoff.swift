/// Delays between reconnects: doubling from `initial` up to `cap`, and from the start again after a reset.
public struct Backoff: Equatable, Sendable {
    public let initial: Duration
    public let cap: Duration
    private var current: Duration?

    public init(initial: Duration = .milliseconds(500), cap: Duration = .seconds(30)) {
        self.initial = initial
        self.cap = cap
    }

    public mutating func next() -> Duration {
        let delay = current.map { min($0 * 2, cap) } ?? min(initial, cap)
        current = delay
        return delay
    }

    /// After a successful connect.
    public mutating func reset() {
        current = nil
    }
}
