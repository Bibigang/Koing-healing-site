// sensors.js — phone pick-up (devicemotion), app visibility, wake lock, vibrate/beep.

/* ---------------- Motion / pick-up ---------------- */
const PICKUP_DELTA = 3.5; // m/s^2 jump between successive samples
const PICKUP_ROTATION = 90; // deg/s
const TILT_DEG = 30; // gravity direction change vs. resting baseline
const PICKUP_COOLDOWN_MS = 1500;

/** Must be called from a user gesture on iOS. Resolves true if motion events are allowed. */
export async function requestMotionPermission() {
  try {
    const DME = window.DeviceMotionEvent;
    if (!DME) return false;
    if (typeof DME.requestPermission === 'function') {
      const r = await DME.requestPermission();
      return r === 'granted';
    }
    return true;
  } catch {
    return false;
  }
}

export class MotionWatcher {
  constructor() {
    this.onPickup = null;
    this.prev = null;
    this.baseline = null; // resting gravity vector
    this.restSamples = [];
    this.lastPickupAt = -Infinity;
    this.spikes = []; // timestamps of recent spikes
    this.supported = 'DeviceMotionEvent' in window;
    this._handler = (e) => this._onMotion(e);
    this.running = false;
  }

  start(onPickup) {
    this.onPickup = onPickup;
    if (!this.supported || this.running) return;
    window.addEventListener('devicemotion', this._handler);
    this.running = true;
  }

  stop() {
    window.removeEventListener('devicemotion', this._handler);
    this.running = false;
    this.prev = null;
    this.baseline = null;
    this.restSamples = [];
  }

  _onMotion(e) {
    const g = e.accelerationIncludingGravity;
    if (!g || g.x == null) return;
    const now = performance.now();
    const v = { x: g.x, y: g.y, z: g.z };
    const r = e.rotationRate;
    const rot = r ? Math.hypot(r.alpha || 0, r.beta || 0, r.gamma || 0) : 0;
    let spike = false;
    if (this.prev) {
      const d = Math.hypot(v.x - this.prev.x, v.y - this.prev.y, v.z - this.prev.z);
      if (d > PICKUP_DELTA) spike = true;
    }
    if (rot > PICKUP_ROTATION) spike = true;
    this.prev = v;

    // learn the resting orientation once the phone is still for ~1s
    if (!this.baseline) {
      if (!spike) {
        this.restSamples.push(v);
        if (this.restSamples.length >= 30) {
          const n = this.restSamples.length;
          this.baseline = this.restSamples.reduce((a, s) => ({ x: a.x + s.x / n, y: a.y + s.y / n, z: a.z + s.z / n }), { x: 0, y: 0, z: 0 });
          this.restSamples = [];
        }
      } else this.restSamples = [];
    }

    let tilted = false;
    if (this.baseline) {
      const b = this.baseline;
      const dot = b.x * v.x + b.y * v.y + b.z * v.z;
      const m = Math.hypot(b.x, b.y, b.z) * Math.hypot(v.x, v.y, v.z);
      if (m > 0) tilted = (Math.acos(Math.max(-1, Math.min(1, dot / m))) * 180) / Math.PI > TILT_DEG;
    }

    // phone was put back in a new resting position: re-learn instead of firing forever
    if (tilted && !spike) {
      if (this.tiltQuietSince == null) this.tiltQuietSince = now;
      if (now - this.tiltQuietSince > 15000) {
        this.rebaseline();
        this.tiltQuietSince = null;
        tilted = false;
      }
    } else this.tiltQuietSince = null;

    if (spike) this.spikes.push(now);
    this.spikes = this.spikes.filter((t) => now - t < 1000);
    if ((this.spikes.length >= 2 || tilted) && now - this.lastPickupAt > PICKUP_COOLDOWN_MS) {
      this.lastPickupAt = now;
      this.spikes = [];
      try {
        this.onPickup && this.onPickup({ tilted, at: Date.now() });
      } catch (err) {
        console.warn('[sensors] pickup handler failed', err);
      }
    }
  }

  /** Re-learn the resting orientation (e.g. after the phone was put back). */
  rebaseline() {
    this.baseline = null;
    this.restSamples = [];
    this.tiltQuietSince = null;
  }
}

/* ---------------- Visibility ---------------- */
/** cb(hidden:boolean). Returns an unsubscribe function. */
export function onVisibilityChange(cb) {
  const h = () => cb(document.visibilityState === 'hidden');
  document.addEventListener('visibilitychange', h);
  return () => document.removeEventListener('visibilitychange', h);
}

/* ---------------- Wake lock ---------------- */
export class WakeLock {
  constructor() {
    this.sentinel = null;
    this.wanted = false;
    this._vis = () => {
      if (this.wanted && document.visibilityState === 'visible') this._acquire();
    };
  }

  async acquire() {
    this.wanted = true;
    document.addEventListener('visibilitychange', this._vis);
    await this._acquire();
  }

  async _acquire() {
    try {
      if (!('wakeLock' in navigator) || this.sentinel) return;
      this.sentinel = await navigator.wakeLock.request('screen');
      this.sentinel.addEventListener('release', () => {
        this.sentinel = null;
      });
    } catch {
      this.sentinel = null; // unsupported / denied / not visible: ignore
    }
  }

  async release() {
    this.wanted = false;
    document.removeEventListener('visibilitychange', this._vis);
    try {
      await this.sentinel?.release();
    } catch {
      /* ignore */
    }
    this.sentinel = null;
  }
}

/* ---------------- Feedback: vibrate + beep ---------------- */
let beepCtx = null;

/** Call from a user gesture so later beeps are allowed (iOS/Chrome autoplay policy). */
export function unlockAudio() {
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    if (!beepCtx) beepCtx = new AC();
    if (beepCtx.state === 'suspended') beepCtx.resume().catch(() => {});
    // play a silent blip to fully unlock on iOS
    const o = beepCtx.createOscillator();
    const g = beepCtx.createGain();
    g.gain.value = 0;
    o.connect(g).connect(beepCtx.destination);
    o.start();
    o.stop(beepCtx.currentTime + 0.01);
  } catch {
    /* ignore */
  }
}

export function vibrate(pattern = [200, 100, 200]) {
  try {
    if (navigator.vibrate) navigator.vibrate(pattern);
  } catch {
    /* ignore */
  }
}

export function beep({ freq = 880, durMs = 180, times = 2, gap = 120, volume = 0.25 } = {}) {
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    if (!beepCtx) beepCtx = new AC();
    if (beepCtx.state === 'suspended') beepCtx.resume().catch(() => {});
    const t0 = beepCtx.currentTime + 0.02;
    for (let i = 0; i < times; i++) {
      const start = t0 + (i * (durMs + gap)) / 1000;
      const end = start + durMs / 1000;
      const o = beepCtx.createOscillator();
      const g = beepCtx.createGain();
      o.type = 'sine';
      o.frequency.value = freq;
      g.gain.setValueAtTime(0.0001, start);
      g.gain.exponentialRampToValueAtTime(volume, start + 0.015);
      g.gain.exponentialRampToValueAtTime(0.0001, end);
      o.connect(g).connect(beepCtx.destination);
      o.start(start);
      o.stop(end + 0.02);
    }
  } catch {
    /* ignore */
  }
}

export function alertFeedback() {
  vibrate([250, 120, 250]);
  beep();
}
