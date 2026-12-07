// 16 kHz mono PCM16 little-endian resampler for parked-only Gemini Live PTT.
// Runs only while push-to-talk is actively held; never buffers to storage.

class TeslaMonGeminiPcm16Processor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.chunkSamples = 1600; // 100 ms @ 16 kHz (3200 bytes)
    this.buffer = new ArrayBuffer(this.chunkSamples * 2);
    this.view = new DataView(this.buffer);
    this.position = 0;
    this.sampleIndex = 0;
    this.nextOutputAt = 0;
    this.previous = 0;
    this.stopped = false;
    this.port.onmessage = (event) => {
      if (event?.data === 'flush') {
        this.flush();
      } else if (event?.data === 'stop') {
        this.flush();
        this.stopped = true;
      }
    };
  }

  flush() {
    if (this.position <= 0) return;
    const partial = this.buffer.slice(0, this.position * 2);
    this.position = 0;
    this.port.postMessage(partial, [partial]);
  }

  process(inputs) {
    if (this.stopped) return false;
    const input = inputs[0] && inputs[0][0];
    if (!input) return true;
    const stride = sampleRate / 16000;
    for (let i = 0; i < input.length; i++) {
      const current = input[i];
      const index = this.sampleIndex++;
      while (this.nextOutputAt <= index) {
        const alpha = Math.max(0, Math.min(1, this.nextOutputAt - (index - 1)));
        const interpolated = this.previous + (current - this.previous) * alpha;
        const clamped = Math.max(-1, Math.min(1, interpolated));
        const int16 = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
        this.view.setInt16(this.position * 2, int16, true);
        this.position += 1;
        this.nextOutputAt += stride;
        if (this.position === this.chunkSamples) {
          const out = this.buffer;
          this.buffer = new ArrayBuffer(this.chunkSamples * 2);
          this.view = new DataView(this.buffer);
          this.position = 0;
          this.port.postMessage(out, [out]);
        }
      }
      this.previous = current;
    }
    return true;
  }
}

registerProcessor('teslamon-gemini-pcm16-processor', TeslaMonGeminiPcm16Processor);
