# How Krikbuzz Live works

Read this beside the code. Each section names the function to open.

## 1. The life of a ball

`Live.start` ticks every 2.5 s. `Matches.holdTicker` takes a lease on the match row, so with two instances only one bowls. `Matches.advance` then runs one transaction:

1. `SELECT ... FOR UPDATE` locks the match row and reads the saved state.
2. `bowl()` works out the ball and the next state. It does no I/O, which is why tests can play 200 full games in moments.
3. The ball is stored with `seq = last_seq + 1`, and the new state is saved.
4. If the over ended, `scoreOver` awards points in the same transaction.

Only after the commit is the ball published. **Nobody ever sees a ball that could be rolled back.**

## 2. How a reconnecting fan gets missed balls

Open `Hub.join` and, in the browser, `useLiveMatch`.

The browser remembers the last `seq` it applied and reconnects with `?since=<seq>`. The danger is a ball bowled *while* history is being read. The server avoids that by ordering its steps:

1. Join the room first, marked `replaying`. Live balls go into the client's `held` list.
2. Read balls after `since` from Postgres, 200 at a time, and send them.
3. Send the held balls, then switch to live.

A ball may turn up in both the history and the held list. `sendBall` skips any `seq` the client already has, so overlap is harmless and gaps are impossible.

If Redis loses or reorders a message, `onBall` sees that `seq` jumped and fills the hole from the database. If Redis is down, `watchdog` reads the database every four seconds.

**"What you missed"** uses the same numbers. When the network drops, the tab is hidden or the app is closed, the browser notes the last `seq` seen. Once the missed balls are in, `missedSummary` adds up their runs, wickets and fifties. No AI is involved. It stays quiet for fewer than 4 balls, and after more than 500 on reopening the app.

## 3. How the AI is stopped from inventing stats

**Ask the match** (`ai/ask.ts`): the model never writes the answer. It picks from 18 named tools, for example `{"tool":"player","player":"Rathore"}`. The choice is checked with Zod, then `runTool` computes the sentence from stored balls. No step exists at which a model could add a number. A prompt injection can at worst pick a different real statistic. Predictions, careers, weather and ball speed are refused.

**Commentary** (`ai/commentary.ts`): here the model does write prose, so it is checked. `isGrounded` rejects a line if it has any number, digit or word, that is not in that ball's data; if it calls a non-six a six; if it announces a wicket that did not fall; or if it names neither player. A rejected line is replaced.

**Summaries** (`ai/summary.ts`): the same number check against the scorecard facts. The live site once wrote that the side batting first "chased" its total: every number was right and the story was wrong. So the facts now state each side's role, and a first-innings summary that mentions a chase is replaced.

Limit to be honest about: these checks catch wrong numbers and wrong outcomes, not a wrong adjective.

## 4. Why commentary is batched

A ball every 2.5 s is 34,560 balls a day. Free LLM quotas are nowhere near that. So the `Commentator` sends up to six balls per call, at least 15 s apart, only while someone is watching, and up to a daily budget. Accepted lines are also saved with names swapped for placeholders, so when the budget is gone, similar balls reuse an AI-written line. The ball itself is already on screen before any of this starts.

Commentary and fans do not share one quota. `Llm.providersFor` keeps Groq for Ask and chat moderation, where someone is waiting, and gives commentary the other providers.

**Hinglish** comes in the same call as English, so it adds words but no extra calls. `isGroundedHi` runs the same checks plus Hindi ones: *chhakka* only for a six, *chauka* only for a four, *pachas* only if 50 is in the data. Each language is judged alone, so a rejected Hinglish line does not cost a good English one.

## 5. Predictions

- **One per fan per over:** a `UNIQUE` constraint, so parallel requests cannot beat it.
- **Locking:** `predict` takes `FOR SHARE` on the row that `advance` locks `FOR UPDATE`. A prediction lands before the first ball or after it, never during. After it, `isOverOpen` says no.
- **Scoring:** buckets are in order, so the difference in position gives 10, 3 or 0.

- **Fan poll:** `Matches.poll` counts the calls for one over. The screen shows it only after you have made your own, so the crowd does not choose for you. Updates go out at most once a second for each over.

## 6. Chat

The order is deliberate: free local rules (422), then the rate limit (429), then the AI (422). A flood never reaches the step that costs quota. The limit is a sliding window in a Redis Lua script, so it is atomic across instances. If the AI is slow or down, a message that passed the rules is allowed: a chat that goes silent whenever a provider hiccups was judged worse than an occasional miss.

## 7. What breaks first at 100,000 fans

In order:

1. **Sockets on one process.** One ball is one `JSON.stringify` but 100,000 `send` calls on one thread, plus memory for every connection. Fix: more instances. The hub is already stateless and joined by Redis, so about 10 to 20 instances behind a load balancer. This number is an estimate to confirm with a load test.
2. **The reconnect stampede.** If an instance dies, thousands of fans ask Postgres for history in the same second. The browser already spreads retries with random backoff. Next step: keep the last few hundred balls in memory or Redis and replay from there.
3. **Everyone predicting in the last two seconds.** Each prediction is a transaction on the match row's lock with a pool of 10 connections. Next step: accept into a Redis stream stamped with arrival time, and write in batches.
4. **The leaderboard query.** It sums every prediction. It is already limited to once a second; next is a Redis sorted set updated as overs are scored.
5. **Chat fan-out.** 1,000 messages a second to 100,000 fans is 100 million sends a second. Real apps sample chat or split it into rooms.

## 8. Security

Passwords use scrypt with a random salt. Login takes the same time for unknown emails. The role is read from the database on each request, not from the token, so removing an admin works at once. Sign-up ignores any `role`. The admin account comes only from environment variables. All SQL is parameterised, and React escapes chat text.

## Questions to be ready for

- *Why not trust the role in the JWT?* It would stay valid until the token expires.
- *Why store before sending?* If the server died in between, fans would have a ball that replay could never return.
- *Why is there one `matches` row lock instead of a queue?* It is one row, held for a few milliseconds every 2.5 s, and it gives ordering, locking and scoring in one place.
- *What happens if the server restarts mid-over?* State is saved with each ball, so it resumes at the next one.
- *Why PGlite in tests?* It is real Postgres SQL with no setup. It has one connection, though, so parallel locking was also exercised against a real Postgres server with two instances.
