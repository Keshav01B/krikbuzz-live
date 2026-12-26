# Krikbuzz Live

A live cricket match centre: ball-by-ball scoring over WebSockets, next-over predictions, fan chat, and an "Ask the match" that cannot make up a number. Commentary comes in English and Hinglish, and fans who drop off get a "What you missed" card when they return.

- **Live app:** https://krikbuzz-live-i37g.onrender.com
- **Architecture:** [ARCHITECTURE.md](ARCHITECTURE.md)

The match is simulated, as the brief asks: the teams and players are invented, and a ball is bowled every 2.5 seconds.

## Test logins

These are demo accounts for this app only.

| Role | Email | Password |
|---|---|---|
| Test Fan | fan@krikbuzz.com | Fan01@ |
| Admin | ADMIN-EMAIL-HERE | ADMIN-PASSWORD-HERE |

The admin account can only bowl extra balls (the "Bowl now" buttons, or `POST /api/matches/demo/simulate`).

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

## Feature status

| Item | Status |
|---|---|
| M1 Auth and roles | Done, checked on the live link |
| M2 Live feed and scorecard | Done, checked on the live link |
| M3 Realtime and reconnect replay | Done. Live updates checked on the live link; the 50-fan test was run locally |
| M4 Predictions and leaderboard | Done, checked on the live link |
| M5 Chat, rate limit, moderation | Done. Chat and moderation checked on the live link; the rate limit is covered by tests |
| M6 AI commentary and Ask the match | Done, checked on the live link |
| M7 Mobile UI, states, accessibility basics | Done |
| G1 Two instances with Redis | Done and tested locally with two instances. The live link runs one |
| G2 Innings summary with 3 highlights | Done, checked on the live link |
| Bonus: wicket notifications, offline scorecard, voice | Built. Offline was tested locally; notifications and voice depend on the browser |
| Extra: Hinglish commentary, "What you missed" card, fan poll | Done, checked on the live link |

**Known limits:** free AI quotas can run out, and then commentary uses saved or ready-made lines. The free server is small, so very large crowds need more instances.

## AI usage log

AI coding tool: **Claude** (Anthropic). The brief allows any AI tool, and Claude wrote most of the code in this repository.

| Step | What Claude did | What I did |
|---|---|---|
| Design and first version | Proposed the architecture and wrote the server, web app, tests and docs from the problem statement | Gave it the brief and requirements |
| Extra features | Suggested and built the "What you missed" card and fan poll, and built Hinglish commentary | Chose the features and asked for Hinglish |
| Deployment | Wrote the Render configuration and gave step-by-step help | Set up GitHub, Render, the AI keys and uptime monitoring |
| Live testing | Checked the live API and found the AI mistakes below | Tested sign-up, login, predictions, chat, moderation and admin on the live site |

Mistakes found in the AI output, and fixed:

- A first-innings summary said the team "chased" its total. Summaries are now told each side's role, and one that mentions a chase in the first innings is rejected.
- A reused commentary line said a wicket ended the innings when only two were down. Lines tied to one moment are no longer reused.
- Commentary was using up the quota that Ask and moderation need. They now use separate providers.

The app itself uses Gemini and Groq for commentary, summaries, moderation and routing questions.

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
