// app.js — screens and game flow.
import { STATIONS, PHRASES } from './data.js';
import { speak, stopSpeaking, canSpeak, hasRuVoice, canListen, listen, similarity, soundsLike, norm } from './speech.js';
import * as store from './store.js';
import { plain } from './speech.js';

const $ = (s, r = document) => r.querySelector(s);
const el = (id) => document.getElementById(id);
const S = () => store.get().settings;

function h(tag, attrs = {}, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') n.className = v;
    else if (k === 'style') n.setAttribute('style', v);
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else n.setAttribute(k, v === true ? '' : v);
  }
  for (const c of kids.flat()) if (c != null && c !== false) n.append(c.nodeType ? c : String(c));
  return n;
}
const shuffle = (a) => {
  const x = [...a];
  for (let i = x.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [x[i], x[j]] = [x[j], x[i]];
  }
  return x;
};
// Device voices often spell Cyrillic letter by letter: use the Claude voice whenever it is available.
let claudeTts = null;
if (window.claude?.use) window.claude.use('tts').then((t) => (claudeTts = t)).catch(() => {});
// Inside the Claude page the browser blocks the microphone: Claude dictation hears for us there.
let claudeDict = null;
if (window.claude?.use) window.claude.use('dictation').then((d) => (claudeDict = d)).catch(() => {});

/** Listen through Claude dictation. Must be called straight from a click. Returns { done, stop }. */
function dictate(timeoutMs = 9000) {
  const d = claudeDict;
  let text = '';
  let settle;
  let quiet;
  const offs = [];
  const done = new Promise((resolve, reject) => {
    const finish = () => {
      clearTimeout(quiet);
      clearTimeout(hard);
      offs.forEach((f) => f());
      d.stop().catch(() => {}).finally(() => resolve(text.trim() ? [text.trim()] : []));
    };
    settle = finish;
    const hard = setTimeout(finish, timeoutMs);
    offs.push(d.onFinal(({ text: t }) => {
      text += t;
      clearTimeout(quiet);
      quiet = setTimeout(finish, 1200); // a short pause after a phrase ends the turn
    }));
    d.start({ language: 'ru' }).catch((e) => {
      clearTimeout(hard);
      offs.forEach((f) => f());
      if (e?.code === 'stopped') resolve(text.trim() ? [text.trim()] : []);
      else reject(e);
    });
  });
  return { done, stop: () => settle && settle() };
}
const micReady = () => !!claudeDict || canListen;
const say = (text, slow = false) => {
  const rate = slow ? 0.7 : S().rate;
  // Prefer the Claude voice: some laptops report a Russian voice yet still spell letters.
  if (claudeTts) return claudeTts.speak(plain(text), { language: 'ru', rate: Math.min(1.5, Math.max(0.7, rate)) }).catch(() => speak(text, slow ? 0.6 : rate));
  return speak(text, slow ? 0.6 : rate);
};

let toastTimer;
function toast(msg, ms = 2200) {
  const t = el('toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), ms);
}

function show(id) {
  stopSpeaking();
  document.querySelectorAll('.screen').forEach((s) => s.classList.toggle('active', s.id === `screen-${id}`));
  window.scrollTo(0, 0);
  if (id === 'map') renderMap();
}
document.addEventListener('click', (e) => {
  const go = e.target.closest('[data-go]');
  if (go) show(go.dataset.go);
  // hard mode: blurred NPC line reveals on tap
  const ru = e.target.closest('.msg.npc .msg-ru');
  if (ru) ru.classList.add('reveal');
});

function applySettingsClasses() {
  const s = S();
  document.body.classList.toggle('no-pron', !s.pron);
  document.body.classList.toggle('no-ko', !s.ko);
  document.body.classList.toggle('no-ru', !s.ruText);
}

/* ================================================================== */
/* MAP                                                                 */
/* ================================================================== */
function isUnlocked(i) {
  return i === 0 || store.stationResult(STATIONS[i - 1].id).stars > 0;
}

function stars(n, total = 3) {
  return h('span', { class: 'stars', 'aria-label': `별 ${n}개` }, ...Array.from({ length: total }, (_, i) => h('i', { class: i < n ? 'on' : '' })));
}

function renderMap() {
  el('stat-streak').textContent = store.streakCount();
  el('stat-known').textContent = store.knownCount();
  el('stat-xp').textContent = store.get().xp;

  const due = store.dueIds(99).length;
  el('btn-review').hidden = due === 0;
  el('review-count').textContent = due;

  const line = el('line');
  line.textContent = '';
  let nextFound = false;
  STATIONS.forEach((st, i) => {
    const r = store.stationResult(st.id);
    const open = isUnlocked(i);
    const isNext = open && !r.stars && !nextFound;
    if (isNext) nextFound = true;
    const next = STATIONS[i + 1];
    const li = h(
      'li',
      {
        class: `stop${r.stars ? ' done' : ''}${open ? '' : ' locked'}${isNext ? ' next' : ''}`,
        style: `--c:${st.color};--c2:${next ? next.color : st.color}`,
      },
      h(
        'button',
        { type: 'button', disabled: !open, onclick: () => openStation(st) },
        h('span', { class: 'stop-time' }, st.time),
        h('span', { class: 'stop-node', 'aria-hidden': 'true' }),
        h(
          'span',
          { class: 'stop-text' },
          h('span', { class: 'stop-ru ru' }, st.ru),
          h('span', { class: 'stop-ko' }, st.ko, isNext ? h('em', {}, '지금 여기') : null, !open ? h('em', { class: 'muted' }, '앞 역을 마치면 열려요') : null),
        ),
        r.stars ? stars(r.stars) : null,
      ),
    );
    line.append(li);
  });
}

el('btn-review').addEventListener('click', startReview);

/* ================================================================== */
/* LEARN                                                               */
/* ================================================================== */
let learn = null;

function openStation(st) {
  if (store.stationResult(st.id).learned) startTalk(st);
  else startLearn(st);
}

function startLearn(st) {
  learn = { st, i: 0 };
  el('learn-station').textContent = st.ru;
  el('learn-sub').textContent = `${st.ko} · 표현 익히기`;
  document.documentElement.style.setProperty('--station', st.color);
  show('learn');
  renderLearn();
}

function renderLearn() {
  const { st, i } = learn;
  const p = st.phrases[i];
  el('learn-count').textContent = `${i + 1} / ${st.phrases.length}`;
  el('learn-ru').textContent = p.ru;
  el('learn-pr').textContent = p.pr;
  el('learn-ko').textContent = p.ko;
  el('learn-prev').disabled = i === 0;
  el('learn-next').textContent = i === st.phrases.length - 1 ? '대화하러 가기' : '다음';
  const card = el('learn-card');
  card.classList.remove('in');
  void card.offsetWidth;
  card.classList.add('in');
  say(p.ru);
}

el('learn-play').addEventListener('click', () => say(learn.st.phrases[learn.i].ru));
el('learn-slow').addEventListener('click', () => say(learn.st.phrases[learn.i].ru, true));
el('learn-prev').addEventListener('click', () => {
  if (learn.i > 0) {
    learn.i--;
    renderLearn();
  }
});
el('learn-next').addEventListener('click', () => {
  const { st } = learn;
  if (learn.i < st.phrases.length - 1) {
    learn.i++;
    renderLearn();
    return;
  }
  store.setStation(st.id, { learned: true });
  store.addCards(st.phrases.map((p) => p.id));
  startTalk(st);
});

/* ================================================================== */
/* TALK                                                                */
/* ================================================================== */
let talk = null;

function modeFor(turnIndex) {
  const modes = ['choose', 'build', 'speak'];
  const m = modes[turnIndex % modes.length];
  return m === 'speak' && !micReady() ? 'choose' : m;
}

function startTalk(st) {
  talk = { st, turn: 0, mistakes: 0, wrongIds: new Set(), turnWrong: 0, busy: false };
  document.documentElement.style.setProperty('--station', st.color);
  el('talk-npc').textContent = st.npc.name;
  el('talk-npc-ko').textContent = st.npc.ko;
  el('chat').textContent = '';
  const dots = el('talk-dots');
  dots.textContent = '';
  st.dialog.forEach(() => dots.append(h('i')));
  show('talk');
  nextTurn();
}

function bubble(who, ru, ko, pr) {
  const b = h(
    'div',
    { class: `msg ${who}` },
    who === 'npc' ? h('button', { class: 'play mini', type: 'button', 'aria-label': '다시 듣기', onclick: () => say(ru) }, playIcon()) : null,
    h('div', { class: 'msg-body' }, h('p', { class: 'msg-ru ru' }, ru), pr ? h('p', { class: 'msg-pr pron' }, pr) : null, ko ? h('p', { class: 'msg-ko' }, ko) : null),
  );
  el('chat').append(b);
  scrollChat();
  return b;
}

/** Keep the newest message in view above the sticky answer panel. */
function scrollChat() {
  requestAnimationFrame(() => {
    const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
    window.scrollTo({ top: document.documentElement.scrollHeight, behavior: reduce ? 'auto' : 'smooth' });
  });
}

function playIcon() {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  s.setAttribute('viewBox', '0 0 24 24');
  s.setAttribute('aria-hidden', 'true');
  s.innerHTML = '<path d="M5 9v6h4l5 4V5L9 9H5z"/><path d="M17 8.5a5 5 0 010 7"/>';
  return s;
}

function updateDots() {
  [...el('talk-dots').children].forEach((d, i) => d.classList.toggle('on', i < talk.turn));
}

function nextTurn() {
  const { st, turn } = talk;
  updateDots();
  if (turn >= st.dialog.length) return finishTalk();
  const line = st.dialog[turn];
  talk.turnWrong = 0;
  bubble('npc', line.npc, line.ko);
  say(line.npc);
  renderAnswer(PHRASES[line.reply], modeFor(turn));
}

function renderAnswer(target, mode) {
  const body = el('answer-body');
  body.textContent = '';
  el('answer').dataset.mode = mode;
  el('answer-prompt').textContent = { choose: '알맞은 대답을 골라요', build: '단어를 순서대로 눌러 대답을 만들어요', speak: '소리 내어 말해 봐요' }[mode];
  el('btn-hint').onclick = () => {
    toast(`뜻: ${target.ko}`, 2600);
    if (mode !== 'speak') say(target.ru);
  };
  if (mode === 'choose') renderChoose(body, target);
  else if (mode === 'build') renderBuild(body, target, () => answered(target, true), () => answered(target, false));
  else renderSpeak(body, target);
  scrollChat(); // the answer panel changed height
}

function distractors(target, pool, n) {
  return shuffle(pool.filter((p) => p.id !== target.id && norm(p.ru) !== norm(target.ru))).slice(0, n);
}

function renderChoose(body, target) {
  const opts = shuffle([target, ...distractors(target, talk.st.phrases, 2)]);
  const list = h('div', { class: 'options' });
  for (const p of opts) {
    list.append(
      h(
        'button',
        {
          class: 'option',
          type: 'button',
          onclick: (e) => {
            if (p.id === target.id) answered(target, true);
            else {
              e.currentTarget.classList.add('wrong');
              e.currentTarget.disabled = true;
              answered(target, false);
            }
          },
        },
        h('span', { class: 'ru' }, p.ru),
        h('small', { class: 'pron' }, p.pr),
      ),
    );
  }
  body.append(list);
}

/** Word-tile sentence builder. Calls onRight / onWrong when the tray is full. */
function renderBuild(body, target, onRight, onWrong, extraPool = null) {
  const words = target.ru.split(' ');
  const pool = (extraPool || talk.st.phrases).filter((p) => p.id !== target.id);
  const targetNorm = new Set(words.map(norm));
  const extras = shuffle([...new Set(pool.flatMap((p) => p.ru.split(' ')))].filter((w) => !targetNorm.has(norm(w)))).slice(0, words.length > 3 ? 2 : 1);
  const tray = h('div', { class: 'tray', 'aria-label': '내 대답' });
  const bank = h('div', { class: 'bank' });
  const placed = [];

  const check = () => {
    if (placed.length !== words.length) return;
    const got = placed.map((b) => norm(b.dataset.w)).join(' ');
    if (got === norm(target.ru)) onRight();
    else {
      tray.classList.add('shake');
      setTimeout(() => {
        tray.classList.remove('shake');
        // send tiles back for another try
        placed.splice(0).forEach((b) => bank.append(b));
      }, 450);
      onWrong();
    }
  };

  shuffle([...words, ...extras]).forEach((w) => {
    const b = h('button', { class: 'tile ru', type: 'button', 'data-w': w }, w);
    b.addEventListener('click', () => {
      if (b.parentElement === bank) {
        tray.append(b);
        placed.push(b);
        check();
      } else {
        bank.append(b);
        placed.splice(placed.indexOf(b), 1);
      }
    });
    bank.append(b);
  });
  body.append(tray, bank);
}

function renderSpeak(body, target) {
  const heard = h('p', { class: 'heard' });
  const mic = h('button', { class: 'mic', type: 'button' }, h('span', {}, '눌러서 말하기'));
  let tries = 0;
  let current = null;
  mic.addEventListener('click', async () => {
    if (mic.classList.contains('on')) {
      current?.stop(); // second tap: done talking
      return;
    }
    mic.classList.add('on');
    mic.firstChild.textContent = '듣고 있어요… (다 말하면 한 번 더 누르기)';
    heard.textContent = '';
    try {
      current = claudeDict ? dictate() : null;
      const alts = current ? await current.done : await listen();
      const sc = (t) => soundsLike(t, target.ru, target.pr);
      const best = alts.reduce((a, t) => (sc(t) > sc(a) ? t : a), alts[0] || '');
      const cyr = /[\u0400-\u04FF]/.test(best);
      const score = best ? sc(best) : 0;
      tries++;
      if (score >= (cyr ? 0.7 : 0.55)) { // Korean/English transcripts of Russian are rough
        heard.textContent = `들은 말: ${best}`;
        answered(target, true);
      } else {
        heard.textContent = best ? `이렇게 들렸어요: ${best}` : '아무 말도 못 들었어요. 조금 더 크게 말해 볼까요?';
        answered(target, false, { soft: true });
      }
    } catch (e) {
      heard.textContent = e?.code === 'not_granted' ? '마이크 사용이 허용되지 않았어요. 고르기로 바꿀게요.' : '마이크를 쓸 수 없어요. 고르기로 바꿀게요.';
      setTimeout(() => renderAnswer(target, 'choose'), 900);
    } finally {
      current = null;
      mic.classList.remove('on');
      mic.firstChild.textContent = '다시 말하기';
    }
  });
  const skip = h('button', { class: 'link', type: 'button', onclick: () => renderAnswer(target, 'choose') }, '말하기 어려우면 고르기로');
  body.append(
    h('div', { class: 'say-this' }, h('button', { class: 'play mini', type: 'button', 'aria-label': '들어보기', onclick: () => say(target.ru) }, playIcon()), h('div', {}, h('p', { class: 'ru' }, target.ru), h('p', { class: 'pron' }, target.pr), h('p', { class: 'ko-line' }, target.ko))),
    mic,
    heard,
    skip,
  );
}

function answered(target, ok, { soft = false } = {}) {
  if (talk.busy) return;
  if (!ok) {
    talk.turnWrong++;
    talk.wrongIds.add(target.id);
    if (talk.turnWrong === 1) talk.mistakes++;
    if (!soft) {
      el('answer').classList.add('shake');
      setTimeout(() => el('answer').classList.remove('shake'), 450);
    }
    if (talk.turnWrong === 2) toast(`힌트 — ${target.ko}`, 2600);
    return;
  }
  talk.busy = true;
  if (talk.turnWrong === 0) store.addXp(10);
  el('answer-body').textContent = '';
  bubble('me', target.ru, S().ko ? target.ko : null);
  say(target.ru).then(() => {
    talk.turn++;
    talk.busy = false;
    nextTurn();
  });
}

function finishTalk() {
  const { st } = talk;
  el('answer-body').textContent = '';
  el('answer-prompt').textContent = '';
  bubble('npc', st.outro.ru, st.outro.ko);
  const starsN = talk.mistakes === 0 ? 3 : talk.mistakes <= 2 ? 2 : 1;
  for (const d of st.dialog) store.grade(d.reply, !talk.wrongIds.has(d.reply));
  const prev = store.stationResult(st.id).stars;
  store.setStation(st.id, { stars: Math.max(prev, starsN) });
  store.touchStreak();
  say(st.outro.ru).then(() => setTimeout(() => showResult(st, starsN), 400));
}

/* ================================================================== */
/* RESULT                                                              */
/* ================================================================== */
function showResult(st, n) {
  el('result-station').textContent = st.ru;
  const sw = el('result-stars');
  sw.textContent = '';
  sw.append(stars(n));
  el('result-title').textContent = n === 3 ? '완벽하게 도착!' : n === 2 ? '무사히 도착!' : '도착은 했어요';
  el('result-msg').textContent =
    n === 3 ? '한 번도 안 틀렸어요. 이 역 표현은 이제 내 거예요.' : n === 2 ? '조금 헤맸지만 대화는 다 통했어요. 틀린 표현은 복습에 넣어 뒀어요.' : '여러 번 헤맸어요. 틀린 표현은 오늘 복습에 다시 나와요.';
  const list = el('result-list');
  list.textContent = '';
  for (const d of st.dialog) {
    const p = PHRASES[d.reply];
    const wrong = talk.wrongIds.has(p.id);
    list.append(h('li', { class: wrong ? 'wrong' : '' }, h('button', { class: 'play mini', type: 'button', 'aria-label': '듣기', onclick: () => say(p.ru) }, playIcon()), h('span', {}, h('span', { class: 'ru' }, p.ru), h('small', {}, p.ko))));
  }
  const i = STATIONS.indexOf(st);
  const next = STATIONS[i + 1];
  el('result-next').textContent = next ? `다음 역: ${next.ko}` : '노선도로';
  el('result-next').onclick = () => (next ? openStation(next) : show('map'));
  el('result-again').onclick = () => startTalk(st);
  show('result');
}

/* ================================================================== */
/* REVIEW (spaced repetition)                                          */
/* ================================================================== */
let review = null;
const ALL = Object.values(PHRASES);

function startReview() {
  const ids = store.dueIds(12);
  if (!ids.length) return toast('오늘 복습할 표현이 없어요');
  review = { ids, i: 0, right: 0 };
  document.documentElement.style.setProperty('--station', '#1d3557');
  show('review');
  renderQuiz();
}

function renderQuiz() {
  const quiz = el('quiz');
  quiz.textContent = '';
  const { ids, i } = review;
  el('review-progress').textContent = `${Math.min(i + 1, ids.length)} / ${ids.length}`;
  if (i >= ids.length) {
    store.touchStreak();
    quiz.append(
      h('div', { class: 'quiz-done' }, h('p', { class: 'big-num' }, `${review.right} / ${ids.length}`), h('h2', {}, '오늘 복습 끝!'), h('p', {}, '맞힌 표현은 더 긴 간격으로, 틀린 표현은 내일 다시 나와요.')),
      h('div', { class: 'screen-foot' }, h('button', { class: 'btn', type: 'button', onclick: () => show('map') }, '노선도로')),
    );
    return;
  }
  const p = PHRASES[ids[i]];
  const type = i % 2 === 0 ? 'listen' : 'build';
  el('review-sub').textContent = type === 'listen' ? '듣고 뜻 고르기' : '뜻 보고 러시아어 만들기';
  const done = (ok) => {
    store.grade(p.id, ok);
    if (ok) {
      review.right++;
      store.addXp(5);
    }
    setTimeout(() => {
      review.i++;
      renderQuiz();
    }, ok ? 500 : 1400);
  };

  if (type === 'listen') {
    say(p.ru);
    const opts = shuffle([p, ...shuffle(ALL.filter((x) => x.id !== p.id && x.ko !== p.ko)).slice(0, 3)]);
    const reveal = h('p', { class: 'reveal ru' });
    quiz.append(
      h('div', { class: 'quiz-q' }, h('button', { class: 'play big', type: 'button', 'aria-label': '다시 듣기', onclick: () => say(p.ru) }, playIcon()), reveal),
      h(
        'div',
        { class: 'options' },
        opts.map((o) =>
          h(
            'button',
            {
              class: 'option ko-opt',
              type: 'button',
              onclick: (e) => {
                const ok = o.id === p.id;
                e.currentTarget.classList.add(ok ? 'right' : 'wrong');
                quiz.querySelectorAll('.option').forEach((b) => (b.disabled = true));
                reveal.textContent = p.ru;
                done(ok);
              },
            },
            o.ko,
          ),
        ),
      ),
    );
  } else {
    const body = h('div', { class: 'answer-body' });
    let failed = false;
    quiz.append(h('div', { class: 'quiz-q' }, h('p', { class: 'quiz-ko' }, p.ko), h('p', { class: 'pron' }, p.pr)), body);
    renderBuild(
      body,
      p,
      () => {
        say(p.ru);
        done(!failed);
      },
      () => {
        if (!failed) toast(`정답: ${p.ru}`, 2600);
        failed = true;
      },
      ALL.filter((x) => x.station === p.station),
    );
  }
}

/* ================================================================== */
/* SETTINGS                                                            */
/* ================================================================== */
function openSheet() {
  const s = S();
  el('set-pron').checked = s.pron;
  el('set-ko').checked = s.ko;
  el('set-ru').checked = s.ruText;
  document.querySelectorAll('[data-rate]').forEach((b) => b.classList.toggle('on', Number(b.dataset.rate) === s.rate));
  el('sheet').hidden = false;
}
el('btn-settings').addEventListener('click', openSheet);
el('btn-sheet-close').addEventListener('click', () => (el('sheet').hidden = true));
el('sheet').addEventListener('click', (e) => {
  if (e.target === el('sheet')) el('sheet').hidden = true;
});
for (const [id, key] of [
  ['set-pron', 'pron'],
  ['set-ko', 'ko'],
  ['set-ru', 'ruText'],
]) {
  el(id).addEventListener('change', (e) => {
    store.setSetting(key, e.target.checked);
    applySettingsClasses();
  });
}
document.querySelectorAll('[data-rate]').forEach((b) =>
  b.addEventListener('click', () => {
    store.setSetting('rate', Number(b.dataset.rate));
    document.querySelectorAll('[data-rate]').forEach((x) => x.classList.toggle('on', x === b));
    say('Приве́т! Как дела́?');
  }),
);
// two-tap confirm (window.confirm is blocked in some embedded viewers)
let resetArmed = null;
el('btn-reset').addEventListener('click', (e) => {
  const btn = e.currentTarget;
  if (!resetArmed) {
    btn.textContent = '한 번 더 누르면 모든 기록이 지워져요';
    resetArmed = setTimeout(() => {
      resetArmed = null;
      btn.textContent = '기록 모두 지우기';
    }, 4000);
    return;
  }
  clearTimeout(resetArmed);
  resetArmed = null;
  btn.textContent = '기록 모두 지우기';
  store.resetAll();
  el('sheet').hidden = true;
  applySettingsClasses();
  renderMap();
  toast('기록을 지웠어요');
});

/* ================================================================== */
/* BOOT                                                                */
/* ================================================================== */
applySettingsClasses();
renderMap();
setTimeout(() => (el('voice-note').hidden = !!claudeTts || (canSpeak() && hasRuVoice())), 1500);

if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  navigator.serviceWorker.register('./sw.js').catch(() => {});
}

window.__rg = { store, STATIONS, PHRASES, get talk() { return talk; } };
