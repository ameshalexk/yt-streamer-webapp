// 16 kHz mono PCM16 little-endian resampler for parked-only Gemini audio.

class TeslaMonGeminiPcm16Processor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.chunkSamples = 1600; // 100 ms @ 16 kHz (3200 bytes)
    this.buffer = new ArrayBuffer(this.chunkSamples * 2);
    this.view = new DataView(this.buffer);
    this.position = 0;
    this.sampleIndex = 0;
    this.nextOutputAt = 0;
    this.previous = 0;
    this.stopped = false;
    this.handsFree = options?.processorOptions?.handsFree === true;
    this.captureEpoch = null;
    this.port.onmessage = (event) => {
      if (event?.data === 'flush') {
        this.flush();
      } else if (event?.data === 'stop') {
        this.flush();
        this.stopped = true;
      } else if (this.handsFree && Object.hasOwn(event?.data ?? {}, 'captureEpoch')) {
        this.captureEpoch = event.data.captureEpoch;
        this.position = 0;
        this.sampleIndex = 0;
        this.nextOutputAt = 0;
        this.previous = 0;
      }
    };
  }

  postPcm(pcm) {
    this.port.postMessage(this.handsFree ? { epoch: this.captureEpoch, pcm } : pcm, [pcm]);
  }

  flush() {
    if (this.position <= 0) return;
    const partial = this.buffer.slice(0, this.position * 2);
    this.position = 0;
    this.postPcm(partial);
  }

  process(inputs) {
    if (this.stopped) return false;
    if (this.handsFree && this.captureEpoch === null) return true;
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
          this.postPcm(out);
        }
      }
      this.previous = current;
    }
    return true;
  }
}

registerProcessor('teslamon-gemini-pcm16-processor', TeslaMonGeminiPcm16Processor);
