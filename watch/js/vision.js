// vision.js — on-device face watching, built to run for hours on a phone.
// Nothing leaves the device.
//
// Low-power cascade (see docs/POWER.md):
//   tier 0  every tick   : 32x24 downscale → brightness + motion + drift vs. last
//                          inference (≈0.1 ms, no model)
//   tier 1  when needed  : BlazeFace short-range FaceDetector (~230 KB, CPU) for
//                          presence — only on scene change or a periodic confirm
//   tier 2  low cadence  : FaceLandmarker blendshapes for drowsiness — every
//                          `drowsyMs`, or every tick while a sleepy signal is seen
//   fallback             : frame difference + brightness if no model loads
// The tick period itself is adaptive (stable → `stableMs`, change → `activeMs`).
const TASKS_VISION = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14';
const BUNDLE_URL = `${TASKS_VISION}/vision_bundle.mjs`;
const WASM_URL = `${TASKS_VISION}/wasm`;
const LANDMARKER_URL =
  'https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task';
const DETECTOR_URL =
  'https://storage.googleapis.com/mediapipe-models/face_detector/blaze_face_short_range/float16/1/blaze_face_short_range.tflite';

const EYES_CLOSED_THRESHOLD = 0.6; // planner spec: eyeBlink avg > 0.6
const SLEEPY_BLINK = 0.4; // a weaker blink score that still escalates the drowsiness check
const HEAD_DOWN_DELTA = 0.16; // nose-position ratio above baseline that counts as "head dropped"
const FALLBACK_MOTION_WINDOW_MS = 15000;
const FALLBACK_MOTION_THRESHOLD = 5; // mean abs luma diff (0..255) on a 32x24 frame
const MOTION_TRIGGER = 6; // mean-removed luma diff tick→tick that wakes the detector
const DRIFT_TRIGGER = 9; // mean-removed luma diff vs. the frame of the last inference
const ESCALATE_MS = 12000; // keep drowsiness checks at full cadence this long after a sleepy sign
const RECENT_CHANGE_MS = 3000; // after a change, stay at the fast cadence this long
const DETECT_MIN_CONF = 0.5;
const RECHECK_MS = 3000; // landmarker double-check of a detector flip: at most this often
const SMALL_W = 32;
const SMALL_H = 24;

// Landmark indices (MediaPipe face mesh)
const LM_FOREHEAD = 10;
const LM_NOSE_TIP = 1;
const LM_CHIN = 152;

/**
 * Power profiles. `capture` feeds getUserMedia; the rest drives the cascade.
 * confirmMs / drowsyMs = 0 means "every tick".
 */
export const POWER_PROFILES = {
  // Same work as the original build (landmarker on every tick), but capped capture.
  accurate: {
    capture: { width: 640, height: 480, fps: 15 },
    stableMs: 500,
    activeMs: 500,
    confirmMs: 0,
    drowsyMs: 0,
    blackout: false,
    practiceMs: 500,
  },
  // 480x360, not 320x240: in Chrome's own rescaler 640→320 dropped BlazeFace
  // confidence below threshold on ~30% of frames in our tests (see docs/POWER.md).
  balanced: {
    capture: { width: 480, height: 360, fps: 5 },
    stableMs: 1000,
    activeMs: 500,
    confirmMs: 4000,
    drowsyMs: 5000,
    blackout: true,
    practiceMs: 1000,
  },
  saver: {
    capture: { width: 480, height: 360, fps: 2 },
    stableMs: 2000,
    activeMs: 1000,
    confirmMs: 8000,
    drowsyMs: 15000,
    blackout: true,
    practiceMs: 1000,
  },
};

/** getUserMedia video constraints for a profile. */
export function videoConstraints(profileName = 'balanced') {
  const c = (POWER_PROFILES[profileName] || POWER_PROFILES.balanced).capture;
  return {
    facingMode: 'user',
    width: { ideal: c.width },
    height: { ideal: c.height },
    // Chrome decimates frames below the sensor's native rate, so this is always satisfiable.
    frameRate: { ideal: c.fps, max: Math.max(c.fps, 10) },
  };
}

function withTimeout(promise, ms, label) {
  let t;
  return Promise.race([
    promise.finally(() => clearTimeout(t)),
    new Promise((_, rej) => {
      t = setTimeout(() => rej(new Error(`${label || 'operation'} timed out`)), ms);
    }),
  ]);
}

/** Rolling 60 s performance meter (inference counts / avg ms). */
class PerfMeter {
  constructor() {
    this.reset();
  }

  reset() {
    this.startedAt = performance.now();
    this.events = []; // [t, kind, ms]
    this.totals = {};
  }

  add(kind, ms) {
    const t = performance.now();
    this.events.push([t, kind, ms]);
    const tot = this.totals[kind] || (this.totals[kind] = { n: 0, ms: 0 });
    tot.n++;
    tot.ms += ms;
    if (this.events.length > 2000 || (this.events.length && t - this.events[0][0] > 65000)) {
      const cut = t - 60000;
      let i = 0;
      while (i < this.events.length && this.events[i][0] < cut) i++;
      this.events.splice(0, i);
    }
  }

  snapshot() {
    const now = performance.now();
    const windowMs = Math.min(60000, Math.max(1, now - this.startedAt));
    const per = {};
    for (const [t, kind, ms] of this.events) {
      if (now - t > 60000) continue;
      const p = per[kind] || (per[kind] = { n: 0, ms: 0 });
      p.n++;
      p.ms += ms;
    }
    const scale = 60000 / windowMs;
    const out = { windowSec: Math.round(windowMs / 1000), perMin: {}, avgMs: {}, totals: {} };
    for (const [k, p] of Object.entries(per)) {
      out.perMin[k] = Math.round(p.n * scale * 10) / 10;
      out.avgMs[k] = Math.round((p.ms / p.n) * 100) / 100;
    }
    for (const [k, p] of Object.entries(this.totals)) out.totals[k] = { n: p.n, avgMs: Math.round((p.ms / p.n) * 100) / 100 };
    const inf = (per.detector?.n || 0) + (per.landmarker?.n || 0);
    out.inferencesPerMin = Math.round(inf * scale * 10) / 10;
    return out;
  }
}

export class FaceWatcher {
  /**
   * @param {{video?: HTMLVideoElement, canvas?: HTMLCanvasElement, mirror?: boolean, profile?: string}} opts
   */
  constructor({ video = null, canvas = null, mirror = true, profile = 'balanced' } = {}) {
    this.video = video;
    this.mirror = mirror; // the preview <video> is CSS-mirrored; mirror the box to match
    this.canvas = canvas; // optional overlay canvas for the face box (setup screen only)
    this.mode = 'none'; // 'model' | 'fallback' | 'none'
    this.detector = null;
    this.landmarker = null;
    this.landmarkerPromise = null;
    this.lastTs = 0;
    this.small = document.createElement('canvas');
    this.small.width = SMALL_W;
    this.small.height = SMALL_H;
    this.smallCtx = this.small.getContext('2d', { willReadFrequently: true, alpha: false });
    this.lumaA = new Float32Array(SMALL_W * SMALL_H);
    this.lumaB = new Float32Array(SMALL_W * SMALL_H);
    this.prevLuma = null; // previous tick (points at lumaA/lumaB)
    this.prevMean = 0;
    this.refLuma = null; // frame at the last model inference
    this.refMean = 0;
    this.lastMotionAt = -Infinity;
    this.baseline = null; // head pitch ratio baseline (adaptive)
    this.baselineSamples = [];
    this.drawEnabled = true;
    this.eager = false; // setup screen: run the detector on every tick for a live face box
    this.lastObs = null;
    this.closed = false;
    // cascade state
    this.present = null; // last model verdict (null = unknown)
    this.presentChangedAt = -Infinity;
    this.lastInferAt = -Infinity;
    this.lastLmAt = -Infinity;
    this.lastChangeAt = -Infinity;
    this.escalateUntil = -Infinity;
    this.perf = new PerfMeter();
    this.setProfile(profile);
  }

  setProfile(name) {
    this.profileName = POWER_PROFILES[name] ? name : 'balanced';
    this.profile = POWER_PROFILES[this.profileName];
  }

  setVideo(video) {
    this.video = video;
  }

  setCanvas(canvas) {
    this.canvas = canvas;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    ctx && ctx.clearRect(0, 0, canvas.width, canvas.height);
  }

  /**
   * Load models. The small BlazeFace detector is awaited (fast, ~230 KB); the
   * FaceLandmarker (~3.7 MB, drowsiness) keeps loading in the background.
   * Resolves to 'model' or 'fallback'; never rejects.
   */
  async init({ timeoutMs = 20000 } = {}) {
    try {
      const vision = await withTimeout(import(/* webpackIgnore: true */ BUNDLE_URL), timeoutMs, 'tasks-vision import');
      const { FilesetResolver, FaceLandmarker, FaceDetector } = vision;
      const fileset = await withTimeout(FilesetResolver.forVisionTasks(WASM_URL), timeoutMs, 'wasm');
      if (this.closed) return this.mode;
      // CPU (XNNPACK) delegate: at ≤2 inferences/s on tiny models the GPU's
      // wake-up, texture upload and shader setup cost more than they save
      // (MediaPipe's own Pixel 6 numbers: BlazeFace 2.9 ms CPU vs 7.4 ms GPU).
      const lmOpts = (delegate) => ({
        baseOptions: { modelAssetPath: LANDMARKER_URL, delegate },
        runningMode: 'VIDEO',
        numFaces: 1,
        outputFaceBlendshapes: true,
      });
      this.landmarkerPromise = (async () => {
        try {
          return await withTimeout(FaceLandmarker.createFromOptions(fileset, lmOpts('CPU')), timeoutMs * 2, 'landmarker CPU');
        } catch (e) {
          console.warn('[vision] landmarker CPU failed, trying GPU', e);
          return withTimeout(FaceLandmarker.createFromOptions(fileset, lmOpts('GPU')), timeoutMs * 2, 'landmarker GPU');
        }
      })().then(
        (lm) => {
          if (this.closed) {
            try {
              lm.close();
            } catch {
              /* ignore */
            }
            return null;
          }
          this.landmarker = lm;
          if (this.mode !== 'model') this.mode = 'model';
          return lm;
        },
        (e) => {
          console.warn('[vision] landmarker unavailable (no drowsiness check)', e);
          return null;
        },
      );
      if (FaceDetector) {
        try {
          this.detector = await withTimeout(
            FaceDetector.createFromOptions(fileset, {
              baseOptions: { modelAssetPath: DETECTOR_URL, delegate: 'CPU' },
              runningMode: 'VIDEO',
              minDetectionConfidence: DETECT_MIN_CONF,
            }),
            timeoutMs,
            'detector',
          );
        } catch (e) {
          console.warn('[vision] face detector unavailable, using landmarker for presence', e);
          this.detector = null;
        }
      }
      if (this.closed) {
        this.close();
        return this.mode;
      }
      if (!this.detector) {
        const lm = await this.landmarkerPromise;
        if (!lm) throw new Error('no face model');
      }
      this.mode = 'model';
    } catch (e) {
      console.warn('[vision] model unavailable, using motion fallback', e);
      this.detector = null;
      this.mode = 'fallback';
    }
    return this.mode;
  }

  _videoReady() {
    const v = this.video;
    return !!(v && v.readyState >= 2 && v.videoWidth > 0);
  }

  /**
   * Tier 0: downscale the frame to 32x24 (a ~3 KB readback) and compare it with
   * the previous tick and with the frame of the last inference. Diffs are
   * mean-removed so auto-exposure / lighting drift doesn't count as motion.
   */
  _sampleFrame() {
    const v = this.video;
    try {
      this.smallCtx.drawImage(v, 0, 0, SMALL_W, SMALL_H);
      const { data } = this.smallCtx.getImageData(0, 0, SMALL_W, SMALL_H);
      const n = SMALL_W * SMALL_H;
      const luma = this.prevLuma === this.lumaA ? this.lumaB : this.lumaA;
      let sum = 0;
      for (let i = 0, p = 0; i < n; i++, p += 4) {
        const y = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
        luma[i] = y;
        sum += y;
      }
      const mean = sum / n;
      const motion = this.prevLuma ? diff(luma, mean, this.prevLuma, this.prevMean) : 0;
      const drift = this.refLuma ? diff(luma, mean, this.refLuma, this.refMean) : Infinity;
      this.prevLuma = luma;
      this.prevMean = mean;
      return { brightness: mean / 255, motion, drift, luma, mean };
    } catch {
      return { brightness: 0, motion: 0, drift: Infinity, luma: null, mean: 0 };
    }
  }

  _setRef(frame) {
    if (!frame.luma) return;
    if (!this.refLuma) this.refLuma = new Float32Array(SMALL_W * SMALL_H);
    this.refLuma.set(frame.luma);
    this.refMean = frame.mean;
  }

  _updateBaseline(ratio) {
    if (this.baseline == null) {
      this.baselineSamples.push(ratio);
      if (this.baselineSamples.length >= 6) {
        const s = [...this.baselineSamples].sort((a, b) => a - b);
        this.baseline = s[Math.floor(s.length / 2)];
        this.baselineSamples = [];
      }
      return;
    }
    // slow drift toward the user's normal posture, but never learn "head down"
    if (ratio - this.baseline < HEAD_DOWN_DELTA * 0.5) this.baseline += (ratio - this.baseline) * 0.02;
  }

  _ts(now) {
    const ts = Math.max(Math.round(now), this.lastTs + 1);
    this.lastTs = ts;
    return ts;
  }

  /** Tier 1: BlazeFace presence. Returns {present, box} */
  _runDetector(now) {
    const t0 = performance.now();
    const res = this.detector.detectForVideo(this.video, this._ts(now));
    this.perf.add('detector', performance.now() - t0);
    const d = res?.detections?.[0];
    if (!d) return { present: false, box: null };
    const bb = d.boundingBox;
    const vw = this.video.videoWidth || 1;
    const vh = this.video.videoHeight || 1;
    const box = bb ? { minX: bb.originX / vw, minY: bb.originY / vh, maxX: (bb.originX + bb.width) / vw, maxY: (bb.originY + bb.height) / vh } : null;
    return { present: true, box };
  }

  /** Tier 2: landmarks + blendshapes. Fills obs; returns {present, box} */
  _runLandmarker(now, obs) {
    const t0 = performance.now();
    const res = this.landmarker.detectForVideo(this.video, this._ts(now));
    this.perf.add('landmarker', performance.now() - t0);
    this.lastLmAt = now;
    const lms = res?.faceLandmarks?.[0];
    if (!lms || lms.length <= LM_CHIN) return { present: false, box: null };
    const shapes = res.faceBlendshapes?.[0]?.categories || [];
    const get = (name) => shapes.find((c) => c.categoryName === name)?.score ?? 0;
    const blink = (get('eyeBlinkLeft') + get('eyeBlinkRight')) / 2;
    const lookDown = (get('eyeLookDownLeft') + get('eyeLookDownRight')) / 2;
    // Looking down at a book lowers the lids; only treat as closed if clearly shut.
    obs.blink = blink;
    obs.eyesClosed = blink > EYES_CLOSED_THRESHOLD && !(lookDown > 0.6 && blink < 0.8);
    obs.drowsyChecked = true;
    const top = lms[LM_FOREHEAD];
    const nose = lms[LM_NOSE_TIP];
    const chin = lms[LM_CHIN];
    const span = chin.y - top.y;
    if (span > 0.02) {
      const ratio = (nose.y - top.y) / span;
      obs.pitchRatio = ratio;
      if (this.baseline != null) obs.headDown = ratio - this.baseline > HEAD_DOWN_DELTA;
      this._updateBaseline(ratio);
    }
    if (obs.eyesClosed || obs.headDown || blink > SLEEPY_BLINK) this.escalateUntil = now + ESCALATE_MS;
    let minX = 1, minY = 1, maxX = 0, maxY = 0;
    if (this.canvas) {
      for (const p of lms) {
        if (p.x < minX) minX = p.x;
        if (p.y < minY) minY = p.y;
        if (p.x > maxX) maxX = p.x;
        if (p.y > maxY) maxY = p.y;
      }
    }
    return { present: true, box: this.canvas ? { minX, minY, maxX, maxY } : null };
  }

  /**
   * Analyze the current frame. The caller should wait `nextDelay()` ms before
   * the next call.
   * @returns {{facePresent:boolean, eyesClosed:boolean, headDown:boolean, blink:number, brightness:number, motion:number, mode:string, ready:boolean, tier:string}}
   */
  analyze(now = performance.now()) {
    const obs = {
      facePresent: false, eyesClosed: false, blink: 0, headDown: false, brightness: 0, motion: 0, moving: false,
      mode: this.mode, ready: false, tier: 'none',
    };
    if (!this._videoReady()) {
      this.lastObs = obs;
      return obs;
    }
    obs.ready = true;
    const t0 = performance.now();
    const frame = this._sampleFrame();
    this.perf.add('sample', performance.now() - t0);
    obs.brightness = frame.brightness;
    obs.motion = frame.motion;
    obs.drift = frame.drift;
    obs.moving = frame.motion > FALLBACK_MOTION_THRESHOLD;
    if (obs.moving) this.lastMotionAt = now;
    const changed = frame.motion > MOTION_TRIGGER || frame.drift > DRIFT_TRIGGER;
    if (changed) this.lastChangeAt = now;

    if (this.mode === 'model' && (this.detector || this.landmarker)) {
      try {
        const P = this.profile;
        const lmReady = !!this.landmarker;
        const sinceInfer = now - this.lastInferAt;
        const needPresence = this.eager || this.present == null || changed || sinceInfer >= P.confirmMs || !this.detector;
        const wantDrowsy =
          lmReady &&
          this.present !== false &&
          (P.drowsyMs === 0 || now < this.escalateUntil || now - this.lastLmAt >= P.drowsyMs);
        let r = null;
        if (wantDrowsy || (!this.detector && needPresence)) {
          r = this._runLandmarker(now, obs);
          obs.tier = 'landmarker';
        } else if (needPresence) {
          r = this._runDetector(now);
          obs.tier = 'detector';
          // Any presence flip from the cheap detector is double-checked by the
          // landmarker: BlazeFace can drop a face tilted down at a desk (the
          // landmarker tracks from its last result), and it can see a "face" in
          // round patterns that the landmarker rejects.
          if (r.present !== this.present && this.present != null && lmReady && !this.eager) {
            if (now - this.lastLmAt >= RECHECK_MS) {
              r = this._runLandmarker(now, obs);
              obs.tier = 'landmarker';
            } else {
              r = { present: this.present, box: null, unconfirmed: true }; // re-check on a later tick
            }
          }
        }
        if (r && r.unconfirmed) {
          this.lastChangeAt = now; // keep the fast cadence until the landmarker can confirm
        } else if (r) {
          if (r.present !== this.present) this.presentChangedAt = now;
          this.present = r.present;
          this.lastInferAt = now;
          this._setRef(frame);
          if (r.box) this._drawBox(r.box);
          else if (!r.present) this._clearCanvas();
        } else {
          obs.tier = 'motion';
        }
        obs.facePresent = !!this.present;
      } catch (e) {
        console.warn('[vision] detect failed, switching to fallback', e);
        this.mode = 'fallback';
        obs.mode = 'fallback';
      }
    }
    if (this.mode !== 'model') {
      obs.tier = 'motion';
      obs.facePresent = now - this.lastMotionAt < FALLBACK_MOTION_WINDOW_MS && frame.brightness > 0.08;
      this._clearCanvas();
    }
    this.lastObs = obs;
    return obs;
  }

  /** Adaptive cadence: how long to wait before the next analyze(). */
  nextDelay(now = performance.now()) {
    const P = this.profile;
    if (this.mode !== 'model') return Math.max(P.activeMs, 1000);
    // nobody there: a moving background (TV, fan, pet) shouldn't keep us at full
    // cadence; a person coming back is still caught within stableMs.
    if (this.present === false && now - this.presentChangedAt >= RECENT_CHANGE_MS) return P.stableMs;
    const busy =
      this.present == null ||
      now < this.escalateUntil ||
      now - this.lastChangeAt < RECENT_CHANGE_MS ||
      now - this.presentChangedAt < RECENT_CHANGE_MS;
    return busy ? P.activeMs : P.stableMs;
  }

  /** Is the cadence currently in its fast ("changing") phase? */
  get busy() {
    return this.nextDelay() === this.profile.activeMs && this.profile.activeMs !== this.profile.stableMs;
  }

  perfSnapshot() {
    return {
      mode: this.mode,
      profile: this.profileName,
      detector: !!this.detector,
      landmarker: !!this.landmarker,
      nextDelayMs: this.nextDelay(),
      last: this.lastObs && {
        tier: this.lastObs.tier,
        motion: Math.round(this.lastObs.motion * 100) / 100,
        drift: Number.isFinite(this.lastObs.drift) ? Math.round(this.lastObs.drift * 100) / 100 : null,
        face: this.lastObs.facePresent,
      },
      ...this.perf.snapshot(),
    };
  }

  _clearCanvas() {
    const c = this.canvas;
    if (!c) return;
    const ctx = c.getContext('2d');
    ctx && ctx.clearRect(0, 0, c.width, c.height);
  }

  /** box: normalized video coords {minX,minY,maxX,maxY} */
  _drawBox(box) {
    const c = this.canvas;
    if (!c || !this.drawEnabled) return;
    const ctx = c.getContext('2d');
    if (!ctx) return;
    const w = c.clientWidth || c.width;
    const h = c.clientHeight || c.height;
    if (c.width !== w || c.height !== h) {
      c.width = w;
      c.height = h;
    }
    ctx.clearRect(0, 0, w, h);
    // map normalized video coords to the element box assuming object-fit: cover
    const vw = this.video.videoWidth;
    const vh = this.video.videoHeight;
    const scale = Math.max(w / vw, h / vh);
    const dw = vw * scale;
    const dh = vh * scale;
    const ox = (w - dw) / 2;
    const oy = (h - dh) / 2;
    const { minX, minY, maxX, maxY } = box;
    const x = this.mirror ? w - (ox + maxX * dw) : ox + minX * dw;
    const y = oy + minY * dh;
    const bw = (maxX - minX) * dw;
    const bh = (maxY - minY) * dh;
    ctx.strokeStyle = 'rgba(80, 220, 140, 0.9)';
    ctx.lineWidth = 3;
    const r = Math.max(0, Math.min(16, bw / 4, bh / 4));
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(x, y, bw, bh, r);
    else ctx.rect(x, y, bw, bh);
    ctx.stroke();
  }

  close() {
    this.closed = true;
    this._clearCanvas();
    for (const k of ['detector', 'landmarker']) {
      try {
        this[k]?.close?.();
      } catch {
        /* ignore */
      }
      this[k] = null;
    }
    this.mode = 'none';
  }
}

function diff(a, meanA, b, meanB) {
  const n = a.length;
  const off = meanA - meanB;
  let d = 0;
  for (let i = 0; i < n; i++) d += Math.abs(a[i] - b[i] - off);
  return d / n;
}
