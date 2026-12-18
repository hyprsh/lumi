import AVFAudio
import Foundation
import Testing

@testable import LumiKit

struct FrameSlicerTests {
    @Test func cutsOddBuffersIntoWholeFramesAndCarriesTheRest() {
        var slicer = FrameSlicer(size: 320)
        let samples = (0..<2000).map { Int16($0) }
        var frames: [[Int16]] = []
        var offset = 0
        for size in [1, 100, 319, 641, 7, 932] {
            frames += slicer.append(samples[offset..<offset + size])
            offset += size
        }
        #expect(frames.count == 6)
        #expect(frames.allSatisfy { $0.count == 320 })
        #expect(frames.flatMap { $0 } == Array(samples[0..<1920]))
        // The last 80 samples wait for the next buffer.
        #expect(slicer.append(samples[0..<240]).first == Array(samples[1920..<2000]) + Array(samples[0..<240]))
    }

    @Test func returnsNothingUntilAFrameIsFull() {
        var slicer = FrameSlicer(size: 320)
        #expect(slicer.append([Int16](repeating: 1, count: 319)).isEmpty)
        #expect(slicer.append([2]) == [[Int16](repeating: 1, count: 319) + [2]])
        #expect(slicer.append([]).isEmpty)
    }

    @Test func framesAreLittleEndianBytes() {
        #expect(pcmData([1, -2, 0x1234]) == Data([0x01, 0x00, 0xFE, 0xFF, 0x34, 0x12]))
    }
}

struct CaptureConverterTests {
    /// A sine of `amplitude` at 440 Hz, `seconds` long, the same in every channel unless `silentAfterFirst`.
    func sine(rate: Double, channels: UInt32, seconds: Double, amplitude: Float, silentAfterFirst: Bool = false)
        -> AVAudioPCMBuffer
    {
        let format = AVAudioFormat(standardFormatWithSampleRate: rate, channels: channels)!
        let count = AVAudioFrameCount(rate * seconds)
        let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: count)!
        buffer.frameLength = count
        for channel in 0..<Int(channels) {
            for i in 0..<Int(count) {
                let value = amplitude * Float(sin(2 * Double.pi * 440 * Double(i) / rate))
                buffer.floatChannelData![channel][i] = channel > 0 && silentAfterFirst ? 0 : value
            }
        }
        return buffer
    }

    /// Converts `buffer` in pieces of `piece` frames, as the microphone tap delivers it.
    func convert(_ buffer: AVAudioPCMBuffer, piece: AVAudioFrameCount) throws -> [Int16] {
        let converter = try CaptureConverter(from: buffer.format)
        var out: [Int16] = []
        var start: AVAudioFrameCount = 0
        while start < buffer.frameLength {
            let count = min(piece, buffer.frameLength - start)
            let part = AVAudioPCMBuffer(pcmFormat: buffer.format, frameCapacity: count)!
            part.frameLength = count
            for channel in 0..<Int(buffer.format.channelCount) {
                for i in 0..<Int(count) {
                    part.floatChannelData![channel][i] = buffer.floatChannelData![channel][Int(start) + i]
                }
            }
            out += try converter.convert(part)
            start += count
        }
        return out
    }

    func rms(_ samples: ArraySlice<Int16>) -> Double {
        (samples.reduce(0.0) { $0 + Double($1) * Double($1) } / Double(samples.count)).squareRoot() / 32768
    }

    @Test(arguments: [48_000.0, 44_100.0, 16_000.0])
    func convertsASineTo16kHzAtTheSameLevel(rate: Double) throws {
        let samples = try convert(sine(rate: rate, channels: 1, seconds: 1, amplitude: 0.5), piece: 1024)
        // One second in, one second out, give or take the resampler's delay.
        #expect(abs(samples.count - 16_000) <= 64)
        #expect(abs(rms(samples[2000..<14_000]) - 0.5 / 2.squareRoot()) < 0.01)
    }

    @Test func takesTheFirstOfSeveralChannels() throws {
        // With voice processing a Mac's input node has 10 channels; the first carries the voice.
        let samples = try convert(
            sine(rate: 48_000, channels: 2, seconds: 1, amplitude: 0.5, silentAfterFirst: true), piece: 480)
        #expect(abs(samples.count - 16_000) <= 64)
        #expect(abs(rms(samples[2000..<14_000]) - 0.5 / 2.squareRoot()) < 0.01)
    }

    @Test func capacityCoversEveryInputSize() {
        #expect(CaptureConverter.capacity(frames: 4800, rate: 48_000) >= 1600)
        #expect(CaptureConverter.capacity(frames: 441, rate: 44_100) >= 160)
        #expect(CaptureConverter.capacity(frames: 1, rate: 48_000) >= 1)
        #expect(CaptureConverter.capacity(frames: 1000, rate: 8000) >= 2000)
    }

    @Test func keepsChannelZeroOfTen() throws {
        // Channel 0 a quiet sine, the nine others loud and different: only channel 0 may come through.
        let layout = AVAudioChannelLayout(layoutTag: kAudioChannelLayoutTag_DiscreteInOrder | 10)!
        let format = AVAudioFormat(standardFormatWithSampleRate: 48_000, channelLayout: layout)
        let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 48_000)!
        buffer.frameLength = 48_000
        for channel in 0..<10 {
            for i in 0..<48_000 {
                let phase = 2 * Double.pi * Double(i) / 48_000
                buffer.floatChannelData![channel][i] =
                    channel == 0
                    ? Float(0.25 * sin(440 * phase)) : Float(0.9 * sin(Double(1000 + 100 * channel) * phase))
            }
        }
        let samples = try convert(buffer, piece: 1024)
        #expect(abs(rms(samples[2000..<14_000]) - 0.25 / 2.squareRoot()) < 0.01)
    }

    @Test func deliversEverythingWhenTheOutputBufferIsTooSmall() throws {
        // Ten buffers of 100 ms through output buffers of 16 samples: the same audio as with room enough, give or take
        // what the resampler holds back.
        let buffer = sine(rate: 48_000, channels: 1, seconds: 0.1, amplitude: 0.5)
        let roomy = try CaptureConverter(from: buffer.format)
        let tight = try CaptureConverter(from: buffer.format)
        var whole: [Int16] = []
        var pieces: [Int16] = []
        for _ in 0..<10 {
            whole += try roomy.convert(buffer)
            pieces += try tight.convert(buffer, capacity: 16)
        }
        // The converter holds back up to about 20 ms between buffers (measured: 219 samples after ten buffers).
        #expect((16_000 - 320...16_000).contains(pieces.count))
        #expect((16_000 - 320...16_000).contains(whole.count))
        let common = min(whole.count, pieces.count)
        #expect(pieces[..<common] == whole[..<common])
    }

    /// Ten minutes in tap buffers of changing size: exactly 9,600,000 samples, less the resampler's fixed delay.
    @Test(arguments: [48_000.0, 44_100.0])
    func keepsTheRateOverTenMinutes(rate: Double) throws {
        let format = AVAudioFormat(standardFormatWithSampleRate: rate, channels: 1)!
        let converter = try CaptureConverter(from: format)
        let sizes: [AVAudioFrameCount] = [480, 1024, 333, 4096, 1, 941, 2048]
        let total = AVAudioFrameCount(rate * 600)
        var given: AVAudioFrameCount = 0
        var out = 0
        var piece = 0
        while given < total {
            let count = min(sizes[piece % sizes.count], total - given)
            let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: count)!
            buffer.frameLength = count
            for i in 0..<Int(count) { buffer.floatChannelData![0][i] = (Int(given) + i) % 100 < 50 ? 0.1 : -0.1 }
            out += try converter.convert(buffer).count
            given += count
            piece += 1
        }
        #expect(out <= 9_600_000)
        #expect(9_600_000 - out <= 64)
    }
}

struct ServerAudioTests {
    @Test func readsTheResponseNumberAndTheSamples() {
        let audio = ServerAudio(Data([0x07, 0x00, 0x00, 0x01, 0x01, 0x00, 0xFE, 0xFF]))
        #expect(audio?.response == 0x0100_0007)
        #expect(audio?.samples == [1, -2])
    }

    @Test func refusesShortAndOddFrames() {
        #expect(ServerAudio(Data([1, 2, 3])) == nil)
        #expect(ServerAudio(Data([1, 0, 0, 0, 5])) == nil)
        #expect(ServerAudio(Data([1, 0, 0, 0]))?.samples == [])
    }
}

struct PlaybackQueueTests {
    // 24 kHz: 24 samples are 1 ms, the lead of 80 ms is 1920 samples.
    func attached() -> PlaybackQueue {
        var queue = PlaybackQueue(rate: 24_000, lead: .milliseconds(80))
        #expect(queue.attach(now: 0).isEmpty)
        return queue
    }

    /// `count` samples counting up from `from`, so a cut can be seen.
    func audio(_ count: Int, from: Int = 0) -> [Int16] { (from..<from + count).map { Int16(truncatingIfNeeded: $0) } }

    func starts(_ scheduled: [PlaybackQueue.Scheduled]) -> [Int64] { scheduled.map(\.start) }

    @Test func countsWhatPlayedWhilePlaying() {
        var queue = attached()
        #expect(starts(queue.add(response: 3, samples: audio(2400), now: 0)) == [1920])
        #expect(starts(queue.add(response: 3, samples: audio(2400), now: 100)) == [4320])
        #expect(queue.playedMs(response: 3, at: 1000) == 0)
        #expect(queue.playedMs(response: 3, at: 1920 + 1200) == 50)
        queue.fold(at: 4320)
        #expect(queue.playedMs(response: 3, at: 4320 + 2400) == 200)
    }

    @Test func aDropInTheMiddleOfAChunkReportsTheHalfOnce() {
        var queue = attached()
        _ = queue.add(response: 3, samples: audio(2400), now: 0)
        _ = queue.add(response: 3, samples: audio(2400), now: 0)
        #expect(queue.drop(response: 3, at: 1920 + 2400 + 1200)! == (150, true))
        #expect(queue.drop(response: 3, at: 9999) == nil)
        #expect(queue.finish(response: 3, at: 99_999) == nil)
        // Late audio of a dropped response is not played.
        #expect(queue.add(response: 3, samples: audio(2400), now: 6000).isEmpty)
    }

    @Test func aDropDuringTheLeadOrAtTheEndCountsExactly() {
        var queue = attached()
        _ = queue.add(response: 3, samples: audio(2400), now: 0)
        #expect(queue.drop(response: 3, at: 1000)! == (0, true))
        _ = queue.add(response: 4, samples: audio(2400), now: 5000)
        // Everything heard: nothing left on the player to silence.
        #expect(queue.drop(response: 4, at: 6920 + 2400)! == (100, false))
    }

    @Test func droppingAnotherResponseLeavesThePlayingOneAlone() {
        var queue = attached()
        _ = queue.add(response: 4, samples: audio(2400), now: 0)
        #expect(queue.drop(response: 3, at: 1920 + 1200)! == (0, false))
        #expect(queue.playedMs(response: 4, at: 1920 + 1200) == 50)
        #expect(starts(queue.add(response: 4, samples: audio(2400), now: 3000)) == [4320])
        #expect(queue.add(response: 3, samples: audio(10), now: 3000).isEmpty)
    }

    @Test func afterTheQueueRanEmptyTheNextChunkWaitsForTheLeadAgain() {
        var queue = attached()
        _ = queue.add(response: 3, samples: audio(2400), now: 0)
        #expect(queue.playedMs(response: 3, at: 50_000) == 100)
        #expect(queue.runStart(at: 50_000) == nil)
        #expect(starts(queue.add(response: 3, samples: audio(2400), now: 50_000)) == [51_920])
        #expect(queue.playedMs(response: 3, at: 51_920 + 240) == 110)
    }

    @Test func aReplacedResponseEndsWithWhatWasHeardOfIt() {
        var queue = attached()
        _ = queue.add(response: 3, samples: audio(2400), now: 0)
        // Response 4 follows while the tail of 3 still plays.
        #expect(starts(queue.add(response: 4, samples: audio(2400), now: 100)) == [4320])
        #expect(queue.finish(response: 3, at: 3000) == nil)
        #expect(queue.finish(response: 3, at: 4320) == 100)
        #expect(queue.finish(response: 3, at: 4320) == nil)
        #expect(queue.playedMs(response: 4, at: 4320 + 480) == 20)
    }

    @Test func reportsAFinishedResponseOnceAndNeverDropsItAfterwards() {
        var queue = attached()
        _ = queue.add(response: 3, samples: audio(2400), now: 0)
        #expect(queue.finish(response: 3, at: 1920 + 2399) == nil)
        #expect(queue.finish(response: 3, at: 1920 + 2400) == 100)
        #expect(queue.finish(response: 3, at: 9999) == nil)
        #expect(queue.drop(response: 3, at: 9999) == nil)
        #expect(queue.dropAll(at: 9999).isEmpty)
        #expect(queue.add(response: 3, samples: audio(10), now: 9999).isEmpty)
        // A response without any audio is finished at once with nothing played.
        #expect(queue.finish(response: 5, at: 9999) == 0)
    }

    @Test func framesWhileDetachedWaitBehindTheUnheardRestInOrder() {
        var queue = attached()
        _ = queue.add(response: 3, samples: audio(2400), now: 0)
        _ = queue.add(response: 3, samples: audio(2400, from: 2400), now: 0)
        // 150 ms heard, then the hardware stops; more audio comes while it restarts.
        queue.detach(at: 1920 + 3600)
        #expect(queue.add(response: 3, samples: audio(480, from: 4800), now: 0).isEmpty)
        #expect(queue.runStart(at: 0) == nil)
        #expect(queue.finish(response: 3, at: 99_999) == nil)
        #expect(queue.playedMs(response: 3, at: 0) == 150)
        // The new player's clock starts at 0.
        let scheduled = queue.attach(now: 0)
        #expect(starts(scheduled) == [1920, 3120])
        #expect(scheduled.flatMap(\.samples) == audio(1680, from: 3600))
        #expect(queue.playedMs(response: 3, at: 1920 + 600) == 175)
        #expect(queue.finish(response: 3, at: 1920 + 1680) == 220)
    }

    @Test func aDropOrANewResponseWhileDetached() {
        var queue = attached()
        _ = queue.add(response: 3, samples: audio(2400), now: 0)
        queue.detach(at: 1920 + 1200)
        // The poll between the stop and the restart neither finishes nor clears it.
        #expect(queue.finish(response: 3, at: 99_999) == nil)
        _ = queue.add(response: 4, samples: audio(480), now: 0)
        #expect(queue.drop(response: 3, at: 99_999)! == (50, false))
        let scheduled = queue.attach(now: 0)
        #expect(scheduled.flatMap(\.samples) == audio(480))
        #expect(queue.playedMs(response: 4, at: 1920 + 240) == 10)
    }

    @Test func aDetachAfterEverythingWasHeardFinishesAfterTheAttach() {
        var queue = attached()
        _ = queue.add(response: 3, samples: audio(2400), now: 0)
        queue.detach(at: 99_999)
        #expect(queue.finish(response: 3, at: 0) == nil)
        #expect(queue.attach(now: 0).isEmpty)
        #expect(queue.finish(response: 3, at: 0) == 100)
    }

    @Test func twoRestartsInARowKeepTheCount() {
        var queue = attached()
        _ = queue.add(response: 3, samples: audio(2400), now: 0)
        queue.detach(at: 1920 + 1200)
        _ = queue.attach(now: 0)
        // The second stop comes before anything was heard of the rest; a second detach changes nothing.
        queue.detach(at: 0)
        queue.detach(at: 0)
        #expect(queue.playedMs(response: 3, at: 0) == 50)
        #expect(queue.attach(now: 0).flatMap(\.samples) == audio(1200, from: 1200))
    }

    @Test func stoppingForGoodReportsEveryResponseThatHadNotEnded() {
        var queue = attached()
        _ = queue.add(response: 3, samples: audio(2400), now: 0)
        _ = queue.add(response: 4, samples: audio(2400), now: 0)
        _ = queue.finish(response: 5, at: 0)
        queue.detach(at: 1920 + 2400 + 240)
        let dropped = queue.dropAll(at: 0)
        #expect(dropped.map(\.response) == [3, 4])
        #expect(dropped.map(\.playedMs) == [100, 10])
        #expect(queue.attach(now: 0).isEmpty)
    }

    @Test func aNewSocketSessionForgetsEverything() {
        var queue = attached()
        _ = queue.drop(response: 1, at: 0)
        _ = queue.add(response: 2, samples: audio(2400), now: 0)
        queue.forget()
        #expect(queue.dropAll(at: 0).isEmpty)
        #expect(starts(queue.add(response: 1, samples: audio(10), now: 0)) == [1920])
    }

    @Test func knowsWhenTheCurrentRunOfPlaybackStarted() {
        var queue = attached()
        #expect(queue.runStart(at: 0) == nil)
        _ = queue.add(response: 3, samples: audio(2400), now: 0)
        _ = queue.add(response: 3, samples: audio(2400), now: 3000)
        #expect(queue.runStart(at: 3000) == 1920)
        // A new response that follows without a gap continues the run.
        _ = queue.add(response: 4, samples: audio(2400), now: 5000)
        #expect(queue.runStart(at: 8000) == 1920)
        #expect(queue.runStart(at: 9120) == nil)
        _ = queue.add(response: 4, samples: audio(2400), now: 20_000)
        #expect(queue.runStart(at: 20_000) == 21_920)
        queue.detach(at: 20_000)
        #expect(queue.runStart(at: 20_000) == nil)
    }
}

struct PlayerClockTests {
    @Test func countsFromTheStartAndEachRenderRead() {
        var clock = PlayerClock()
        #expect(clock.sample(at: 10, rate: 24_000) == 0)
        clock.started(at: 100)
        #expect(clock.sample(at: 100.5, rate: 24_000) == 12_000)
        clock.rendered(sample: 30_000, at: 101)
        #expect(clock.sample(at: 101.5, rate: 24_000) == 42_000)
        // Never backwards, for a time taken before the last read.
        #expect(clock.sample(at: 100, rate: 24_000) == 30_000)
    }

    @Test func standsStillWhereThePlayerStopped() {
        var clock = PlayerClock()
        // Started after a resume, not read once, then stopped by a notification of host time 100.5.
        clock.started(at: 100)
        clock.stalled(at: 100.5)
        #expect(clock.sample(at: 103, rate: 24_000) == 12_000)
        // A poll that notices it later does not move it on.
        clock.stalled(at: 102)
        #expect(clock.sample(at: 104, rate: 24_000) == 12_000)
        // An earlier notification that arrives late takes it back to its time.
        clock.stalled(at: 100.25)
        #expect(clock.sample(at: 104, rate: 24_000) == 6000)
    }

    @Test func aNewPlayerReplacesTheOldAnchor() {
        var clock = PlayerClock()
        clock.rendered(sample: 480_000, at: 100)
        clock.stalled(at: 101)
        clock.started(at: 200)
        #expect(clock.sample(at: 200.1, rate: 24_000) == 2400)
    }
}

struct AudioEngineMachineTests {
    func running() -> AudioEngineMachine {
        var machine = AudioEngineMachine()
        #expect(machine.handle(.start) == [.startEngine(life: 1)])
        #expect(machine.handle(.started(life: 1)) == [])
        #expect(machine.state == .running)
        return machine
    }

    @Test func anInterruptionStopsAndResumesWhenAsked() {
        var machine = running()
        #expect(machine.handle(.interruptionBegan) == [.tearDown, .reportDrops, .emit(.interrupted)])
        #expect(machine.state == .interrupted)
        #expect(machine.handle(.interruptionEnded(shouldResume: true)) == [.startEngine(life: 3)])
        #expect(machine.handle(.started(life: 3)) == [.emit(.resumed)])
        #expect(machine.state == .running)
    }

    @Test func anInterruptionWithoutResumeStopsForGood() {
        var machine = running()
        _ = machine.handle(.interruptionBegan)
        #expect(machine.handle(.interruptionEnded(shouldResume: false)) == [.finish, .emit(.stopped(.interrupted))])
        #expect(machine.state == .stopped)
    }

    @Test func anInterruptionEndWithoutItsBeginningIsIgnored() {
        // Documented limit: the caller can start again.
        var machine = running()
        #expect(machine.handle(.interruptionEnded(shouldResume: true)) == [])
        #expect(machine.state == .running)
        var stopped = AudioEngineMachine()
        #expect(stopped.handle(.interruptionEnded(shouldResume: true)) == [])
        #expect(stopped.handle(.interruptionBegan) == [])
    }

    @Test func theCallerStartsWhileInterrupted() {
        var machine = running()
        _ = machine.handle(.interruptionBegan)
        #expect(machine.handle(.start) == [.startEngine(life: 3)])
        #expect(machine.handle(.started(life: 3)) == [])
        // The resumption that comes afterwards changes nothing.
        #expect(machine.handle(.interruptionEnded(shouldResume: true)) == [])
    }

    @Test func aRestartBuildsNewHardware() {
        var machine = running()
        #expect(machine.handle(.restart) == [.tearDown, .startEngine(life: 2)])
        #expect(machine.state == .starting)
        #expect(machine.handle(.started(life: 2)) == [.emit(.restarted)])
        #expect(machine.state == .running)
    }

    @Test func restartsAskedForDuringOneInFlightRunOnceAfterIt() {
        var machine = running()
        _ = machine.handle(.restart)
        #expect(machine.handle(.restart) == [])
        #expect(machine.handle(.restart) == [])
        #expect(machine.handle(.started(life: 2)) == [.tearDown, .startEngine(life: 3)])
        #expect(machine.handle(.started(life: 3)) == [.emit(.restarted)])
    }

    @Test func aStopDuringARestartInFlightWins() {
        var machine = running()
        _ = machine.handle(.restart)
        #expect(machine.handle(.stop) == [.tearDown, .finish])
        // The start of the old life comes back late, and so does its microphone failure.
        #expect(machine.handle(.started(life: 2)) == [])
        #expect(machine.handle(.failed(life: 2, "late")) == [])
        #expect(machine.state == .stopped)
    }

    @Test func aStopWhileStoppedEndsTheLifeOfAStartThatWaits() {
        var machine = AudioEngineMachine()
        #expect(machine.handle(.stop) == [])
        #expect(machine.life == 1)
    }

    @Test func aStaleMicrophoneFailureIsIgnored() {
        var machine = running()
        _ = machine.handle(.restart)
        _ = machine.handle(.started(life: 2))
        #expect(machine.handle(.failed(life: 1, "old tap")) == [])
        #expect(machine.state == .running)
    }

    @Test func aFailureStopsForGood() {
        var machine = running()
        #expect(
            machine.handle(.failed(life: 1, "no input")) == [
                .tearDown, .reportDrops, .finish, .emit(.stopped(.failed("no input"))),
            ])
        #expect(machine.state == .stopped)
        var starting = running()
        _ = starting.handle(.restart)
        #expect(starting.handle(.failed(life: 2, "busy")).last == .emit(.stopped(.failed("busy"))))
    }

    @Test func aRestartWhileStoppedOrInterruptedWaitsForTheStart() {
        var machine = AudioEngineMachine()
        #expect(machine.handle(.restart) == [])
        machine = running()
        _ = machine.handle(.interruptionBegan)
        #expect(machine.handle(.restart) == [])
        #expect(machine.state == .interrupted)
    }

    @Test func aMediaServicesResetMidResponseIsARestart() {
        // The queue keeps the unheard rest across it (`framesWhileDetachedWaitBehindTheUnheardRestInOrder`).
        var machine = running()
        #expect(machine.handle(.restart) == [.tearDown, .startEngine(life: 2)])
        #expect(machine.handle(.started(life: 2)) == [.emit(.restarted)])
    }

    @Test func theCallerStops() {
        var machine = running()
        #expect(machine.handle(.stop) == [.tearDown, .finish])
        #expect(machine.state == .stopped)
        #expect(machine.handle(.stop) == [])
    }
}

/// Only what runs before any audio hardware is touched: the permission and the start's bookkeeping.
@MainActor struct AudioEngineStartTests {
    /// A permission answer the test gives when it wants, and a signal once it was asked.
    final class Gate: Sendable {
        let asked: AsyncStream<Void>
        let askedSink: AsyncStream<Void>.Continuation
        let answers: AsyncStream<Bool>
        let answer: AsyncStream<Bool>.Continuation
        init() {
            (asked, askedSink) = AsyncStream.makeStream()
            (answers, answer) = AsyncStream.makeStream()
        }
        func ask() async -> Bool {
            askedSink.yield()
            for await value in answers { return value }
            return false
        }
    }

    @Test func aDeniedMicrophoneIsAnErrorOfStart() async {
        let engine = AudioEngine(permission: { false })
        await #expect(throws: AudioEngineError.microphoneDenied) { try await engine.start() }
        #expect(!engine.isRunning)
        // Asked again on the next start: the user may have allowed it in Settings meanwhile.
        await #expect(throws: AudioEngineError.microphoneDenied) { try await engine.start() }
    }

    @Test func aStopWhileThePermissionIsPendingWins() async {
        let gate = Gate()
        let engine = AudioEngine(permission: { await gate.ask() })
        let start = Task { try await engine.start() }
        var asked = gate.asked.makeAsyncIterator()
        await asked.next()
        // A second start while the first waits is an error, not a start.
        await #expect(throws: AudioEngineError.alreadyStarting) { try await engine.start() }
        engine.stop()
        gate.answer.yield(true)
        await #expect(throws: CancellationError.self) { try await start.value }
        #expect(!engine.isRunning)
    }
}
