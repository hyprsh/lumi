#if DEBUG
    import Foundation
    import LumiKit

    /// Shows each state of Talk in the simulator without a server, for screenshots: launch a debug build with
    /// `-talkDemo <scenario>`. The real Talk model runs against a scripted socket and the silent stand-in engine.
    /// Debug builds only. All content is invented.
    nonisolated enum TalkDemo: String {
        case microphone, listening, hearing, thinking, speaking, confirming, memory, muted, reconnecting,
            reconnectingMuted,
            interrupted, share

        static var current: TalkDemo? {
            UserDefaults.standard.string(forKey: "talkDemo").flatMap(TalkDemo.init)
        }

        /// A paired device for a server that does not exist: Talk's scenarios make no requests.
        @MainActor static func device() -> DeviceSession {
            DeviceSession(
                store: MemoryTokenStore(Credentials(server: URL(string: "https://lumi.example")!, token: "demo")),
                deviceName: "Demo iPhone")
        }

        @MainActor func state(device: DeviceSession) -> AppState {
            let engine = SilentAudioEngine()
            let talk = TalkModel(device: device, engine: engine) { _, _ in DemoSocket(self) }
            let state = AppState(
                chats: ConversationModels(device: device), talk: talk,
                microphone: MicrophoneAccess(status: self == .microphone ? .undetermined : .granted))
            state.talk(in: 7)
            Task {
                try? await Task.sleep(for: .milliseconds(600))
                switch self {
                case .muted, .reconnectingMuted: talk.setMuted(true)
                case .interrupted:
                    engine.simulate(.playbackDropped(response: 2, playedMs: 900))
                    engine.simulate(.stopped(.interrupted))
                default: break
                }
            }
            return state
        }

        /// What the server says in this scenario, in order.
        var script: [String] {
            var lines = [
                #"{"type":"ready","conversationId":7,"outputSampleRate":24000}"#,
                #"{"type":"transcript","text":"What’s on tomorrow?","final":true}"#,
                #"{"type":"response.start","response":1}"#,
                #"{"type":"response.text","response":1,"text":"Swim class at four, then the vet at six."}"#,
                #"{"type":"response.end","response":1}"#,
                #"{"type":"state","state":"listening"}"#,
            ]
            switch self {
            case .microphone, .listening, .muted, .reconnecting, .reconnectingMuted: break
            case .hearing:
                lines += [
                    #"{"type":"speech.started"}"#,
                    #"{"type":"transcript","text":"Can you remind Ben to bring","final":false}"#,
                ]
            case .thinking:
                lines += [
                    #"{"type":"transcript","text":"Which bus goes to the pool?","final":true}"#,
                    #"{"type":"response.start","response":2}"#, #"{"type":"state","state":"thinking"}"#,
                    #"{"type":"tool","id":"c1","name":"web_search","status":"running"}"#,
                ]
            case .speaking, .interrupted:
                lines += [
                    #"{"type":"transcript","text":"What should I cook tonight?","final":true}"#,
                    #"{"type":"response.start","response":2}"#,
                    #"{"type":"response.text","response":2,"text":"How about a quick pumpkin soup?"}"#,
                    #"{"type":"response.text","response":2,"text":"It takes about thirty minutes."}"#,
                    #"{"type":"state","state":"speaking"}"#,
                ]
            case .confirming:
                lines += [
                    #"{"type":"transcript","text":"Remember that the cat’s vaccination is on June 12.","final":true}"#,
                    #"{"type":"response.start","response":2}"#,
                    #"{"type":"tool","id":"c1","name":"save_memory","status":"waiting"}"#,
                    #"{"type":"confirm","confirmationId":"k1","tool":"save_memory","summary":"Save memory (family): \"The cat’s vaccination is on June 12.\"","decline":"keep_private"}"#,
                    #"{"type":"response.text","response":2,"text":"Shall I save for the family: The cat’s vaccination is on June 12?"}"#,
                    #"{"type":"state","state":"confirming"}"#,
                ]
            case .share:
                lines += [
                    #"{"type":"transcript","text":"Remember that the spare key is with the neighbours.","final":true}"#,
                    #"{"type":"response.start","response":2}"#,
                    #"{"type":"memory","action":"saved","memory":{"id":6,"scope":"user","mine":true,"content":"The spare key is with the neighbours on the second floor.","previousContent":null,"sensitive":false,"suggestedScope":"family","tags":["home","keys"],"createdBy":"tool","updatedAt":"2026-12-18T09:30:00.000Z"}}"#,
                    #"{"type":"response.text","response":2,"text":"I’ll remember that just for you."}"#,
                    #"{"type":"state","state":"listening"}"#,
                ]
            case .memory:
                lines += [
                    #"{"type":"transcript","text":"Remember that Momo doesn’t like the cat carrier.","final":true}"#,
                    #"{"type":"response.start","response":2}"#,
                    #"{"type":"memory","action":"saved","memory":{"id":5,"scope":"family","mine":true,"content":"Momo doesn’t like the cat carrier.","previousContent":null,"sensitive":false,"suggestedScope":null,"tags":["momo"],"createdBy":"tool","updatedAt":"2026-12-18T09:30:00.000Z"}}"#,
                    #"{"type":"response.text","response":2,"text":"I’ll remember that."}"#,
                    #"{"type":"state","state":"speaking"}"#,
                ]
            }
            return lines
        }

        /// Twenty seconds of a rising and falling tone, so the orb moves while Lumi speaks.
        var audio: [Data] {
            guard [.speaking, .memory].contains(self) else { return [] }
            return (0..<200).map { chunk in
                var data = withUnsafeBytes(of: UInt32(2).littleEndian) { Data($0) }
                let loudness = 0.2 + 0.6 * abs(sin(Double(chunk) * 0.7))
                for i in 0..<2400 {
                    let sample = Int16(32767 * loudness * sin(Double(chunk * 2400 + i) * 0.05))
                    withUnsafeBytes(of: sample.littleEndian) { data.append(contentsOf: $0) }
                }
                return data
            }
        }
    }

    /// A voice socket that plays the scenario's server.
    nonisolated final class DemoSocket: VoiceConnection, @unchecked Sendable {
        let events: AsyncStream<VoiceSocket.Event>
        private let sink: AsyncStream<VoiceSocket.Event>.Continuation
        private let demo: TalkDemo

        init(_ demo: TalkDemo) {
            self.demo = demo
            (events, sink) = AsyncStream.makeStream()
        }

        func start() async {
            sink.yield(.state(.connecting))
            sink.yield(.state(.connected))
            for line in demo.script { sink.yield(.frame(.text(line))) }
            for chunk in demo.audio { sink.yield(.frame(.binary(chunk))) }
            if demo == .reconnecting || demo == .reconnectingMuted {
                try? await Task.sleep(for: .milliseconds(300))
                sink.yield(.state(.waiting(.seconds(4))))
                sink.yield(.state(.connecting))
            }
        }

        func send(_ frame: VoiceSocket.Frame, connection: Int?) async throws {}

        func stop() async {
            sink.yield(.state(.closed))
            sink.finish()
        }
    }
#endif
