"""The real worker over a real socket. Needs the models on the host: `HF_HUB_OFFLINE=1 uv run pytest -m models -s`.
The audio is made with Pocket TTS at test time, so no recording is stored. Timings are printed."""

import asyncio
import contextlib
import json
import statistics
import struct
import threading
import time
from collections.abc import AsyncGenerator, Iterator
from concurrent.futures import ThreadPoolExecutor
from typing import Any

import numpy as np
import pytest
from websockets.asyncio.client import ClientConnection, connect
from websockets.asyncio.server import serve

from voice_worker.audio import float_to_pcm16
from voice_worker.models import Listening, Speaking
from voice_worker.server import Worker

pytestmark = pytest.mark.models

FRAME = 320  # 20 ms at 16 kHz, like a device


class Host:
    def __init__(self, url: str, speaking: Speaking, tts: ThreadPoolExecutor):
        self.url, self.speaking, self.tts = url, speaking, tts

    def say(self, text: str, lang: str, voice: str = "marius") -> np.ndarray:
        """Speech at 16 kHz, made by the worker's own TTS models. Seeded, so every run hears the same audio."""

        def make() -> np.ndarray:
            import torch

            torch.manual_seed(0)
            state = self.speaking.voice(voice)
            return np.concatenate(list(self.speaking.synthesize(state, lang, text, threading.Event())))

        audio = self.tts.submit(make).result()
        n = len(audio) * 2 // 3
        return np.interp(np.arange(n) * 1.5, np.arange(len(audio)), audio).astype(np.float32)


@pytest.fixture(scope="module")
def host() -> Iterator[Host]:
    mlx = ThreadPoolExecutor(1, thread_name_prefix="mlx")
    tts = ThreadPoolExecutor(1, thread_name_prefix="tts")
    listening = mlx.submit(Listening, "mlx-community/parakeet-tdt-0.6b-v3").result()
    speaking = tts.submit(Speaking, "german").result()
    worker = Worker(listening, speaking, mlx, tts)

    async def open_server():
        return await serve(worker.handle, "127.0.0.1", 0, compression=None)

    loop = asyncio.new_event_loop()
    server = loop.run_until_complete(open_server())
    threading.Thread(target=loop.run_forever, daemon=True).start()
    yield Host(f"ws://127.0.0.1:{server.sockets[0].getsockname()[1]}", speaking, tts)
    loop.call_soon_threadsafe(server.close)
    asyncio.run_coroutine_threadsafe(server.wait_closed(), loop).result(10)
    loop.call_soon_threadsafe(loop.stop)


def silence(ms: int) -> np.ndarray:
    return np.zeros(16 * ms, np.float32)


async def receive(ws: ClientConnection, wait: float = 10) -> Any:
    message = await asyncio.wait_for(ws.recv(), wait)
    return message if isinstance(message, bytes) else json.loads(message)


@contextlib.asynccontextmanager
async def session(host: Host, **fields) -> AsyncGenerator[ClientConnection]:
    async with connect(host.url, compression=None) as ws:
        await ws.send(json.dumps({"type": "start"} | fields))
        assert (await receive(ws))["type"] == "ready"
        yield ws


async def stream(ws: ClientConnection, audio: np.ndarray) -> float:
    """Sends audio at real-time pace and returns when its last loud frame was sent."""
    loud = np.flatnonzero(np.abs(audio) > 0.01)
    last_loud_frame = loud[-1] // FRAME if len(loud) else -1
    begin, speech_end = time.perf_counter(), 0.0
    for i, at in enumerate(range(0, len(audio), FRAME)):
        await asyncio.sleep(max(0, begin + i * 0.02 - time.perf_counter()))
        await ws.send(float_to_pcm16(audio[at : at + FRAME]))
        if i == last_loud_frame:
            speech_end = time.perf_counter()
    return speech_end


async def turns(ws: ClientConnection, audio: np.ndarray) -> tuple[list[dict], float]:
    """Streams one utterance plus 1.5 s of silence and collects events until 0.5 s after it was sent. Returns the
    events and the ms from the end of speech to the last transcript."""
    audio = np.concatenate([silence(300), audio, silence(1500)])
    sender = asyncio.create_task(stream(ws, audio))
    events, transcript_at = [], 0.0
    with contextlib.suppress(TimeoutError):
        async with asyncio.timeout(len(audio) / 16000 + 0.5):
            while True:
                events.append(await receive(ws))
                if events[-1]["type"] == "transcript":
                    transcript_at = time.perf_counter()
    speech_end = await sender
    return events, 1000 * (transcript_at - speech_end)


def transcripts(events: list[dict]) -> list[str]:
    return [e["text"] for e in events if e["type"] == "transcript"]


def words(text: str) -> set[str]:
    return set("".join(c for c in text.lower() if c.isalnum() or c.isspace()).split())


def report(name: str, values: list[float]):
    print(f"\n{name}: median {statistics.median(values):.0f} ms, max {max(values):.0f} ms, {len(values)} tries")


SENTENCES = [
    ("de", "Erinnere mich morgen um sieben an den Müll."),
    ("de", "Wie wird das Wetter am Wochenende?"),
    ("de", "Setz bitte Milch und Brot auf die Einkaufsliste."),
    ("en", "Remind me tomorrow at seven to take out the bins."),
    ("en", "What will the weather be like at the weekend?"),
    ("en", "Please put milk and bread on the shopping list."),
]


def test_sentences_give_one_transcript_each(host: Host):
    async def main():
        async with session(host, lang="de") as ws:
            waits = []
            for lang, text in SENTENCES:
                events, wait = await turns(ws, host.say(text, lang))
                assert [e["type"] for e in events] == [
                    "speech.started",
                    "speech.sustained",
                    "speech.stopped",
                    "transcript",
                ], events
                (heard,) = transcripts(events)
                assert len(words(heard) & words(text)) >= len(words(text)) // 2, (text, heard)
                waits.append(wait)
            report("end of speech to final transcript", waits)

    asyncio.run(main())


def test_short_words_give_a_transcript(host: Host):
    async def main():
        async with session(host) as ws:
            for voice in ("alba", "marius"):
                for lang, text in (("de", "Ja."), ("de", "Stopp."), ("de", "Nein."), ("en", "Yes."), ("en", "Stop.")):
                    events, _ = await turns(ws, host.say(text, lang, voice))
                    assert len(transcripts(events)) == 1, (voice, text, events)

    asyncio.run(main())


def test_a_click_or_a_cough_starts_no_speech(host: Host):
    rng = np.random.default_rng(1)
    click = np.zeros(1600, np.float32)
    click[800:810] = 0.9
    cough = (rng.normal(0, 0.3, 4800) * np.exp(-np.arange(4800) / 16000 * 15)).astype(np.float32)

    async def main():
        async with session(host) as ws:
            for sound in (click, cough):
                events, _ = await turns(ws, sound)
                assert events == []

    asyncio.run(main())


def with_pause(audio: np.ndarray, ms: int) -> np.ndarray:
    """Inserts silence at the quietest 20 ms in the middle of the sentence, between two words."""
    loudness = np.abs(audio[: len(audio) // FRAME * FRAME]).reshape(-1, FRAME).max(axis=1)
    low, high = len(loudness) * 35 // 100, len(loudness) * 65 // 100
    cut = (low + int(np.argmin(loudness[low:high]))) * FRAME
    return np.concatenate([audio[:cut], silence(ms), audio[cut:]])


def test_pauses_inside_a_sentence(host: Host):
    async def main():
        async with session(host) as ws:
            continued = 0
            for lang, text in (
                ("de", "Kannst du bitte das Licht in der Küche anmachen?"),
                ("en", "Could you please turn on the light in the kitchen?"),
            ):
                audio = host.say(text, lang)
                events, _ = await turns(ws, with_pause(audio, 800))  # longer than the 600 ms fallback
                assert len(transcripts(events)) == 2, events
                events, _ = await turns(ws, with_pause(audio, 400))  # Smart Turn decides
                heard = words(" ".join(transcripts(events)))
                assert len(heard & words(text)) >= len(words(text)) // 2, events
                continued += len(transcripts(events)) == 1
            print(f"\nSmart Turn let the utterance continue after a 400 ms pause: {continued} of 2")

    asyncio.run(main())


SPOKEN = {
    "de": "Morgen wird es bewölkt, mit etwa sieben Grad und leichtem Wind aus Westen, am Nachmittag kann es regnen.",
    "en": "Tomorrow will be cloudy, around seven degrees with a light wind from the west, and it may rain later.",
}


async def speak(ws: ClientConnection, response: int, lang: str, segments: int = 1):
    for segment in range(segments):
        await ws.send(
            json.dumps({"type": "speak", "response": response, "segment": segment, "text": SPOKEN[lang], "lang": lang})
        )
    await ws.send(json.dumps({"type": "speak.end", "response": response}))


def test_speech_streams_first_audio_quickly_and_faster_than_real_time(host: Host):
    async def main():
        async with session(host) as ws:
            for lang in ("de", "en"):
                firsts, speeds = [], []
                for response in range(5):
                    sent = time.perf_counter()
                    await speak(ws, response, lang)
                    frame = await receive(ws)
                    firsts.append(1000 * (time.perf_counter() - sent))
                    assert struct.unpack("<I", frame[:4])[0] == response
                    while isinstance(message := await receive(ws), bytes):
                        pass
                    assert message["type"] == "segment.done"
                    speeds.append(message["durationMs"] / 1000 / (time.perf_counter() - sent))
                    assert await receive(ws) == {"type": "speak.done", "response": response}
                report(f"TTS first audio {lang}", firsts)
                print(f"TTS speed {lang}: median {statistics.median(speeds):.1f}x real time")
                assert statistics.median(firsts) < 200
                assert min(speeds) > 1.5

    asyncio.run(main())


def test_cancel_silences_the_response_and_frees_the_tts(host: Host):
    async def main():
        async with session(host) as ws:
            silences, next_first = [], []
            for i in range(5):
                await speak(ws, 2 * i, "de", segments=3)
                await receive(ws)  # first audio
                cancelled = time.perf_counter()
                await ws.send(json.dumps({"type": "cancel", "response": 2 * i}))
                await speak(ws, 2 * i + 1, "en")
                last_old = cancelled
                while True:
                    message = await receive(ws)
                    if isinstance(message, bytes) and struct.unpack("<I", message[:4])[0] == 2 * i:
                        last_old = time.perf_counter()
                        continue
                    assert isinstance(message, bytes), message  # nothing else of the cancelled response
                    assert struct.unpack("<I", message[:4])[0] == 2 * i + 1
                    next_first.append(1000 * (time.perf_counter() - cancelled))
                    break
                silences.append(1000 * (last_old - cancelled))
                while (await receive(ws)) != {"type": "speak.done", "response": 2 * i + 1}:
                    pass
            report("cancel to the last frame of the cancelled response", silences)
            report("cancel to the first frame of the next response", next_first)
            assert max(next_first) < 500

    asyncio.run(main())


def test_speech_is_detected_while_audio_is_synthesised(host: Host):
    async def main():
        async with session(host) as ws:
            tries = 0
            for i, (lang, text) in enumerate(SENTENCES[:4]):
                utterance = np.concatenate([silence(300), host.say(text, lang), silence(1500)])
                await speak(ws, 100 + i, "de", segments=8)
                sender = asyncio.create_task(stream(ws, utterance))
                seen, audio_after_transcript = [], 0
                while (message := await receive(ws)) != {"type": "speak.done", "response": 100 + i}:
                    if isinstance(message, bytes):
                        audio_after_transcript += "transcript" in seen
                    elif message["type"] != "segment.done":
                        seen.append(message["type"])
                await sender
                assert seen[:4] == ["speech.started", "speech.sustained", "speech.stopped", "transcript"], seen
                tries += audio_after_transcript > 0  # TTS was still running when the turn was reported
            print(f"\nspeech reported while TTS ran: {tries} of 4 tries")
            assert tries == 4

    asyncio.run(main())


def test_two_sessions_listen_at_the_same_time(host: Host):
    async def main():
        async with session(host, lang="de") as one, session(host, lang="en") as two:
            (lang_one, text_one), (lang_two, text_two) = SENTENCES[0], SENTENCES[3]
            (events_one, _), (events_two, _) = await asyncio.gather(
                turns(one, host.say(text_one, lang_one)), turns(two, host.say(text_two, lang_two, voice="alba"))
            )
            assert words(transcripts(events_one)[0]) & words(text_one)
            assert words(transcripts(events_two)[0]) & words(text_two)
            assert not words(transcripts(events_one)[0]) & {"remind", "bins"}

    asyncio.run(main())
