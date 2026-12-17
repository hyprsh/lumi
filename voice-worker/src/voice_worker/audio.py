import numpy as np


def pcm16_to_float(data: bytes) -> np.ndarray:
    """Convert 16-bit little-endian PCM to float32 samples from -1 to 1, as the models expect."""
    return np.frombuffer(data, dtype="<i2").astype(np.float32) / 32768
