"""The worker socket from docs/api.md: one WebSocket is one voice session."""

import asyncio
import json
import logging
import struct
import threading
import time
import traceback
from collections.abc import Callable, Iterator
from concurrent.futures import Executor, Future
from typing import Protocol

import numpy as np
from websockets.asyncio.server import ServerConnection
from websockets.exceptions import ConnectionClosed

from voice_worker.audio import float_to_pcm16, pcm16_to_float
from voice_worker.listener import Listener

DEFAULT_VOICE = "eve"  # the owner's choice; a session may name another

log = logging.getLogger(__name__)

LANGS = ("de", "en")


class Listening(Protocol):
    """Every call runs on the MLX thread."""

    def vad(self) -> Callable[[np.ndarray], float]: ...
    def smart_turn(self, audio: np.ndarray) -> bool: ...
    def recognise(self, audio: np.ndarray) -> str: ...


class Speaking(Protocol):
    """Every call runs on the TTS thread."""

    sample_rate: int
    voices: frozenset[str]

    def voice(self, name: str) -> object: ...
    def synthesize(self, voice: object, lang: str, text: str, stop: threading.Event) -> Iterator[np.ndarray]: ...


class Worker:
    def __init__(self, listening: Listening, speaking: Speaking, mlx: Executor, tts: Executor):
        self.listening, self.speaking, self.mlx, self.tts = listening, speaking, mlx, tts

    async def handle(self, ws: ServerConnection):
        try:
            await Session(self, ws).run()
        except* ConnectionClosed:
            pass  # the client dropped the connection
        except* Exception as error:
            # A model's message may contain what was said, so log only the type and where it happened.
            for leaf in leaves(error):
                where = "; ".join(f"{f.filename}:{f.lineno} {f.name}" for f in traceback.extract_tb(leaf.__traceback__))
                log.error("session failed: %s at %s", type(leaf).__name__, where)
            await ws.close(1011, "internal error")


def leaves(error: BaseException) -> list[BaseException]:
    if isinstance(error, BaseExceptionGroup):
        return [leaf for inner in error.exceptions for leaf in leaves(inner)]
    return [error]


class Session:
    def __init__(self, worker: Worker, ws: ServerConnection):
        self.worker, self.ws = worker, ws
        self.loop = asyncio.get_running_loop()
        # (response or None, message); the response lets the sender drop what belongs to a cancelled reply
        self.out: asyncio.Queue[tuple[int | None, str | bytes | BaseException] | None] = asyncio.Queue()
        self.audio: asyncio.Queue[bytes | None] = asyncio.Queue()
        self.stops: dict[int, threading.Event] = {}  # set when a response is cancelled
        self.listener: Listener | None = None
        self.voice: object = None

    async def run(self):
        try:
            async with asyncio.TaskGroup() as tasks:
                tasks.create_task(self.send_loop())
                tasks.create_task(self.listen_loop())
                async for message in self.ws:
                    if isinstance(message, str):
                        await self.on_text(message)
                    elif len(message) % 2:
                        self.send_json(type="error", message="audio must be whole 16-bit samples")
                    else:
                        self.audio.put_nowait(message)
                self.stop_all()  # at once, not after a pending recognition
                self.audio.put_nowait(None)
                self.out.put_nowait(None)
        finally:
            self.stop_all()

    def stop_all(self):
        for stop in self.stops.values():
            stop.set()

    async def on_text(self, text: str):
        try:
            message = json.loads(text)
        except (ValueError, RecursionError):  # also nesting too deep and numbers too long
            return self.send_json(type="error", message="not JSON")
        if not isinstance(message, dict):
            return self.send_json(type="error", message="not a JSON object")
        await self.on_message(message)

    async def send_loop(self):
        while (item := await self.out.get()) is not None:
            response, message = item
            if isinstance(message, BaseException):
                raise message
            if response is not None and self.stops[response].is_set():
                continue
            try:
                await self.ws.send(message)
            except ConnectionClosed:
                return

    async def listen_loop(self):
        while (data := await self.audio.get()) is not None:
            if self.listener is None:
                self.send_json(type="error", message="send start first")
                continue
            events = await self.loop.run_in_executor(self.worker.mlx, self.listener.feed, pcm16_to_float(data))
            for event in events:
                self.send_json(**event)

    async def on_message(self, message: dict):
        speaking = self.worker.speaking
        match message:
            case {"type": "start"} if self.listener is None:
                voice = message.get("voice", DEFAULT_VOICE)
                if not isinstance(voice, str) or voice not in speaking.voices:
                    return self.send_json(type="error", message=f"unknown voice: {voice}")
                if message.get("lang") not in (None, *LANGS):
                    return self.send_json(type="error", message="unknown lang")
                # A job on the TTS thread: it runs before this session's first segment, and ready need not wait
                # for other sessions' synthesis.
                self.worker.tts.submit(self.load_voice, voice).add_done_callback(self.raise_errors)
                listening = self.worker.listening
                self.listener = Listener(listening.vad, listening.smart_turn, listening.recognise, message.get("lang"))
                self.send_json(type="ready", outputSampleRate=speaking.sample_rate)
            case {
                "type": "speak",
                "response": int(response),
                "segment": int(segment),
                "text": str(text),
                "lang": lang,
            } if (
                self.listener is not None
                and lang in LANGS
                and text.strip()
                and is_response(response)
                and is_int(segment)
            ):
                self.on_tts(self.synthesize, response, segment, text, lang)
            case {"type": "speak.end", "response": int(response)} if self.listener is not None and is_response(
                response
            ):
                self.on_tts(self.speak_done, response)
            case {"type": "cancel", "response": int(response)} if is_response(response):
                self.stops.setdefault(response, threading.Event()).set()
            case _:
                self.send_json(type="error", message=f"unexpected message: {message.get('type')}")

    def on_tts(self, job: Callable[..., None], response: int, *args):
        """Queues a job on the TTS thread. Jobs of all sessions run in order, one at a time."""
        stop = self.stops.setdefault(response, threading.Event())
        future = self.worker.tts.submit(job, response, *args, stop)
        future.add_done_callback(self.raise_errors)

    def raise_errors(self, future: Future):
        if (error := future.exception()) is not None:
            self.loop.call_soon_threadsafe(self.out.put_nowait, (None, error))

    def push(self, response: int, message: str | bytes):
        """Hands a message from the TTS thread to the sender."""
        self.loop.call_soon_threadsafe(self.out.put_nowait, (response, message))

    def send_json(self, **message):
        self.out.put_nowait((None, json.dumps(message, ensure_ascii=False)))

    def load_voice(self, name: str):
        self.voice = self.worker.speaking.voice(name)

    def synthesize(self, response: int, segment: int, text: str, lang: str, stop: threading.Event):
        rate = self.worker.speaking.sample_rate
        prefix = struct.pack("<I", response)
        start, first, samples = time.perf_counter(), 0.0, 0
        # Cancel sets `stop`: a queued segment makes no audio, a running one ends after the current chunk, and the
        # sender drops everything of that response. The stream is never left early, so the model's own threads have
        # finished before the next job uses it.
        for chunk in self.worker.speaking.synthesize(self.voice, lang, text, stop):
            first = first or time.perf_counter() - start
            samples += len(chunk)
            self.push(response, prefix + float_to_pcm16(chunk))
        took = time.perf_counter() - start
        duration_ms = samples * 1000 // rate
        log.info(
            "segment: %s%s, %d ms of audio, first audio %d ms, %.1fx real time",
            lang,
            " cancelled" if stop.is_set() else "",
            duration_ms,
            round(first * 1000),
            samples / rate / took,
        )
        self.push(
            response,
            json.dumps({"type": "segment.done", "response": response, "segment": segment, "durationMs": duration_ms}),
        )

    def speak_done(self, response: int, stop: threading.Event):
        self.push(response, json.dumps({"type": "speak.done", "response": response}))


def is_int(value: object) -> bool:
    return type(value) is int  # not bool, which JSON true would give


def is_response(value: int) -> bool:
    return is_int(value) and 0 <= value < 2**32  # it travels as 4 bytes in front of the audio


def configure_logging():
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(name)s %(message)s")
    # Pocket TTS logs pieces of the spoken text in warnings and errors
    logging.getLogger("pocket_tts").setLevel(logging.CRITICAL + 1)
    # The server's health check opens and closes a socket every minute: no INFO line for each
    logging.getLogger("websockets.server").setLevel(logging.WARNING)
