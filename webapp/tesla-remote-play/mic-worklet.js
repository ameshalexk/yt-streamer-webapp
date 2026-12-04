// Package live mono PCM in exact 10 ms frames at 48 kHz. The node's
// output is silent; connecting it to the destination must not monitor the mic.
const FRAME_SAMPLES = 480;
class RemotePlayMicProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.frame = new Int16Array(FRAME_SAMPLES);
    this.offset = 0;
    this.ready = false;
    this.previous = undefined;
    this.phase = 0;
    // At most one message outstanding. Drop instead of accumulating stale
    // voice if the UI thread or relay is busy.
    this.port.onmessage = ({ data }) => {
      if (data === "ready") this.ready = true;
    };
  }
  emit(sample) {
    sample = Math.max(-1, Math.min(1, sample));
    this.frame[this.offset++] = Math.round(sample * (sample < 0 ? 32768 : 32767));
    if (this.offset !== FRAME_SAMPLES) return;
    this.offset = 0;
    if (!this.ready) return;
    this.ready = false;
    const copy = this.frame.slice();
    this.port.postMessage(copy, [copy.buffer]);
  }
  process(inputs) {
    const channels = inputs[0];
    if (!channels?.length || (sampleRate !== 48000 && sampleRate !== 44100)) return true;
    for (let i = 0; i < channels[0].length; i++) {
      let sample = 0;
      for (const channel of channels) sample += channel[i];
      sample /= channels.length;
      if (sampleRate === 48000 || this.previous === undefined) this.emit(sample);
      else {
        // Integer clock: preserve interpolation phase across render blocks.
        while (this.phase + 44100 <= 48000) {
          this.phase += 44100;
          this.emit(this.previous + (sample - this.previous) * (this.phase / 48000));
        }
        this.phase -= 48000;
      }
      this.previous = sample;
    }
    return true;
  }
}
registerProcessor("remote-play-mic", RemotePlayMicProcessor);
