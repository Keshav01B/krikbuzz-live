import { describe, expect, it } from 'vitest';
import { bucketFor, buildScorecard, missedSummary, oversText, perOver, predictionPoints, type Ball } from '../src/shared/cricket.js';
import { bowl, isOverOpen, newGame, nextOpenOver, type Forced, type MatchState } from '../src/server/sim/engine.js';
import { DEMO_TEAMS } from '../src/server/sim/teams.js';

/** Small seeded generator so a failure can be replayed. */
const seeded = (a: number) => () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32; };

function playGame(seed: number, overs = 20) {
  const rng = seeded(seed);
  let state = newGame(1, overs, rng);
  const balls: Ball[] = [], states: MatchState[] = [];
  while (state.game === 1) {
    states.push(state);
    const { ball, next } = bowl(state, DEMO_TEAMS, overs, rng);
    balls.push({ ...ball, seq: balls.length + 1, matchId: 't', createdAt: '' });
    state = next;
  }
  return { balls, states };
}
const play = (outcomes: Forced[]) => {
  let state = newGame(1, 20, seeded(1));
  return outcomes.map((o, i) => { const r = bowl(state, DEMO_TEAMS, 20, seeded(i + 2), o); state = r.next; return { ...r.ball, seq: i + 1, matchId: 't', createdAt: '' } as Ball; });
};

describe('rules', () => {
  it('formats overs and run rate from legal balls', () => {
    expect(oversText(27)).toBe('4.3');
    expect(perOver(45, 27)).toBe(10);
    expect(perOver(4, 0)).toBe(0);
  });
  it('puts runs in the right bucket at the edges', () => {
    expect([0, 5, 6, 10, 11, 36].map(bucketFor)).toEqual(['0-5', '0-5', '6-10', '6-10', '11+', '11+']);
  });
  it('gives 10 for the right bucket, 3 for the next one, 0 otherwise', () => {
    expect([predictionPoints('6-10', 8), predictionPoints('6-10', 5), predictionPoints('6-10', 11), predictionPoints('0-5', 11), predictionPoints('11+', 2)]).toEqual([10, 3, 3, 0, 0]);
  });
});

describe('deliveries', () => {
  it('does not count wides and no-balls as legal balls', () => {
    const balls = play(['wide', 'noball', 'dot', 'dot', 'dot', 'dot', 'dot', 'dot']);
    expect(balls.map((b) => b.score.overs)).toEqual(['0.0', '0.0', '0.1', '0.2', '0.3', '0.4', '0.5', '1.0']);
    expect(balls[7].overComplete).toBe(true);
    expect(balls[7].overRuns).toBe(2);
  });
  it('changes strike on odd runs and at the end of an over', () => {
    const b = play(['single', 'dot', 'dot', 'dot', 'dot', 'dot', 'dot']);
    expect(b[1].striker).toBe(b[0].nonStriker);
    expect(b[6].striker).toBe(b[0].striker);
    expect(b[6].bowler).not.toBe(b[5].bowler);
  });
  it('keeps strike after a plain wide or no-ball', () => {
    const b = play(['wide', 'noball', 'dot']);
    expect(b[2].striker).toBe(b[0].striker);
  });
  it('charges wides to the bowler and not to the batter', () => {
    const [card] = buildScorecard(play(['wide', 'four']));
    expect(card.batters[0]).toMatchObject({ runs: 4, balls: 1 });
    expect(card.bowlers[0]).toMatchObject({ runs: 5, legalBalls: 1 });
  });
});

describe('what you missed', () => {
  it('adds up runs, wickets and fifties from the unseen balls only', () => {
    const balls = play(['six', 'six', 'six', 'six', 'six', 'six', 'single', 'six', 'six', 'six', 'wicket', 'dot']);
    const batter = balls[0].striker, m = missedSummary(balls.slice(7), balls);
    expect(m).toMatchObject({ balls: 5, innings: [{ runs: 18, wickets: 1 }], result: null });
    expect(m.out).toHaveLength(1);
    expect(missedSummary(balls.slice(11), balls).milestones).toEqual([]);
    const solo = [...balls.slice(0, 6)].map((b) => ({ ...b, striker: batter, runsBat: 10 }));
    expect(missedSummary(solo.slice(4), solo).milestones).toEqual([`${batter} reached 50`]);
  });
});

describe('200 full games', () => {
  it('always add up', () => {
    for (let seed = 1; seed <= 200; seed++) {
      const { balls } = playGame(seed);
      const cards = buildScorecard(balls);
      expect(cards).toHaveLength(2);
      for (const c of cards) {
        const own = balls.filter((b) => b.innings === c.innings), last = own[own.length - 1];
        expect({ runs: c.runs, wickets: c.wickets, legalBalls: c.legalBalls, overs: c.overs, runRate: c.runRate }).toEqual(last.score);
        expect(c.batters.reduce((n, b) => n + b.runs, 0) + c.extras).toBe(c.runs);
        expect(c.overRuns.reduce((n, o) => n + o.runs, 0)).toBe(c.runs);
        expect(c.bowlers.reduce((n, b) => n + b.legalBalls, 0)).toBe(c.legalBalls);
        expect(c.bowlers.every((b) => b.legalBalls <= 24)).toBe(true);
        expect(c.legalBalls).toBeLessThanOrEqual(120);
        expect(c.wickets).toBeLessThanOrEqual(10);
        expect(c.batters.length).toBeLessThanOrEqual(11);
        expect(own.every((b) => b.striker !== b.nonStriker && b.bowler && b.striker && b.nonStriker)).toBe(true);
        for (let i = 1; i < own.length; i++) if (own[i].over !== own[i - 1].over) expect(own[i].bowler).not.toBe(own[i - 1].bowler);
      }
      const last = balls[balls.length - 1];
      expect(last.result).toBeTruthy();
      const chased = cards[1].runs >= cards[0].runs + 1;
      expect(last.result!.includes(chased ? cards[1].battingTeam : cards[1].runs === cards[0].runs ? 'tied' : cards[0].battingTeam)).toBe(true);
    }
  });
});

describe('prediction window', () => {
  it('closes an over at its first delivery, even a wide', () => {
    const start = newGame(1, 20, seeded(1));
    expect(isOverOpen(start, 1, 0)).toBe(true);
    const { next } = bowl(start, DEMO_TEAMS, 20, seeded(2), 'wide');
    expect(isOverOpen(next, 1, 0)).toBe(false);
    expect(nextOpenOver(next, 20)).toEqual({ innings: 1, over: 1 });
    expect(isOverOpen({ ...next, innings: 2 }, 1, 19)).toBe(false);
  });
});
