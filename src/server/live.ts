import { buildScorecard, type Ball } from '../shared/cricket.js';
import { Commentator } from './ai/commentary.js';
import type { Llm } from './ai/llm.js';
import { summarise, type Summary } from './ai/summary.js';
import type { Bus } from './bus.js';
import { config } from './config.js';
import type { Db } from './db.js';
import type { Hub } from './hub.js';
import { overResult, type Matches } from './matches.js';
import type { Push } from './push.js';
import type { Forced } from './sim/engine.js';

/** Bowls balls and starts everything that follows from one. Storing and sending come first; the rest is background work. */
export class Live {
  private commentator: Commentator;
  private timer?: NodeJS.Timeout;
  private sweeper?: NodeJS.Timeout;
  private stopped = false;
  private leaderboardDue = new Set<string>();

  constructor(private db: Db, private matches: Matches, private bus: Bus, private hub: Hub, private llm: Llm, private push: Push) {
    this.commentator = new Commentator(db, llm, async (ball, en, hi) => {
      await matches.setCommentary(ball.matchId, ball.seq, en, hi);
      bus.publish({ matchId: ball.matchId, message: { type: 'commentary', ballSeq: ball.seq, text: en.text, source: en.source, textHi: hi.text, sourceHi: hi.source } });
    }, (id) => hub.hasAudience(id));
  }

  async bowl(matchId: string, forced?: Forced): Promise<Ball> {
    const ball = await this.matches.advance(matchId, forced);
    this.bus.publish({ matchId, message: ball });
    this.commentator.add(ball);
    if (ball.overComplete) this.background('leaderboard', async () => {
      this.bus.publish({ matchId, message: overResult(ball) });
      await this.publishLeaderboard(matchId);
    });
    if (ball.isWicket) this.background('push', () => this.push.wicket(ball));
    if (ball.inningsComplete) this.background('summary', () => this.summary(ball));
    return ball;
  }

  private pollsDue = new Set<string>();
  /** At most one poll update a second for each over. */
  queuePoll(matchId: string, p: { game: number; innings: number; over: number }) {
    const key = [matchId, p.game, p.innings, p.over].join();
    if (this.pollsDue.has(key)) return;
    this.pollsDue.add(key);
    setTimeout(() => {
      this.pollsDue.delete(key);
      if (!this.stopped) this.background('poll', async () => { this.bus.publish({ matchId, message: { type: 'poll', poll: await this.matches.poll(matchId, p) } }); });
    }, 1000);
  }

  /** At most one leaderboard a second goes out, however many fans predict at once. */
  queueLeaderboard(matchId: string) {
    if (this.leaderboardDue.has(matchId)) return;
    this.leaderboardDue.add(matchId);
    setTimeout(() => {
      this.leaderboardDue.delete(matchId);
      if (!this.stopped) this.background('leaderboard', () => this.publishLeaderboard(matchId));
    }, 1000);
  }

  private async publishLeaderboard(matchId: string) {
    this.bus.publish({ matchId, message: { type: 'leaderboard', leaderboard: await this.matches.leaderboard(matchId) } });
  }

  private async summary(ball: Ball) {
    const card = buildScorecard(await this.matches.gameBalls(ball.matchId, ball.game)).find((c) => c.innings === ball.innings);
    if (!card) return;
    const summary: Summary & { game: number } = { game: ball.game, ...(await summarise(card, ball.result, this.llm)) };
    await this.db.query('INSERT INTO summaries (match_id, game, innings, data) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING',
      [ball.matchId, ball.game, ball.innings, JSON.stringify(summary)]);
    this.bus.publish({ matchId: ball.matchId, message: { type: 'innings_summary', summary } });
  }

  private background(what: string, job: () => Promise<unknown>) {
    job().catch((e) => console.error(what, e.message));
  }

  /** Fixed-rate clock: a slow database write shortens the next wait instead of delaying every later ball. */
  start() {
    let due = Date.now();
    const tick = async () => {
      try {
        for (const id of await this.matches.autoMatches()) {
          if (await this.matches.holdTicker(id, this.hub.instance, config.ballIntervalMs * 2)) await this.bowl(id);
        }
      } catch (e) {
        console.error('tick', (e as Error).message);
      }
      due = Math.max(due + config.ballIntervalMs, Date.now());
      if (!this.stopped) this.timer = setTimeout(tick, due - Date.now());
    };
    void tick();
    this.sweeper = setInterval(() => this.background('sweep', () => this.sweep()), 30_000);
  }

  /** Balls whose commentary was lost when an instance stopped mid-queue get their line here. */
  async sweep(olderThanSeconds = 60) {
    for (const ball of await this.matches.withoutCommentary(olderThanSeconds)) this.commentator.add(ball);
  }

  stop() { this.stopped = true; clearTimeout(this.timer); clearInterval(this.sweeper); }
}
