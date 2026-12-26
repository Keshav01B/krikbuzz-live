# Krikbuzz Live

A live cricket match centre: ball-by-ball scoring over WebSockets, next-over predictions, fan chat, and an "Ask the match" that cannot make up a number. Commentary comes in English and Hinglish, and fans who drop off get a "What you missed" card when they return.

- **Live app:** https://krikbuzz-live-i37g.onrender.com
- **Admin login for reviewers:** shared in the submission form

## Run it

```bash
npm install
npm run dev        # http://localhost:5173
```

No database or keys are needed locally: without `DATABASE_URL` it uses PGlite (Postgres running inside Node), and without an LLM key the AI features use their fallbacks. Copy `.env.example` to see every setting.

```bash
npm test                                         # rules, AI guardrails and API contract
npm run smoke -- https://your-app                # every endpoint in the brief
npm run loadtest -- https://your-app 50 30       # 50 fans, ordering, latency, reconnect
docker compose up --build                        # two instances with Postgres and Redis
```

## How it fits together

```
 clock (one instance holds a lease)          admin POST /simulate
                 \                             /
        advance(): lock match row > bowl > store ball, state, points > commit
                                  |
                       bus (Redis pub/sub, or in memory)
                      /                                \
            hub on instance 1                    hub on instance 2
              fans' sockets                        fans' sockets

 after commit, in the background: commentary, wicket push, leaderboard, innings summary
```

| Path | What it holds |
|---|---|
| `src/shared/cricket.ts` | Rules used by server and browser: overs, run rate, scorecard, points |
| `src/server/sim/engine.ts` | The simulator: a pure function from match state to next ball |
| `src/server/matches.ts` | Transactions: bowling, predictions, leaderboard |
| `src/server/hub.ts` | WebSocket fan-out, replay, gap repair |
| `src/server/live.ts` | The clock, and the work that follows each ball |
| `src/server/ai/` | LLM client, commentary, ask, moderation, summaries |
| `src/web/` | React app, service worker |

## Decisions worth knowing

- **Sequence numbers.** `seq` is allocated under a lock on the match row, in the transaction that stores the ball. There are no gaps or repeats, even with an admin and the clock bowling together.
- **The scorecard is derived.** It is always rebuilt from stored balls by one shared function, so it cannot disagree with the feed.
- **Over numbers start at 0**, matching cricket notation: over `4` holds balls 4.1 to 4.6. The screen shows it as "Over 5".
- **`demo` loops forever.** Each loop is a new `game`, so predictions stay unique per fan, game, innings and over. Balls of the last six games are kept for replay (`RETAIN_GAMES`); predictions and points are kept for good.
- **Predictions** take any over that has not started. Ones for overs never bowled (all out, or won early) become `void`.
- **AI fails softly.** Every AI feature has a time limit and a non-AI fallback. A line's `commentarySource` says honestly where it came from: `ai` (written for that ball), `ai-reuse` (an earlier AI line for the same kind of ball) or `template`.

## API

Errors are `{ "error": "message", "code": "machine_code" }`.

| Route | Access | Notes |
|---|---|---|
| `GET /api/health` | anyone | `{ "status": "ok" }` |
| `POST /api/auth/signup`, `/login` | anyone | `{ token, user }`. Sign-up always makes a fan |
| `GET /api/matches` | anyone | |
| `GET /api/matches/:id` | anyone | Match, scorecard, balls of this game |
| `GET /api/matches/:id/balls?since=` | anyone | Every stored ball after `since` |
| `POST /api/matches/:id/predictions` | fan | `409` if locked or already predicted |
| `GET /api/matches/:id/predictions/me` | fan | |
| `GET /api/matches/:id/predictions/poll?innings=&over=` | anyone | How fans called an over |
| `GET /api/matches/:id/leaderboard` | anyone | All-time; `?game=` for one game |
| `GET, POST /api/matches/:id/chat` | read: anyone, post: fan | `422` abuse, `429` over 5 in 10 s |
| `POST /api/matches/:id/ask` | anyone | `{ answer, answered, planner, tools }` |
| `GET /api/matches/:id/summaries` | anyone | |
| `POST /api/matches/:id/simulate` | admin | `{ balls?: 1-12, outcome?: dot, single, four, six, wicket, wide, noball }` |
| `WS /ws?matchId=&since=` | anyone | `ball`, `commentary`, `chat`, `leaderboard`, `over_result`, `innings_summary`, `viewers`, `poll` |

Deploying: [docs/DEPLOY.md](docs/DEPLOY.md). How it works in depth: [docs/WALKTHROUGH.md](docs/WALKTHROUGH.md).
