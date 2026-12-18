import Foundation

/// A binary frame of the voice socket from the server (docs/api.md#voice): a 4-byte unsigned little-endian response
/// number, then mono 16-bit little-endian PCM at `ready.outputSampleRate`.
struct ServerAudio: Equatable, Sendable {
    let response: UInt32
    let samples: [Int16]

    /// Nil for a frame shorter than the response number or with half a sample.
    init?(_ frame: Data) {
        let bytes = [UInt8](frame)
        guard bytes.count >= 4, bytes.count % 2 == 0 else { return nil }
        response = bytes[0..<4].reversed().reduce(0) { $0 << 8 | UInt32($1) }
        samples = stride(from: 4, to: bytes.count, by: 2).map {
            Int16(bitPattern: UInt16(bytes[$0]) | UInt16(bytes[$0 + 1]) << 8)
        }
    }
}

/// Lumi's speech between the socket and the player, counted per response on the player's sample clock with the same
/// arithmetic as the browser page (`server/public/lib.js`). While attached to a playing player, a chunk follows the
/// previous one without a gap, or starts `lead` after now when the queue ran empty (the jitter buffer). While detached
/// (no player plays: before the start, between a stop and the restart, while interrupted) audio waits in order, and a
/// detach keeps the unheard rest of what was scheduled, so a restart goes on where the listener was. A response ends
/// once, by a drop or by `finish`; after that it plays and reports nothing more.
struct PlaybackQueue: Sendable {
    typealias Scheduled = (start: Int64, samples: [Int16])

    let rate: Double
    private let lead: Int64
    private(set) var attached = false
    /// Scheduled on the player, in time order.
    private var chunks: [(response: UInt32, start: Int64, samples: [Int16])] = []
    /// Waiting for the player while detached, in order.
    private var held: [(response: UInt32, samples: [Int16])] = []
    /// Samples heard of each response that has not ended, without those of `chunks`.
    private var heard: [UInt32: Int64] = [:]
    private var ended: Set<UInt32> = []
    private var queueEnd: Int64 = 0
    private var run: Int64 = 0

    init(rate: Double, lead: Duration = .milliseconds(80)) {
        self.rate = rate
        self.lead = Int64((rate * (lead / .seconds(1))).rounded())
    }

    /// Takes `samples` of `response` at player time `now`. Returns what to schedule and where: nothing for a response
    /// that ended, whose late audio must not play, or while detached.
    mutating func add(response: UInt32, samples: [Int16], now: Int64) -> [Scheduled] {
        guard !ended.contains(response) else { return [] }
        if heard[response] == nil { heard[response] = 0 }
        guard attached else {
            held.append((response, samples))
            return []
        }
        let start: Int64
        if queueEnd > now {
            start = queueEnd
        } else {
            start = now + lead
            run = start
        }
        queueEnd = start + Int64(samples.count)
        chunks.append((response, start, samples))
        return [(start, samples)]
    }

    /// A player starts playing, its clock at `now`: everything waiting, in order.
    mutating func attach(now: Int64) -> [Scheduled] {
        attached = true
        let waiting = held
        held = []
        return waiting.flatMap { add(response: $0.response, samples: $0.samples, now: now) }
    }

    /// The player stopped with sample time `at` heard: what was heard counts, the rest waits for `attach`.
    mutating func detach(at: Int64) {
        var rest: [(response: UInt32, samples: [Int16])] = []
        for chunk in chunks {
            let played = Self.played(chunk, at: at)
            heard[chunk.response, default: 0] += played
            if played < chunk.samples.count { rest.append((chunk.response, Array(chunk.samples[Int(played)...]))) }
        }
        held = rest + held
        chunks = []
        queueEnd = 0
        attached = false
    }

    /// Counts the chunks heard completely by `at` and lets their samples go, so a long reply does not stay in memory.
    mutating func fold(at: Int64) {
        while let first = chunks.first, at >= first.start + Int64(first.samples.count) {
            heard[first.response, default: 0] += Int64(first.samples.count)
            chunks.removeFirst()
        }
    }

    /// Milliseconds of `response` heard by sample time `at`.
    func playedMs(response: UInt32, at: Int64) -> Double {
        let playing = chunks.filter { $0.response == response }.reduce(0) { $0 + Self.played($1, at: at) }
        return Double((heard[response] ?? 0) + playing) * 1000 / rate
    }

    /// Ends `response` as dropped. Returns the milliseconds heard by `at`, once (nil when it ended before), and whether
    /// audio of it is still on the player, which must then be silenced.
    mutating func drop(response: UInt32, at: Int64) -> (playedMs: Double, onPlayer: Bool)? {
        guard ended.insert(response).inserted else { return nil }
        let played = playedMs(response: response, at: at)
        let onPlayer = chunks.contains { $0.response == response && Self.played($0, at: at) < $0.samples.count }
        chunks.removeAll { $0.response == response }
        held.removeAll { $0.response == response }
        heard[response] = nil
        return (played, onPlayer)
    }

    /// After `response.end`: once all its audio was heard by `at`, ends it and returns the milliseconds heard, for
    /// `playback { finished: true }`. Nil while detached, while audio of it waits or plays, and once it ended.
    mutating func finish(response: UInt32, at: Int64) -> Double? {
        guard attached, !ended.contains(response), !held.contains(where: { $0.response == response }),
            !chunks.contains(where: { $0.response == response && Self.played($0, at: at) < $0.samples.count })
        else { return nil }
        let played = playedMs(response: response, at: at)
        ended.insert(response)
        chunks.removeAll { $0.response == response }
        heard[response] = nil
        return played
    }

    /// Ends every response that has not ended, with what was heard of it by `at`, for `playbackDropped`.
    mutating func dropAll(at: Int64) -> [(response: UInt32, playedMs: Double)] {
        heard.keys.sorted().compactMap { response in drop(response: response, at: at).map { (response, $0.playedMs) } }
    }

    /// A new voice socket numbers responses from 1 again: everything goes, without a report. The player must be
    /// silenced.
    mutating func forget() {
        chunks = []
        held = []
        heard = [:]
        ended = []
        queueEnd = 0
    }

    /// Where the current stretch of gapless playback started (it may still be in the future, inside the lead), or nil
    /// when nothing plays. Echo cancellation adapts during the first second of a stretch (docs/voice.md#apple-audio).
    func runStart(at: Int64) -> Int64? {
        attached && !chunks.isEmpty && at < queueEnd ? run : nil
    }

    private static func played(_ chunk: (response: UInt32, start: Int64, samples: [Int16]), at: Int64) -> Int64 {
        min(max(at - chunk.start, 0), Int64(chunk.samples.count))
    }
}

/// The player's sample time from the host clock: anchored when the player starts and at each render read. Once the
/// player is found not rendering, time stands still at the earliest moment that was noticed, so no audio is invented.
struct PlayerClock: Sendable {
    private var anchor: (sample: Int64, seconds: Double)?
    private var frozen: Double?

    /// A player started: its sample 0 is at host time `seconds`.
    mutating func started(at seconds: Double) {
        anchor = (0, seconds)
        frozen = nil
    }

    /// A render time read from the player: `sample` at host time `seconds`.
    mutating func rendered(sample: Int64, at seconds: Double) {
        anchor = (sample, seconds)
        frozen = nil
    }

    /// The player was found not rendering at host time `seconds`, or a notification of that time said it stopped.
    mutating func stalled(at seconds: Double) {
        frozen = min(frozen ?? seconds, seconds)
    }

    /// The sample time at host time `seconds`; 0 before any player started.
    func sample(at seconds: Double, rate: Double) -> Int64 {
        guard let anchor else { return 0 }
        let time = min(seconds, frozen ?? seconds)
        return anchor.sample + Int64((max(time - anchor.seconds, 0) * rate).rounded())
    }
}
