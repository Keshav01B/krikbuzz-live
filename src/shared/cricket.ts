/** Cricket rules and types shared by the server and the web app. Pure: no I/O. */

export const BUCKETS = ['0-5', '6-10', '11+'] as const;
export type Bucket = (typeof BUCKETS)[number];

export type ExtraType = 'wide' | 'noball' | 'bye' | 'legbye';
export type WicketKind = 'bowled' | 'caught' | 'lbw' | 'stumped' | 'run out';

/** One delivery. `over` is 0-based, so over 4 holds balls 4.1 to 4.6. */
export interface Ball {
  type: 'ball';
  seq: number;
  matchId: string;
  /** The demo match loops forever; each loop is a new game number. */
  game: number;
  innings: 1 | 2;
  over: number;
  /** 1-6. A wide or no-ball carries the number of the legal ball still owed. */
  ball: number;
  battingTeam: string;
  bowlingTeam: string;
  striker: string;
  nonStriker: string;
  bowler: string;
  runsBat: number;
  extras: number;
  extraType: ExtraType | null;
  /** Total runs from the delivery: runsBat + extras. */
  runs: number;
  isLegal: boolean;
  isWicket: boolean;
  wicketKind: WicketKind | null;
  playerOut: string | null;
  fielder: string | null;
  shot: string;
  zone: string | null;
  /** Innings score after this ball. */
  score: { runs: number; wickets: number; legalBalls: number; overs: string; runRate: number };
  target: number | null;
  overComplete: boolean;
  overRuns: number;
  inningsComplete: boolean;
  result: string | null;
  createdAt: string;
  commentary: string | null;
  commentarySource: CommentarySource | null;
  /** The same ball in Hinglish: Hindi in Latin letters. */
  commentaryHi: string | null;
  commentaryHiSource: CommentarySource | null;
}

export type CommentarySource = 'ai' | 'ai-reuse' | 'template';
export interface CommentaryLine { text: string; source: CommentarySource }

export interface BatterLine { name: string; runs: number; balls: number; fours: number; sixes: number; strikeRate: number; out: string | null }
export interface BowlerLine { name: string; legalBalls: number; overs: string; maidens: number; runs: number; wickets: number; economy: number }
export interface InningsCard {
  innings: 1 | 2;
  battingTeam: string;
  bowlingTeam: string;
  runs: number;
  wickets: number;
  legalBalls: number;
  overs: string;
  runRate: number;
  extras: number;
  target: number | null;
  complete: boolean;
  batters: BatterLine[];
  bowlers: BowlerLine[];
  fallOfWickets: { wicket: number; runs: number; overs: string; player: string }[];
  overRuns: { over: number; runs: number; wickets: number; complete: boolean }[];
  partnership: { runs: number; balls: number };
}

/** 27 legal balls -> "4.3". Wides and no-balls never count. */
export const oversText = (legalBalls: number) => `${Math.floor(legalBalls / 6)}.${legalBalls % 6}`;

/** Runs per six legal balls, to two decimals. */
export const perOver = (runs: number, legalBalls: number) =>
  legalBalls === 0 ? 0 : Math.round((runs * 600) / legalBalls) / 100;

export const bucketFor = (runs: number): Bucket => (runs <= 5 ? '0-5' : runs <= 10 ? '6-10' : '11+');

/** 10 for the right bucket, 3 for a neighbouring one, otherwise 0. */
export function predictionPoints(predicted: Bucket, actualRuns: number): number {
  const gap = Math.abs(BUCKETS.indexOf(predicted) - BUCKETS.indexOf(bucketFor(actualRuns)));
  return gap === 0 ? 10 : gap === 1 ? 3 : 0;
}

export function dismissalText(b: Ball): string {
  switch (b.wicketKind) {
    case 'caught': return `c ${b.fielder} b ${b.bowler}`;
    case 'stumped': return `st ${b.fielder} b ${b.bowler}`;
    case 'run out': return `run out (${b.fielder})`;
    case 'lbw': return `lbw b ${b.bowler}`;
    default: return `b ${b.bowler}`;
  }
}

/** The scorecard is always derived from the stored balls, so it cannot drift from them. */
export function buildScorecard(balls: Ball[]): InningsCard[] {
  return ([1, 2] as const)
    .map((n) => balls.filter((b) => b.innings === n))
    .filter((list) => list.length > 0)
    .map(buildInnings);
}

function buildInnings(balls: Ball[]): InningsCard {
  const first = balls[0];
  const batters = new Map<string, BatterLine>();
  const bowlers = new Map<string, BowlerLine & { byOver: Map<number, { legal: number; conceded: number }> }>();
  const overs = new Map<number, { over: number; runs: number; wickets: number; complete: boolean }>();
  const fallOfWickets: InningsCard['fallOfWickets'] = [];
  let runs = 0, wickets = 0, legalBalls = 0, extras = 0;
  let partnership = { runs: 0, balls: 0 };

  const batter = (name: string) => {
    let line = batters.get(name);
    if (!line) batters.set(name, (line = { name, runs: 0, balls: 0, fours: 0, sixes: 0, strikeRate: 0, out: null }));
    return line;
  };

  for (const b of balls) {
    const striker = batter(b.striker);
    batter(b.nonStriker);
    striker.runs += b.runsBat;
    if (b.extraType !== 'wide') striker.balls++;
    if (b.runsBat === 4) striker.fours++;
    if (b.runsBat === 6) striker.sixes++;

    let bowler = bowlers.get(b.bowler);
    if (!bowler) {
      bowler = { name: b.bowler, legalBalls: 0, overs: '0.0', maidens: 0, runs: 0, wickets: 0, economy: 0, byOver: new Map() };
      bowlers.set(b.bowler, bowler);
    }
    // Byes and leg byes are not charged to the bowler.
    const conceded = b.runsBat + (b.extraType === 'wide' || b.extraType === 'noball' ? b.extras : 0);
    const spell = bowler.byOver.get(b.over) ?? { legal: 0, conceded: 0 };
    spell.conceded += conceded;
    bowler.runs += conceded;
    if (b.isLegal) { bowler.legalBalls++; spell.legal++; legalBalls++; }
    bowler.byOver.set(b.over, spell);

    runs += b.runs;
    extras += b.extras;
    partnership.runs += b.runs;
    if (b.isLegal) partnership.balls++;

    const over = overs.get(b.over) ?? { over: b.over, runs: 0, wickets: 0, complete: false };
    over.runs += b.runs;
    over.complete = b.overComplete;

    if (b.isWicket && b.playerOut) {
      wickets++;
      over.wickets++;
      if (b.wicketKind !== 'run out') bowler.wickets++;
      batter(b.playerOut).out = dismissalText(b);
      fallOfWickets.push({ wicket: wickets, runs, overs: oversText(legalBalls), player: b.playerOut });
      partnership = { runs: 0, balls: 0 };
    }
    overs.set(b.over, over);
  }

  return {
    innings: first.innings, battingTeam: first.battingTeam, bowlingTeam: first.bowlingTeam,
    runs, wickets, legalBalls, overs: oversText(legalBalls), runRate: perOver(runs, legalBalls), extras,
    target: first.target, complete: balls[balls.length - 1].inningsComplete,
    batters: [...batters.values()].map((l) => ({ ...l, strikeRate: l.balls ? Math.round((l.runs * 1000) / l.balls) / 10 : 0 })),
    bowlers: [...bowlers.values()].map(({ byOver, ...l }) => ({
      ...l, overs: oversText(l.legalBalls), economy: perOver(l.runs, l.legalBalls),
      maidens: [...byOver.values()].filter((o) => o.legal === 6 && o.conceded === 0).length,
    })),
    fallOfWickets, overRuns: [...overs.values()], partnership,
  };
}

/** Highest runs first; fewer balls breaks a tie. */
export const rankBatters = (l: BatterLine[]) => [...l].sort((a, b) => b.runs - a.runs || a.balls - b.balls);
/** Most wickets first; fewer runs conceded breaks a tie. */
export const rankBowlers = (l: BowlerLine[]) => [...l].sort((a, b) => b.wickets - a.wickets || a.runs - b.runs);

export interface Missed { balls: number; innings: { team: string; runs: number; wickets: number }[]; out: string[]; milestones: string[]; result: string | null }

/** What happened in the balls a fan did not see. `game` is every ball of the current game, seen or not. */
export function missedSummary(missed: Ball[], game: Ball[]): Missed {
  const innings = new Map<string, Missed['innings'][number]>();
  for (const b of missed) {
    const key = `${b.game}-${b.innings}`;
    const line = innings.get(key) ?? { team: b.battingTeam, runs: 0, wickets: 0 };
    line.runs += b.runs;
    line.wickets += b.isWicket ? 1 : 0;
    innings.set(key, line);
  }
  const runsUpTo = (balls: Ball[]) => new Map(buildScorecard(balls).flatMap((c) => c.batters).map((b) => [b.name, b.runs]));
  const before = runsUpTo(game.filter((b) => b.seq < missed[0]?.seq)), now = runsUpTo(game);
  const milestones = [...now].flatMap(([name, runs]) => {
    const mark = [100, 50].find((m) => runs >= m && (before.get(name) ?? 0) < m);
    return mark ? [`${name} reached ${mark}`] : [];
  });
  return {
    balls: missed.length, innings: [...innings.values()], out: missed.filter((b) => b.isWicket).map((b) => b.playerOut!), milestones,
    result: missed.filter((b) => b.result).at(-1)?.result ?? null,
  };
}
