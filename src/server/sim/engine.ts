import { oversText, perOver, type Ball, type ExtraType, type WicketKind } from '../../shared/cricket.js';
import type { Team } from './teams.js';

/** Everything needed to bowl the next ball. Saved with every ball, so a restart resumes mid-over. */
export interface MatchState {
  game: number;
  innings: 1 | 2;
  /** Position of the NEXT ball. */
  over: number;
  legalInOver: number;
  /** Deliveries bowled in this over, wides and no-balls included. 0 means the over has not started. */
  deliveriesInOver: number;
  runs: number;
  wickets: number;
  overRuns: number;
  target: number | null;
  battingIndex: 0 | 1;
  striker: number;
  nonStriker: number;
  nextBatter: number;
  bowler: number;
  /** Overs completed or started by each player index of the bowling side. */
  bowled: Record<number, number>;
  freeHit: boolean;
}

export const FORCED = ['dot', 'single', 'four', 'six', 'wicket', 'wide', 'noball'] as const;
export type Forced = (typeof FORCED)[number];
type Rng = () => number;

const BOWLER_INDEXES = [5, 6, 7, 8, 9, 10];
const SHOTS = ['drive', 'flick', 'cut', 'pull', 'sweep', 'punch', 'glance', 'lofted drive'];
const ZONES = ['cover', 'mid-off', 'mid-on', 'midwicket', 'square leg', 'fine leg', 'third man', 'point'];

const pick = <T>(rng: Rng, items: readonly T[]) => items[Math.floor(rng() * items.length)];

export function newGame(game: number, overs: number, rng: Rng = Math.random): MatchState {
  const state = freshInnings({ game, innings: 1, target: null, battingIndex: rng() < 0.5 ? 0 : 1 });
  return startOver(state, overs, rng, null);
}

function freshInnings(p: Pick<MatchState, 'game' | 'innings' | 'target' | 'battingIndex'>): MatchState {
  return { ...p, over: 0, legalInOver: 0, deliveriesInOver: 0, runs: 0, wickets: 0, overRuns: 0,
    striker: 0, nonStriker: 1, nextBatter: 2, bowler: -1, bowled: {}, freeHit: false };
}

/** Choose a bowler: never two overs in a row, never over quota, and keep quotas even so nobody runs out. */
function startOver(s: MatchState, overs: number, rng: Rng, previous: number | null): MatchState {
  const quota = Math.max(1, Math.ceil(overs / 5));
  const options = BOWLER_INDEXES.filter((i) => i !== previous && (s.bowled[i] ?? 0) < quota);
  const least = Math.min(...options.map((i) => s.bowled[i] ?? 0));
  const bowler = pick(rng, options.filter((i) => (s.bowled[i] ?? 0) === least));
  return { ...s, bowler, bowled: { ...s.bowled, [bowler]: (s.bowled[bowler] ?? 0) + 1 }, legalInOver: 0, deliveriesInOver: 0, overRuns: 0 };
}

interface Outcome { runsBat: number; extras: number; extraType: ExtraType | null; wicket: WicketKind | null }
const outcome = (o: Partial<Outcome>): Outcome => ({ runsBat: 0, extras: 0, extraType: null, wicket: null, ...o });

function rollOutcome(s: MatchState, rng: Rng, forced?: Forced): Outcome {
  switch (forced) {
    case 'dot': return outcome({});
    case 'single': return outcome({ runsBat: 1 });
    case 'four': return outcome({ runsBat: 4 });
    case 'six': return outcome({ runsBat: 6 });
    case 'wide': return outcome({ extras: 1, extraType: 'wide' });
    case 'noball': return outcome({ extras: 1, extraType: 'noball' });
    case 'wicket': return outcome({ wicket: s.freeHit ? 'run out' : 'bowled' });
  }
  const r = rng();
  if (r < 0.035) return outcome({ extras: rng() < 0.08 ? 5 : 1, extraType: 'wide' });
  if (r < 0.042) return outcome({ runsBat: pick(rng, [0, 0, 1, 4, 6]), extras: 1, extraType: 'noball' });
  if (r < 0.055) return outcome({ extras: pick(rng, [1, 1, 1, 2, 4]), extraType: rng() < 0.6 ? 'legbye' : 'bye' });

  // Tail-enders score less and get out more.
  const tail = s.striker >= 7 ? 1 : 0;
  const pWicket = 0.045 + tail * 0.06;
  const w = rng();
  if (w < pWicket) {
    const kind = pick(rng, ['caught', 'caught', 'caught', 'bowled', 'bowled', 'lbw', 'run out', 'stumped'] as const);
    if (!s.freeHit || kind === 'run out') return outcome({ wicket: kind });
  }
  const x = rng() + tail * 0.12;
  if (x < 0.4) return outcome({ runsBat: 1 });
  if (x < 0.49) return outcome({ runsBat: 2 });
  if (x < 0.5) return outcome({ runsBat: 3 });
  if (x < 0.62) return outcome({ runsBat: 4 });
  if (x < 0.68) return outcome({ runsBat: 6 });
  return outcome({});
}

export type EngineBall = Omit<Ball, 'seq' | 'matchId' | 'createdAt'>;

/** Bowl one ball. Pure: same state and random numbers in, same ball and next state out. */
export function bowl(s: MatchState, teams: [Team, Team], overs: number, rng: Rng = Math.random, forced?: Forced): { ball: EngineBall; next: MatchState } {
  const batting = teams[s.battingIndex];
  const fielding = teams[s.battingIndex === 0 ? 1 : 0];
  const o = rollOutcome(s, rng, forced);

  const isLegal = o.extraType !== 'wide' && o.extraType !== 'noball';
  const total = o.runsBat + o.extras;
  const runs = s.runs + total;
  const wickets = s.wickets + (o.wicket ? 1 : 0);
  const legalInOver = s.legalInOver + (isLegal ? 1 : 0);
  const legalBalls = s.over * 6 + legalInOver;
  const overRuns = s.overRuns + total;

  const chased = s.target !== null && runs >= s.target;
  const oversUp = legalBalls >= overs * 6;
  const inningsComplete = wickets >= 10 || oversUp || chased;
  // An innings that ends mid-over also ends that over, so its predictions still get scored.
  const overComplete = legalInOver === 6 || inningsComplete;

  const others = fielding.players.filter((p) => p !== fielding.players[s.bowler]);
  const contact = o.extraType !== 'wide' && o.extraType !== 'bye' && o.extraType !== 'legbye' && o.wicket !== 'bowled' && o.wicket !== 'lbw' && o.wicket !== 'stumped';

  const ball: EngineBall = {
    type: 'ball', game: s.game, innings: s.innings, over: s.over, ball: s.legalInOver + 1,
    battingTeam: batting.name, bowlingTeam: fielding.name,
    striker: batting.players[s.striker], nonStriker: batting.players[s.nonStriker], bowler: fielding.players[s.bowler],
    runsBat: o.runsBat, extras: o.extras, extraType: o.extraType, runs: total, isLegal,
    isWicket: o.wicket !== null, wicketKind: o.wicket, playerOut: o.wicket ? batting.players[s.striker] : null,
    fielder: o.wicket === 'stumped' ? fielding.keeper : o.wicket === 'caught' || o.wicket === 'run out' ? pick(rng, others) : null,
    shot: contact ? pick(rng, SHOTS) : 'no contact', zone: contact ? pick(rng, ZONES) : null,
    score: { runs, wickets, legalBalls, overs: oversText(legalBalls), runRate: perOver(runs, legalBalls) },
    target: s.target, overComplete, overRuns, inningsComplete,
    result: inningsComplete && s.innings === 2 ? resultText(batting, fielding, runs, wickets, s.target!) : null,
    commentary: null, commentarySource: null, commentaryHi: null, commentaryHiSource: null,
  };

  if (inningsComplete) {
    if (s.innings === 2) return { ball, next: newGame(s.game + 1, overs, rng) };
    const second = freshInnings({ game: s.game, innings: 2, target: runs + 1, battingIndex: s.battingIndex === 0 ? 1 : 0 });
    return { ball, next: startOver(second, overs, rng, null) };
  }

  let { striker, nonStriker, nextBatter } = s;
  if (o.wicket) striker = nextBatter++;
  // Runs actually run between the wickets: the penalty run on a wide or no-ball is not one of them.
  const ran = o.runsBat + (isLegal ? o.extras : o.extras - 1);
  if (ran % 2 === 1) [striker, nonStriker] = [nonStriker, striker];

  const next: MatchState = {
    ...s, runs, wickets, legalInOver, overRuns, striker, nonStriker, nextBatter,
    deliveriesInOver: s.deliveriesInOver + 1,
    freeHit: o.extraType === 'noball' || (s.freeHit && !isLegal),
  };
  if (!overComplete) return { ball, next };
  return { ball, next: startOver({ ...next, over: s.over + 1, striker: nonStriker, nonStriker: striker }, overs, rng, s.bowler) };
}

function resultText(batting: Team, fielding: Team, runs: number, wickets: number, target: number): string {
  if (runs >= target) return `${batting.name} won by ${10 - wickets} wicket${wickets === 9 ? '' : 's'}`;
  if (runs === target - 1) return 'Match tied';
  const by = target - 1 - runs;
  return `${fielding.name} won by ${by} run${by === 1 ? '' : 's'}`;
}

/** An over is open for predictions until its first delivery is bowled. */
export function isOverOpen(s: MatchState, innings: number, over: number): boolean {
  if (innings !== s.innings) return innings > s.innings;
  return over > s.over || (over === s.over && s.deliveriesInOver === 0);
}

/** The next over a fan can predict, or null in the last over of an innings. */
export function nextOpenOver(s: MatchState, overs: number): { innings: 1 | 2; over: number } | null {
  if (s.deliveriesInOver === 0) return { innings: s.innings, over: s.over };
  if (s.over + 1 < overs) return { innings: s.innings, over: s.over + 1 };
  return s.innings === 1 ? { innings: 2, over: 0 } : null;
}
