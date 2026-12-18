import numpy as np
from fakes import QUIET, SPEECH, FakeListening, quiet, tone

from voice_worker.listener import Listener


def listen(fake: FakeListening, lang: str | None = None) -> Listener:
    return Listener(fake.vad, fake.smart_turn, fake.recognise, lang)


def feed_in_frames(listener: Listener, audio: np.ndarray, frame: int = 320) -> list[tuple[int, dict]]:
    """Feeds 20 ms frames like a device and returns each event with the number of samples fed when it came."""
    events = []
    for start in range(0, len(audio), frame):
        for event in listener.feed(audio[start : start + frame]):
            events.append((start + frame, event))
    return events


def types(events: list[tuple[int, dict]]) -> list[str]:
    return [event["type"] for _, event in events]


def test_a_turn_reports_start_stop_and_one_final_transcript():
    fake = FakeListening()
    events = feed_in_frames(listen(fake, "de"), np.concatenate([quiet(1000), tone(500), quiet(1000)]))
    assert types(events) == ["speech.started", "speech.sustained", "speech.stopped", "transcript"]
    assert events[-1][1] == {"type": "transcript", "text": "words at 0.50", "final": True, "lang": "de"}


def test_the_utterance_starts_300_ms_before_speech_was_detected():
    fake = FakeListening()
    feed_in_frames(listen(fake), np.concatenate([quiet(1024), tone(500), quiet(1000)]))  # speech starts on a chunk
    (audio,) = fake.heard
    assert np.all(audio[:4800] == np.float32(QUIET))
    assert audio[4800] == np.float32(SPEECH)


def test_without_a_language_the_transcript_has_none():
    fake = FakeListening()
    events = feed_in_frames(listen(fake), np.concatenate([tone(500), quiet(1000)]))
    assert "lang" not in events[-1][1]


def test_smart_turn_decides_after_200_ms_of_silence():
    fake = FakeListening(finished=True)
    events = feed_in_frames(listen(fake), np.concatenate([tone(1024), quiet(1000)]))
    ended_at = events[-1][0] - len(tone(1024))  # samples of silence fed when the turn ended
    assert fake.turn_calls == 1
    assert 3200 <= ended_at < 3200 + 512 + 320, ended_at  # within one VAD chunk and one frame


def test_when_smart_turn_says_not_finished_the_turn_ends_after_600_ms():
    fake = FakeListening(finished=False)
    events = feed_in_frames(listen(fake), np.concatenate([tone(1024), quiet(1500)]))
    ended_at = events[-1][0] - len(tone(1024))
    assert fake.turn_calls == 1
    assert 9600 <= ended_at < 9600 + 512 + 320, ended_at
    assert types(events) == ["speech.started", "speech.sustained", "speech.stopped", "transcript"]


def test_speaking_again_before_the_turn_ended_continues_the_utterance():
    fake = FakeListening(finished=False)
    audio = np.concatenate([tone(500), quiet(400), tone(500, 0.7), quiet(1000)])
    events = feed_in_frames(listen(fake), audio)
    assert types(events) == ["speech.started", "speech.sustained", "speech.stopped", "transcript"]
    assert fake.turn_calls == 2  # asked once in each pause
    assert events[-1][1]["text"] == "words at 0.70"  # one transcript for both parts


def test_two_turns_give_two_transcripts():
    fake = FakeListening()
    audio = np.concatenate([tone(500), quiet(1000), tone(500, 0.7), quiet(1000)])
    events = feed_in_frames(listen(fake), audio)
    assert [e["text"] for _, e in events if e["type"] == "transcript"] == ["words at 0.50", "words at 0.70"]


def test_a_click_does_not_start_speech():
    fake = FakeListening()
    listener = listen(fake)
    events = feed_in_frames(listener, np.concatenate([quiet(500), tone(32), quiet(1000)]))  # one speech chunk
    assert events == []
    assert fake.turn_calls == 0 and fake.heard == []


def test_a_short_word_starts_speech():
    fake = FakeListening()
    events = feed_in_frames(listen(fake), np.concatenate([quiet(500), tone(128), quiet(1000)]))
    assert types(events) == ["speech.started", "speech.stopped", "transcript"]


def test_nothing_recognised_gives_no_transcript():
    fake = FakeListening()
    fake.recognise = lambda audio: " "
    events = feed_in_frames(listen(fake), np.concatenate([tone(500), quiet(1000)]))
    assert types(events) == ["speech.started", "speech.sustained", "speech.stopped"]


def test_the_vad_starts_fresh_after_each_turn_and_every_5_s_without_speech():
    fake = FakeListening()
    listener = listen(fake)
    feed_in_frames(listener, np.concatenate([tone(500), quiet(1000)]))
    assert fake.vad_streams == 2  # one at the start, one after the turn
    feed_in_frames(listener, quiet(10_000))
    assert fake.vad_streams == 4


def test_smart_turn_hears_only_the_last_8_s():
    fake = FakeListening(finished=False)
    feed_in_frames(listen(fake), np.concatenate([tone(20_000), quiet(300)]))
    assert fake.turn_lengths and max(fake.turn_lengths) <= 8 * 16000


def test_an_utterance_ends_after_30_s_without_a_pause():
    fake = FakeListening()
    events = feed_in_frames(listen(fake), tone(40_000))
    assert types(events) == [
        "speech.started",
        "speech.sustained",
        "speech.stopped",
        "transcript",
        "speech.started",
        "speech.sustained",
    ]
    assert len(fake.heard[0]) <= 30 * 16000
    assert events[2][0] <= 30 * 16000 + 320


def test_speech_is_sustained_once_per_utterance_after_160_ms_of_speech():
    fake = FakeListening(finished=False)
    listener = listen(fake)
    events = feed_in_frames(listener, np.concatenate([tone(512), quiet(300), tone(500), quiet(1000)]), frame=512)
    assert types(events) == ["speech.started", "speech.sustained", "speech.stopped", "transcript"]
    assert events[0][0] == 2 * 512 and events[1][0] == 5 * 512  # 64 ms, then 160 ms of speech chunks


def test_speech_with_a_pause_counts_all_its_speech_chunks():
    fake = FakeListening(finished=False)
    audio = np.concatenate([tone(96), quiet(128), tone(64), quiet(1000)])  # 3 + 2 speech chunks
    events = feed_in_frames(listen(fake), audio, frame=512)
    assert types(events) == ["speech.started", "speech.sustained", "speech.stopped", "transcript"]


def test_short_speech_is_not_sustained():
    fake = FakeListening()
    events = feed_in_frames(listen(fake), np.concatenate([tone(128), quiet(1000)]), frame=512)  # 4 chunks
    assert types(events) == ["speech.started", "speech.stopped", "transcript"]
