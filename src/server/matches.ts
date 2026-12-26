import { bucketFor, buildScorecard, predictionPoints, BUCKETS, type Ball, type Bucket, type CommentaryLine, type CommentarySource } from '../shared/cricket.js';
import { config } from './config.js';
import type { Db, Queryable } from './db.js';
import { HttpError } from './errors.js';
import { bowl, isOverOpen, newGame, nextOpenOver, type Forced, type MatchState } from './sim/engine.js';
import { DEMO_TEAMS, type Team } from './sim/teams.js';

export interface MatchRow {
  id: string; name: string; venue: string; teams: [Team, Team]; overs: number; state: MatchState; last_seq: number;
}
export interface LeaderboardEntry { rank: number; userId: string; name: string; points: number; correct: number; predictions: number }

interface BallRow {
  data: Ball; commentary: string | null; commentary_source: CommentarySource | null; commentary_hi: string | null; commentary_hi_source: CommentarySource | null;
}
const toBall = (r: BallRow): Ball => ({
  ...r.data, commentary: r.commentary, commentarySource: r.commentary_source, commentaryHi: r.commentary_hi, commentaryHiSource: r.commentary_hi_source,
});
const BALL_COLUMNS = 'data, commentary, commentary_source, commentary_hi, commentary_hi_source';

export class Matches {
  constructor(private db: Db) {}

  async seedDemo() {
    const [a, b] = DEMO_TEAMS;
    await this.db.query(
      `INSERT INTO matches (id, name, venue, teams, overs, state) VALUES ('demo', $1, 'Aravalli Stadium, Jaipur', $2, $3, $4)
       ON CONFLICT (id) DO NOTHING`,
      [`${a.name} v ${b.name}`, JSON.stringify(DEMO_TEAMS), config.oversPerInnings, JSON.stringify(newGame(1, config.oversPerInnings))],
    );
  }

  async get(id: string): Promise<MatchRow> {
    const [row] = await this.db.query<MatchRow>('SELECT id, name, venue, teams, overs, state, last_seq FROM matches WHERE id = $1', [id]);
    if (!row) throw new HttpError(404, 'no_match', `There is no match with id "${id}".`);
    return row;
  }

  async list() {
    const rows = await this.db.query<MatchRow>('SELECT id, name, venue, teams, overs, state, last_seq FROM matches ORDER BY id');
    return Promise.all(rows.map(async (m) => {
      const [last] = await this.db.query<BallRow>(`SELECT ${BALL_COLUMNS} FROM balls WHERE match_id = $1 ORDER BY seq DESC LIMIT 1`, [m.id]);
      return { ...this.describe(m), lastBall: last ? toBall(last) : null };
    }));
  }

  describe(m: MatchRow) {
    return {
      id: m.id, name: m.name, venue: m.venue, status: 'live', oversPerInnings: m.overs, lastSeq: m.last_seq,
      teams: m.teams.map((t) => ({ name: t.name, short: t.short, players: t.players })),
      game: m.state.game, innings: m.state.innings, nextPrediction: nextOpenOver(m.state, m.overs),
    };
  }

  /** Match, scorecard and this game's balls: all a client needs to draw the page before it opens a socket. */
  async snapshot(id: string) {
    const m = await this.get(id);
    let balls = await this.gameBalls(id, m.state.game);
    // Between games, keep showing the finished one until the first ball of the next.
    if (!balls.length && m.state.game > 1) balls = await this.gameBalls(id, m.state.game - 1);
    return { match: this.describe(m), scorecard: buildScorecard(balls), balls };
  }

  async gameBalls(id: string, game: number) {
    return (await this.db.query<BallRow>(`SELECT ${BALL_COLUMNS} FROM balls WHERE match_id = $1 AND game = $2 ORDER BY seq`, [id, game])).map(toBall);
  }

  async ballsSince(id: string, since: number, limit = 100_000) {
    return (await this.db.query<BallRow>(
      `SELECT ${BALL_COLUMNS} FROM balls WHERE match_id = $1 AND seq > $2 ORDER BY seq LIMIT $3`, [id, since, limit],
    )).map(toBall);
  }

  /**
   * Bowl and store the next ball. The match row stays locked from reading the state to storing the ball, so
   * seq has no gaps or repeats and commits happen in seq order, whichever instance or admin asked.
   */
  async advance(id: string, forced?: Forced): Promise<Ball> {
    return this.db.tx(async (q) => {
      const [m] = await q.query<MatchRow>('SELECT id, teams, overs, state, last_seq FROM matches WHERE id = $1 FOR UPDATE', [id]);
      if (!m) throw new HttpError(404, 'no_match', `There is no match with id "${id}".`);
      const { ball: bowled, next } = bowl(m.state, m.teams, m.overs, Math.random, forced);
      const ball: Ball = { ...bowled, matchId: id, seq: m.last_seq + 1, createdAt: new Date().toISOString() };

      await q.query('INSERT INTO balls (match_id, seq, game, innings, over, data) VALUES ($1,$2,$3,$4,$5,$6)',
        [id, ball.seq, ball.game, ball.innings, ball.over, JSON.stringify(ball)]);
      await q.query('UPDATE matches SET state = $2, last_seq = $3 WHERE id = $1', [id, JSON.stringify(next), ball.seq]);
      if (ball.overComplete) await this.scoreOver(q, ball);
      if (next.game !== m.state.game) {
        await q.query('DELETE FROM balls WHERE match_id = $1 AND game <= $2', [id, next.game - 1 - config.retainGames]);
        await q.query('DELETE FROM summaries WHERE match_id = $1 AND game <= $2', [id, next.game - 1 - config.retainGames]);
        await q.query("DELETE FROM chat_messages WHERE match_id = $1 AND created_at < now() - interval '7 days'", [id]);
      }
      return ball;
    });
  }

  /** Runs in the same transaction as the last ball of the over, so points and score can never disagree. */
  private async scoreOver(q: Queryable, ball: Ball) {
    const points = BUCKETS.map((b) => predictionPoints(b, ball.overRuns));
    await q.query(
      `UPDATE predictions SET status = 'scored', actual_runs = $5,
         points = CASE bucket WHEN '0-5' THEN $6::int WHEN '6-10' THEN $7::int ELSE $8::int END
       WHERE match_id = $1 AND game = $2 AND innings = $3 AND over = $4 AND status = 'pending'`,
      [ball.matchId, ball.game, ball.innings, ball.over, ball.overRuns, ...points],
    );
    // Overs that will never be bowled, because the side was all out or won early.
    if (ball.inningsComplete) {
      await q.query("UPDATE predictions SET status = 'void' WHERE match_id = $1 AND game = $2 AND innings = $3 AND status = 'pending'",
        [ball.matchId, ball.game, ball.innings]);
    }
  }

  /** The shared lock makes this wait for a ball being bowled, so nobody can slip in after an over starts. */
  async predict(id: string, userId: string, p: { innings: number; over: number; bucket: Bucket }) {
    return this.db.tx(async (q) => {
      const [m] = await q.query<MatchRow>('SELECT overs, state FROM matches WHERE id = $1 FOR SHARE', [id]);
      if (!m) throw new HttpError(404, 'no_match', `There is no match with id "${id}".`);
      if (p.over >= m.overs) throw new HttpError(400, 'bad_over', `Overs in this match are numbered 0 to ${m.overs - 1}.`);
      if (!isOverOpen(m.state, p.innings, p.over)) throw new HttpError(409, 'over_locked', 'That over has already started, so predictions for it are locked.');
      const [row] = await q.query(
        `INSERT INTO predictions (user_id, match_id, game, innings, over, bucket) VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT DO NOTHING RETURNING id, game, innings, over, bucket, status, points`,
        [userId, id, m.state.game, p.innings, p.over, p.bucket],
      );
      if (!row) throw new HttpError(409, 'already_predicted', 'You have already predicted this over.');
      return row;
    });
  }

  async myPredictions(id: string, userId: string) {
    return this.db.query(
      `SELECT id, game, innings, over, bucket, status, points, actual_runs AS "actualRuns" FROM predictions
       WHERE match_id = $1 AND user_id = $2 ORDER BY id DESC LIMIT 20`, [id, userId]);
  }

  /** All-time by default; pass a game number for one game only. */
  async leaderboard(id: string, game?: number): Promise<LeaderboardEntry[]> {
    return this.db.query<LeaderboardEntry>(
      `SELECT (RANK() OVER (ORDER BY SUM(p.points) DESC, COUNT(*) FILTER (WHERE p.points = 10) DESC))::int AS rank,
         u.id AS "userId", u.name, SUM(p.points)::int AS points,
         (COUNT(*) FILTER (WHERE p.points = 10))::int AS correct, COUNT(*)::int AS predictions
       FROM predictions p JOIN users u ON u.id = p.user_id
       WHERE p.match_id = $1 AND ($2::int IS NULL OR p.game = $2::int)
       GROUP BY u.id, u.name ORDER BY rank, MIN(p.id) LIMIT 100`, [id, game ?? null]);
  }

  async setCommentary(id: string, seq: number, en: CommentaryLine, hi: CommentaryLine) {
    await this.db.query(
      'UPDATE balls SET commentary = $3, commentary_source = $4, commentary_hi = $5, commentary_hi_source = $6 WHERE match_id = $1 AND seq = $2',
      [id, seq, en.text, en.source, hi.text, hi.source]);
  }

  /** How fans have called one over. */
  async poll(id: string, p: { game: number; innings: number; over: number }) {
    const rows = await this.db.query<{ bucket: Bucket; fans: number }>(
      `SELECT bucket, COUNT(*)::int AS fans FROM predictions
       WHERE match_id = $1 AND game = $2 AND innings = $3 AND over = $4 GROUP BY bucket`, [id, p.game, p.innings, p.over]);
    const counts = Object.fromEntries(BUCKETS.map((b) => [b, rows.find((r) => r.bucket === b)?.fans ?? 0])) as Record<Bucket, number>;
    return { game: p.game, innings: p.innings, over: p.over, counts, total: rows.reduce((n, r) => n + r.fans, 0) };
  }

  async withoutCommentary(olderThanSeconds: number) {
    return (await this.db.query<BallRow>(
      `SELECT ${BALL_COLUMNS} FROM balls WHERE commentary IS NULL AND created_at < now() - $1 * interval '1 second' ORDER BY seq LIMIT 30`,
      [olderThanSeconds])).map(toBall);
  }

  /** Lease that lets exactly one instance drive the clock. If that instance dies, another takes over in seconds. */
  async holdTicker(id: string, instance: string, ttlMs: number): Promise<boolean> {
    const rows = await this.db.query(
      `UPDATE matches SET ticker = $2, ticker_until = now() + $3 * interval '1 millisecond'
       WHERE id = $1 AND auto AND (ticker = $2 OR ticker_until < now()) RETURNING id`, [id, instance, ttlMs]);
    return rows.length > 0;
  }

  async autoMatches() {
    return (await this.db.query<{ id: string }>('SELECT id FROM matches WHERE auto')).map((r) => r.id);
  }
}

export const overResult = (b: Ball) => ({ type: 'over_result', game: b.game, innings: b.innings, over: b.over, runs: b.overRuns, bucket: bucketFor(b.overRuns) });
