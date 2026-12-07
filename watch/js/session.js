// session.js — focus state machine. Fed ~2Hz with observations; all time
// accounting is timestamp-delta based so background throttling can't break it.
import { newId } from './store.js';

const SEC = 1000;
export const RULES = {
  awayAfterMs: 10 * SEC, // study: no face for >10s
  drowsyAfterMs: 4 * SEC, // study: eyes closed / head down sustained >4s
  drowsyClearMs: 1 * SEC, // tolerance: drowsiness must be gone for 1s to reset
  phoneHoldMs: 8 * SEC, // a pick-up keeps "phone" state at least this long
  idleAfterMs: 5 * SEC, // practice: silent for >5s
  focusReturnMs: { study: 1 * SEC, practice: 0.5 * SEC }, // debounce back to focus
  warnAfterMs: 30 * SEC, // normal/hard: warn after 30s away/drowsy
  streakBreakAfterMs: 5 * 60 * SEC, // hard: away >5min breaks the streak
  minEventMs: 3 * SEC,
};

const NON_FOCUS = new Set(['away', 'drowsy', 'phone', 'idle', 'paused']);

export class FocusSession {
  /**
   * @param {{mode:'study'|'practice', strict:'mild'|'normal'|'hard', goalMin:number,
   *   clock?:()=>number, onState?:(state:string, prev:string)=>void,
   *   onWarn?:(type:string)=>void, onWarnClear?:()=>void, onStreakBroken?:()=>void}} opts
   */
  constructor({ mode = 'study', strict = 'normal', goalMin = 60, clock = Date.now, onState, onWarn, onWarnClear, onStreakBroken } = {}) {
    this.mode = mode;
    this.strict = strict;
    this.goalMin = goalMin;
    this.clock = clock;
    this.onState = onState || (() => {});
    this.onWarn = onWarn || (() => {});
    this.onWarnClear = onWarnClear || (() => {});
    this.onStreakBroken = onStreakBroken || (() => {});
    this.id = newId();
    this.started = false;
    this.ended = false;
  }

  start() {
    const now = this.clock();
    this.startedAt = now;
    this.lastAt = now;
    this.focusMs = 0;
    this.totalMs = 0;
    this.pausedMs = 0;
    this.state = 'focus';
    this.stateSince = now;
    this.episodeType = null;
    this.segments = [];
    this.events = [];
    this.curSeg = { state: 'focus', startMs: 0 };
    this.lastFaceAt = now;
    this.lastActiveAt = now;
    this.drowsySince = null;
    this.drowsyClearSince = null;
    this.phoneUntil = -Infinity;
    this.hidden = false;
    this.hiddenSince = null;
    this.paused = false;
    this.focusCandidateSince = null;
    this.warned = false;
    this.streakBroken = false;
    this.started = true;
    this.onState(this.state, null);
    return this;
  }

  /** Accumulate time since last call into the current state. */
  _advance(now) {
    const dt = Math.max(0, now - this.lastAt);
    this.lastAt = now;
    if (this.state === 'paused') this.pausedMs += dt;
    else {
      this.totalMs += dt;
      if (this.state === 'focus') this.focusMs += dt;
    }
  }

  _offset(now) {
    return now - this.startedAt;
  }

  _setState(next, now, episodeType = null) {
    if (next === this.state) return;
    const prev = this.state;
    // close segment
    const off = this._offset(now);
    if (off > this.curSeg.startMs) this.segments.push({ state: prev, startMs: this.curSeg.startMs, endMs: off });
    this.curSeg = { state: next, startMs: off };
    // close episode → event
    if (NON_FOCUS.has(prev)) this._recordEvent(this.episodeType || prev, this.stateSince, now);
    this.state = next;
    this.stateSince = now;
    this.episodeType = episodeType;
    this.warned = false;
    this.focusCandidateSince = null;
    if (next === 'focus') this.onWarnClear();
    this.onState(next, prev);
  }

  _recordEvent(type, from, to) {
    const durMs = Math.max(0, to - from);
    if (durMs < RULES.minEventMs && type !== 'phone' && type !== 'leftApp') return;
    // merge with an immediately preceding event of the same type (e.g. paused→phone→paused)
    this.events.push({ type, at: from, durMs });
  }

  /** Raw (pre-debounce) state given everything we know right now. */
  _raw(now) {
    if (this.paused) return 'paused';
    if (this.hidden) return 'phone';
    if (this.mode === 'study') {
      if (now < this.phoneUntil) return 'phone';
      if (now - this.lastFaceAt > RULES.awayAfterMs) return 'away';
      if (this.drowsySince != null && now - this.drowsySince > RULES.drowsyAfterMs) return 'drowsy';
      return 'focus';
    }
    if (now - this.lastActiveAt > RULES.idleAfterMs) return 'idle';
    return 'focus';
  }

  _evaluate(now) {
    const raw = this._raw(now);
    if (raw === this.state) {
      this.focusCandidateSince = null;
    } else if (raw === 'focus') {
      if (this.focusCandidateSince == null) this.focusCandidateSince = now;
      const need = RULES.focusReturnMs[this.mode] ?? 1000;
      if (now - this.focusCandidateSince >= need) this._setState('focus', now);
    } else {
      this._setState(raw, now);
    }
    this._checkWarnings(now);
  }

  _checkWarnings(now) {
    if (this.strict === 'mild' || this.paused) return;
    const s = this.state;
    if ((s === 'away' || s === 'drowsy') && !this.warned && now - this.stateSince >= RULES.warnAfterMs) {
      this.warned = true;
      this.onWarn(s);
    }
    if (s === 'phone' && !this.hidden && !this.warned) {
      this.warned = true;
      this.onWarn('phone');
    }
    if (this.strict === 'hard' && s === 'away' && !this.streakBroken && now - this.lastFaceAt > RULES.streakBreakAfterMs) {
      this.streakBroken = true;
      this.onStreakBroken();
    }
  }

  /**
   * Feed one observation.
   * study: {facePresent, eyesClosed, headDown}; practice: {active}. `null` = no data this tick.
   */
  feed(obs) {
    if (!this.started || this.ended) return this.snapshot();
    const now = this.clock();
    this._advance(now);
    if (obs && !this.paused && !this.hidden) {
      if (this.mode === 'study') {
        if (obs.facePresent) {
          this.lastFaceAt = now;
          const sleepy = !!(obs.eyesClosed || obs.headDown);
          if (sleepy) {
            if (this.drowsySince == null) this.drowsySince = now;
            this.drowsyClearSince = null;
          } else if (this.drowsySince != null) {
            if (this.drowsyClearSince == null) this.drowsyClearSince = now;
            if (now - this.drowsyClearSince >= RULES.drowsyClearMs) {
              this.drowsySince = null;
              this.drowsyClearSince = null;
            }
          }
        } else {
          this.drowsySince = null;
          this.drowsyClearSince = null;
        }
      } else if (obs.active) {
        this.lastActiveAt = now;
      }
    }
    this._evaluate(now);
    return this.snapshot();
  }

  /** Phone picked up (study mode only). */
  pickup() {
    if (!this.started || this.ended || this.paused || this.mode !== 'study') return;
    const now = this.clock();
    this._advance(now);
    this.phoneUntil = now + RULES.phoneHoldMs;
    this._evaluate(now);
  }

  /** App hidden / visible. Hidden time counts as "phone"; an event is recorded on return. */
  setHidden(hidden) {
    if (!this.started || this.ended) return;
    const now = this.clock();
    this._advance(now);
    if (hidden && !this.hidden) {
      this.hidden = true;
      this.hiddenSince = now;
      if (!this.paused) this._setState('phone', now, 'leftApp');
    } else if (!hidden && this.hidden) {
      this.hidden = false;
      const awayMs = now - this.hiddenSince;
      this.hiddenSince = null;
      // fresh grace periods after returning
      this.lastFaceAt = now;
      this.lastActiveAt = now;
      this.drowsySince = null;
      if (this.state === 'phone') {
        // close the leftApp episode now so it is recorded with its true duration
        this._setState(this.paused ? 'paused' : 'focus', now);
        if (this.strict !== 'mild' && awayMs >= 2000) this.onWarn('leftApp');
      }
    }
  }

  pause() {
    if (!this.started || this.ended || this.paused) return;
    const now = this.clock();
    this._advance(now);
    this.paused = true;
    this._setState('paused', now);
  }

  resume() {
    if (!this.started || this.ended || !this.paused) return;
    const now = this.clock();
    this._advance(now);
    this.paused = false;
    this.lastFaceAt = now;
    this.lastActiveAt = now;
    this.drowsySince = null;
    this._setState(this._raw(now) === 'phone' ? 'phone' : 'focus', now);
  }

  togglePause() {
    if (this.paused) this.resume();
    else this.pause();
    return this.paused;
  }

  snapshot() {
    return {
      state: this.state,
      focusMs: this.focusMs || 0,
      totalMs: this.totalMs || 0,
      stateMs: this.started ? this.clock() - this.stateSince : 0,
      paused: !!this.paused,
      streakBroken: !!this.streakBroken,
      goalProgress: this.goalMin > 0 ? Math.min(1, (this.focusMs || 0) / (this.goalMin * 60000)) : 0,
    };
  }

  /** Finish and return the persisted session object. */
  end() {
    if (!this.started) return null;
    if (this.ended) return this.result;
    const now = this.clock();
    this._advance(now);
    const off = this._offset(now);
    if (off > this.curSeg.startMs) this.segments.push({ state: this.state, startMs: this.curSeg.startMs, endMs: off });
    if (NON_FOCUS.has(this.state)) this._recordEvent(this.episodeType || this.state, this.stateSince, now);
    this.ended = true;
    const focusMs = Math.round(this.focusMs);
    const totalMs = Math.round(this.totalMs);
    this.result = {
      id: this.id,
      mode: this.mode,
      strict: this.strict,
      goalMin: this.goalMin,
      startedAt: Math.round(this.startedAt),
      endedAt: Math.round(now),
      focusMs,
      totalMs,
      percent: totalMs > 0 ? Math.round((focusMs / totalMs) * 100) : 0,
      streakBroken: this.streakBroken,
      segments: mergeSegments(this.segments).map((s) => ({ state: s.state, startMs: Math.round(s.startMs), endMs: Math.round(s.endMs) })),
      events: this.events.map((e) => ({ type: e.type, at: Math.round(e.at), durMs: Math.round(e.durMs) })),
    };
    return this.result;
  }
}

function mergeSegments(segs) {
  const out = [];
  for (const s of segs) {
    const last = out[out.length - 1];
    if (last && last.state === s.state && Math.abs(last.endMs - s.startMs) < 1) last.endMs = s.endMs;
    else out.push({ ...s });
  }
  return out;
}
