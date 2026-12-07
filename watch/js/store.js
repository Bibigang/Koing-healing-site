// store.js — localStorage persistence + stats (streak, today, last 7 days)
const KEY_SESSIONS = 'jkb.sessions';
const KEY_SETTINGS = 'jkb.settings';
const STREAK_MIN_MS = 10 * 60 * 1000; // a day counts if it has a session with >= 10min focus
const MAX_SESSIONS = 500;

export const DEFAULT_SETTINGS = { mode: 'study', strict: 'normal', goalMin: 60 };

function readJSON(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    const v = JSON.parse(raw);
    return v ?? fallback;
  } catch {
    return fallback;
  }
}

function writeJSON(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

export function loadSessions() {
  const list = readJSON(KEY_SESSIONS, []);
  return Array.isArray(list) ? list.filter((s) => s && typeof s.startedAt === 'number') : [];
}

/** Append (or replace by id) a session. Returns true on success. */
export function saveSession(session) {
  const list = loadSessions().filter((s) => s.id !== session.id);
  list.push(session);
  list.sort((a, b) => a.startedAt - b.startedAt);
  while (list.length > MAX_SESSIONS) list.shift();
  return writeJSON(KEY_SESSIONS, list);
}

export function loadSettings() {
  const s = readJSON(KEY_SETTINGS, {});
  const out = { ...DEFAULT_SETTINGS, ...(s && typeof s === 'object' ? s : {}) };
  if (!['study', 'practice'].includes(out.mode)) out.mode = DEFAULT_SETTINGS.mode;
  if (!['mild', 'normal', 'hard'].includes(out.strict)) out.strict = DEFAULT_SETTINGS.strict;
  const g = Number(out.goalMin);
  out.goalMin = Number.isFinite(g) && g > 0 ? Math.min(Math.round(g), 24 * 60) : DEFAULT_SETTINGS.goalMin;
  return out;
}

export function saveSettings(patch) {
  const next = { ...loadSettings(), ...patch };
  writeJSON(KEY_SETTINGS, next);
  return loadSettings();
}

/** Local-date key "YYYY-MM-DD". */
export function dayKey(ts) {
  const d = new Date(ts);
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${m}-${day}`;
}

function startOfDay(ts) {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function addDays(ts, n) {
  const d = new Date(ts);
  d.setDate(d.getDate() + n);
  return d.getTime();
}

export function sumFocusOnDay(sessions, ts) {
  const key = dayKey(ts);
  return sessions.reduce((acc, s) => (dayKey(s.startedAt) === key ? acc + (s.focusMs || 0) : acc), 0);
}

export function todayFocusMs(sessions = loadSessions(), now = Date.now()) {
  return sumFocusOnDay(sessions, now);
}

/**
 * Consecutive days (ending today, or yesterday if today has nothing yet) that
 * contain at least one session with focusMs >= 10min. A session flagged
 * `streakBroken` (hard mode) resets the chain: only sessions that started
 * after it ended count.
 */
export function calcStreak(sessions = loadSessions(), now = Date.now()) {
  const brokenAt = sessions.reduce(
    (m, s) => (s.streakBroken ? Math.max(m, s.endedAt || s.startedAt) : m),
    -Infinity,
  );
  const days = new Set(
    sessions
      .filter((s) => (s.focusMs || 0) >= STREAK_MIN_MS && s.startedAt >= brokenAt)
      .map((s) => dayKey(s.startedAt)),
  );
  let cursor = startOfDay(now);
  if (!days.has(dayKey(cursor))) cursor = addDays(cursor, -1); // today not done yet: streak still alive
  let streak = 0;
  while (days.has(dayKey(cursor))) {
    streak += 1;
    cursor = addDays(cursor, -1);
  }
  return streak;
}

/** Last 7 days (oldest first, today last): [{key, date (ts), weekday 0-6, focusMs}] */
export function lastNDays(n = 7, sessions = loadSessions(), now = Date.now()) {
  const out = [];
  const today = startOfDay(now);
  for (let i = n - 1; i >= 0; i--) {
    const ts = addDays(today, -i);
    out.push({ key: dayKey(ts), date: ts, weekday: new Date(ts).getDay(), focusMs: sumFocusOnDay(sessions, ts) });
  }
  return out;
}

export function last7Days(sessions, now) {
  return lastNDays(7, sessions, now);
}

export function newId() {
  return `s${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
}
