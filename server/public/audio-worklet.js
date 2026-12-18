// The microphone in the audio thread: mono float samples at the context's rate → 16 kHz 16-bit PCM in 20 ms frames,
// posted to the page as ArrayBuffers. No imports, so every browser can load it as a worklet module.

const RATE = 16000;
const FRAME_SAMPLES = 320; // 20 ms at 16 kHz; the server takes 20–40 ms

/**
 * Float samples in [-1, 1] → 16-bit PCM, clamped.
 * @param {Float32Array} samples
 */
export function floatToPcm16(samples) {
  const pcm = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const x = Math.max(-1, Math.min(1, samples[i]));
    pcm[i] = x < 0 ? Math.round(x * 0x8000) : Math.round(x * 0x7fff);
  }
  return pcm;
}

/**
 * Streaming downsampler by averaging: each output sample is the mean of the input samples in its time span. The mean
 * is a crude low-pass, enough against aliasing for speech. Counting in integers keeps the rate exact over hours.
 * @param {number} inRate
 * @param {number} outRate
 * @returns {(samples: Float32Array) => Float32Array}
 */
export function createDownsampler(inRate, outRate) {
  if (inRate === outRate) return (samples) => samples;
  if (inRate < outRate) throw new Error(`Cannot upsample the microphone from ${inRate} Hz`);
  let index = 0; // input samples seen
  let count = 0; // output samples made
  let sum = 0;
  let n = 0;
  return (samples) => {
    const out = [];
    for (const x of samples) {
      sum += x;
      n++;
      index++;
      if (index * outRate >= (count + 1) * inRate) {
        out.push(sum / n);
        count++;
        sum = 0;
        n = 0;
      }
    }
    return Float32Array.from(out);
  };
}

/**
 * Collects PCM and calls `emit` with frames of exactly `size` samples.
 * @param {number} size
 * @param {(frame: Int16Array) => void} emit
 * @returns {(pcm: Int16Array) => void}
 */
export function createFramer(size, emit) {
  let frame = new Int16Array(size);
  let filled = 0;
  return (pcm) => {
    let offset = 0;
    while (offset < pcm.length) {
      const take = Math.min(size - filled, pcm.length - offset);
      frame.set(pcm.subarray(offset, offset + take), filled);
      filled += take;
      offset += take;
      if (filled === size) {
        emit(frame);
        frame = new Int16Array(size);
        filled = 0;
      }
    }
  };
}

class Microphone extends AudioWorkletProcessor {
  constructor() {
    super();
    // `sampleRate` is the context's rate, a global of the worklet scope.
    this.downsample = createDownsampler(sampleRate, RATE);
    this.push = createFramer(FRAME_SAMPLES, (frame) => this.port.postMessage(frame.buffer, [frame.buffer]));
  }

  process(inputs) {
    const channel = inputs[0]?.[0];
    if (channel) this.push(floatToPcm16(this.downsample(channel)));
    return true;
  }
}

registerProcessor("microphone", Microphone);
