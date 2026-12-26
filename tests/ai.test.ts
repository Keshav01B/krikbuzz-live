import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ask, REFUSAL, runTool, type MatchFacts } from '../src/server/ai/ask.js';
import { ballFacts, Commentator, isGrounded, isGroundedHi, templateLine, templateLineHi, toTemplate } from '../src/server/ai/commentary.js';
import { Llm } from '../src/server/ai/llm.js';
import { aiBlocks, rulesBlock } from '../src/server/ai/moderation.js';
import { numbersIn, onlyKnownNumbers } from '../src/server/ai/numbers.js';
import { summarise } from '../src/server/ai/summary.js';
import { openDb, type Db } from '../src/server/db.js';
import { bowl, newGame, type Forced } from '../src/server/sim/engine.js';
import { DEMO_TEAMS } from '../src/server/sim/teams.js';
import { buildScorecard, type Ball } from '../src/shared/cricket.js';

let db: Db;
beforeAll(async () => { db = await openDb('', null); });
afterAll(() => db.close());

/** An Llm whose network is a function returning the model's text, or an HTTP status to fail with. */
const fakeLlm = (reply: (body: any) => unknown) => new Llm(db, { LLM_BASE_URL: 'http://fake', LLM_API_KEY: 'x', LLM_MODEL: 'm' } as any, (async (_url: any, init: any) => {
  const r = reply(JSON.parse(init.body));
  return typeof r === 'number' ? new Response('no', { status: r }) : Response.json({ choices: [{ message: { content: typeof r === 'string' ? r : JSON.stringify(r) } }] });
}) as any);
const noLlm = () => new Llm(db, {} as any);

function deliver(outcomes: Forced[]): Ball[] {
  let state = { ...newGame(1, 20, () => 0), battingIndex: 0 as const };
  return outcomes.map((o, i) => { const r = bowl(state, DEMO_TEAMS, 20, () => 0.3, o); state = r.next as any; return { ...r.ball, seq: i + 1, matchId: 'demo', createdAt: '' }; });
}
const factsOf = (balls: Ball[]): MatchFacts => ({
  cards: buildScorecard(balls), balls, teams: DEMO_TEAMS, overs: 20,
  players: DEMO_TEAMS.flatMap((t) => t.players.map((name) => ({ name, team: t.name }))),
});
const balls = deliver(['four', 'six', 'single', 'wicket', 'dot', 'wide', 'four', 'single']);
const facts = factsOf(balls);

describe('number guard', () => {
  it('finds digits and words', () => expect(numbersIn('Two sixes, 14.5 off 8')).toEqual([14.5, 8, 2, 6]));
  it('rejects a number that is not in the facts', () => {
    expect(onlyKnownNumbers('He has 10 off 2', { runs: 10, balls: 2 })).toBe(true);
    expect(onlyKnownNumbers('He has 11 off 2', { runs: 10, balls: 2 })).toBe(false);
  });
});

describe('commentary', () => {
  const [four, six, , wicket] = balls;
  it('accepts lines that match the ball and rejects ones that do not', () => {
    expect(isGrounded(`${four.striker} finds the rope for four!`, four)).toBe(true);
    expect(isGrounded(`${four.striker} hits a huge six!`, four)).toBe(false);
    expect(isGrounded(`${four.striker} is out!`, four)).toBe(false);
    expect(isGrounded(`${four.bowler} at 145 kmph, driven for four`, four)).toBe(false);
    expect(isGrounded('What a shot!', four)).toBe(false);
    expect(isGrounded(`${wicket.bowler} bowled him!`, wicket)).toBe(true);
    expect(isGrounded(undefined, six)).toBe(false);
  });
  it('writes a grounded fallback for every kind of ball', () => {
    for (const f of ['dot', 'single', 'four', 'six', 'wicket', 'wide', 'noball'] as Forced[]) {
      const [b] = deliver([f]);
      expect(isGrounded(templateLine(b), b) || f === 'noball', `${f}: ${templateLine(b)}`).toBe(true);
    }
  });
  it('checks Hinglish for Hindi numbers, boundaries and wickets too', () => {
    const ok = (t: string, b: Ball) => isGroundedHi(t, b);
    expect(ok(`Kya chauka maara ${four.striker} ne!`, four)).toBe(true);
    expect(ok(`${four.striker} ka gagan-chumbi chhakka!`, four)).toBe(false);
    expect(ok(`${four.striker} ne pachas pura kiya`, four)).toBe(false);
    expect(ok(`${four.striker} pavilion ki taraf`, four)).toBe(false);
    expect(ok(`${four.striker} ka शानदार shot`, four)).toBe(false);
    expect(ok(`${six.striker} ne chhakka jad diya!`, six)).toBe(true);
    expect(ok(`${wicket.bowler} ne stumps uda diye, bowled!`, wicket)).toBe(true);
  });
  it('has a grounded Hinglish fallback for every kind of ball', () => {
    for (const f of ['dot', 'single', 'four', 'six', 'wicket', 'wide'] as Forced[]) { const [b] = deliver([f]); expect(isGroundedHi(templateLineHi(b), b), templateLineHi(b)).toBe(true); }
  });
  it('keeps only name-free, number-free lines for reuse', () => {
    expect(toTemplate(`${four.striker} drives ${four.bowler} for four`, four)).toBe('{striker} drives {bowler} for four');
    expect(toTemplate(`${four.striker} moves the score to 4`, four)).toBeNull();
    expect(toTemplate(`${four.striker} hits another boundary`, four)).toBeNull();
    expect(toTemplate(`${wicket.bowler} bowls ${wicket.striker} to end the innings`, wicket)).toBeNull();
    expect(isGrounded(`${wicket.bowler} bowls ${wicket.striker} to end the innings`, wicket)).toBe(false);
  });
  it('uses the AI line when valid and falls back when the AI invents something', async () => {
    const saved: Record<number, string[]> = {};
    let finished = () => {};
    const done = new Promise<void>((r) => { finished = r; });
    const llm = fakeLlm((body) => ({ lines: JSON.parse(body.messages[1].content).map((b: any) => ({ seq: b.seq, hi: `${four.striker} ka zabardast chhakka!`, en: b.seq === 1 ? `${four.striker} times it for four!` : 'He now has 9999 career runs' })) }));
    const c = new Commentator(db, llm, async (b, en, hi) => { saved[b.seq] = [en.source, hi.source]; if (Object.keys(saved).length === 2) finished(); }, () => true);
    c.add(four); c.add(six);
    await done;
    expect(saved).toEqual({ 1: ['ai', 'template'], 2: ['template', 'ai'] });
  });
  it('sends the model nothing but the ball', () => expect(Object.keys(ballFacts(four)).sort()).toEqual(['ballInOver', 'bowler', 'hitTowards', 'runsOffBat', 'score', 'seq', 'shot', 'striker'].sort()));
});

describe('ask the match', () => {
  const q = (question: string, llm = noLlm()) => ask(question, facts, llm);
  it('answers from the stored balls without a model', async () => {
    expect((await q('Who is the top scorer?')).answer).toContain('Arjun Rathore is the top scorer with 12 off 4 balls (1 four, 1 six)');
    expect((await q('What is the score?')).answer).toContain('17/1 after 1.1 overs');
    expect((await q('what is the current run rate')).answer).toContain('14.57');
    expect((await q('How many sixes has Rathore hit?')).answer).toContain('Arjun Rathore has hit 1 six');
    expect((await q('who got out last?')).answer).toContain('Veer Shekhawat was the last to go');
    expect((await q('how many runs in the 1st over?')).answer).toContain('16 runs');
  });
  it('refuses what the data cannot answer', async () => {
    for (const x of ['Who will win?', 'How fast was the last ball?', 'What is the weather like?', 'Who won IPL 2023?', 'Tell me a joke']) expect((await q(x)).answer, x).toBe(REFUSAL);
  });
  it('says so when a player is not in the match', async () => {
    expect((await q('How many runs did Sharma score?')).answer).toContain('not in either squad');
  });
  it('lets the model choose tools but never write the answer', async () => {
    const r = await q('Rathore ka score kya hai', fakeLlm(() => ({ calls: [{ tool: 'player', player: 'Rathore' }], answer: 'He has 500' })));
    expect(r.planner).toBe('ai');
    expect(r.answer).toContain('12 off 4 balls');
    expect(r.answer).not.toContain('500');
  });
  it('falls back to rules when the model fails, talks nonsense or picks an unknown tool', async () => {
    for (const bad of [500, 'not json', { calls: [{ tool: 'drop_table' }] }]) {
      const r = await q('Who is the top scorer?', fakeLlm(() => bad));
      expect(r.planner).toBe('rules');
      expect(r.answer).toContain('12 off 4');
    }
  });
  it('has an answer before the first ball', () => expect(runTool({ tool: 'score' }, factsOf([]))).toContain('No ball has been bowled'));
});

describe('moderation', () => {
  it('blocks abuse in English and Hinglish, disguised or not', () => {
    for (const t of ['you are a bastard', 'chutiya umpire', 'f u c k off', 'fuuuuck this', 'b1tch', 'f*u*c*k', 'I will kill you', 'तुम चूतिया हो', 'sh!t team']) expect(rulesBlock(t), t).toBe(true);
  });
  it('leaves cricket talk alone', () => {
    for (const t of ['What a killer shot!', 'Smashed him for six', 'worst over ever, drop him', 'class act', 'Scunthorpe fans here', '4 6 4 6!', 'that was a peach', 'a b c d', 'क्या शॉट है!']) expect(rulesBlock(t), t).toBe(false);
  });
  it('uses the model verdict, and lets the message pass if the model is down', async () => {
    expect(await aiBlocks(fakeLlm(() => ({ allow: false })), 'x')).toBe(true);
    expect(await aiBlocks(fakeLlm(() => ({ allow: true })), 'x')).toBe(false);
    expect(await aiBlocks(fakeLlm(() => 500), 'x')).toBe(false);
  });
});

describe('innings summary', () => {
  const [card] = facts.cards;
  it('keeps a grounded AI summary and replaces one with an invented number', async () => {
    const good = { summary: `Jaipur Jharokhas made 17/1.`, highlights: ['Rathore made 12', 'One wicket fell', 'A lively first over'] };
    expect((await summarise(card, null, fakeLlm(() => good))).source).toBe('ai');
    expect((await summarise(card, null, fakeLlm(() => ({ ...good, summary: 'Jaipur Jharokhas chased 17/1.' })))).source).toBe('template');
    const bad = await summarise(card, null, fakeLlm(() => ({ ...good, summary: 'They made 203.' })));
    expect(bad.source).toBe('template');
    expect(bad.highlights).toHaveLength(3);
  });
});

describe('llm client', () => {
  it('keeps Groq for fans, not commentary, unless it is the only key', async () => {
    const hosts = async (env: object, feature: string) => {
      const seen: string[] = [];
      const llm = new Llm(db, env as any, (async (u: any) => { seen.push(new URL(u).host); return new Response('quota', { status: 429 }); }) as any);
      await llm.json({ feature, system: '', user: '', timeoutMs: 1000 });
      return seen;
    };
    const both = { GEMINI_API_KEY: 'a', GROQ_API_KEY: 'b' };
    expect(await hosts(both, 'commentary')).toEqual(['generativelanguage.googleapis.com']);
    expect(await hosts(both, 'ask')).toEqual(['api.groq.com', 'generativelanguage.googleapis.com']);
    expect(await hosts({ GROQ_API_KEY: 'b' }, 'commentary')).toEqual(['api.groq.com']);
  });
  it('moves to the next provider on a quota error and rests the first', async () => {
    const seen: string[] = [];
    const llm = new Llm(db, { GEMINI_API_KEY: 'a', GROQ_API_KEY: 'b' } as any, (async (url: any) => {
      seen.push(new URL(url).host);
      return String(url).includes('google') ? new Response('quota', { status: 429 }) : Response.json({ choices: [{ message: { content: '{"ok":1}' } }] });
    }) as any);
    const req = { feature: 't', system: '', user: '', timeoutMs: 1000 };
    expect(await llm.json(req)).toEqual({ ok: 1 });
    expect(await llm.json(req)).toEqual({ ok: 1 });
    expect(seen).toEqual(['generativelanguage.googleapis.com', 'api.groq.com', 'api.groq.com']);
  });
});
