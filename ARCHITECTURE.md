# Architecture

Krikbuzz Live is one Node.js service that serves the API, the WebSocket hub and the React app, with Postgres for storage and Redis to connect several copies of the service.

## Diagram

```mermaid
flowchart LR
  subgraph Browser
    UI[React app] --- SW[Service worker<br/>offline and wicket alerts]
  end
  subgraph Service["Node.js service (1 or more instances)"]
    API[Express API<br/>auth, predictions, chat, ask]
    HUB[WebSocket hub<br/>replay and fan-out]
    CLOCK[Ball simulator<br/>one instance holds a lease]
    AI[AI worker<br/>commentary and summaries]
  end
  PG[(Postgres)]
  REDIS[(Redis pub/sub<br/>and rate limits)]
  LLM[Gemini, Groq]

  UI -- HTTPS --> API
  UI <-- WebSocket --> HUB
  CLOCK -- "1. store ball" --> PG
  CLOCK -- "2. publish" --> REDIS
  API --> PG
  API -- "chat, poll, leaderboard" --> REDIS
  REDIS -- "3. every instance" --> HUB
  HUB -- "missed balls" --> PG
  CLOCK -. "4. after sending" .-> AI
  AI --> LLM
  API -- "route question, moderate" --> LLM
  AI -- "commentary" --> REDIS
```

## The life of a ball

1. Every 2.5 seconds the instance holding the lease locks the match row and works out the next ball.
2. The ball, the new match state and any prediction points are saved in one transaction.
3. Only after the commit is the ball published and sent to every connected fan.
4. AI commentary, wicket alerts and summaries run afterwards, so a slow model never delays a ball.

A reconnecting fan sends the last `seq` they saw. The hub holds new balls, reads the missed ones from Postgres in order, then releases the held ones. Any `seq` the fan already has is dropped.

## Data model

```mermaid
erDiagram
  users ||--o{ predictions : makes
  users ||--o{ chat_messages : writes
  matches ||--o{ balls : has
  matches ||--o{ predictions : has
  matches ||--o{ chat_messages : has
  matches ||--o{ summaries : has
  matches ||--o{ push_subscriptions : has
  users { uuid id PK
    text email UK
    text password_hash
    text role "fan or admin" }
  matches { text id PK
    jsonb state "position of the next ball"
    int last_seq
    text ticker "instance holding the lease" }
  balls { text match_id PK
    int seq PK "no gaps"
    int game
    int innings
    int over
    jsonb data
    text commentary
    text commentary_hi }
  predictions { int id PK
    uuid user_id FK
    int game
    int innings
    int over
    text bucket
    text status "pending, scored or void"
    int points }
  chat_messages { int id PK
    uuid user_id FK
    text text }
  summaries { text match_id PK
    int game PK
    int innings PK
    jsonb data }
  push_subscriptions { text endpoint PK
    jsonb keys }
```

- `predictions` is unique on user, match, game, innings and over. That constraint is what stops a second prediction.
- `balls` is an append-only log. The scorecard is always worked out from it, never stored beside it.
- Three small tables support the rest: `commentary_lines` (AI lines that can be reused), `llm_usage` (daily call counts) and `settings` (push keys).

## Trade-offs

| Choice | Why | Cost |
|---|---|---|
| Store a ball before sending it | A fan never sees a ball that replay could not return | A few milliseconds on every ball |
| One row lock per match | Ball order, prediction locking and scoring are all correct in one place | Predictions for one match queue behind each other |
| One service instead of microservices | Simple to run and explain | API and sockets share a CPU |
| "Ask the match" picks a tool, and code writes the answer | The model cannot invent a number | Only questions with a tool can be answered |
| Commentary in batches with a daily budget | A ball every 2.5 s would empty a free AI quota | A line appears several seconds after its ball |
| If AI moderation is down, messages that pass the local rules go through | Chat keeps working | An unusual insult may slip past |
| Keep balls of the last six games only | The demo loops forever and would fill the database | A fan away for longer than that cannot replay everything |

## What breaks first at 100,000 fans

The sockets on one process: each ball becomes 100,000 sends on one thread. The hub keeps no permanent state and is already joined by Redis, so the fix is more instances. Next come the rush on Postgres when many fans reconnect together, and the lock when everyone predicts at once. More in [docs/WALKTHROUGH.md](docs/WALKTHROUGH.md).
