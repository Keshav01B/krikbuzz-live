import type { Ball, CommentarySource } from '../../shared/cricket.js';
import { config } from '../config.js';
import type { Db } from '../db.js';
import type { Llm } from './llm.js';
import { onlyKnownNumbers } from './numbers.js';

/** The only facts the model sees. */
export function ballFacts(b: Ball) {
  return {
    seq: b.seq, ballInOver: `${b.over}.${b.ball}`, bowler: b.bowler, striker: b.striker, runsOffBat: b.runsBat,
    ...(b.extraType && { extra: b.extraType, extraRuns: b.extras }),
    ...(b.isWicket && { wicket: b.wicketKind, out: b.playerOut, ...(b.fielder && { fielder: b.fielder }) }),
    ...(b.zone && { shot: b.shot, hitTowards: b.zone }),
    score: `${b.score.runs}/${b.score.wickets}`,
    ...(b.target && { target: b.target }),
    ...(b.overComplete && { overRuns: b.overRuns }),
  };
}

const SYSTEM = `You are a lively cricket commentator. For each ball in the JSON array, write ONE line of at most 18 words.
Use only facts in that ball's data. Do not add speeds, records, crowd, weather, fielding slips or any number that is not in the data.
Name the striker or the bowler. Vary your phrasing. Reply with JSON only: {"lines":[{"seq":1,"text":"..."}]}`;

/** Rejects a line that contradicts its ball: unknown numbers, a wrong boundary, a wicket that never fell. */
export function isGrounded(line: unknown, b: Ball): line is string {
  if (typeof line !== 'string' || line.length < 8 || line.length > 180 || /[\n<>{}]/.test(line)) return false;
  if (!onlyKnownNumbers(line, ballFacts(b))) return false;
  const lower = line.toLowerCase();
  if (!b.isWicket && /\b(out|wicket|bowled|caught|lbw|stumped|dismissed|gone|departs|goes for|walks back)\b/.test(lower)) return false;
  if (b.isWicket && /\bnot out\b|\bsurvives?\b/.test(lower)) return false;
  if (b.runsBat !== 6 && /\bsix\b|\bmaximum\b/.test(lower)) return false;
  if (b.runsBat !== 4 && b.extras < 4 && /\bfour\b/.test(lower)) return false;
  if (b.runsBat < 4 && b.extras < 4 && /\bboundary\b/.test(lower)) return false;
  if (b.extraType !== 'wide' && /\bwides?\b/.test(lower)) return false;
  if (b.extraType !== 'noball' && /\bno[- ]ball\b/.test(lower)) return false;
  return [b.striker, b.bowler].some((n) => n.split(' ').some((part) => lower.includes(part.toLowerCase())));
}

/** Balls with the same signature can share an AI-written line once the names are swapped in. */
export const signature = (b: Ball) => [b.runsBat, b.extraType ?? '-', b.extras, b.wicketKind ?? '-', b.shot, b.zone ?? '-'].join('|');

const fill = (template: string, b: Ball) =>
  template.replaceAll('{striker}', b.striker).replaceAll('{bowler}', b.bowler).replaceAll('{fielder}', b.fielder ?? '');

/** Turns an accepted line into a reusable one, or null if it mentions anything specific to that ball. */
export function toTemplate(line: string, b: Ball): string | null {
  let t = line;
  const swaps = [[b.striker, '{striker}'], [b.bowler, '{bowler}'], [b.fielder, '{fielder}']] as const;
  for (const [name, slot] of swaps) if (name) t = t.replaceAll(name, slot);
  for (const [name, slot] of swaps) if (name) for (const part of name.split(' ')) t = t.replace(new RegExp(`\\b${part}\\b`, 'g'), slot);
  return /\d|\{(\w+)\}\s*\{\1\}/.test(t) || /score|target|over\b/i.test(t) ? null : t;
}

export function templateLine(b: Ball): string {
  const where = b.zone ? ` towards ${b.zone}` : '';
  if (b.isWicket) {
    switch (b.wicketKind) {
      case 'caught': return `Out! ${b.striker} finds ${b.fielder}, and ${b.bowler} has the wicket.`;
      case 'run out': return `Run out! ${b.fielder} is too quick for ${b.striker}.`;
      case 'stumped': return `Stumped! ${b.fielder} whips off the bails with ${b.striker} out of the crease.`;
      case 'lbw': return `Leg before! ${b.bowler} traps ${b.striker} in front.`;
      default: return `Bowled! ${b.bowler} gets through ${b.striker}.`;
    }
  }
  if (b.extraType === 'wide') return b.extras > 1 ? `Wide from ${b.bowler}, and it runs away for ${b.extras} in all.` : `Wide from ${b.bowler}.`;
  if (b.extraType === 'noball') return `No-ball from ${b.bowler}${b.runsBat ? `, and ${b.striker} takes ${b.runsBat} off it` : ''}. Free hit next.`;
  if (b.extraType) return `${b.extras} ${b.extraType === 'bye' ? 'bye' : 'leg bye'}${b.extras > 1 ? 's' : ''} as ${b.striker} misses out.`;
  if (b.runsBat === 6) return `Six! ${b.striker} launches ${b.bowler}${where}.`;
  if (b.runsBat === 4) return `Four! ${b.striker} beats the field${where}.`;
  if (b.runsBat === 0) return `No run. ${b.bowler} keeps ${b.striker} quiet.`;
  return `${b.striker} plays it${where} for ${b.runsBat}.`;
}

export type SaveLine = (ball: Ball, text: string, source: CommentarySource) => Promise<void>;

/**
 * Runs beside the live feed, never in front of it: a ball is already on every screen when it is queued here.
 * Balls are batched, because at a ball every 2.5 s one call each would empty any free LLM quota.
 */
export class Commentator {
  private queue: Ball[] = [];
  private busy = false;
  private lastCall = 0;

  constructor(private db: Db, private llm: Llm, private save: SaveLine, private hasAudience: (matchId: string) => boolean) {}

  add(ball: Ball) {
    this.queue.push(ball);
    if (!this.busy) void this.drain();
  }

  private async drain() {
    this.busy = true;
    try {
      while (this.queue.length) {
        const useAi = this.llm.available && this.hasAudience(this.queue[0].matchId)
          && (await this.llm.callsToday('commentary')) < config.commentaryDailyCalls;
        if (useAi) await new Promise((r) => setTimeout(r, Math.max(0, this.lastCall + config.commentaryGapMs - Date.now())));
        const batch = this.queue.splice(0, 6);
        const lines = useAi ? await this.askAi(batch) : new Map<number, unknown>();
        for (const ball of batch) await this.finish(ball, lines.get(ball.seq));
      }
    } catch (e) {
      console.error('commentary', (e as Error).message);
    } finally {
      this.busy = false;
    }
  }

  private async askAi(batch: Ball[]) {
    this.lastCall = Date.now();
    const out = await this.llm.json({ feature: 'commentary', system: SYSTEM, user: JSON.stringify(batch.map(ballFacts)), maxTokens: 900, timeoutMs: 8000 });
    return new Map<number, unknown>(Array.isArray(out?.lines) ? out.lines.map((l: any) => [Number(l?.seq), l?.text]) : []);
  }

  private async finish(ball: Ball, line: unknown) {
    if (isGrounded(line, ball)) {
      const reusable = toTemplate(line, ball);
      if (reusable) await this.db.query('INSERT INTO commentary_lines VALUES ($1, $2) ON CONFLICT DO NOTHING', [signature(ball), reusable]);
      return this.save(ball, line, 'ai');
    }
    const [saved] = await this.db.query<{ template: string }>(
      'SELECT template FROM commentary_lines WHERE signature = $1 ORDER BY random() LIMIT 1', [signature(ball)]);
    return saved ? this.save(ball, fill(saved.template, ball), 'ai-reuse') : this.save(ball, templateLine(ball), 'template');
  }
}
