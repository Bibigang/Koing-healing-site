// app.js — wires screens, sensors and the focus state machine together.
import { COPY, formatDuration } from './copy.js';
import {
  loadSessions, saveSession, loadSettings, saveSettings, todayFocusMs, calcStreak, lastNDays,
} from './store.js';
import { FaceWatcher, POWER_PROFILES, videoConstraints } from './vision.js';
import { SoundWatcher, AUDIO_CONSTRAINTS } from './audio.js';
import {
  MotionWatcher, requestMotionPermission, onVisibilityChange, WakeLock, unlockAudio, alertFeedback, vibrate,
  BatteryMonitor, resolvePowerProfile,
} from './sensors.js';
import { FocusSession } from './session.js';

/* ------------------------------------------------------------------ */
/* Setup & helpers                                                     */
/* ------------------------------------------------------------------ */
const params = new URLSearchParams(location.search);
const DEMO = params.get('demo') === '1';
const DEBUG = params.get('debug') === '1';
if (DEMO && window.__jkbSpeed == null) window.__jkbSpeed = Number(params.get('speed')) || 1;

const TICK_MS = 500;
const UI_TICK_MS = 1000;
const BLACKOUT_IDLE_MS = 30000; // session screen goes pure black after 30s without a touch
const POWER_SETTINGS = ['auto', 'saver', 'accurate'];
const WEEKDAYS = ['일', '월', '화', '수', '목', '금', '토'];
const EVENT_LABEL = {
  away: '자리 이탈',
  drowsy: '졸음',
  phone: '폰 사용',
  leftApp: '화면 떠남 (쉼 처리)',
  idle: '소리 없음',
  paused: '쉬는 시간',
};
const LIGHT_MIN = 40 / 255; // avg luma below 40/255 = too dark

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));
const el = (id) => document.getElementById(id);

/** Session clock. In demo mode it can run faster via window.__jkbSpeed. */
let vNow = Date.now();
let lastReal = vNow;
function clock() {
  const r = Date.now();
  const speed = DEMO ? Math.max(0.1, Number(window.__jkbSpeed) || 1) : 1;
  vNow += (r - lastReal) * speed;
  lastReal = r;
  return vNow;
}

function pad2(n) {
  return String(Math.floor(n)).padStart(2, '0');
}
function formatClock(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${pad2(s / 3600)}:${pad2((s % 3600) / 60)}:${pad2(s % 60)}`;
}
function formatHM(ts) {
  const d = new Date(ts);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}
function setText(id, text) {
  const n = el(id);
  if (n) n.textContent = text;
}
function setVar(id, name, value) {
  const n = el(id);
  if (n) n.style.setProperty(name, String(value));
}
function clamp01(x) {
  return Math.max(0, Math.min(1, Number(x) || 0));
}

let toastTimer = null;
function toast(msg, ms = 2600) {
  const t = el('toast');
  if (!t || !msg) return;
  t.textContent = msg;
  t.classList.add('show', 'active');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    t.classList.remove('show', 'active');
    setTimeout(() => {
      if (!t.classList.contains('show')) t.textContent = '';
    }, 300);
  }, ms);
}

function clearToast() {
  const t = el('toast');
  if (!t) return;
  clearTimeout(toastTimer);
  t.classList.remove('show', 'active');
  t.textContent = '';
}

const ALERT_FALLBACK = {
  away: '자리로 돌아와 주세요',
  drowsy: '졸린가요? 기지개 한 번 켜 볼까요?',
  phone: '폰을 내려놓아 주세요',
  leftApp: '다른 앱에 다녀온 시간은 빼고 셌어요.',
  idle: '소리가 멈췄어요. 다시 연주해 볼까요?',
  mediaLost: '화면이 잠기면서 카메라·마이크가 꺼졌어요. 돌아왔어요를 누르면 다시 켤게요.',
};
function alertText(type) {
  return COPY.alert?.[type] || ALERT_FALLBACK[type] || ALERT_FALLBACK.away;
}

/** Warning from the session: kind 'overlay' = full-screen alert + vibrate + beep; 'toast' = toast + vibrate. */
function warn(type, kind) {
  if (kind === 'overlay') showAlert(type);
  else {
    toast(alertText(type), 3500);
    vibrate([200]);
  }
}

function showAlert(type) {
  const o = el('alert-overlay');
  if (!o) return;
  blackout.wake();
  setText('alert-text', alertText(type));
  o.dataset.type = type;
  o.classList.add('show', 'active');
  alertFeedback();
}
function hideAlert() {
  el('alert-overlay')?.classList.remove('show', 'active');
}

/* ------------------------------------------------------------------ */
/* Navigation                                                          */
/* ------------------------------------------------------------------ */
let currentScreen = 'screen-home';
function show(id) {
  const target = el(id);
  if (!target) return;
  const prev = currentScreen;
  $$('.screen').forEach((s) => s.classList.toggle('active', s === target));
  currentScreen = id;
  if (prev !== id) clearToast(); // a session toast shouldn't follow you onto the report
  window.scrollTo(0, 0);
  if (prev === 'screen-setup' && id !== 'screen-setup' && id !== 'screen-session') teardownMedia();
}

/* ------------------------------------------------------------------ */
/* Settings / mode screen                                              */
/* ------------------------------------------------------------------ */
let settings = withPower(loadSettings());
document.body.dataset.mode = settings.mode;

/** store.js keeps unknown keys; validate the power setting here. */
function withPower(s) {
  if (!POWER_SETTINGS.includes(s.power)) s.power = 'auto';
  return s;
}

/* ------------------------------------------------------------------ */
/* Power profile                                                       */
/* ------------------------------------------------------------------ */
const battery = new BatteryMonitor();
let powerProfile = resolvePowerProfile(settings.power, null);
let thermalSaver = false; // auto only: inference got much slower → phone is likely throttling (hot)
let perfBaselineMs = null;

function currentProfileName() {
  if (thermalSaver && settings.power === 'auto') return 'saver';
  return resolvePowerProfile(settings.power, battery.state);
}

/** Re-evaluate the profile; applies it live to a running watcher + camera track. */
function applyPowerProfile() {
  const next = currentProfileName();
  if (next === powerProfile) return;
  const prevCapture = POWER_PROFILES[powerProfile]?.capture;
  powerProfile = next;
  face?.setProfile(next);
  const track = stream?.getVideoTracks?.()[0];
  const cap = POWER_PROFILES[next].capture;
  if (track && prevCapture && (prevCapture.width !== cap.width || prevCapture.fps !== cap.fps)) {
    const { facingMode, ...c } = videoConstraints(next); // eslint-disable-line no-unused-vars
    track.applyConstraints(c).catch((e) => console.warn('[app] applyConstraints failed', e));
  }
}

battery.start(() => applyPowerProfile());

function renderModeScreen() {
  $$('#screen-mode [data-power]').forEach((b) => {
    const on = b.dataset.power === settings.power;
    b.classList.toggle('selected', on);
    b.setAttribute('aria-pressed', String(on));
  });
  $$('#screen-mode [data-mode]').forEach((b) => {
    const on = b.dataset.mode === settings.mode;
    b.classList.toggle('selected', on);
    b.setAttribute('aria-pressed', String(on));
  });
  $$('#screen-mode [data-strict]').forEach((b) => {
    const on = b.dataset.strict === settings.strict;
    b.classList.toggle('selected', on);
    b.setAttribute('aria-pressed', String(on));
  });
  const goal = el('input-goal');
  if (goal) goal.value = String(settings.goalMin);
}

function readGoal() {
  const v = Number(el('input-goal')?.value);
  return Number.isFinite(v) && v > 0 ? Math.min(720, Math.round(v)) : settings.goalMin;
}

/* ------------------------------------------------------------------ */
/* Home / history                                                      */
/* ------------------------------------------------------------------ */
function renderHome() {
  const sessions = loadSessions();
  const today = todayFocusMs(sessions);
  setText('home-today-focus', formatDuration(today));
  setText('home-streak', String(calcStreak(sessions)));
  setVar('home-goal-progress', '--p', clamp01(today / (settings.goalMin * 60000)).toFixed(3));

  const chart = el('home-week-chart');
  if (chart) {
    const days = lastNDays(7, sessions);
    const max = Math.max(settings.goalMin * 60000, ...days.map((d) => d.focusMs), 1);
    chart.textContent = '';
    chart.classList.toggle('is-empty', days.every((d) => d.focusMs === 0));
    days.forEach((d, i) => {
      const bar = document.createElement('div');
      bar.className = 'bar';
      if (i === days.length - 1) {
        bar.classList.add('today');
        bar.setAttribute('aria-current', 'date');
      }
      bar.style.setProperty('--h', (d.focusMs / max).toFixed(3));
      bar.title = formatDuration(d.focusMs);
      bar.setAttribute('aria-label', `${WEEKDAYS[d.weekday]}요일 ${formatDuration(d.focusMs)}`);
      const span = document.createElement('span');
      span.textContent = WEEKDAYS[d.weekday];
      bar.appendChild(span);
      chart.appendChild(bar);
    });
  }
}

function renderHistory() {
  const sessions = loadSessions();
  const week = lastNDays(7, sessions).reduce((a, d) => a + d.focusMs, 0);
  setText('history-week-total', formatDuration(week));
  const list = el('history-list');
  if (!list) return;
  list.textContent = '';
  if (!sessions.length) return; // empty state is drawn by CSS
  [...sessions].reverse().forEach((s) => {
    const li = document.createElement('li');
    li.dataset.id = s.id;
    li.dataset.mode = s.mode;
    const d = new Date(s.startedAt);
    const pct = s.totalMs > 0 ? Math.round((s.focusMs / s.totalMs) * 100) : 0;
    const parts = [
      ['h-date', `${d.getMonth() + 1}월 ${d.getDate()}일 (${WEEKDAYS[d.getDay()]}) ${formatHM(s.startedAt)}`],
      ['h-mode', COPY.modeLabel?.[s.mode] || s.mode],
      ['h-focus', formatDuration(s.focusMs)],
      ['h-percent', `${pct}%`],
    ];
    for (const [cls, text] of parts) {
      const span = document.createElement('span');
      span.className = cls;
      span.textContent = text;
      li.appendChild(span);
    }
    list.appendChild(li);
  });
}

/* ------------------------------------------------------------------ */
/* Media (shared between setup and session)                            */
/* ------------------------------------------------------------------ */
let stream = null;
let face = null;
let sound = null;
let setupTimer = null;
let setupToken = 0;
let setupReady = false;
let soundHeard = false;
let demoSetupStart = 0;

function stopStream() {
  if (stream) stream.getTracks().forEach((t) => t.stop());
  stream = null;
  for (const id of ['setup-video', 'session-video']) {
    const v = el(id);
    if (v) {
      try {
        v.pause();
      } catch {
        /* ignore */
      }
      v.srcObject = null;
    }
  }
}

function teardownMedia() {
  setupToken++;
  clearInterval(setupTimer);
  setupTimer = null;
  face?.close();
  face = null;
  sound?.stop();
  sound = null;
  stopStream();
}

function setCheck(name, ok) {
  const li = $(`#setup-check [data-check="${name}"]`);
  if (!li) return;
  li.classList.toggle('ok', ok === true);
  li.classList.toggle('fail', ok === false);
}

function setStatus(text) {
  setText('setup-status', text);
}

function setGoEnabled(on) {
  const b = el('btn-setup-go');
  if (b) b.disabled = !on;
}

async function attachVideo(video, s) {
  if (!video) return;
  video.muted = true;
  video.setAttribute('playsinline', '');
  video.srcObject = s;
  try {
    await video.play();
  } catch {
    /* autoplay may need gesture; the stream still flows on most browsers */
  }
}

function mediaErrorText(err, kind) {
  const base = kind === 'camera' ? COPY.setupStatus?.noCamera : COPY.setupStatus?.noMic;
  if (!err) return base;
  if (err.name === 'NotFoundError' || err.name === 'OverconstrainedError') {
    return kind === 'camera' ? '카메라를 찾을 수 없어요.' : '마이크를 찾을 수 없어요.';
  }
  if (err.name === 'NotReadableError') {
    return kind === 'camera' ? '다른 앱이 카메라를 쓰고 있어요. 닫고 다시 시도해 주세요.' : '다른 앱이 마이크를 쓰고 있어요.';
  }
  return base;
}

async function enterSetup() {
  teardownMedia();
  const token = ++setupToken;
  document.body.dataset.mode = settings.mode;
  ['camera', 'face', 'light', 'mic', 'sound'].forEach((c) => setCheck(c, null));
  setupReady = false;
  soundHeard = false;
  setGoEnabled(false);
  setStatus(settings.mode === 'study' ? COPY.setupStatus?.loadingModel || '준비하는 중…' : '마이크를 켜는 중…');
  show('screen-setup');

  if (DEMO) {
    demoSetupStart = performance.now();
    setupTimer = setInterval(() => demoSetupTick(token), TICK_MS);
    return;
  }

  const md = navigator.mediaDevices;
  if (settings.mode === 'study') {
    try {
      if (!md?.getUserMedia) throw Object.assign(new Error('getUserMedia unavailable'), { name: 'NotSupportedError' });
      powerProfile = currentProfileName();
      const s = await md.getUserMedia({ video: videoConstraints(powerProfile), audio: false });
      if (token !== setupToken) {
        s.getTracks().forEach((t) => t.stop());
        return;
      }
      stream = s;
      await attachVideo(el('setup-video'), stream);
      setCheck('camera', true);
    } catch (err) {
      if (token !== setupToken) return;
      console.warn('[app] camera error', err);
      setCheck('camera', false);
      const msg = mediaErrorText(err, 'camera');
      setStatus(msg);
      toast(msg, 4000);
      return;
    }
    face = new FaceWatcher({ video: el('setup-video'), canvas: el('setup-canvas'), profile: powerProfile });
    face.eager = true; // live face box while positioning the phone
    const mode = await face.init({ timeoutMs: 15000 });
    if (token !== setupToken) return;
    if (mode === 'fallback') toast('얼굴 인식 모델을 못 불러와서 간단 모드로 지켜볼게요.', 3500);
    setGoEnabled(true);
    setupTimer = setInterval(() => studySetupTick(token), TICK_MS);
    studySetupTick(token);
  } else {
    try {
      if (!md?.getUserMedia) throw Object.assign(new Error('getUserMedia unavailable'), { name: 'NotSupportedError' });
      const s = await md.getUserMedia(AUDIO_CONSTRAINTS);
      if (token !== setupToken) {
        s.getTracks().forEach((t) => t.stop());
        return;
      }
      stream = s;
      sound = new SoundWatcher();
      await sound.start(stream);
      setCheck('mic', true);
      setStatus(COPY.setupStatus?.listening || '듣고 있어요');
      setGoEnabled(true);
    } catch (err) {
      if (token !== setupToken) return;
      console.warn('[app] mic error', err);
      setCheck('mic', false);
      const msg = mediaErrorText(err, 'mic');
      setStatus(msg);
      toast(msg, 4000);
      return;
    }
    setupTimer = setInterval(() => practiceSetupTick(token), TICK_MS);
  }
}

function studySetupTick(token) {
  if (token !== setupToken || !face) return;
  const o = face.analyze();
  if (!o.ready) return;
  const lightOk = o.brightness >= LIGHT_MIN;
  setCheck('face', o.facePresent);
  setCheck('light', lightOk);
  if (!o.facePresent) setStatus(COPY.setupStatus?.noFace || '얼굴이 안 보여요');
  else if (!lightOk) setStatus(COPY.setupStatus?.tooDark || '조금 어두워요');
  else setStatus(COPY.setupStatus?.ready || '준비 완료');
  setupReady = o.facePresent && lightOk;
}

function practiceSetupTick(token) {
  if (token !== setupToken || !sound) return;
  const o = sound.sample();
  setVar('setup-mic-meter', '--level', o.level.toFixed(3));
  el('setup-mic-meter')?.setAttribute('aria-valuenow', o.level.toFixed(2));
  if (!o.calibrated) return;
  if (o.active) soundHeard = true;
  setCheck('sound', soundHeard ? true : null);
  setStatus(soundHeard ? COPY.setupStatus?.ready || '준비 완료' : COPY.setupStatus?.listening || '듣고 있어요');
  setupReady = soundHeard;
}

function demoSetupTick(token) {
  if (token !== setupToken) return;
  const t = performance.now() - demoSetupStart;
  if (settings.mode === 'study') {
    setCheck('camera', true);
    if (t > 600) {
      setCheck('face', true);
      setCheck('light', true);
      setStatus(COPY.setupStatus?.ready || '준비 완료');
      setGoEnabled(true);
      setupReady = true;
    }
  } else {
    setCheck('mic', true);
    const level = 0.3 + 0.3 * Math.abs(Math.sin(t / 300));
    setVar('setup-mic-meter', '--level', level.toFixed(3));
    if (t > 600) {
      setCheck('sound', true);
      setStatus(COPY.setupStatus?.ready || '준비 완료');
      setGoEnabled(true);
      setupReady = true;
    } else setStatus(COPY.setupStatus?.listening || '듣고 있어요');
  }
}

/* ------------------------------------------------------------------ */
/* Session                                                             */
/* ------------------------------------------------------------------ */
let session = null;
let sessionTimer = null;
let uiTimer = null;
let motion = null;
let unsubVisibility = null;
let goalToastShown = false;
let lastResult = null;
const wakeLock = new WakeLock();

/** Simulated observation for ?demo=1, driven by virtual session time (90s loop). */
function demoObservation(elapsedMs) {
  const t = (elapsedMs / 1000) % 90;
  if (settings.mode === 'practice') {
    const silent = (t >= 20 && t < 32) || (t >= 55 && t < 63);
    return { active: !silent, level: silent ? 0.05 : 0.5, flatness: 0.2 };
  }
  const facePresent = !(t >= 25 && t < 45);
  const eyesClosed = t >= 58 && t < 66;
  return { facePresent, eyesClosed, headDown: false, brightness: 0.5 };
}

let demoPickupDone = -1;

function startSession() {
  if (session) return;
  // user-gesture-bound calls first (iOS permission prompts / audio unlock)
  // Phone pick-up detection is opt-in: leaving the app is already caught, and the motion
  // sensor adds false alarms plus an extra iOS permission prompt.
  const usePickup = settings.mode === 'study' && settings.pickup === true;
  const motionPerm = usePickup ? requestMotionPermission() : Promise.resolve(false);
  unlockAudio();
  sound?.resume();
  wakeLock.acquire();

  clearInterval(setupTimer);
  setupTimer = null;
  setupToken++; // invalidate pending setup async work, but keep media alive

  if (stream && settings.mode === 'study') {
    const sv = el('session-video');
    attachVideo(sv, stream);
    face?.setVideo(sv);
    face?.setCanvas(null);
    if (face) {
      face.eager = false;
      face.perf.reset();
    }
    const setupV = el('setup-video');
    if (setupV) setupV.srcObject = null;
  }

  goalToastShown = false;
  demoPickupDone = -1;
  session = new FocusSession({
    mode: settings.mode,
    strict: settings.strict,
    goalMin: settings.goalMin,
    clock,
    onState: (state) => renderState(state),
    onWarn: (type, kind) => warn(type, kind),
    onWarnClear: () => hideAlert(),
    onStreakBroken: () => toast(COPY.toast?.streakBroken || '연속 기록이 끊겼어요.', 3500),
  });
  setText('session-mode-label', COPY.modeLabel?.[settings.mode] || settings.mode);
  setPauseButton(false);
  session.start();

  if (usePickup) {
    motion = new MotionWatcher();
    motionPerm.then((ok) => {
      if (ok && session && motion) motion.start((info) => session?.pickup(info));
    });
  }
  unsubVisibility = onVisibilityChange((hidden) => {
    session?.setHidden(hidden);
    if (hidden) saveDraft();
    else {
      updateSessionUI();
      recoverMedia();
    }
  });

  show('screen-session');
  updateSessionUI();
  perfBaselineMs = null;
  thermalSaver = false;
  applyPowerProfile();
  setupDebugLine();
  blackout.arm();
  sessionTimer = setTimeout(sessionTick, TICK_MS);
  uiTimer = setInterval(uiTick, UI_TICK_MS);
  draftTimer = setInterval(saveDraft, DRAFT_EVERY_MS);
}

/* Crash recovery: the running session is autosaved; if the page dies (tab killed,
 * phone rebooted) it is filed as a finished session on the next launch. */
const DRAFT_KEY = 'jkb.draft';
const DRAFT_EVERY_MS = 30000;
let draftTimer = null;
function saveDraft() {
  if (!session) return;
  try {
    const d = session.draft();
    if (d && d.totalMs >= 1000) localStorage.setItem(DRAFT_KEY, JSON.stringify(d));
  } catch {
    /* storage full / unavailable: nothing to do */
  }
}
function clearDraft() {
  try {
    localStorage.removeItem(DRAFT_KEY);
  } catch {
    /* ignore */
  }
}
function recoverDraft() {
  let d = null;
  try {
    d = JSON.parse(localStorage.getItem(DRAFT_KEY) || 'null');
  } catch {
    d = null;
  }
  clearDraft();
  if (!d || !d.id || !(d.totalMs >= 1000)) return;
  if (loadSessions().some((x) => x.id === d.id)) return;
  delete d.draft;
  if (saveSession(d)) toast('지난번에 중간에 끊긴 세션을 거기까지 저장해 뒀어요.', 4000);
}

/* A locked screen (or iOS backgrounding) can end the camera/mic tracks. When we come
 * back, restart capture instead of silently counting a black frame as "away". */
let recovering = false;
async function recoverMedia() {
  if (DEMO || !session || recovering) return;
  const dead = !stream || stream.getTracks().every((t) => t.readyState === 'ended');
  if (!dead) return;
  recovering = true;
  try {
    const md = navigator.mediaDevices;
    if (settings.mode === 'study') {
      const s = await md.getUserMedia({ video: videoConstraints(powerProfile), audio: false });
      if (!session) return s.getTracks().forEach((t) => t.stop());
      stream = s;
      const sv = el('session-video');
      await attachVideo(sv, s);
      face?.setVideo(sv);
    } else {
      const s = await md.getUserMedia(AUDIO_CONSTRAINTS);
      if (!session) return s.getTracks().forEach((t) => t.stop());
      stream = s;
      sound?.stop();
      sound = new SoundWatcher();
      await sound.start(s);
    }
    toast('카메라·마이크를 다시 켰어요.', 2200);
  } catch (e) {
    console.warn('[app] media recovery failed', e);
    showAlert('mediaLost');
  } finally {
    recovering = false;
  }
}

/** Delay until the next sensing tick: adaptive in study mode (see vision.js). */
function nextTickDelay() {
  if (DEMO) return TICK_MS;
  const P = POWER_PROFILES[powerProfile] || POWER_PROFILES.balanced;
  if (settings.mode === 'study') {
    if (!face || session?.paused) return 1000;
    return face.nextDelay();
  }
  return session?.paused ? 1000 : P.practiceMs;
}

/** 1 Hz display refresh (cheap; sensing runs on its own adaptive timer). */
function uiTick() {
  if (!session) return;
  session.feed(null);
  if (blackout.active) blackout.render(session.snapshot());
  else updateSessionUI();
  updateDebugLine();
  thermalCheck();
}

/** auto profile: if inference becomes >2.5x slower than at session start, the SoC is
 * probably thermally throttling — fall back to the saver cadence for this session. */
function thermalCheck() {
  if (!face || settings.power !== 'auto' || thermalSaver) return;
  const snap = face.perf.snapshot();
  const ms = snap.avgMs.detector ?? snap.avgMs.landmarker;
  if (ms == null || snap.windowSec < 60) return;
  if (perfBaselineMs == null) {
    perfBaselineMs = ms;
    return;
  }
  if (ms > perfBaselineMs * 2.5 && ms > 8) {
    thermalSaver = true;
    applyPowerProfile();
    console.info('[app] inference slowed down (%sms → %sms): switching to saver', perfBaselineMs, ms);
  }
}

function sessionTick() {
  if (!session) return;
  sessionTimer = setTimeout(sessionTick, nextTickDelay());
  let obs = null;
  if (DEMO) {
    const elapsed = clock() - session.startedAt;
    obs = demoObservation(elapsed);
    const loop = Math.floor(elapsed / 90000);
    if (settings.mode === 'study' && (elapsed / 1000) % 90 >= 75 && demoPickupDone !== loop) {
      demoPickupDone = loop;
      session.pickup({ sinceMs: 3000 });
    }
  } else if (session.paused || document.hidden) {
    obs = null; // nothing to watch: skip all camera/mic work
  } else if (settings.mode === 'study' && face) {
    const o = face.analyze();
    obs = o.ready ? o : null;
  } else if (settings.mode === 'practice' && sound) {
    obs = sound.sample();
  }
  session.feed(obs);
  if (!blackout.active) updateSessionUI();
}

/* ------------------------------------------------------------------ */
/* "Screen off" substitute + debug line                                */
/* ------------------------------------------------------------------ */
// The OS screen must stay on (a locked screen stops the camera), so after 30s
// without a touch we show pure black (OLED pixels off) with one tiny dim line,
// hide the camera preview and pause CSS animations so the compositor can idle.
// Any tap wakes it. Built in JS so it needs no markup.
const blackout = {
  active: false,
  node: null,
  timer: null,
  paused: [],
  lastText: '',
  armed: false,
  _onAny: null,
  arm() {
    this.armed = true;
    if (!this._onAny) {
      this._onAny = (e) => {
        if (this.armed && !this.active) this.kick();
        else if (this.active && e.type === 'keydown') {
          this.wake();
          this.kick();
        }
      };
      ['pointerdown', 'keydown', 'touchstart'].forEach((ev) => document.addEventListener(ev, this._onAny, { passive: true, capture: true }));
    }
    this.kick();
  },
  disarm() {
    this.armed = false;
    clearTimeout(this.timer);
    this.wake();
  },
  /** restart the idle countdown */
  kick() {
    clearTimeout(this.timer);
    if (!this.armed) return;
    this.timer = setTimeout(() => this.enter(), BLACKOUT_IDLE_MS);
  },
  enabled() {
    const P = POWER_PROFILES[powerProfile] || POWER_PROFILES.balanced;
    return P.blackout && !DEBUG && currentScreen === 'screen-session' && !el('alert-overlay')?.classList.contains('show');
  },
  enter() {
    if (!this.armed || this.active || !session) return;
    if (!this.enabled()) {
      this.kick();
      return;
    }
    if (!this.node) {
      const n = document.createElement('div');
      n.id = 'jkb-blackout';
      n.setAttribute('role', 'button');
      n.setAttribute('aria-label', '화면 켜기');
      n.style.cssText =
        'position:fixed;inset:0;z-index:2147483000;background:#000;cursor:pointer;' +
        'touch-action:manipulation;-webkit-tap-highlight-color:transparent;';
      const t = document.createElement('span');
      t.style.cssText =
        'position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);' +
        'font:500 13px/1 system-ui,sans-serif;color:#2e2e2e;letter-spacing:.04em;white-space:nowrap;';
      n.appendChild(t);
      // wake on click (not pointerdown) so the same tap can't land on a button underneath
      n.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.wake();
        this.kick();
      });
      document.body.appendChild(n);
      this.node = n;
    }
    this.active = true;
    this.lastText = '';
    this.node.hidden = false;
    this.node.style.display = 'block';
    const v = el('session-video');
    if (v) v.style.visibility = 'hidden';
    try {
      this.paused = document.getAnimations().filter((a) => a.playState === 'running');
      this.paused.forEach((a) => a.pause());
    } catch {
      this.paused = [];
    }
    if (session) this.render(session.snapshot());
  },
  wake() {
    if (!this.active) return;
    this.active = false;
    if (this.node) this.node.style.display = 'none';
    const v = el('session-video');
    if (v) v.style.visibility = '';
    this.paused.forEach((a) => {
      try {
        a.play();
      } catch {
        /* ignore */
      }
    });
    this.paused = [];
    updateSessionUI();
  },
  /** tiny dim "42분 · 집중" — repainted only when the minute or state changes */
  render(snap) {
    if (!this.node) return;
    const label = COPY.stateLabel?.[snap.state] || snap.state;
    const text = `${formatDuration(snap.focusMs)} · ${label}`;
    if (text === this.lastText) return;
    this.lastText = text;
    const t = this.node.firstChild;
    t.textContent = text;
    // nudge position a little each update so no pixel stays lit for hours (OLED)
    const dx = Math.round((Math.random() - 0.5) * 120);
    const dy = Math.round((Math.random() - 0.5) * 200);
    t.style.transform = `translate(calc(-50% + ${dx}px), calc(-50% + ${dy}px))`;
  },
};

let debugNode = null;
function setupDebugLine() {
  if (!DEBUG || debugNode) return;
  debugNode = document.createElement('div');
  debugNode.id = 'jkb-debug';
  debugNode.style.cssText =
    'position:absolute;left:8px;right:8px;bottom:4px;z-index:5;font:10px/1.3 ui-monospace,monospace;' +
    'color:#7a7a7a;pointer-events:none;white-space:pre-wrap;';
  el('screen-session')?.appendChild(debugNode);
}
function updateDebugLine() {
  if (!debugNode) return;
  const p = perfInfo();
  const f = p.vision;
  const b = p.battery;
  const bat = b.supported ? `${Math.round(b.level * 100)}%${b.charging ? '⚡' : ''}` : 'n/a';
  debugNode.textContent = f
    ? `${p.profile}${p.thermalSaver ? '(hot)' : ''} ${f.mode} next ${f.nextDelayMs}ms | inf/min ${f.inferencesPerMin} ` +
      `det ${f.perMin.detector || 0}×${f.avgMs.detector ?? '-'}ms lm ${f.perMin.landmarker || 0}×${f.avgMs.landmarker ?? '-'}ms ` +
      `px ${f.perMin.sample || 0}×${f.avgMs.sample ?? '-'}ms | bat ${bat}`
    : `${p.profile} ${settings.mode} tick ${nextTickDelay()}ms | bat ${bat}`;
}

function perfInfo() {
  const track = stream?.getVideoTracks?.()[0];
  let capture = null;
  try {
    const st = track?.getSettings?.();
    if (st) capture = { width: st.width, height: st.height, frameRate: st.frameRate };
  } catch {
    /* ignore */
  }
  return {
    setting: settings.power,
    profile: powerProfile,
    thermalSaver,
    battery: { ...battery.state },
    capture,
    blackout: blackout.active,
    vision: face ? face.perfSnapshot() : null,
  };
}

function renderState(state) {
  const badge = el('session-state');
  if (!badge) return;
  badge.dataset.state = state;
  badge.textContent = COPY.stateLabel?.[state] || state;
}

function updateSessionUI() {
  if (!session) return;
  const snap = session.snapshot();
  setText('session-focus-time', formatClock(snap.focusMs));
  setText('session-total-time', formatClock(snap.totalMs));
  setVar('session-goal-progress', '--p', snap.goalProgress.toFixed(4));
  renderState(snap.state);
  if (!goalToastShown && snap.goalProgress >= 1) {
    goalToastShown = true;
    toast(COPY.toast?.goalReached || '목표 달성!', 3500);
  }
}

function setPauseButton(paused) {
  const b = el('btn-session-pause');
  if (!b) return;
  b.setAttribute('aria-pressed', String(paused));
  b.classList.toggle('is-paused', paused);
  if (!b.firstElementChild) b.textContent = paused ? '다시 시작' : '잠깐 쉬기';
}

function togglePause() {
  if (!session) return;
  const paused = session.togglePause();
  setPauseButton(paused);
  // a disabled track delivers no frames to decode/composite during the break
  stream?.getVideoTracks?.().forEach((t) => {
    t.enabled = !paused;
  });
  hideAlert();
  toast(paused ? COPY.toast?.paused || '일시정지' : COPY.toast?.resumed || '다시 시작', 1800);
  updateSessionUI();
}

function finishSession() {
  if (!session) return null;
  clearTimeout(sessionTimer);
  sessionTimer = null;
  clearInterval(uiTimer);
  uiTimer = null;
  clearInterval(draftTimer);
  draftTimer = null;
  blackout.disarm();
  const result = session.end();
  session = null;
  motion?.stop();
  motion = null;
  unsubVisibility?.();
  unsubVisibility = null;
  wakeLock.release();
  hideAlert();
  teardownMedia();
  clearDraft();
  if (result && result.totalMs >= 1000) {
    if (!saveSession(result)) toast('저장 공간이 부족해 기록을 저장하지 못했어요.', 3500);
  }
  lastResult = result;
  return result;
}

function endSession() {
  const result = finishSession();
  if (!result) return;
  renderReport(result);
  show('screen-report');
}

/* ------------------------------------------------------------------ */
/* Report                                                              */
/* ------------------------------------------------------------------ */
function renderReport(r) {
  const percent = r.totalMs > 0 ? Math.round((r.focusMs / r.totalMs) * 100) : 0;
  setText('report-focus', formatDuration(r.focusMs));
  setText('report-total', formatDuration(r.totalMs));
  setText('report-percent', `${percent}%`);
  setText('report-message', COPY.reportMessage ? COPY.reportMessage(percent) : '');

  const tl = el('report-timeline');
  if (tl) {
    tl.textContent = '';
    const span = r.segments.reduce((a, s) => a + (s.endMs - s.startMs), 0) || 1;
    for (const s of r.segments) {
      const w = (s.endMs - s.startMs) / span;
      if (w <= 0) continue;
      const i = document.createElement('i');
      i.className = 'seg';
      i.dataset.state = s.state;
      i.style.setProperty('--w', w.toFixed(4));
      i.title = `${COPY.stateLabel?.[s.state] || s.state} ${formatDuration(s.endMs - s.startMs)}`;
      tl.appendChild(i);
    }
  }

  const ul = el('report-events');
  if (ul) {
    ul.textContent = '';
    for (const e of r.events) {
      const li = document.createElement('li');
      li.dataset.type = e.type;
      const label = COPY.eventLabel?.[e.type] || EVENT_LABEL[e.type] || COPY.stateLabel?.[e.type] || e.type;
      li.textContent = `${formatHM(e.at)} ${label} ${formatDuration(e.durMs)}`;
      ul.appendChild(li);
    }
  }
}

async function shareReport() {
  const r = lastResult;
  if (!r) return;
  const percent = r.totalMs > 0 ? Math.round((r.focusMs / r.totalMs) * 100) : 0;
  const text = COPY.shareText
    ? COPY.shareText({ mode: r.mode, focusMs: r.focusMs, totalMs: r.totalMs, percent, date: r.startedAt })
    : `${formatDuration(r.focusMs)} / ${formatDuration(r.totalMs)} (${percent}%)`;
  if (navigator.share) {
    try {
      await navigator.share({ title: COPY.appName || '지켜봄', text });
      toast(COPY.toast?.shared || '공유했어요!');
      return;
    } catch (err) {
      if (err?.name === 'AbortError') return; // user cancelled
    }
  }
  if (await copyText(text)) toast(COPY.toast?.copied || '복사했어요.');
  else toast('공유할 수 없어요. 화면을 캡처해 주세요.');
}

async function copyText(text) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fall through */
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;top:-1000px;opacity:0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------------ */
/* Wiring                                                              */
/* ------------------------------------------------------------------ */
function on(id, ev, fn) {
  const n = el(id);
  if (n) n.addEventListener(ev, fn);
}

function goHome() {
  renderHome();
  show('screen-home');
}

on('btn-start', 'click', () => {
  settings = withPower(loadSettings());
  renderModeScreen();
  show('screen-mode');
});
on('btn-history', 'click', () => {
  renderHistory();
  show('screen-history');
});
on('btn-history-back', 'click', goHome);
on('btn-mode-back', 'click', goHome);

$$('#screen-mode [data-mode]').forEach((b) =>
  b.addEventListener('click', () => {
    settings = withPower(saveSettings({ mode: b.dataset.mode }));
    document.body.dataset.mode = settings.mode;
    renderModeScreen();
  }),
);
$$('#screen-mode [data-strict]').forEach((b) =>
  b.addEventListener('click', () => {
    settings = withPower(saveSettings({ strict: b.dataset.strict }));
    renderModeScreen();
  }),
);
$$('#screen-mode [data-power]').forEach((b) =>
  b.addEventListener('click', () => {
    settings = withPower(saveSettings({ power: b.dataset.power }));
    thermalSaver = false;
    applyPowerProfile();
    renderModeScreen();
  }),
);
on('input-goal', 'change', () => {
  settings = withPower(saveSettings({ goalMin: readGoal() }));
  renderModeScreen();
});
on('btn-mode-next', 'click', () => {
  settings = withPower(saveSettings({ goalMin: readGoal() }));
  enterSetup();
});

on('btn-setup-back', 'click', () => {
  teardownMedia();
  renderModeScreen();
  show('screen-mode');
});
on('btn-setup-go', 'click', () => {
  if (!setupReady) {
    // allowed, but let the user know detection may be off
    const msg = settings.mode === 'study' ? COPY.setupStatus?.noFace : '소리를 아직 못 들었어요. 그래도 시작할게요.';
    if (msg) toast(msg, 2200);
  }
  startSession();
});

on('btn-session-pause', 'click', togglePause);
on('btn-session-end', 'click', endSession);
on('btn-alert-dismiss', 'click', () => {
  const wasMediaLost = el('alert-overlay')?.dataset.type === 'mediaLost';
  hideAlert();
  if (wasMediaLost) recoverMedia();
});

on('btn-report-share', 'click', shareReport);
on('btn-report-done', 'click', goHome);

// Page going away mid-session: autosave. If it comes back from the back/forward cache the
// session simply continues; if it is really gone, recoverDraft() files it on next launch.
window.addEventListener('pagehide', () => {
  if (session) saveDraft();
  else teardownMedia();
});
recoverDraft();

window.addEventListener('error', (e) => console.error('[app] error', e.message));
window.addEventListener('unhandledrejection', (e) => console.warn('[app] unhandled', e.reason));

// Service worker (ignore failures).
if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  navigator.serviceWorker.register('./sw.js').catch(() => {});
}

renderModeScreen();
renderHome();

// Test/debug hook.
window.__jkb = {
  get session() {
    return session;
  },
  get lastResult() {
    return lastResult;
  },
  demo: DEMO,
  /** perf meter: model inferences/min, avg ms per tier, profile, capture settings */
  get perf() {
    return perfInfo();
  },
  blackout,
};
