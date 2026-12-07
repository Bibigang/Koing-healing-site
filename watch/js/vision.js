// vision.js — on-device face watching (MediaPipe FaceLandmarker) with a
// frame-difference fallback. Nothing leaves the device.
const TASKS_VISION = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14';
const BUNDLE_URL = `${TASKS_VISION}/vision_bundle.mjs`;
const WASM_URL = `${TASKS_VISION}/wasm`;
const MODEL_URL =
  'https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task';

const EYES_CLOSED_THRESHOLD = 0.6; // planner spec: eyeBlink avg > 0.6
const HEAD_DOWN_DELTA = 0.16; // nose-position ratio above baseline that counts as "head dropped"
const FALLBACK_MOTION_WINDOW_MS = 15000;
const FALLBACK_MOTION_THRESHOLD = 5; // mean abs luma diff (0..255) on a 32x24 frame
const SMALL_W = 32;
const SMALL_H = 24;

// Landmark indices (MediaPipe face mesh)
const LM_FOREHEAD = 10;
const LM_NOSE_TIP = 1;
const LM_CHIN = 152;

function withTimeout(promise, ms, label) {
  let t;
  return Promise.race([
    promise.finally(() => clearTimeout(t)),
    new Promise((_, rej) => {
      t = setTimeout(() => rej(new Error(`${label || 'operation'} timed out`)), ms);
    }),
  ]);
}

export class FaceWatcher {
  /**
   * @param {{video?: HTMLVideoElement, canvas?: HTMLCanvasElement}} opts
   */
  constructor({ video = null, canvas = null, mirror = true } = {}) {
    this.video = video;
    this.mirror = mirror; // the preview <video> is CSS-mirrored; mirror the box to match
    this.canvas = canvas; // optional overlay canvas for the face box
    this.mode = 'none'; // 'model' | 'fallback' | 'none'
    this.landmarker = null;
    this.lastTs = 0;
    this.small = document.createElement('canvas');
    this.small.width = SMALL_W;
    this.small.height = SMALL_H;
    this.smallCtx = this.small.getContext('2d', { willReadFrequently: true });
    this.prevLuma = null;
    this.lastMotionAt = -Infinity;
    this.baseline = null; // head pitch ratio baseline (adaptive)
    this.baselineSamples = [];
    this.drawEnabled = true;
    this.lastObs = null;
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

  /** Load the model. Resolves to 'model' or 'fallback'; never rejects. */
  async init({ timeoutMs = 20000 } = {}) {
    try {
      const vision = await withTimeout(import(/* webpackIgnore: true */ BUNDLE_URL), timeoutMs, 'tasks-vision import');
      const { FilesetResolver, FaceLandmarker } = vision;
      const fileset = await withTimeout(FilesetResolver.forVisionTasks(WASM_URL), timeoutMs, 'wasm');
      const opts = (delegate) => ({
        baseOptions: { modelAssetPath: MODEL_URL, delegate },
        runningMode: 'VIDEO',
        numFaces: 1,
        outputFaceBlendshapes: true,
      });
      try {
        this.landmarker = await withTimeout(FaceLandmarker.createFromOptions(fileset, opts('GPU')), timeoutMs, 'model GPU');
      } catch (e) {
        console.warn('[vision] GPU delegate failed, trying CPU', e);
        this.landmarker = await withTimeout(FaceLandmarker.createFromOptions(fileset, opts('CPU')), timeoutMs, 'model CPU');
      }
      this.mode = 'model';
    } catch (e) {
      console.warn('[vision] model unavailable, using motion fallback', e);
      this.landmarker = null;
      this.mode = 'fallback';
    }
    return this.mode;
  }

  _videoReady() {
    const v = this.video;
    return !!(v && v.readyState >= 2 && v.videoWidth > 0);
  }

  /** Downscale the frame: returns {brightness, motion} */
  _sampleFrame() {
    const v = this.video;
    try {
      this.smallCtx.drawImage(v, 0, 0, SMALL_W, SMALL_H);
      const { data } = this.smallCtx.getImageData(0, 0, SMALL_W, SMALL_H);
      const n = SMALL_W * SMALL_H;
      const luma = new Float32Array(n);
      let sum = 0;
      for (let i = 0, p = 0; i < n; i++, p += 4) {
        const y = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
        luma[i] = y;
        sum += y;
      }
      let motion = 0;
      if (this.prevLuma) {
        let d = 0;
        for (let i = 0; i < n; i++) d += Math.abs(luma[i] - this.prevLuma[i]);
        motion = d / n;
      }
      this.prevLuma = luma;
      return { brightness: sum / n / 255, motion };
    } catch {
      return { brightness: 0, motion: 0 };
    }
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

  /**
   * Analyze the current frame. Call ~2x per second.
   * @returns {{facePresent:boolean, eyesClosed:boolean, headDown:boolean, brightness:number, motion:number, mode:string, ready:boolean}}
   */
  analyze(now = performance.now()) {
    const obs = { facePresent: false, eyesClosed: false, blink: 0, headDown: false, brightness: 0, motion: 0, mode: this.mode, ready: false };
    if (!this._videoReady()) {
      this.lastObs = obs;
      return obs;
    }
    obs.ready = true;
    const frame = this._sampleFrame();
    obs.brightness = frame.brightness;
    obs.motion = frame.motion;
    if (frame.motion > FALLBACK_MOTION_THRESHOLD) this.lastMotionAt = now;

    if (this.mode === 'model' && this.landmarker) {
      try {
        const ts = Math.max(now, this.lastTs + 1);
        this.lastTs = ts;
        const res = this.landmarker.detectForVideo(this.video, ts);
        const lms = res?.faceLandmarks?.[0];
        if (lms && lms.length > LM_CHIN) {
          obs.facePresent = true;
          const shapes = res.faceBlendshapes?.[0]?.categories || [];
          const get = (name) => shapes.find((c) => c.categoryName === name)?.score ?? 0;
          const blink = (get('eyeBlinkLeft') + get('eyeBlinkRight')) / 2;
          const lookDown = (get('eyeLookDownLeft') + get('eyeLookDownRight')) / 2;
          // Looking down at a book lowers the lids; only treat as closed if clearly shut.
          obs.blink = blink;
          obs.eyesClosed = blink > EYES_CLOSED_THRESHOLD && !(lookDown > 0.6 && blink < 0.8);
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
          this._drawBox(lms);
        } else {
          this._clearCanvas();
        }
      } catch (e) {
        console.warn('[vision] detect failed, switching to fallback', e);
        this.mode = 'fallback';
        obs.mode = 'fallback';
      }
    }
    if (this.mode !== 'model') {
      obs.facePresent = now - this.lastMotionAt < FALLBACK_MOTION_WINDOW_MS && frame.brightness > 0.08;
      this._clearCanvas();
    }
    this.lastObs = obs;
    return obs;
  }

  _clearCanvas() {
    const c = this.canvas;
    if (!c) return;
    const ctx = c.getContext('2d');
    ctx && ctx.clearRect(0, 0, c.width, c.height);
  }

  _drawBox(lms) {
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
    let minX = 1, minY = 1, maxX = 0, maxY = 0;
    for (const p of lms) {
      if (p.x < minX) minX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.x > maxX) maxX = p.x;
      if (p.y > maxY) maxY = p.y;
    }
    const x = this.mirror ? w - (ox + maxX * dw) : ox + minX * dw;
    const y = oy + minY * dh;
    const bw = (maxX - minX) * dw;
    const bh = (maxY - minY) * dh;
    ctx.strokeStyle = 'rgba(80, 220, 140, 0.9)';
    ctx.lineWidth = 3;
    const r = Math.min(16, bw / 4, bh / 4);
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(x, y, bw, bh, r);
    else ctx.rect(x, y, bw, bh);
    ctx.stroke();
  }

  close() {
    this._clearCanvas();
    try {
      this.landmarker?.close?.();
    } catch {
      /* ignore */
    }
    this.landmarker = null;
    this.mode = 'none';
  }
}
