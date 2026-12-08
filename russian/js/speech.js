// speech.js — Russian text-to-speech + optional speech recognition, and answer matching.

/** Remove stress marks (U+0301) — they confuse TTS and must not affect matching. */
export const plain = (s) => s.normalize('NFD').replace(/́/g, '').normalize('NFC');

/** Normalised form for comparing spoken/typed answers. */
export function norm(s) {
  return plain(s)
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[.,!?;:«»"—–-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function lev(a, b) {
  const m = a.length;
  const n = b.length;
  if (!m) return n;
  if (!n) return m;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[n];
}

/** 0..1 similarity between two Russian strings (after normalisation). */
export function similarity(a, b) {
  const x = norm(a);
  const y = norm(b);
  if (!x && !y) return 1;
  return 1 - lev(x, y) / Math.max(x.length, y.length);
}

/* ---------------- TTS ---------------- */
let voice = null;
function pickVoice() {
  if (!('speechSynthesis' in window)) return;
  const vs = speechSynthesis.getVoices();
  // prefer a local (offline) ru voice, then any ru voice
  voice = vs.find((v) => /^ru/i.test(v.lang) && v.localService) || vs.find((v) => /^ru/i.test(v.lang)) || null;
}
if ('speechSynthesis' in window) {
  pickVoice();
  speechSynthesis.addEventListener?.('voiceschanged', pickVoice);
}

export const canSpeak = () => 'speechSynthesis' in window;
export const hasRuVoice = () => {
  if (!voice) pickVoice();
  return !!voice;
};

/** Speak Russian. Resolves when finished (or after a safety timeout). */
export function speak(text, rate = 0.9) {
  return new Promise((resolve) => {
    if (!canSpeak()) return resolve();
    let done = false;
    const finish = () => {
      if (!done) {
        done = true;
        resolve();
      }
    };
    // never reject: a speech failure must not freeze the game
    setTimeout(finish, 1500 + plain(text).length * 160);
    try {
      speechSynthesis.cancel();
      const u = new SpeechSynthesisUtterance(plain(text));
      u.lang = 'ru-RU';
      try {
        if (voice) u.voice = voice;
      } catch {
        /* keep lang-only */
      }
      u.rate = rate;
      u.onend = finish;
      u.onerror = finish;
      speechSynthesis.speak(u);
    } catch {
      finish();
    }
  });
}

export function stopSpeaking() {
  if (canSpeak()) speechSynthesis.cancel();
}

/* ---------------- Speech recognition ---------------- */
const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
export const canListen = !!SR;

/** Listen once in Russian. Resolves to a list of candidate transcripts (may be empty). */
export function listen({ timeoutMs = 7000 } = {}) {
  return new Promise((resolve, reject) => {
    if (!SR) return reject(new Error('unsupported'));
    const r = new SR();
    r.lang = 'ru-RU';
    r.interimResults = false;
    r.maxAlternatives = 5;
    r.continuous = false;
    let out = null;
    const timer = setTimeout(() => {
      try {
        r.abort();
      } catch {
        /* ignore */
      }
      resolve(out || []); // some browsers never fire onend without a mic: don't hang
    }, timeoutMs);
    r.onresult = (e) => {
      out = [...e.results[0]].map((a) => a.transcript);
    };
    r.onerror = (e) => {
      clearTimeout(timer);
      if (e.error === 'no-speech' || e.error === 'aborted') resolve([]);
      else reject(new Error(e.error));
    };
    r.onend = () => {
      clearTimeout(timer);
      resolve(out || []);
    };
    try {
      r.start();
    } catch (e) {
      clearTimeout(timer);
      reject(e);
    }
  });
}

/* ---------------- Loose matching for non-Russian transcripts ---------------- */
// Some recognisers (Claude dictation) only hear Korean or English. Russian said aloud then comes back
// as Hangul or Latin letters, so compare by sound: Hangul against the phrase's Korean pronunciation,
// Latin against a transliteration of the Russian.
const JAMO_FOLD = { 'ᄁ': 'ᄀ', 'ᄄ': 'ᄃ', 'ᄈ': 'ᄇ', 'ᄊ': 'ᄉ', 'ᄍ': 'ᄌ', 'ᅢ': 'ᅦ', 'ᅤ': 'ᅨ', 'ᆩ': 'ᆨ', 'ᆻ': 'ᆺ' };
const jamo = (s) => [...s.replace(/[^가-힣]/g, '').normalize('NFD')].map((c) => JAMO_FOLD[c] || c).join('');
const LAT = { а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ж: 'zh', з: 'z', и: 'i', й: 'i', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f', х: 'h', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'sh', ъ: '', ы: 'i', ь: '', э: 'e', ю: 'yu', я: 'ya' };
const latin = (s) => s.toLowerCase().replace(/[^a-z]/g, '').replace(/y/g, 'i').replace(/kh/g, 'h').replace(/c(?!h)/g, 'k').replace(/w/g, 'v');
const ratio = (x, y) => (!x || !y ? 0 : 1 - lev(x, y) / Math.max(x.length, y.length));

/** 0..1 how much `heard` sounds like the phrase, whatever script it came back in. */
export function soundsLike(heard, ru, pr = '') {
  if (/[Ѐ-ӿ]/.test(heard)) return similarity(heard, ru);
  if (/[가-힣]/.test(heard)) return ratio(jamo(heard), jamo(pr));
  return ratio(latin(heard), latin([...norm(ru)].map((c) => LAT[c] ?? c).join('')));
}
