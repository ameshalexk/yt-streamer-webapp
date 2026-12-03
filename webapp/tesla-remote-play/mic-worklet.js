// Package live mono PCM in exact 10 ms frames at 48 kHz. The node's
// output is silent; connecting it to the destination must not monitor the mic.
const FRAME_SAMPLES = 480;
class RemotePlayMicProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.frame = new Int16Array(FRAME_SAMPLES);
    this.offset = 0;
    this.ready = false;
    // At most one message outstanding. Drop instead of accumulating stale
    // voice if the UI thread or relay is busy.
    this.port.onmessage = ({ data }) => {
      if (data === "ready") this.ready = true;
    };
  }
  process(inputs) {
    const channels = inputs[0];
    if (sampleRate !== 48000 || !channels?.length) return true;
    for (let i = 0; i < channels[0].length; i++) {
      let sample = 0;
      for (const channel of channels) sample += channel[i];
      sample = Math.max(-1, Math.min(1, sample / channels.length));
      this.frame[this.offset++] = Math.round(sample * (sample < 0 ? 32768 : 32767));
      if (this.offset === FRAME_SAMPLES) {
        this.offset = 0;
        if (!this.ready) continue;
        this.ready = false;
        const copy = this.frame.slice();
        this.port.postMessage(copy, [copy.buffer]);
      }
    }
    return true;
  }
}
registerProcessor("remote-play-mic", RemotePlayMicProcessor);
