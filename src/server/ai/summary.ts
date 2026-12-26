import { rankBatters, rankBowlers, type InningsCard } from '../../shared/cricket.js';
import type { Llm } from './llm.js';
import { onlyKnownNumbers } from './numbers.js';

export interface Summary { innings: number; battingTeam: string; summary: string; highlights: string[]; source: 'ai' | 'template' }

function summaryFacts(c: InningsCard, result: string | null) {
  const bestOver = [...c.overRuns].sort((a, b) => b.runs - a.runs)[0];
  return {
    role: c.target ? 'batting second, chasing the target' : 'batting first, setting a target',
    battingTeam: c.battingTeam, bowlingTeam: c.bowlingTeam, total: `${c.runs}/${c.wickets}`, overs: c.overs, runRate: c.runRate, extras: c.extras,
    ...(c.target && { target: c.target }), ...(result && { result }),
    topBatters: rankBatters(c.batters).slice(0, 3).map(({ name, runs, balls, fours, sixes }) => ({ name, runs, balls, fours, sixes })),
    topBowlers: rankBowlers(c.bowlers).slice(0, 2).map(({ name, wickets, runs, overs }) => ({ name, wickets, runsConceded: runs, overs })),
    mostExpensiveOver: { overNumber: bestOver.over + 1, runs: bestOver.runs },
  };
}
type Facts = ReturnType<typeof summaryFacts>;

const SYSTEM = `You write a short summary of a cricket innings from JSON facts. Two sentences, then exactly three highlights of at most 14 words each.
Use only these facts. Every number you write must appear in them; do not add, subtract or round. No invented moments.
Follow "role": a team batting first sets a total and never chases. Write flowing sentences, not a list of figures.
Reply with JSON only: {"summary":"...","highlights":["...","...","..."]}`;

function fallback(f: Facts): Pick<Summary, 'summary' | 'highlights'> {
  const [bat] = f.topBatters, [ball] = f.topBowlers;
  return {
    summary: `${f.battingTeam} made ${f.total} in ${f.overs} overs at ${f.runRate} an over.${f.result ? ` ${f.result}.` : ''}`,
    highlights: [
      `${bat.name} led the batting with ${bat.runs} off ${bat.balls} balls.`,
      `${ball.name} finished with ${ball.wickets}/${ball.runsConceded} in ${ball.overs} overs.`,
      `Over ${f.mostExpensiveOver.overNumber} was the most expensive, going for ${f.mostExpensiveOver.runs}.`,
    ],
  };
}

export async function summarise(card: InningsCard, result: string | null, llm: Llm): Promise<Summary> {
  const facts = summaryFacts(card, result);
  const base = { innings: card.innings, battingTeam: card.battingTeam };
  const out = llm.available('summary') ? await llm.json({ feature: 'summary', system: SYSTEM, user: JSON.stringify(facts), maxTokens: 700, timeoutMs: 10_000 }) : null;
  const valid = typeof out?.summary === 'string' && out.summary.length <= 500 && Array.isArray(out.highlights) && out.highlights.length === 3
    && out.highlights.every((h: unknown) => typeof h === 'string' && h.length <= 160) && onlyKnownNumbers([out.summary, ...out.highlights].join(' '), facts);
  // Numbers can all be right and the story still wrong: a side batting first has nothing to chase.
  const wrongStory = valid && !card.target && /\b(chas\w*|pursuit|fell short|falling short)\b/i.test([out.summary, ...out.highlights].join(' '));
  return valid && !wrongStory ? { ...base, summary: out.summary, highlights: out.highlights, source: 'ai' } : { ...base, ...fallback(facts), source: 'template' };
}
