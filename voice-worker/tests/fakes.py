"""Stand-ins for the models, so the session logic runs anywhere. Speech is a 32 ms chunk louder than 0.25 on average."""

import threading
from collections.abc import Callable, Iterator

import numpy as np

RATE = 16000
SPEECH = 0.5
QUIET = 0.01  # under the fake VAD's threshold, but not zero, so tests can see where pre-roll starts


def tone(ms: int, level: float = SPEECH) -> np.ndarray:
    return np.full(RATE * ms // 1000, level, np.float32)


def quiet(ms: int) -> np.ndarray:
    return tone(ms, QUIET)


class FakeListening:
    def __init__(self, finished: bool = True):
        self.finished = finished  # what Smart Turn answers
        self.turn_calls = 0
        self.heard: list[np.ndarray] = []
        self.threads: set[str] = set()
        self.vad_streams = 0
        self.turn_lengths: list[int] = []  # samples Smart Turn was given
        self.hold: threading.Event | None = None  # when set up, the recogniser waits for it
        self.recognising = threading.Event()
        self.fail = False

    def vad(self) -> Callable[[np.ndarray], float]:
        self.vad_streams += 1

        def feed(chunk: np.ndarray) -> float:
            self.threads.add(threading.current_thread().name)
            return 0.9 if np.abs(chunk).mean() > 0.25 else 0.0

        return feed

    def smart_turn(self, audio: np.ndarray) -> bool:
        self.threads.add(threading.current_thread().name)
        self.turn_calls += 1
        self.turn_lengths.append(len(audio))
        return self.finished

    def recognise(self, audio: np.ndarray) -> str:
        """Names the loudest level it heard, so tests can tell sessions apart."""
        self.threads.add(threading.current_thread().name)
        self.recognising.set()
        if self.hold is not None:
            assert self.hold.wait(5)
        if self.fail:
            raise RuntimeError("decoded so far: geheimer satz")
        self.heard.append(audio)
        return f"words at {np.abs(audio).max():.2f}"


class FakeSpeaking:
    """24 kHz, one 100 ms chunk per word. With a `gate`, each chunk waits for one release."""

    sample_rate = 24000
    voices = frozenset({"alba", "eve", "marius"})

    def __init__(self):
        self.gate: threading.Semaphore | None = None
        self.chunks_made = 0
        self.voice_threads: set[str] = set()
        self.broken_voice: str | None = None
        self.loaded: list[str] = []

    def voice(self, name: str) -> str:
        self.voice_threads.add(threading.current_thread().name)
        self.loaded.append(name)
        if name == self.broken_voice:
            raise RuntimeError(f"cannot load {name}")
        return name

    def synthesize(self, voice: object, lang: str, text: str, stop: threading.Event) -> Iterator[np.ndarray]:
        if "kaputt" in text:
            raise ValueError(f"cannot say {text!r}")
        for _ in text.split():
            if stop.is_set():
                return
            if self.gate is not None:
                assert self.gate.acquire(timeout=5)
            self.chunks_made += 1
            yield np.full(2400, 0.25, np.float32)
