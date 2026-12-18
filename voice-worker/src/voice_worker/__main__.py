"""Loads and warms every model, then serves the worker socket on 127.0.0.1."""

import asyncio
import logging
import os
from concurrent.futures import ThreadPoolExecutor

from websockets.asyncio.server import serve

from voice_worker.models import Listening, Speaking
from voice_worker.server import Worker, configure_logging

log = logging.getLogger("voice_worker")


async def main():
    configure_logging()
    port = int(os.environ.get("LUMI_VOICE_PORT", "8090"))
    stt_model = os.environ.get("LUMI_STT_MODEL", "mlx-community/parakeet-tdt-0.6b-v3")
    german = os.environ.get("LUMI_TTS_GERMAN", "german")
    loop = asyncio.get_running_loop()
    mlx = ThreadPoolExecutor(1, thread_name_prefix="mlx")  # MLX streams belong to one thread
    tts = ThreadPoolExecutor(1, thread_name_prefix="tts")  # Pocket TTS is not thread-safe
    listening, speaking = await asyncio.gather(
        loop.run_in_executor(mlx, Listening, stt_model), loop.run_in_executor(tts, Speaking, german)
    )
    worker = Worker(listening, speaking, mlx, tts)
    async with serve(worker.handle, "127.0.0.1", port, compression=None) as server:
        log.info("listening on 127.0.0.1:%d", port)
        await server.serve_forever()


asyncio.run(main())
