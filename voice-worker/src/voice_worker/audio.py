import numpy as np


def pcm16_to_float(data: bytes) -> np.ndarray:
    """Convert 16-bit little-endian PCM to float32 samples from -1 to 1, as the models expect."""
    return np.frombuffer(data, dtype="<i2").astype(np.float32) / 32768


def float_to_pcm16(samples: np.ndarray) -> bytes:
    """Convert float samples to 16-bit little-endian PCM, clipping what is out of range."""
    return np.clip(np.round(samples * 32768), -32768, 32767).astype("<i2").tobytes()
