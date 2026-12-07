# 지켜봄 (Jikyeobom) — Team Contract (source of truth)

Product: a phone web app (PWA). User props the phone on a stand; it watches via camera/mic
and counts only *real* focus time. Everything runs on-device; no video/audio ever leaves the phone.
Served statically at `/watch/` (Vercel, no build step). Vanilla HTML/CSS/JS ES modules only.
Korean UI. Mobile-first portrait (360–430px wide), must also not break on desktop.

## Decisions (final — do not ask the user)
- Modes: `study` (camera: presence, drowsiness, + phone pick-up via devicemotion, + leaving the app via visibilitychange)
         `practice` (mic: counts time when instrument/voice practice sound is present; silence = not counted)
- Strictness: `mild` (record only) | `normal` (warn: vibrate+beep after 30s absence, pause timer) | `hard` (also break streak on >5min absence)
- Storage: localStorage only. Accountability sharing = generate a text summary + Web Share API (no backend).
- Vision: MediaPipe Tasks Vision FaceLandmarker via CDN
  `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14` (wasm from `/wasm`),
  model `https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task`.
  Analysis cadence is adaptive per power profile (see POWER.md). If model fails to load → fallback: presence via simple frame-difference + skin-ish brightness; never crash.
- Audio: Web Audio AnalyserNode; RMS + spectral flatness heuristic. No ML model for MVP.

## File ownership (only edit your own files)
| Owner     | Files |
|-----------|-------|
| Planner   | `watch/docs/PRD.md`, `watch/js/copy.js` |
| Designer  | `watch/index.html`, `watch/styles.css`, `watch/manifest.webmanifest`, `watch/icons/*` , `watch/docs/DESIGN.md` |
| Engineer  | `watch/js/app.js`, `watch/js/vision.js`, `watch/js/audio.js`, `watch/js/sensors.js`, `watch/js/store.js`, `watch/js/session.js`, `watch/sw.js` |

## Screens (each is a `<section class="screen" id="...">`; exactly one has class `active`)
1. `screen-home` — today's focus time, streak, week mini-bar chart, start button, history link
2. `screen-mode` — pick mode (study/practice) + strictness + goal minutes
3. `screen-setup` — camera preview (study) or mic level meter (practice) with live "ready?" check
4. `screen-session` — dark, low-brightness watching screen: big focus timer, state badge, elapsed seated time, end button
5. `screen-report` — session result: pure focus vs total, focus %, timeline bar, events list, share + done buttons
6. `screen-history` — list of past sessions + weekly totals

## DOM ID contract (Designer must create these; Engineer must use only these)
Global: `#toast` (transient message), `#alert-overlay` (full-screen warning; child `#alert-text`, button `#btn-alert-dismiss`)
Home: `#home-today-focus` (text "1시간 23분"), `#home-streak` (number), `#home-week-chart` (empty container; Engineer fills with 7 `<div class="bar" style="--h:0.6"><span>월</span></div>`), `#btn-start`, `#btn-history`, `#home-goal-progress` (element w/ CSS var `--p` 0..1)
Mode: `[data-mode="study"]`, `[data-mode="practice"]` (buttons, selected gets class `selected`), `[data-strict="mild|normal|hard"]` (same), `#input-goal` (number input, minutes), `#btn-mode-next`, `#btn-mode-back`
Setup: `#setup-video` (`<video playsinline muted autoplay>`), `#setup-canvas` (overlay canvas), `#setup-mic-meter` (element w/ CSS var `--level` 0..1), `#setup-status` (text), `#setup-check` list items `[data-check="camera|face|light|mic|sound"]` that get class `ok` or `fail`, `#btn-setup-go`, `#btn-setup-back`. Elements only relevant to one mode have class `only-study` / `only-practice`; Engineer sets `data-mode` attribute on `<body>` and CSS hides the other.
Session: `#session-video` (hidden-ish small preview, `<video playsinline muted autoplay>`), `#session-focus-time` ("00:42:10"), `#session-total-time`, `#session-state` (badge; Engineer sets `data-state` = `focus|away|drowsy|phone|idle|paused` and text), `#session-mode-label`, `#session-goal-progress` (CSS var `--p`), `#btn-session-end`, `#btn-session-pause`
Report: `#report-focus`, `#report-total`, `#report-percent`, `#report-timeline` (Engineer fills with `<i class="seg" data-state="focus" style="--w:0.12"></i>` segments), `#report-events` (`<ul>`; Engineer appends `<li data-type="away">13:02 자리 이탈 2분</li>`), `#report-message` (encouraging line), `#btn-report-share`, `#btn-report-done`
History: `#history-list` (`<ul>`, Engineer appends `<li>` with `.h-date`, `.h-mode`, `.h-focus`, `.h-percent` spans), `#history-week-total`, `#btn-history-back`

States & colors (Designer defines CSS vars): focus=green, away=red, drowsy=amber, phone=purple, idle(practice silence)=gray, paused=gray.

## copy.js contract (Planner)
`export const COPY = { ... }` with at least keys:
`stateLabel: {focus, away, drowsy, phone, idle, paused}`, `alert: {away, drowsy, phone, leftApp}`,
`reportMessage: (percent) => string`, `setupStatus: {loadingModel, noCamera, noMic, noFace, tooDark, ready, listening}`,
`modeLabel: {study, practice}`, `shareText: (session) => string` where session = {mode, focusMs, totalMs, percent, date}.
`formatDuration(ms) => "1시간 23분"` also exported as named export.

## Session data shape (store.js)
`{ id, mode, strict, goalMin, startedAt, endedAt, focusMs, totalMs, segments:[{state, startMs, endMs}], events:[{type, at, durMs}] }`
localStorage key `jkb.sessions` (array), `jkb.settings`.
