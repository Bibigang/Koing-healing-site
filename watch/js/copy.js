// 지켜봄 — UI copy (Planner). No dependencies.

const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];

export function formatDuration(ms) {
  const totalSec = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  if (totalSec < 60) return `${totalSec}초`;
  const totalMin = Math.floor(totalSec / 60);
  if (totalMin < 60) return `${totalMin}분`;
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return `${h}시간 ${m}분`;
}

const REPORT_MESSAGES = {
  top: [
    '거의 완벽했어요! 오늘의 당신, 꽤 멋있었어요 ✨',
    '집중력 실화인가요? 이 정도면 지켜볼 맛이 나네요.',
    '흔들림 없는 시간이었어요. 오늘은 스스로를 칭찬해 주세요.',
  ],
  good: [
    '잘했어요! 중간중간 딴짓도 사람 사는 맛이죠 😊',
    '탄탄한 세션이었어요. 다음엔 조금만 더 붙잡아 볼까요?',
    '집중의 근육이 자라고 있어요. 이대로만 가요!',
  ],
  mid: [
    '절반은 해냈어요. 시작한 것 자체가 이미 반이에요.',
    '오늘은 몸풀기였다고 치죠. 다음 판이 진짜예요!',
    '조금 흔들렸지만 끝까지 자리를 지켰어요. 그게 중요해요.',
  ],
  low: [
    '오늘은 집중이 좀 도망갔네요. 괜찮아요, 내일 같이 잡아요.',
    '컨디션이 안 좋은 날도 있죠. 기록한 것만으로도 충분히 대단해요.',
    '짧게라도 다시 앉아볼까요? 10분만 해도 흐름이 돌아와요.',
  ],
};

export const COPY = {
  appName: '지켜봄',

  modeLabel: {
    study: '공부',
    practice: '연습',
  },

  strictLabel: {
    mild: '순한 맛',
    normal: '보통 맛',
    hard: '매운 맛',
  },

  strictDesc: {
    mild: '경고 없이 조용히 기록만 해요',
    normal: '자리를 비우면 진동으로 살짝 불러요',
    hard: '5분 넘게 비우면 연속 기록이 끊겨요',
  },

  stateLabel: {
    focus: '집중 중',
    away: '자리 비움',
    drowsy: '꾸벅꾸벅',
    phone: '폰 만지는 중',
    idle: '조용한 중',
    paused: '잠깐 쉬는 중',
  },

  alert: {
    away: '어디 갔어요? 자리로 돌아오면 타이머가 다시 움직여요 👀',
    drowsy: '눈꺼풀이 무거워 보여요. 기지개 한 번 켜고 다시 가볼까요?',
    phone: '앗, 폰 집었죠? 내려놓으면 모른 척할게요 📵',
    leftApp: '다른 앱 다녀오셨네요. 그동안은 집중 시간에서 뺐어요.',
  },

  alertDismiss: '돌아왔어요',

  setupStatus: {
    loadingModel: '눈을 준비하고 있어요… 잠시만요',
    noCamera: '카메라를 쓸 수 없어요. 브라우저 설정에서 카메라 권한을 허용해 주세요.',
    noMic: '마이크를 쓸 수 없어요. 브라우저 설정에서 마이크 권한을 허용해 주세요.',
    noFace: '얼굴이 안 보여요. 폰 각도를 살짝 조정해 주세요.',
    tooDark: '조금 어두워요. 불을 켜면 더 정확하게 지켜볼 수 있어요.',
    ready: '준비 완료! 이제 지켜볼게요.',
    listening: '듣고 있어요. 한 소절 연주해 볼까요? 🎵',
  },

  privacyNote: '영상과 소리는 이 폰 안에서만 분석되고, 어디에도 저장되거나 전송되지 않아요.',

  toast: {
    paused: '일시정지했어요. 숨 돌리고 오세요.',
    resumed: '다시 시작! 지켜보고 있을게요.',
    goalReached: '목표 달성! 🎉 여기서 멈춰도, 더 가도 좋아요.',
    shared: '공유했어요!',
    copied: '요약을 복사했어요. 원하는 곳에 붙여넣기 하세요.',
    streakBroken: '연속 기록이 끊겼어요. 내일 다시 쌓아봐요.',
  },

  empty: {
    history: '아직 기록이 없어요. 첫 세션을 시작해 볼까요?',
  },

  reportMessage(percent) {
    const p = Number(percent) || 0;
    if (p >= 90) return pick(REPORT_MESSAGES.top);
    if (p >= 70) return pick(REPORT_MESSAGES.good);
    if (p >= 50) return pick(REPORT_MESSAGES.mid);
    return pick(REPORT_MESSAGES.low);
  },

  shareText(session = {}) {
    const mode = COPY.modeLabel[session.mode] || '집중';
    const d = session.date ? new Date(session.date) : new Date();
    const dateStr = isNaN(d) ? '' : `${d.getMonth() + 1}/${d.getDate()} `;
    const percent = Math.round(Number(session.percent) || 0);
    return (
      `👀 지켜봄 ${dateStr}${mode} 기록\n` +
      `순수 ${mode} ${formatDuration(session.focusMs)} / 전체 ${formatDuration(session.totalMs)} (집중률 ${percent}%)\n` +
      `${percent >= 70 ? '오늘도 정직하게 해냈어요 🔥' : '내일은 더 집중해 볼게요 💪'}`
    );
  },
};

export default COPY;
