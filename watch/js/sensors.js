// sensors.js — phone pick-up (devicemotion), app visibility, wake lock, vibrate/beep.

/* ---------------- Motion / pick-up ---------------- */
const MOVE_ACCEL = 2.5; // m/s^2, linear acceleration (gravity removed)
const MOVE_ROTATION = 60; // deg/s
const SUSTAIN_MS = 3000; // movement must last 3s (a single bump of the desk is ignored)
const GAP_MS = 600; // a pause longer than this ends a movement run
const REFIRE_MS = 1500; // while still moving, re-report so "phone" state is held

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
    this.supported = 'DeviceMotionEvent' in window;
    this.running = false;
    this.moveStart = null; // performance.now() when the current movement run began
    this.lastMoveAt = -Infinity;
    this.lastFireAt = -Infinity;
    this.prevG = null; // for devices without gravity-free acceleration
    this._handler = (e) => this._onMotion(e);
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
    this.moveStart = null;
    this.prevG = null;
  }

  _linearAccel(e) {
    const a = e.acceleration;
    if (a && a.x != null) return Math.hypot(a.x, a.y || 0, a.z || 0);
    // fallback: change of gravity-included acceleration between samples
    const g = e.accelerationIncludingGravity;
    if (!g || g.x == null) return 0;
    const v = { x: g.x, y: g.y || 0, z: g.z || 0 };
    const d = this.prevG ? Math.hypot(v.x - this.prevG.x, v.y - this.prevG.y, v.z - this.prevG.z) : 0;
    this.prevG = v;
    return d;
  }

  _onMotion(e) {
    const now = performance.now();
    const acc = this._linearAccel(e);
    const r = e.rotationRate;
    const rot = r ? Math.hypot(r.alpha || 0, r.beta || 0, r.gamma || 0) : 0;
    const moving = acc > MOVE_ACCEL || rot > MOVE_ROTATION;
    if (moving) {
      if (this.moveStart == null || now - this.lastMoveAt > GAP_MS) this.moveStart = now;
      this.lastMoveAt = now;
    } else if (this.moveStart != null && now - this.lastMoveAt > GAP_MS) {
      this.moveStart = null;
    }
    if (this.moveStart != null && now - this.moveStart >= SUSTAIN_MS && now - this.lastFireAt >= REFIRE_MS) {
      const first = this.lastFireAt < this.moveStart;
      this.lastFireAt = now;
      try {
        // sinceMs: how long ago the movement began (lets the session re-label that span)
        this.onPickup && this.onPickup({ sinceMs: first ? now - this.moveStart : 0 });
      } catch (err) {
        console.warn('[sensors] pickup handler failed', err);
      }
    }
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

/* ---------------- Battery (power profile hint) ---------------- */
/**
 * Wraps navigator.getBattery() (Chrome/Android; absent on iOS Safari & Firefox).
 * state = {supported, level (0..1|null), charging (bool|null)}; onChange(state) fires on updates.
 */
export class BatteryMonitor {
  constructor() {
    this.state = { supported: false, level: null, charging: null };
    this.battery = null;
    this.onChange = null;
    this._h = () => this._read();
  }

  async start(onChange) {
    this.onChange = onChange;
    try {
      if (!navigator.getBattery) return this.state;
      if (!this.battery) {
        this.battery = await navigator.getBattery();
        this.battery.addEventListener('levelchange', this._h);
        this.battery.addEventListener('chargingchange', this._h);
      }
      this._read();
    } catch {
      /* unsupported / blocked by permissions policy */
    }
    return this.state;
  }

  _read() {
    const b = this.battery;
    if (!b) return;
    this.state = { supported: true, level: b.level, charging: b.charging };
    try {
      this.onChange && this.onChange(this.state);
    } catch (err) {
      console.warn('[sensors] battery handler failed', err);
    }
  }

  stop() {
    this.onChange = null;
  }
}

/** Battery threshold under which `auto` switches to the saver profile (when not charging). */
export const LOW_BATTERY = 0.3;

/**
 * Resolve the user's power setting to a concrete profile.
 * auto: saver when unplugged and ≤30 %, otherwise balanced. Charging does NOT
 * unlock `accurate`: charging + camera + ML is exactly when phones run hottest.
 */
export function resolvePowerProfile(setting, battery) {
  if (setting === 'saver' || setting === 'accurate') return setting;
  if (battery && battery.supported && battery.charging === false && battery.level != null && battery.level <= LOW_BATTERY) {
    return 'saver';
  }
  return 'balanced';
}
