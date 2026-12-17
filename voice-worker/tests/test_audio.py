import numpy as np

from voice_worker.audio import pcm16_to_float


def test_pcm16_to_float_covers_the_full_range():
    samples = pcm16_to_float(b"\x00\x80\x00\x00\x00\x40")
    assert samples.dtype == np.float32
    assert samples.tolist() == [-1.0, 0.0, 0.5]
