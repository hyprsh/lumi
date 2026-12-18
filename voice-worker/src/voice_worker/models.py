"""The real models. They exist only on macOS, so they are imported inside the functions that use them."""

import threading
from collections.abc import Callable, Iterator

import numpy as np

from voice_worker.server import DEFAULT_VOICE

RATE = 16000


class Listening:
    """Silero VAD, Smart Turn and the recogniser. Create and call only on the MLX thread."""

    def __init__(self, stt_model: str):
        from mlx_audio.stt import load as load_stt
        from mlx_audio.vad import load as load_vad

        self._vad = load_vad("mlx-community/silero-vad")
        self._turn = load_vad("mlx-community/smart-turn-v3")
        self._stt = load_stt(stt_model)
        warm = np.random.default_rng(0).normal(0, 0.1, RATE).astype(np.float32)
        self.vad()(warm[:512])
        self.smart_turn(warm)
        self.recognise(warm)

    def vad(self) -> Callable[[np.ndarray], float]:
        """A VAD stream for one session: 512 samples in, speech probability out."""
        state = None

        def feed(chunk: np.ndarray) -> float:
            nonlocal state
            probability, state = self._vad.feed(chunk, state)
            return float(probability.item())

        return feed

    def smart_turn(self, audio: np.ndarray) -> bool:
        return float(self._turn.predict_endpoint(audio, sample_rate=RATE).probability) > 0.5

    def recognise(self, audio: np.ndarray) -> str:
        """The one place that knows the recogniser. Parakeet reports no language."""
        import mlx.core as mx

        return self._stt.generate(mx.array(audio)).text


class Speaking:
    """Pocket TTS on the CPU, one model per language. Not thread-safe: create and call only on the TTS thread."""

    def __init__(self, german: str):
        from pocket_tts import TTSModel
        from pocket_tts.utils.utils import _ORIGINS_OF_PREDEFINED_VOICES

        self._names = {"de": german, "en": "english"}
        self._models = {lang: TTSModel.load_model(language=name) for lang, name in self._names.items()}
        self.sample_rate: int = self._models["en"].sample_rate
        self.voices = frozenset(_ORIGINS_OF_PREDEFINED_VOICES)
        warm = self.voice(DEFAULT_VOICE)
        for lang, text in (("de", "Hallo, das ist ein Test."), ("en", "Hello, this is a test.")):
            list(self.synthesize(warm, lang, text, threading.Event()))

    def voice(self, name: str) -> dict:
        from pocket_tts.utils.utils import get_predefined_voice

        return {
            lang: model.get_state_for_audio_prompt(get_predefined_voice(self._names[lang], name))
            for lang, model in self._models.items()
        }

    def synthesize(self, voice: object, lang: str, text: str, stop: threading.Event) -> Iterator[np.ndarray]:
        assert isinstance(voice, dict)
        for chunk in self._models[lang].generate_audio_stream(voice[lang], text, stop=stop):
            yield chunk.numpy()
