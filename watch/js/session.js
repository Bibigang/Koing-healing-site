// session.js — focus state machine. Fed ~2Hz with observations; all time
// accounting is timestamp-delta based so background throttling can't break it.
import { newId } from './store.js';

const SEC = 1000;
export const RULES = {
  awayAfterMs: 20 * SEC, // study: no face AND no movement for >20s
  awayMaxNoFaceMs: 90 * SEC, // ...but movement alone (fan, TV, pet) can't hold presence longer than this
  drowsyEyesMs: 4 * SEC, // eyes closed (blink>0.6) or headDown + blink>0.4, sustained
  drowsyHeadMs: 8 * SEC, // head down alone, sustained
  drowsyClearMs: 1 * SEC, // a sleepy signal must be gone this long to reset its timer
  phoneHoldMs: 8 * SEC, // each pick-up report keeps "phone" at least this long
  idleAfterMs: 5 * SEC, // practice: silent for >5s
  focusReturnMs: 1.5 * SEC, // 3 consecutive frames @2Hz back to focus
  awayWarnMs: 30 * SEC, // absence before the away warning
  idleWarnMs: { normal: 60 * SEC, hard: 30 * SEC },
  hardDrowsyRepeatMs: 10 * SEC,
  warnCooldownMs: 20 * SEC, // same warning not repeated within 20s (except hard drowsy)
  streakBreakAfterMs: 5 * 60 * SEC, // hard: away >5min breaks the streak (leaving the app / screen lock never does)
  minEventMs: 3 * SEC,
};

const NON_FOCUS = new Set(['away', 'drowsy', 'phone', 'idle', 'paused']);

export class FocusSession {
  /**
   * @param {{mode:'study'|'practice', strict:'mild'|'normal'|'hard', goalMin:number,
   *   clock?:()=>number, onState?:(state:string, prev:string)=>void,
   *   onWarn?:(type:string, kind:'overlay'|'toast')=>void, onWarnClear?:()=>void,
   *   onStreakBroken?:()=>void}} opts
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
    this.lastSeenAt = now;
    this.recordOnly = false;
    this.lastActiveAt = now;
    this.eyesSince = null;
    this.eyesClearSince = null;
    this.headSince = null;
    this.headClearSince = null;
    this.phoneUntil = -Infinity;
    this.phoneSince = null;
    this.hidden = false;
    this.hiddenSince = null;
    this.paused = false;
    this.focusCandidateSince = null;
    this.episodeWarned = false;
    this.lastWarnAt = {};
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

  _offset(t) {
    return t - this.startedAt;
  }

  /**
   * Switch state. `since` (optional) back-dates the switch: when leaving focus,
   * the confirmation window (e.g. the 10s before "away") is taken out of focus
   * time and re-labelled in the segments.
   */
  _setState(next, now, { episodeType = null, since = now } = {}) {
    if (next === this.state) return;
    const prev = this.state;
    let at = now;
    if (prev === 'focus' && since < now) {
      at = Math.max(since, this.stateSince, this.startedAt);
      this.focusMs = Math.max(0, this.focusMs - (now - at));
    }
    const off = this._offset(at);
    if (off > this.curSeg.startMs) this.segments.push({ state: prev, startMs: this.curSeg.startMs, endMs: off });
    this.curSeg = { state: next, startMs: Math.max(off, this.curSeg.startMs) };
    if (NON_FOCUS.has(prev)) this._recordEvent(this.episodeType || prev, this.stateSince, now);
    this.state = next;
    this.stateSince = at;
    this.episodeType = episodeType;
    this.episodeWarned = false;
    this.focusCandidateSince = null;
    if (next === 'focus') this.onWarnClear();
    this.onState(next, prev);
  }

  _recordEvent(type, from, to) {
    const durMs = Math.max(0, to - from);
    if (durMs < RULES.minEventMs && type !== 'phone' && type !== 'leftApp') return;
    this.events.push({ type, at: from, durMs });
  }

  _drowsyStart(now) {
    const a = this.eyesSince != null && now - this.eyesSince > RULES.drowsyEyesMs ? this.eyesSince : null;
    const b = this.headSince != null && now - this.headSince > RULES.drowsyHeadMs ? this.headSince : null;
    if (a == null) return b;
    if (b == null) return a;
    return Math.min(a, b);
  }

  /** Raw (pre-debounce) state + when its evidence started. Priority paused>phone>away>drowsy>idle>focus. */
  _raw(now) {
    if (this.paused) return { state: 'paused', since: now };
    if (this.hidden) return { state: 'paused', since: now };
    if (this.mode === 'study') {
      if (now < this.phoneUntil) return { state: 'phone', since: this.phoneSince ?? now };
      const noSign = now - this.lastSeenAt > RULES.awayAfterMs;
      const noFaceLong = now - this.lastFaceAt > RULES.awayMaxNoFaceMs;
      if (noSign || noFaceLong) return { state: 'away', since: noSign ? this.lastSeenAt : this.lastFaceAt };
      const d = this._drowsyStart(now);
      if (d != null) return { state: 'drowsy', since: d };
      return { state: 'focus', since: now };
    }
    if (now - this.lastActiveAt > RULES.idleAfterMs) return { state: 'idle', since: this.lastActiveAt };
    return { state: 'focus', since: now };
  }

  _evaluate(now) {
    const raw = this._raw(now);
    if (raw.state === this.state) {
      this.focusCandidateSince = null;
    } else if (raw.state === 'focus') {
      if (this.focusCandidateSince == null) this.focusCandidateSince = now;
      if (now - this.focusCandidateSince >= RULES.focusReturnMs) this._setState('focus', now);
    } else {
      this._setState(raw.state, now, { since: raw.since });
    }
    this._checkWarnings(now);
  }

  _warn(type, kind, now, { ignoreCooldown = false } = {}) {
    const last = this.lastWarnAt[type] ?? -Infinity;
    if (!ignoreCooldown && now - last < RULES.warnCooldownMs) return false;
    this.lastWarnAt[type] = now;
    this.onWarn(type, kind);
    return true;
  }

  _checkWarnings(now) {
    // mild, paused, hidden, or the crude motion fallback (too error-prone to scold anyone): record only
    if (this.strict === 'mild' || this.paused || this.hidden || this.recordOnly) return;
    const hard = this.strict === 'hard';
    const s = this.state;
    if (s === 'away') {
      const absent = now - this.stateSince; // back-dated to when the person was last seen
      if (!this.episodeWarned && absent >= RULES.awayWarnMs) {
        this.episodeWarned = true;
        this._warn('away', 'overlay', now);
      }
      if (hard && !this.streakBroken && absent > RULES.streakBreakAfterMs) this._breakStreak();
    } else if (s === 'drowsy') {
      if (!this.episodeWarned) {
        this.episodeWarned = true;
        this._warn('drowsy', 'overlay', now, { ignoreCooldown: hard });
      } else if (hard && now - (this.lastWarnAt.drowsy ?? -Infinity) >= RULES.hardDrowsyRepeatMs) {
        this._warn('drowsy', 'overlay', now, { ignoreCooldown: true });
      }
    } else if (s === 'phone') {
      if (!this.episodeWarned) {
        this.episodeWarned = true;
        this._warn('phone', hard ? 'overlay' : 'toast', now);
      }
    } else if (s === 'idle') {
      const silent = now - this.lastActiveAt;
      if (!this.episodeWarned && silent >= RULES.idleWarnMs[this.strict]) {
        this.episodeWarned = true;
        this._warn('idle', hard ? 'overlay' : 'toast', now);
      }
    }
  }

  _breakStreak() {
    this.streakBroken = true;
    this.onStreakBroken();
  }

  _sleepyTimer(key, on, now) {
    const since = `${key}Since`;
    const clear = `${key}ClearSince`;
    if (on) {
      if (this[since] == null) this[since] = now;
      this[clear] = null;
    } else if (this[since] != null) {
      if (this[clear] == null) this[clear] = now;
      if (now - this[clear] >= RULES.drowsyClearMs) {
        this[since] = null;
        this[clear] = null;
      }
    }
  }

  _resetSleepy() {
    this.eyesSince = this.eyesClearSince = this.headSince = this.headClearSince = null;
  }

  /**
   * Feed one observation.
   * study: {facePresent, eyesClosed, headDown, blink?}; practice: {active}. `null` = no data this tick.
   */
  feed(obs) {
    if (!this.started || this.ended) return this.snapshot();
    const now = this.clock();
    this._advance(now);
    if (obs && !this.paused && !this.hidden) {
      if (this.mode === 'study') {
        this.recordOnly = obs.mode === 'fallback';
        if (obs.facePresent || obs.moving) this.lastSeenAt = now;
        if (obs.facePresent) {
          this.lastFaceAt = now;
          const blink = typeof obs.blink === 'number' ? obs.blink : obs.eyesClosed ? 1 : 0;
          this._sleepyTimer('eyes', !!obs.eyesClosed || (!!obs.headDown && blink > 0.4), now);
          this._sleepyTimer('head', !!obs.headDown, now);
        } else {
          this._resetSleepy();
        }
      } else if (obs.active) {
        this.lastActiveAt = now;
      }
    }
    this._evaluate(now);
    return this.snapshot();
  }

  /**
   * Phone picked up (study mode only). `sinceMs` = how long the movement has
   * already been going on (that span is re-labelled from focus to phone).
   */
  pickup({ sinceMs = 0 } = {}) {
    if (!this.started || this.ended || this.paused || this.mode !== 'study') return;
    const now = this.clock();
    this._advance(now);
    if (!(now < this.phoneUntil)) this.phoneSince = now - Math.max(0, sinceMs);
    this.phoneUntil = now + RULES.phoneHoldMs;
    this._evaluate(now);
  }

  /**
   * App hidden / visible. The web can't tell "switched to another app" from "the screen
   * auto-locked", so hidden time is an automatic pause (excluded from total, never breaks
   * the streak) and logged as a leftApp event so the report still shows it.
   */
  setHidden(hidden) {
    if (!this.started || this.ended) return;
    const now = this.clock();
    this._advance(now);
    if (hidden && !this.hidden) {
      this.hidden = true;
      this.hiddenSince = now;
      if (!this.paused) this._setState('paused', now, { episodeType: 'leftApp' });
    } else if (!hidden && this.hidden) {
      this.hidden = false;
      const awayMs = now - this.hiddenSince;
      this.hiddenSince = null;
      this.lastFaceAt = now; // fresh grace periods after returning
      this.lastSeenAt = now;
      this.lastActiveAt = now;
      this._resetSleepy();
      if (!this.paused && this.state === 'paused') {
        this._setState('focus', now); // closes the leftApp episode with its true duration
        if (this.strict !== 'mild' && awayMs >= 2000) this._warn('leftApp', 'toast', now);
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
    this.lastSeenAt = now;
    this.lastActiveAt = now;
    this._resetSleepy();
    this.phoneUntil = -Infinity;
    if (this.hidden) this.episodeType = 'leftApp'; // stay paused until visible again
    else this._setState('focus', now);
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
    this.result = this._build(now, this.segments, this.events);
    return this.result;
  }

  /** Non-destructive copy of the session so far (crash recovery autosave). */
  draft() {
    if (!this.started || this.ended) return null;
    const now = this.clock();
    this._advance(now);
    const off = this._offset(now);
    const segs = off > this.curSeg.startMs ? [...this.segments, { state: this.state, startMs: this.curSeg.startMs, endMs: off }] : this.segments;
    const events = [...this.events];
    if (NON_FOCUS.has(this.state) && now - this.stateSince >= RULES.minEventMs) events.push({ type: this.episodeType || this.state, at: this.stateSince, durMs: now - this.stateSince });
    return { ...this._build(now, segs, events), draft: true };
  }

  _build(now, segments, events) {
    const focusMs = Math.round(this.focusMs);
    const totalMs = Math.round(this.totalMs);
    return {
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
      segments: mergeSegments(segments).map((s) => ({ state: s.state, startMs: Math.round(s.startMs), endMs: Math.round(s.endMs) })),
      events: events.map((e) => ({ type: e.type, at: Math.round(e.at), durMs: Math.round(e.durMs) })),
    };
  }
}

function mergeSegments(segs) {
  const out = [];
  for (const s of segs) {
    if (s.endMs <= s.startMs) continue;
    const last = out[out.length - 1];
    if (last && last.state === s.state && Math.abs(last.endMs - s.startMs) < 1) last.endMs = s.endMs;
    else out.push({ ...s });
  }
  return out;
}
