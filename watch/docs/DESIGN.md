# 지켜봄 — Design notes

## Why the redesign
The first pass (warm cream paper, one muted moss accent, the same rounded card with a soft shadow around every block) is the generic "AI default" look. It could belong to any app. This pass takes its identity from two things only this product has:

1. **The Korean study planner (스터디 플래너).** Students color in a 10-minute grid with a highlighter to log the time they actually studied. 지켜봄 does the same thing for them automatically.
2. **The watcher at night.** The phone sits on the desk for hours in a dim room. It should feel like a quiet eye, not a dashboard.

## Direction: "planner by day, a watching eye by night"

### Principles
- **Highlighter green marks only time that counted.** It appears in goal cells, week bars, focus segments, passed setup checks, and the mic level. It is never used for decoration or for selection.
- **Grid cells are units of time.** The planner strip splits today's goal into 12 cells, and the session goal line uses the same cells. Cells appear only where they measure something; there is no background grid.
- **Serif means time.** Hahmlet (light weights) is used only for durations and clock values. All other text uses IBM Plex Sans KR.
- **No cards.** Sections are separated by space and ruled lines, like notebook rules. Controls are the only boxed things.
- **Spend the boldness on the session screen.** It is OLED-black, with a line-drawn eye that shows the state from across the desk and one dim clock.

### Palette
| Token | Hex | Role |
|---|---|---|
| `--paper` | `#f5f7f8` | Cool notebook paper. It is deliberately not cream. |
| `--ink` | `#1c2740` | Blue-black gel pen: text, primary button, selected controls |
| `--hl` | `#c4ea5c` | Green highlighter: real focus time only |
| `--cell` / `--rule` | `#e3e9ef` / `#d3dbe3` | Empty planner cell / notebook rule |
| `--ink-2` / `--ink-3` | `#545f72` / `#7f8898` | Pencil: secondary text, plus faint text that is not essential |
| `--night` | `#000000` | Session background (true black for OLED) |
| `--night-ink` / `--night-ink-2` / `--night-line` | `#8b919b` / `#4b515b` / `#1b1f26` | Dim session text and lines |
| `--st-focus/away/drowsy/phone/idle/paused` | `#3f9a52 / #d2452f / #d9901a / #7656c9 / #8a93a0 / #a9b1bc` | Daytime states. Away is "red pen". |
| `--st-*-n` | dimmer variants | The same states on the session screen |

### Type
- **IBM Plex Sans KR** (400–700): UI, labels, and copy. It has an engineered, instrument-like feel and is not the Pretendard default. The scale is 12.5 / 13 / 14 / 15 (body) / 16 / 21 / 26.
- **Hahmlet** (200–400): every time value. `#home-today-focus`, `#report-focus`, `#history-week-total` and the goal input use weight 300, 44–64px. The session clock uses weight 200, 60–90px, with tabular lining figures.
- Fallbacks: Apple SD Gothic Neo → Noto Sans KR → Malgun Gothic, and Noto Serif KR → AppleMyungjo → Batang. Both families load from Google Fonts, which is reachable in the sandbox. jsDelivr is blocked there, so Pretendard was dropped.

### Shape
Each radius has a job: `--r-cell 3px` for cells, checkboxes and bars; `--r-ctl 14px` for buttons, inputs, choice tiles and option groups. Nothing else is rounded, and there are no drop shadows anywhere.

### Screens
```
HOME                       SESSION (OLED)
eye 지켜봄        지난 기록    공부              ● 집중 중
                                  
오늘 진짜 집중한 시간            (   ◉   )   ← the watcher
1시간 23분   (Hahmlet 300)     진짜 집중
딴짓한 시간은 빼고 셌어요        00:42:10   (Hahmlet 200)
[■■■■■□□□□□□□]  ← 12 cells      ▬▬▬▬▬▬▬▬▬▬▬▬   ← goal cells
             오늘 목표          앉아 있던 시간 01:02:11
이번 주           연속 3일째    
▮ ▮ ▯ ▮ ▮ ▯ █  (highlighter)   [잠깐 쉬기] [끝내기]
[      지켜봐 줘       ]
```
Everything is left-aligned except the session screen, which is centered so it can be read from across the desk.

**The watcher** (`svg.watcher` in the session screen) reacts to `#session-state[data-state]` through `:has()`:
| State | Eye |
|---|---|
| focus | Calm and open. It blinks once every 9 s. |
| away | Wide open. The iris looks slowly left and right, searching. |
| drowsy | Lid droops between 45% and 18% open. |
| phone | Looks down and to the side, at your hands. |
| idle | Half-closed, listening. Used for practice silence. |
| paused | Closed to a thin line, resting. |

The iris ring and fill take the dim state color. The clock drops to 45% opacity in any state other than focus.

**Alert** is the one loud moment. A full-screen field pulses in the state's hue (red for away, amber for drowsy, violet for phone), with a wide-open eye whose iris pulses. `data-type="leftApp"` is informational, so it stays calm: near-black with no pulse.

**Brand mark and icon**: an open eye whose lower lid is a green highlighter stroke. It reads as "watching, and underlining what counted". `icons/icon.svg` uses rounded corners (`any`); `icons/icon-maskable.svg` is full-bleed with the mark inside the safe zone.

### Plan review (what changed from the first token plan)
- The highlighter was going to be yellow. It became green because focus is green in the contract and amber already means drowsy.
- A notebook grid over the whole background was dropped. Grids now appear only where a cell is a unit of time.
- Stats were going to be cards. They became ruled rows (`dl.stat-row`).
- The selected mode title was going to get a highlighter swipe. It was removed in the mirror pass because it broke the "highlighter = counted time" rule.
- The report's top "방금 끝난 세션" label was removed in the mirror pass. It duplicated the hero label.

## CSS hooks (for the engineer)
- `.screen.active` shows a screen. `body[data-mode="practice"]` hides `.only-study`. Any other value hides `.only-practice`.
- `.selected` marks the chosen `[data-mode]`, `[data-strict]` and `[data-power]` buttons. Strictness and power rows share the `.strict` / `.strict-list` pattern; `button[data-power]` is also styled directly.
- `#home-goal-progress` and `#session-goal-progress` read `--p` (0–1) and render 12 planner cells. The `<i>` inside the session goal is unused (hidden).
- `.bar` reads `--h` (0–1). A day with `--h` of 0 shows a grey stub, and any focus turns the bar highlighter green. `.today` outlines the bar and bolds its label.
- `#setup-mic-meter` reads `--level` (0–1).
- `.seg` reads `--w`, and its color comes from `data-state`. Focus is highlighter, idle is an empty cell with a grey underline, and paused is hatched.
- `#report-events li[data-type]` accepts `away|drowsy|phone|leftApp|idle|paused|focus`.
- `#setup-check li.ok / .fail` render planner checkboxes.
- `#toast.show` and `#alert-overlay.show`. `#alert-overlay[data-type]` changes the hue.
- `.btn-dark.is-paused` turns the resume label green.
- An empty `#report-events` or `#history-list` shows empty-state text through `:empty::after`.
- `.h-percent` gets a "집중 " prefix through CSS.

## Accessibility
Tap targets are at least 44px, and primary buttons are 56–60px. Focus rings are a visible 2.5px ink outline (dim grey on the session screen). Body text on paper meets AA: ink is about 14:1 and `--ink-2` is about 6:1. `--ink-3` is used only for non-essential labels. `prefers-reduced-motion` stops the blink, search and droop loops and the alert pulse. Safe-area insets are respected. At 600px and wider, the app stays a centered 480px column.

## Note for the planner
`js/copy.js` still uses emoji in some alerts and report messages (👀 📵 ✨ 😊). On the black session screen and the alert field, these render as bright color glyphs. Consider removing them.

## 2026-12 서체 변경: 감다살체
- 사용자 지정 서체 **감다살체**(Gamdasal, 나눔고딕 기반, SIL OFL 1.1)로 UI·시간 표기 모두 통일. 기존 IBM Plex Sans KR / Hahmlet(Google Fonts) 로딩 제거.
- 원본 TTF 6.8MB → KS X 1001 한글 2,350자 + ASCII + 앱 문구로 서브셋한 WOFF2 148KB (`fonts/gamdasal.woff2`). 라이선스 name 레코드 유지.
- 원본 콜론이 전각 폭(600)이라 "08 : 56"처럼 벌어져 보여 240 폭으로 좁혀 가운데 정렬.
- 폭이 좁은 서체라 `size-adjust: 112%`로 체감 크기 보정. 단일 굵기(400)만 있어 제목의 굵기는 브라우저 합성 볼드.
- 리포트 범례에 "쉼"(빗금) 추가, 앱 이탈 이벤트 색을 보라(휴대폰) → 회색(쉼)으로 통일.
