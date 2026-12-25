/** Checks every endpoint in the brief against a running server: npm run smoke -- https://your-app.onrender.com */
import { WebSocket } from 'ws';

const base = (process.argv[2] ?? 'http://localhost:3000').replace(/\/$/, '');
let failed = 0, token = '';
const check = (name: string, ok: boolean, note: unknown = '') => { if (!ok) failed++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${note ? `  ${note}` : ''}`); };
const call = async (method: string, path: string, body?: unknown, auth = true) => {
  const r = await fetch(`${base}/api${path}`, { method, headers: { 'content-type': 'application/json', ...(auth && token && { authorization: `Bearer ${token}` }) }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: (await r.json()) as any };
};

check('health', (await call('GET', '/health')).body.status === 'ok');
const email = `smoke-${Date.now()}@example.com`;
check('signup', !!(await call('POST', '/auth/signup', { email, password: 'smoke-pass', name: 'Smoke test' })).body.token);
const login = await call('POST', '/auth/login', { email, password: 'smoke-pass' });
token = login.body.token;
check('login', login.status === 200 && login.body.user.role === 'fan');
check('matches', (await call('GET', '/matches')).body.matches.some((m: any) => m.id === 'demo'));
const snap = (await call('GET', '/matches/demo')).body;
const balls = (await call('GET', `/matches/demo/balls?since=${Math.max(0, snap.match.lastSeq - 5)}`)).body.balls;
check('balls since', balls.length >= 5 || snap.match.lastSeq < 5, `${balls.length} balls`);
const live = await new Promise<any>((done) => {
  const ws = new WebSocket(`${base.replace(/^http/, 'ws')}/ws?matchId=demo&since=${snap.match.lastSeq}`);
  ws.on('message', (m) => { const b = JSON.parse(String(m)); if (b.type === 'ball') { ws.close(); done(b); } });
  setTimeout(() => done(null), 8000);
});
check('live ball on the socket', live?.seq > snap.match.lastSeq, `seq ${live?.seq}`);
const next = (await call('GET', '/matches/demo')).body.match.nextPrediction;
if (next) {
  const over = next.over + 1 < snap.match.oversPerInnings ? next.over + 1 : next.over;
  check('prediction', (await call('POST', '/matches/demo/predictions', { innings: next.innings, over, bucket: '6-10' })).status === 201);
  check('no second prediction', (await call('POST', '/matches/demo/predictions', { innings: next.innings, over, bucket: '0-5' })).status === 409);
}
check('leaderboard', Array.isArray((await call('GET', '/matches/demo/leaderboard')).body.leaderboard));
check('abuse blocked', (await call('POST', '/matches/demo/chat', { text: 'you are a bastard' })).status === 422);
const chat = [];
for (let i = 0; i < 6; i++) chat.push((await call('POST', '/matches/demo/chat', { text: `Good over (${i + 1})` })).status);
check('chat limit', chat.slice(0, 5).every((s) => s === 201) && chat[5] === 429, chat.join(' '));
const top = await call('POST', '/matches/demo/ask', { question: 'Who is the top scorer?' });
check('ask', top.status === 200 && !!top.body.answer, `[${top.body.planner}] ${top.body.answer}`);
const no = await call('POST', '/matches/demo/ask', { question: 'Who will win the next World Cup?' });
check('ask refuses', no.body.answered === false);
check('simulate is admin only', (await call('POST', '/matches/demo/simulate', {})).status === 403);
await new Promise((r) => setTimeout(r, 9000));
const recent = (await call('GET', `/matches/demo/balls?since=${live.seq - 1}`)).body.balls;
check('commentary arrives', !!recent[0]?.commentary, `[${recent[0]?.commentarySource}] ${recent[0]?.commentary}`);
console.log(failed ? `\n${failed} failed` : '\nAll passed');
process.exit(failed ? 1 : 0);
