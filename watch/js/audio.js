// audio.js — practice-sound detection with Web Audio (RMS + spectral flatness).
// Power notes: polled from a timer (≤2 Hz, never rAF); the analyser only does its
// FFT when sample() asks for it; fftSize 1024 (~21 ms window @48 kHz, 47 Hz bins)
// is plenty for RMS + flatness; latencyHint 'playback' lets the OS use large
// audio buffers (fewer audio-thread wake-ups) since we never play anything back.
const FFT_SIZE = 1024;
const CALIBRATION_MS = 2000;
const ACTIVE_FACTOR = 3; // RMS must exceed noise floor * factor
const MIN_ACTIVE_RMS = 0.02; // planner spec: min RMS for practice sound
const MIN_FLOOR = 0.0005;

export const AUDIO_CONSTRAINTS = {
  audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
  video: false,
};

export class SoundWatcher {
  constructor() {
    this.ctx = null;
    this.analyser = null;
    this.source = null;
    this.stream = null;
    this.timeBuf = null;
    this.freqBuf = null;
    this.noiseFloor = null;
    this.calibSamples = [];
    this.calibStartedAt = 0;
    this.calibrated = false;
  }

  /** Attach to an existing audio MediaStream. */
  async start(stream) {
    this.stream = stream;
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) throw new Error('Web Audio unsupported');
    try {
      this.ctx = new AC({ latencyHint: 'playback' });
    } catch {
      this.ctx = new AC();
    }
    if (this.ctx.state === 'suspended') {
      try {
        await this.ctx.resume();
      } catch {
        /* resumed later by user gesture */
      }
    }
    this.source = this.ctx.createMediaStreamSource(stream);
    this.analyser = this.ctx.createAnalyser();
    this.analyser.fftSize = FFT_SIZE;
    this.analyser.smoothingTimeConstant = 0.2;
    this.source.connect(this.analyser);
    this.timeBuf = new Float32Array(this.analyser.fftSize);
    this.freqBuf = new Float32Array(this.analyser.frequencyBinCount);
    this.calibrate();
  }

  /** (Re)start the 2s noise-floor calibration. */
  calibrate() {
    this.calibSamples = [];
    this.calibStartedAt = performance.now();
    this.calibrated = false;
  }

  resume() {
    if (this.ctx && this.ctx.state === 'suspended') this.ctx.resume().catch(() => {});
  }

  _rms() {
    this.analyser.getFloatTimeDomainData(this.timeBuf);
    let s = 0;
    for (let i = 0; i < this.timeBuf.length; i++) s += this.timeBuf[i] * this.timeBuf[i];
    return Math.sqrt(s / this.timeBuf.length);
  }

  _flatness() {
    this.analyser.getFloatFrequencyData(this.freqBuf); // dB
    // use 80 Hz .. 8 kHz
    const binHz = this.ctx.sampleRate / this.analyser.fftSize;
    const lo = Math.max(1, Math.floor(80 / binHz));
    const hi = Math.min(this.freqBuf.length - 1, Math.ceil(8000 / binHz));
    let logSum = 0;
    let linSum = 0;
    let n = 0;
    for (let i = lo; i <= hi; i++) {
      const db = Number.isFinite(this.freqBuf[i]) ? this.freqBuf[i] : -160;
      const p = Math.pow(10, db / 10) + 1e-20;
      logSum += Math.log(p);
      linSum += p;
      n++;
    }
    if (!n || linSum <= 0) return 1;
    return Math.min(1, Math.exp(logSum / n) / (linSum / n));
  }

  /**
   * Sample now. Call ~2x per second.
   * @returns {{level:number, active:boolean, flatness:number, rms:number, calibrated:boolean, noiseFloor:number}}
   */
  sample(now = performance.now()) {
    if (!this.analyser) return { level: 0, active: false, flatness: 1, rms: 0, calibrated: false, noiseFloor: 0 };
    const rms = this._rms();
    const flatness = this._flatness();
    const db = 20 * Math.log10(rms + 1e-8);
    const level = Math.max(0, Math.min(1, (db + 60) / 60)); // -60dBFS..0dBFS → 0..1

    if (!this.calibrated) {
      this.calibSamples.push(rms);
      if (now - this.calibStartedAt >= CALIBRATION_MS && this.calibSamples.length >= 2) {
        const s = [...this.calibSamples].sort((a, b) => a - b);
        this.noiseFloor = Math.max(MIN_FLOOR, s[Math.floor(s.length / 2)]);
        this.calibrated = true;
      }
      return { level, active: false, flatness, rms, calibrated: false, noiseFloor: this.noiseFloor || 0 };
    }

    const thr = Math.max(MIN_ACTIVE_RMS, this.noiseFloor * ACTIVE_FACTOR);
    // tonal sound (instrument/voice) has low spectral flatness; noise is flat
    const active = rms > thr && flatness < 0.5;

    // adaptive floor: drop quickly to quieter levels, creep up very slowly
    if (rms < this.noiseFloor) this.noiseFloor = Math.max(MIN_FLOOR, this.noiseFloor * 0.9 + rms * 0.1);
    else if (!active) this.noiseFloor = this.noiseFloor * 0.98 + rms * 0.02;
    else this.noiseFloor *= 1.0005;

    return { level, active, flatness, rms, calibrated: true, noiseFloor: this.noiseFloor };
  }

  stop() {
    try {
      this.source?.disconnect();
    } catch {
      /* ignore */
    }
    try {
      this.ctx?.close();
    } catch {
      /* ignore */
    }
    this.ctx = null;
    this.analyser = null;
    this.source = null;
  }
}
