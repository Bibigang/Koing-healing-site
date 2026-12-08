// store.js — progress, spaced repetition (Leitner boxes), streak and settings in localStorage.

const KEY = 'rg.v1';
const DAY = 86400000;
// days until the next review for box 1..5
const INTERVAL = [0, 1, 2, 4, 8, 16];

const DEFAULT = {
  cards: {}, // phraseId -> { box, due (day number), seen, wrong }
  stations: {}, // stationId -> { stars, learned }
  xp: 0,
  streak: { last: null, count: 0 },
  settings: { pron: true, ko: true, ruText: true, rate: 0.9 },
};

export const today = (t = Date.now()) => {
  const d = new Date(t);
  return Math.floor((Date.UTC(d.getFullYear(), d.getMonth(), d.getDate())) / DAY);
};

let state = load();

function load() {
  try {
    const s = JSON.parse(localStorage.getItem(KEY) || 'null');
    if (s && typeof s === 'object') {
      return { ...DEFAULT, ...s, settings: { ...DEFAULT.settings, ...(s.settings || {}) }, streak: { ...DEFAULT.streak, ...(s.streak || {}) } };
    }
  } catch {
    /* corrupt → start fresh */
  }
  return structuredClone(DEFAULT);
}

function save() {
  try {
    localStorage.setItem(KEY, JSON.stringify(state));
  } catch {
    /* storage full / private mode */
  }
}

export const get = () => state;

export function setSetting(k, v) {
  state.settings[k] = v;
  save();
}

/** Mark that the user practised today (updates the streak). */
export function touchStreak() {
  const t = today();
  const s = state.streak;
  if (s.last === t) return;
  s.count = s.last === t - 1 ? s.count + 1 : 1;
  s.last = t;
  save();
}

export function streakCount() {
  const s = state.streak;
  return s.last === today() || s.last === today() - 1 ? s.count : 0;
}

/** Add phrases to the review deck (first time only). */
export function addCards(ids) {
  for (const id of ids) {
    if (!state.cards[id]) state.cards[id] = { box: 1, due: today() + 1, seen: 0, wrong: 0 };
  }
  save();
}

/** Record an answer. Right → next box; wrong → back to box 1, due today. */
export function grade(id, ok) {
  const c = state.cards[id] || (state.cards[id] = { box: 1, due: today(), seen: 0, wrong: 0 });
  c.seen++;
  if (ok) {
    c.box = Math.min(5, c.box + 1);
    c.due = today() + INTERVAL[c.box];
  } else {
    c.wrong++;
    c.box = 1;
    c.due = today();
  }
  save();
}

export function dueIds(limit = 12) {
  const t = today();
  return Object.entries(state.cards)
    .filter(([, c]) => c.due <= t)
    .sort((a, b) => a[1].box - b[1].box || a[1].due - b[1].due)
    .slice(0, limit)
    .map(([id]) => id);
}

export function knownCount() {
  return Object.values(state.cards).filter((c) => c.box >= 3).length;
}

export function stationResult(id) {
  return state.stations[id] || { stars: 0, learned: false };
}

export function setStation(id, patch) {
  state.stations[id] = { ...stationResult(id), ...patch };
  save();
}

export function addXp(n) {
  state.xp += n;
  save();
}

export function resetAll() {
  state = structuredClone(DEFAULT);
  save();
}
