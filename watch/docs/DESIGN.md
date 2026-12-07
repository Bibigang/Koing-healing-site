# 지켜봄 — Design notes

## Direction: "quiet guardian"
지켜봄 sits next to you for hours, so it should feel like a calm person at the next desk, not an alarm.

- **Daytime screens** (home, mode, setup, report, history) use warm paper colors (`--paper`) and one deep moss accent (`--accent`). They are soft and low-contrast at the edges, and the important numbers are high-contrast.
- **Session screen** uses pure black (`--night: #000`) so OLED pixels stay off. Text is dim gray. The only bright parts are a light-weight timer with tabular numerals and a state badge. The current state colors the badge dot and the thin goal line, and the timer dims to 50% when you are not focused. The camera preview stays mounted and playing as a 64×86 grayscale thumbnail at 25% opacity.
- **Alerts** are the one loud moment: a full-screen dark red that pulses, one sentence, and one large "돌아왔어요" button.
- Copy is short, kind, and polite (해요체). The home screen keeps telling the user "딴짓한 시간은 빼고 셌어요". That line is the product promise.
- Brand mark: a half-open eye. It is an arched lid over a pupil, which reads as "watching over" and not as "surveillance".

## Tokens
| Token | Value | Use |
|---|---|---|
| `--paper` | `#f5f1e8` | light background |
| `--paper-2` | `#ece6d9` | tracks, chips, empty bars |
| `--card` | `#fffdf8` | cards |
| `--ink` / `--ink-2` / `--ink-3` | `#24211c` / `#5c564c` / `#8d8677` | text hierarchy |
| `--line` / `--line-strong` | `#e2dbcc` / `#cfc6b3` | borders |
| `--accent` | `#2f5d4e` | primary buttons, ring, selection |
| `--accent-soft` | `#dfe9e1` | selected card fill |
| `--night` / `--night-2` / `--night-line` | `#000` / `#0d0e0d` / `#1d1f1d` | session surfaces |
| `--night-ink` / `--night-ink-2` | `#a9aea6` / `#5f645d` | session text |
| `--st-focus` | `#3f9a72` | 집중 |
| `--st-away` | `#d0533f` | 자리 이탈 |
| `--st-drowsy` | `#d99a2b` | 졸음 |
| `--st-phone` | `#8a6bd1` | 휴대폰 / 앱 이탈 |
| `--st-idle` / `--st-paused` | `#8f8b82` / `#a7a398` | 무음 / 일시정지 |
| `--st-*-n` | lighter variants | the same states on the dark session screen |
| radii | `12 / 18 / 26 / pill` | `--r-sm/md/lg/pill` |
| font | Pretendard → Apple SD Gothic Neo → Noto Sans KR | `--font` |

## CSS hooks (for the engineer)
- `.screen.active` shows a screen. `body[data-mode="practice"]` hides `.only-study`. Any other value, or no value, hides `.only-practice`, so study is the default.
- `.selected` marks the chosen `[data-mode]` / `[data-strict]` buttons.
- `#home-goal-progress` and `#session-goal-progress` read `--p` (0–1). `#home-goal-progress` draws a conic ring and `#session-goal-progress` draws a linear bar.
- `.bar` reads `--h` (0–1) for height and intensity. Add class `today` to highlight a bar.
- `#setup-mic-meter` reads `--level` (0–1) and drives both the rings and the level bar.
- `.seg` reads `--w` as `flex-grow`. Its color comes from `data-state`, and `paused` is hatched.
- `#report-events li[data-type]` uses `away|drowsy|phone|leftApp|idle|paused|focus`.
- `#setup-check li.ok / .fail`, `#toast.show`, `#alert-overlay.show`.
- An empty `#report-events` and an empty `#history-list` show built-in empty-state text through `:empty::after`.

## Accessibility
Every tap target is at least 44px; primary buttons are 52–60px. Focus rings are visible. `prefers-reduced-motion` turns off transitions and the alert pulse. Body text meets WCAG AA contrast on paper. The layout respects safe-area insets (`viewport-fit=cover`). On screens 600px and wider, the layout stays a centered column no wider than 480px.
