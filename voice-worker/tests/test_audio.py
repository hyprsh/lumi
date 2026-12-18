import numpy as np

from voice_worker.audio import float_to_pcm16, pcm16_to_float


def test_pcm16_to_float_covers_the_full_range():
    samples = pcm16_to_float(b"\x00\x80\x00\x00\x00\x40")
    assert samples.dtype == np.float32
    assert samples.tolist() == [-1.0, 0.0, 0.5]


def test_float_to_pcm16_clips_to_the_range():
    data = float_to_pcm16(np.array([-1.5, -1.0, 0.0, 0.5, 1.5], np.float32))
    assert data == b"\x00\x80\x00\x80\x00\x00\x00\x40\xff\x7f"
