"""Turns microphone audio into finished user turns. Runs entirely on the MLX thread."""

import logging
import time
from collections import deque
from collections.abc import Callable

import numpy as np

log = logging.getLogger(__name__)

CHUNK = 512  # Silero VAD takes 32 ms at 16 kHz
PREROLL = 4800  # 300 ms kept from before detection, so the first sound is not cut off
MIN_SPEECH = 2  # chunks in a row before speech counts, so a click does not start a turn; a TTS "Stopp." can give only 2
SUSTAINED = (
    5  # speech chunks (160 ms) before an utterance may interrupt Lumi: a cough is shorter, and 300 ms is the budget
)
PAUSE = 3200  # 200 ms of silence: ask Smart Turn
TURN_END = 9600  # 600 ms of silence ends the turn when Smart Turn said "not finished" (measured in #4)
MAX_UTTERANCE = 30 * 16000  # ends a turn that never pauses (a radio), so one call cannot hold the MLX thread long
SMART_TURN_AUDIO = 8 * 16000  # Smart Turn uses only the last 8 s
VAD_RESET = 5 * 16000 // CHUNK  # Silero's state drifts in a long stream and then misses quieter speech


class Listener:
    def __init__(
        self,
        new_vad: Callable[[], Callable[[np.ndarray], float]],
        smart_turn: Callable[[np.ndarray], bool],
        recognise: Callable[[np.ndarray], str],
        lang: str | None,
    ):
        self.new_vad, self.smart_turn, self.recognise, self.lang = new_vad, smart_turn, recognise, lang
        self.vad = new_vad()
        self.since_reset = 0  # chunks the VAD has seen
        self.pending = np.zeros(0, np.float32)
        self.recent: deque[np.ndarray] = deque(maxlen=-(-PREROLL // CHUNK) + MIN_SPEECH)
        self.run = 0  # speech chunks in a row while no utterance is open
        self.utterance: list[np.ndarray] | None = None
        self.length = 0  # samples in the utterance
        self.silence = 0  # samples since the last speech chunk of the utterance
        self.asked = False  # Smart Turn was asked in this pause
        self.speech = 0  # speech chunks in the utterance
        self.times: dict[str, float] = {}

    def feed(self, samples: np.ndarray) -> list[dict]:
        self.pending = np.concatenate([self.pending, samples])
        events = []
        while len(self.pending) >= CHUNK:
            chunk, self.pending = self.pending[:CHUNK], self.pending[CHUNK:]
            events += self._chunk(chunk)
        return events

    def _chunk(self, chunk: np.ndarray) -> list[dict]:
        if self.utterance is None and self.run == 0 and self.since_reset >= VAD_RESET:
            self.vad, self.since_reset = self.new_vad(), 0
        self.since_reset += 1
        speech = self.vad(chunk) >= 0.5
        if self.utterance is None:
            self.recent.append(chunk)
            self.run = self.run + 1 if speech else 0
            if self.run < MIN_SPEECH:
                return []
            before = list(self.recent)[:-MIN_SPEECH]
            preroll = np.concatenate(before)[-PREROLL:] if before else np.zeros(0, np.float32)
            self.utterance = [preroll, *list(self.recent)[-MIN_SPEECH:]]
            self.length = len(preroll) + MIN_SPEECH * CHUNK
            self.recent.clear()
            self.run, self.silence, self.asked, self.speech = 0, 0, False, MIN_SPEECH
            self.times = {"speech_end": time.perf_counter()}
            return [{"type": "speech.started"}]

        self.utterance.append(chunk)
        self.length += CHUNK
        if self.length + CHUNK > MAX_UTTERANCE:
            return self._end("the 30 s limit")
        if speech:
            self.silence, self.asked = 0, False
            self.times["speech_end"] = time.perf_counter()
            self.speech += 1
            return [{"type": "speech.sustained"}] if self.speech == SUSTAINED else []
        self.silence += CHUNK
        if self.silence >= PAUSE and not self.asked:
            self.asked = True
            self.times["pause"] = time.perf_counter()
            last = self.utterance[-(SMART_TURN_AUDIO // CHUNK) :]  # the pre-roll piece may make it a little longer
            finished = self.smart_turn(np.concatenate(last))
            self.times["smart_turn"] = time.perf_counter()
            if finished:
                return self._end("smart turn")
        if self.silence >= TURN_END:
            return self._end("the 600 ms fallback")
        return []

    def _end(self, ended_by: str) -> list[dict]:
        assert self.utterance is not None
        audio = np.concatenate(self.utterance)
        self.utterance = None
        self.since_reset = VAD_RESET  # start the next utterance with a fresh VAD
        ended = time.perf_counter()
        text = self.recognise(audio).strip()
        t = self.times
        ms = lambda a, b: round(1000 * (b - a)) if a and b else -1  # noqa: E731
        log.info(
            "turn: %d ms of audio, pause seen %d ms after speech, smart turn %d ms, ended by %s, "
            "recogniser %d ms, transcript %d ms after speech",
            len(audio) * 1000 // 16000,
            ms(t["speech_end"], t.get("pause")),
            ms(t.get("pause"), t.get("smart_turn")),
            ended_by,
            ms(ended, time.perf_counter()),
            ms(t["speech_end"], time.perf_counter()),
        )
        events: list[dict] = [{"type": "speech.stopped"}]
        if text:
            events.append(
                {"type": "transcript", "text": text, "final": True} | ({"lang": self.lang} if self.lang else {})
            )
        return events
