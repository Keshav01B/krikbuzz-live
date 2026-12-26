import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import type { Ball } from '../src/shared/cricket.js';

process.env.ADMIN_EMAIL = 'admin@test.dev';
process.env.ADMIN_PASSWORD = 'admin-pass-123';
process.env.OVERS_PER_INNINGS = '20';

const { startServer } = await import('../src/server/server.js');
const { openDb } = await import('../src/server/db.js');
const { Llm } = await import('../src/server/ai/llm.js');

let app: Awaited<ReturnType<typeof startServer>>, base: string, admin: string;
let n = 0;

async function call(method: string, path: string, body?: unknown, token?: string) {
  const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }) }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as any };
}
const newFan = async (name = 'Fan') => (await call('POST', '/api/auth/signup', { email: `fan${++n}@test.dev`, password: 'secret123', name })).body.token as string;
const simulate = (body: object = {}) => call('POST', '/api/matches/demo/simulate', body, admin);
const state = async () => (await call('GET', '/api/matches/demo')).body;
/** Bowl dots until a fresh over is about to start, then return its position. */
async function toOverStart() {
  for (;;) {
    const [ball] = (await simulate({ outcome: 'dot' })).body.balls as Ball[];
    if (ball.overComplete) return (await state()).match.nextPrediction as { innings: number; over: number };
  }
}
function listen(since?: number) {
  const ws = new WebSocket(`${base.replace('http', 'ws')}/ws?matchId=demo${since === undefined ? '' : `&since=${since}`}`);
  const messages: any[] = [];
  ws.on('message', (m) => messages.push(JSON.parse(String(m))));
  return { ws, messages, balls: () => messages.filter((m) => m.type === 'ball') as Ball[], ready: until(() => messages.some((m) => m.type === 'hello')) };
}
async function until(check: () => boolean, ms = 5000) {
  const end = Date.now() + ms;
  while (!check()) { if (Date.now() > end) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 10)); }
}
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

beforeAll(async () => {
  const db = await openDb('', null);
  app = await startServer({ db, llm: new Llm(db, {} as any), clock: false, port: 0 });
  base = `http://localhost:${app.port}`;
  admin = (await call('POST', '/api/auth/login', { email: 'admin@test.dev', password: 'admin-pass-123' })).body.token;
});
afterAll(async () => { await app.stop(); await app.db.close(); });

describe('auth and roles', () => {
  it('answers health', async () => expect(await call('GET', '/api/health')).toEqual({ status: 200, body: { status: 'ok' } }));
  it('signs up and logs in without leaking the hash', async () => {
    const up = await call('POST', '/api/auth/signup', { email: 'Asha@Test.dev', password: 'secret123', name: 'Asha' });
    expect(up.status).toBe(201);
    expect(up.body.user).toEqual({ id: expect.any(String), email: 'asha@test.dev', name: 'Asha', role: 'fan' });
    const inn = await call('POST', '/api/auth/login', { email: 'asha@test.dev', password: 'secret123' });
    expect(inn.body.token).toEqual(expect.any(String));
  });
  it('rejects bad input, a taken email, a wrong password and a forged token', async () => {
    expect((await call('POST', '/api/auth/signup', { email: 'nope', password: 'secret123', name: 'A' })).status).toBe(400);
    expect((await call('POST', '/api/auth/signup', { email: 'asha@test.dev', password: 'secret123', name: 'A' })).status).toBe(409);
    expect((await call('POST', '/api/auth/login', { email: 'asha@test.dev', password: 'wrong' })).status).toBe(401);
    expect((await call('GET', '/api/auth/me', undefined, 'a.b.c')).status).toBe(401);
  });
  it('ignores a role sent at sign-up, and keeps simulate for admins', async () => {
    const { body } = await call('POST', '/api/auth/signup', { email: 'sneaky@test.dev', password: 'secret123', name: 'S', role: 'admin' });
    expect(body.user.role).toBe('fan');
    expect((await call('POST', '/api/matches/demo/simulate', {}, body.token)).status).toBe(403);
    expect((await call('POST', '/api/matches/demo/simulate', {})).status).toBe(401);
    expect((await simulate()).status).toBe(200);
  });
});

describe('live feed', () => {
  it('lists the demo match and replays by seq', async () => {
    expect((await call('GET', '/api/matches')).body.matches[0].id).toBe('demo');
    await simulate({ balls: 5 });
    const all = (await call('GET', '/api/matches/demo/balls?since=0')).body.balls as Ball[];
    expect(all.map((b) => b.seq)).toEqual(range(1, all.length));
    const tail = (await call('GET', `/api/matches/demo/balls?since=${all.length - 2}`)).body.balls;
    expect(tail.map((b: Ball) => b.seq)).toEqual([all.length - 1, all.length]);
    expect((await call('GET', '/api/matches/nope/balls')).status).toBe(404);
    expect((await call('GET', '/api/matches/demo/balls?since=abc')).status).toBe(400);
  });
  it('gives every ball a line of commentary', async () => {
    await new Promise((r) => setTimeout(r, 200));
    const all = (await call('GET', '/api/matches/demo/balls')).body.balls as Ball[];
    expect(all.every((b) => b.commentary && b.commentaryHi)).toBe(true);
  });
  it('repairs commentary lost in a crash', async () => {
    await app.db.query('UPDATE balls SET commentary = NULL WHERE seq = 2');
    await app.live.sweep(-1);
    await new Promise((r) => setTimeout(r, 200));
    expect((await call('GET', '/api/matches/demo/balls?since=1')).body.balls[0].commentary).toBeTruthy();
  });
  it('allocates seq without gaps under parallel requests', async () => {
    const before = (await state()).match.lastSeq;
    const out = await Promise.all(Array.from({ length: 10 }, () => simulate()));
    expect(out.map((r) => r.body.balls[0].seq).sort((a, b) => a - b)).toEqual(range(before + 1, before + 10));
  });
});

describe('realtime', () => {
  it('sends every ball to 50 fans in order, within a second', async () => {
    const fans = range(1, 50).map(() => listen());
    await Promise.all(fans.map((f) => f.ready));
    const start = (await state()).match.lastSeq;
    const late: number[] = [];
    fans.forEach((f) => f.ws.on('message', (m) => { const b = JSON.parse(String(m)); if (b.type === 'ball') late.push(Date.now() - Date.parse(b.createdAt)); }));
    await simulate({ balls: 10 });
    await until(() => fans.every((f) => f.balls().length >= 10));
    for (const f of fans) { expect(f.balls().map((b) => b.seq)).toEqual(range(start + 1, start + 10)); f.ws.close(); }
    expect(Math.max(...late)).toBeLessThan(1000);
  });
  it('replays missed balls before live ones, with no gap or repeat while balls keep coming', async () => {
    const bowling = simulate({ balls: 12 });
    const fans = range(1, 10).map(() => listen(3));
    await bowling;
    const last = (await simulate({ balls: 3 })).body.balls[2].seq;
    await until(() => fans.every((f) => f.balls().at(-1)?.seq === last));
    for (const f of fans) { expect(f.balls().map((b) => b.seq)).toEqual(range(4, last)); f.ws.close(); }
  });
  it('tells a client from another database to reset', async () => {
    const f = listen(999_999);
    await until(() => f.messages.some((m) => m.type === 'reset'));
    await simulate();
    await until(() => f.balls().length === 1);
    f.ws.close();
  });
  it('closes the socket for a match that does not exist', async () => {
    const ws = new WebSocket(`${base.replace('http', 'ws')}/ws?matchId=nope&since=0`);
    expect(await new Promise((r) => ws.on('close', r))).toBe(4404);
  });
});

describe('predictions', () => {
  it('needs a login and valid input', async () => {
    const fan = await newFan();
    expect((await call('POST', '/api/matches/demo/predictions', { innings: 1, over: 19, bucket: '0-5' })).status).toBe(401);
    expect((await call('POST', '/api/matches/demo/predictions', { innings: 1, over: 19, bucket: '7' }, fan)).status).toBe(400);
    expect((await call('POST', '/api/matches/demo/predictions', { innings: 1, over: 20, bucket: '0-5' }, fan)).status).toBe(400);
  });
  it('scores 10, 3 and 0, locks at the first ball, and allows one per over', async () => {
    const [a, b, c] = [await newFan('Ten'), await newFan('Three'), await newFan('Zero')];
    const next = await toOverStart();
    const predict = (t: string, bucket: string, p = next) => call('POST', '/api/matches/demo/predictions', { ...p, bucket }, t);
    expect((await Promise.all([predict(a, '11+'), predict(a, '11+'), predict(a, '0-5')])).map((r) => r.status).sort()).toEqual([201, 409, 409]);
    // Whichever of the three won the race is what counts, so give the asserted fans their own calls.
    const d = await newFan('Exact');
    expect((await predict(d, '11+')).status).toBe(201);
    expect((await predict(b, '6-10')).status).toBe(201);
    expect((await predict(c, '0-5')).status).toBe(201);
    const { poll } = (await call('GET', `/api/matches/demo/predictions/poll?innings=${next.innings}&over=${next.over}`)).body;
    expect(poll.total).toBe(4);
    expect(poll.counts['6-10']).toBe(1);
    await simulate({ outcome: 'four' });
    expect((await predict(await newFan(), '11+')).body.code).toBe('over_locked');
    await simulate({ outcome: 'four', balls: 5 });
    const board = (await call('GET', '/api/matches/demo/leaderboard')).body.leaderboard;
    const points = Object.fromEntries(board.map((e: any) => [e.name, e.points]));
    expect(points).toMatchObject({ Exact: 10, Three: 3, Zero: 0 });
    expect(board[0].email).toBeUndefined();
    const mine = (await call('GET', '/api/matches/demo/predictions/me', undefined, d)).body.predictions;
    expect(mine[0]).toMatchObject({ status: 'scored', points: 10, actualRuns: 24 });
  });
  it('voids predictions for overs an all-out side never faces', async () => {
    const fan = await newFan('Void');
    const { innings } = await toOverStart();
    expect((await call('POST', '/api/matches/demo/predictions', { innings, over: 19, bucket: '0-5' }, fan)).status).toBe(201);
    for (;;) if ((await simulate({ outcome: 'wicket' })).body.balls[0].inningsComplete) break;
    expect((await call('GET', '/api/matches/demo/predictions/me', undefined, fan)).body.predictions[0].status).toBe('void');
    await until(() => true);
    await new Promise((r) => setTimeout(r, 200));
    expect((await call('GET', '/api/matches/demo/summaries')).body.summaries[0].highlights).toHaveLength(3);
  });
});

describe('chat', () => {
  it('delivers live, blocks abuse with 422 and limits to 5 in 10 seconds', async () => {
    const fan = await newFan('Chatty'), f = listen();
    await f.ready;
    const say = (text: string) => call('POST', '/api/matches/demo/chat', { text }, fan);
    expect((await say('you chutiya')).status).toBe(422);
    const sent = await Promise.all(range(1, 7).map((i) => say(`What a shot ${i}`)));
    expect(sent.map((r) => r.status).sort()).toEqual([201, 201, 201, 201, 201, 429, 429]);
    await until(() => f.messages.filter((m) => m.type === 'chat').length === 5);
    expect((await call('GET', '/api/matches/demo/chat')).body.messages).toHaveLength(5);
    expect((await call('POST', '/api/matches/demo/chat', { text: 'hi' })).status).toBe(401);
    expect((await say('   ')).status).toBe(400);
    f.ws.close();
  });
});

describe('ask', () => {
  it('matches the scorecard', async () => {
    await simulate({ outcome: 'six' });
    const { scorecard } = await state();
    const top = scorecard.flatMap((c: any) => c.batters).sort((a: any, b: any) => b.runs - a.runs || a.balls - b.balls)[0];
    const { status, body } = await call('POST', '/api/matches/demo/ask', { question: 'Who is the top scorer?' });
    expect(status).toBe(200);
    expect(body.answer).toContain(`${top.name} is the top scorer with ${top.runs} off ${top.balls}`);
    expect((await call('POST', '/api/matches/demo/ask', {})).status).toBe(400);
  });
});
