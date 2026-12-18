import asyncio
import contextlib
import json
import logging
import struct
import threading
from concurrent.futures import ThreadPoolExecutor
from typing import Any

import numpy as np
import pytest
from fakes import FakeListening, FakeSpeaking, quiet, tone
from websockets.asyncio.client import ClientConnection, connect
from websockets.asyncio.server import serve
from websockets.exceptions import ConnectionClosed

from voice_worker.audio import float_to_pcm16
from voice_worker.server import Worker, configure_logging


@contextlib.asynccontextmanager
async def running(listening: FakeListening | None = None, speaking: FakeSpeaking | None = None):
    mlx = ThreadPoolExecutor(1, thread_name_prefix="mlx")
    tts = ThreadPoolExecutor(1, thread_name_prefix="tts")
    worker = Worker(listening or FakeListening(), speaking or FakeSpeaking(), mlx, tts)
    async with serve(worker.handle, "127.0.0.1", 0) as server:
        yield f"ws://127.0.0.1:{server.sockets[0].getsockname()[1]}"
    mlx.shutdown(cancel_futures=True)
    tts.shutdown(cancel_futures=True)


async def send(ws: ClientConnection, type: str, **fields):
    await ws.send(json.dumps({"type": type} | fields))


async def receive(ws: ClientConnection) -> Any:  # a dict, or bytes for audio
    message = await asyncio.wait_for(ws.recv(), 5)
    return message if isinstance(message, bytes) else json.loads(message)


async def started(ws: ClientConnection, **fields):
    await send(ws, "start", **fields)
    assert await receive(ws) == {"type": "ready", "outputSampleRate": 24000}


async def speak_audio(ws: ClientConnection, audio: np.ndarray):
    for start in range(0, len(audio), 320):
        await ws.send(float_to_pcm16(audio[start : start + 320]))


def turn(level: float = 0.5) -> np.ndarray:
    return np.concatenate([quiet(300), tone(500, level), quiet(1000)])


def response_of(frame: bytes) -> int:
    return struct.unpack("<I", frame[:4])[0]


def test_start_answers_ready_and_rejects_an_unknown_voice():
    async def main():
        async with running() as url, connect(url) as ws:
            await send(ws, "start", voice="nobody")
            assert await receive(ws) == {"type": "error", "message": "unknown voice: nobody"}
            await started(ws, voice="marius")

    asyncio.run(main())


def test_start_without_a_voice_uses_the_default_voice():
    async def main():
        speaking = FakeSpeaking()
        async with running(speaking=speaking) as url, connect(url) as ws:
            await started(ws)
            await send(ws, "speak", response=1, segment=0, text="eins", lang="de")
            await send(ws, "speak.end", response=1)
            while (message := await ws.recv()) != json.dumps({"type": "speak.done", "response": 1}):
                assert isinstance(message, bytes) or json.loads(message)["type"] == "segment.done"
        assert speaking.loaded == ["eve"]

    asyncio.run(main())


def test_audio_before_start_is_an_error():
    async def main():
        async with running() as url, connect(url) as ws:
            await ws.send(float_to_pcm16(quiet(20)))
            assert await receive(ws) == {"type": "error", "message": "send start first"}

    asyncio.run(main())


def test_a_spoken_turn_gives_one_final_transcript_in_the_start_language():
    async def main():
        async with running() as url, connect(url) as ws:
            await started(ws, lang="de")
            await speak_audio(ws, turn())
            assert await receive(ws) == {"type": "speech.started"}
            assert await receive(ws) == {"type": "speech.sustained"}
            assert await receive(ws) == {"type": "speech.stopped"}
            assert await receive(ws) == {"type": "transcript", "text": "words at 0.50", "final": True, "lang": "de"}

    asyncio.run(main())


def test_speak_streams_audio_tagged_with_the_response_then_reports_lengths():
    async def main():
        async with running() as url, connect(url) as ws:
            await started(ws)
            await send(ws, "speak", response=7, segment=0, text="eins zwei drei", lang="de")
            await send(ws, "speak", response=7, segment=1, text="vier", lang="de")
            await send(ws, "speak.end", response=7)
            for _ in range(3):
                frame = await receive(ws)
                assert isinstance(frame, bytes) and response_of(frame) == 7 and len(frame) == 4 + 2 * 2400
            assert await receive(ws) == {"type": "segment.done", "response": 7, "segment": 0, "durationMs": 300}
            assert isinstance(await receive(ws), bytes)
            assert await receive(ws) == {"type": "segment.done", "response": 7, "segment": 1, "durationMs": 100}
            assert await receive(ws) == {"type": "speak.done", "response": 7}

    asyncio.run(main())


def test_bad_speak_messages_are_errors():
    async def main():
        async with running() as url, connect(url) as ws:
            await started(ws)
            await send(ws, "speak", response=1, segment=0, text="hallo", lang="fr")
            assert (await receive(ws))["type"] == "error"
            await send(ws, "speak", response=1, segment=0, text=" ", lang="de")
            assert (await receive(ws))["type"] == "error"

    asyncio.run(main())


def test_cancel_stops_the_segment_within_one_chunk_and_drops_queued_segments():
    async def main():
        speaking = FakeSpeaking()
        speaking.gate = threading.Semaphore(1)
        async with running(speaking=speaking) as url, connect(url) as ws:
            await started(ws)
            await send(ws, "speak", response=1, segment=0, text="a b c d e f", lang="en")
            await send(ws, "speak", response=1, segment=1, text="g h", lang="en")
            await send(ws, "speak.end", response=1)
            assert response_of(await receive(ws)) == 1  # first chunk; the second waits for the gate
            await send(ws, "cancel", response=1)
            await asyncio.sleep(0.2)
            for _ in range(20):
                speaking.gate.release()
            await send(ws, "speak", response=2, segment=0, text="x", lang="en")
            await send(ws, "speak.end", response=2)
            assert response_of(await receive(ws)) == 2  # nothing more of response 1, not even speak.done
            assert await receive(ws) == {"type": "segment.done", "response": 2, "segment": 0, "durationMs": 100}
            assert await receive(ws) == {"type": "speak.done", "response": 2}
            assert speaking.chunks_made <= 3  # the waiting chunk at most, then response 2

    asyncio.run(main())


def test_speech_is_reported_while_audio_is_being_synthesised():
    async def main():
        speaking = FakeSpeaking()
        speaking.gate = threading.Semaphore(0)  # synthesis hangs in the first chunk
        async with running(speaking=speaking) as url, connect(url) as ws:
            await started(ws)
            await send(ws, "speak", response=3, segment=0, text="lang", lang="de")
            await speak_audio(ws, turn())
            assert await receive(ws) == {"type": "speech.started"}
            assert await receive(ws) == {"type": "speech.sustained"}
            assert await receive(ws) == {"type": "speech.stopped"}
            assert (await receive(ws))["type"] == "transcript"
            speaking.gate.release()
            assert response_of(await receive(ws)) == 3

    asyncio.run(main())


def test_sessions_run_at_the_same_time_with_all_model_calls_on_one_thread():
    async def main():
        listening = FakeListening()
        async with running(listening) as url, connect(url) as one, connect(url) as two:
            await started(one)
            await started(two)
            await asyncio.gather(speak_audio(one, turn(0.5)), speak_audio(two, turn(0.7)))
            for ws, text in ((one, "words at 0.50"), (two, "words at 0.70")):
                assert [await receive(ws) for _ in range(4)][-1]["text"] == text
        assert len(listening.threads) == 1 and next(iter(listening.threads)).startswith("mlx")

    asyncio.run(main())


def test_no_audio_or_text_reaches_the_disk_or_the_log(tmp_path, monkeypatch, caplog):
    monkeypatch.chdir(tmp_path)
    caplog.set_level(logging.INFO)

    async def main():
        async with running() as url, connect(url) as ws:
            await started(ws)
            await speak_audio(ws, turn())
            await send(ws, "speak", response=1, segment=0, text="geheime antwort", lang="de")
            messages = [await receive(ws) for _ in range(6)]
            assert {"type": "segment.done", "response": 1, "segment": 0, "durationMs": 200} in messages

    asyncio.run(main())
    assert "turn:" in caplog.text and "segment:" in caplog.text
    assert "words" not in caplog.text and "geheime" not in caplog.text
    assert list(tmp_path.iterdir()) == []


def test_start_does_not_wait_for_other_sessions_synthesis():
    async def main():
        speaking = FakeSpeaking()
        speaking.gate = threading.Semaphore(0)  # session one's synthesis hangs
        async with running(speaking=speaking) as url, connect(url) as one, connect(url) as two:
            await started(one)
            await send(one, "speak", response=1, segment=0, text="eins zwei", lang="de")
            await started(two, voice="marius")  # ready although the TTS thread is busy
            for _ in range(10):
                speaking.gate.release()
            await send(two, "speak", response=1, segment=0, text="drei", lang="de")
            assert response_of(await receive(two)) == 1
        assert {name[:3] for name in speaking.voice_threads} == {"tts"}

    asyncio.run(main())


def test_a_model_error_closes_the_session_and_logs_no_text(caplog):
    caplog.set_level(logging.INFO)

    async def main():
        listening = FakeListening()
        listening.fail = True
        async with running(listening) as url:
            async with connect(url) as ws:
                await started(ws)
                await speak_audio(ws, turn())
                with contextlib.suppress(ConnectionClosed):
                    while True:
                        await receive(ws)
                assert ws.close_code == 1011
            async with connect(url) as ws:
                await started(ws)
                await send(ws, "speak", response=1, segment=0, text="ganz kaputt", lang="de")
                with contextlib.suppress(ConnectionClosed):
                    while True:
                        await receive(ws)
                assert ws.close_code == 1011

    asyncio.run(main())
    assert "RuntimeError" in caplog.text and "ValueError" in caplog.text
    assert "geheim" not in caplog.text and "kaputt" not in caplog.text


def test_a_voice_that_fails_to_load_closes_the_session():
    async def main():
        speaking = FakeSpeaking()
        speaking.broken_voice = "marius"
        async with running(speaking=speaking) as url, connect(url) as ws:
            await started(ws, voice="marius")
            with contextlib.suppress(ConnectionClosed):
                while True:
                    await receive(ws)
            assert ws.close_code == 1011

    asyncio.run(main())


def test_a_client_that_drops_the_connection_is_not_logged_as_a_failure(caplog):
    caplog.set_level(logging.INFO)

    async def main():
        async with running() as url:
            async with connect(url) as ws:
                await started(ws)
                ws.transport.abort()
            await asyncio.sleep(0.2)

    asyncio.run(main())
    assert "session failed" not in caplog.text


def test_the_pocket_tts_logger_is_silent(caplog):
    caplog.set_level(logging.DEBUG)
    configure_logging()
    logging.getLogger("pocket_tts.models.text_chunking").warning("Text too long: geheimer satz")
    logging.getLogger("pocket_tts.models.tts_model").error("failed on geheimer satz")
    assert caplog.text == ""


def test_the_websockets_connection_lines_are_silent(caplog):
    caplog.set_level(logging.DEBUG)
    configure_logging()
    logging.getLogger("websockets.server").info("connection open")
    logging.getLogger("websockets.server").info("connection closed")
    assert caplog.text == ""


def test_closing_the_socket_stops_synthesis_at_once():
    async def main():
        listening, speaking = FakeListening(), FakeSpeaking()
        listening.hold = threading.Event()  # the recogniser stays busy
        speaking.gate = threading.Semaphore(1)
        async with running(listening, speaking) as url:
            async with connect(url) as ws:
                await started(ws)
                await send(ws, "speak", response=1, segment=0, text="a b c d e f g h", lang="en")
                await receive(ws)
                await speak_audio(ws, turn())
                assert await asyncio.to_thread(listening.recognising.wait, 5)
            await asyncio.sleep(0.2)
            for _ in range(20):
                speaking.gate.release()
            await asyncio.sleep(0.2)
            assert speaking.chunks_made <= 2
            listening.hold.set()

    asyncio.run(main())


MALFORMED = [
    "{not json",
    "[1, 2]",
    '"start"',
    json.dumps({"type": "start", "voice": ["alba"]}),
    json.dumps({"type": "start", "voice": 7}),
    json.dumps({"type": "start", "lang": "fr"}),
    b"\x00\x00\x00",
    "[" * 100_000 + "]" * 100_000,
    '{"type": "cancel", "response": ' + "1" * 5000 + "}",
]


@pytest.mark.parametrize("message", MALFORMED)
def test_malformed_input_is_an_error_and_keeps_the_session(message):
    async def main():
        async with running() as url, connect(url) as ws:
            await ws.send(message)
            assert (await receive(ws))["type"] == "error"
            await started(ws)
            await ws.send(b"\x00\x00\x00")
            assert (await receive(ws))["type"] == "error"
            await send(ws, "speak", response=True, segment=0, text="hallo", lang="de")
            assert (await receive(ws))["type"] == "error"
            await send(ws, "cancel", response=False)
            assert (await receive(ws))["type"] == "error"
            for kind in ("speak.end", "cancel"):
                for response in (-1, 2**32):
                    await send(ws, kind, response=response)
                    assert (await receive(ws))["type"] == "error"
            await send(ws, "speak", response=1, segment=0, text="hallo", lang="de")
            assert response_of(await receive(ws)) == 1

    asyncio.run(main())
