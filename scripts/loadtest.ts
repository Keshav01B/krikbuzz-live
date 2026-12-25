/**
 * The brief's realtime test: many fans, every ball to every fan within a second, and a clean replay after a drop.
 *   npm run loadtest -- https://your-app.onrender.com 50 30
 * A second address, comma separated, spreads fans over two instances.
 */
import { WebSocket } from 'ws';

const [targets = 'http://localhost:3000', clients = '50', seconds = '30'] = process.argv.slice(2);
const bases = targets.split(',').map((t) => t.replace(/\/$/, ''));
const count = Number(clients), ms = Number(seconds) * 1000;

/** The server's clock minus this machine's: `hello` carries the server time, and connecting costs one round trip. */
const clock = await new Promise<{ rtt: number; offset: number }>((resolve, reject) => {
  const ws = new WebSocket(`${bases[0].replace(/^http/, 'ws')}/ws?matchId=demo`);
  let now = 0, heard = 0, asked = 0;
  ws.on('message', (raw) => {
    const m = JSON.parse(String(raw));
    if (m.type !== 'hello') return;
    now = m.now; heard = Date.now(); asked = Date.now();
    ws.ping();
  });
  ws.on('pong', () => { const rtt = Date.now() - asked; ws.close(); resolve({ rtt, offset: now + rtt / 2 - heard }); });
  ws.on('error', reject);
});

interface Fan { ws: WebSocket; base: string; seqs: number[]; since: number }
const arrivals = new Map<number, { sent: number; at: number[] }>();
const open = (base: string, since: number) => new Promise<Fan>((resolve, reject) => {
  const ws = new WebSocket(`${base.replace(/^http/, 'ws')}/ws?matchId=demo&since=${since}`);
  const fan: Fan = { ws, base, seqs: [], since };
  ws.on('message', (raw) => {
    const m = JSON.parse(String(raw));
    if (m.type !== 'ball') return;
    fan.seqs.push(m.seq);
    if (Date.now() < start) return;
    const a = arrivals.get(m.seq) ?? { sent: Date.parse(m.createdAt), at: [] };
    a.at.push(Date.now());
    arrivals.set(m.seq, a);
  });
  ws.on('open', () => resolve(fan));
  ws.on('error', reject);
});
let start = Infinity;
const inOrder = (f: Fan) => f.seqs.every((s, i) => s === f.since + 1 + i);

const { matches } = (await (await fetch(`${bases[0]}/api/matches`)).json()) as any;
const from = matches.find((m: any) => m.id === 'demo').lastSeq as number;
const fans = await Promise.all(Array.from({ length: count }, (_, i) => open(bases[i % bases.length], from)));
await new Promise((r) => setTimeout(r, 1000));
start = Date.now();
console.log(`${count} fans connected, round trip ${clock.rtt} ms. Listening for ${seconds} s...`);

// Halfway through, a fifth of the fans lose network for 7 seconds and come back with their last seq.
await new Promise((r) => setTimeout(r, ms / 2));
const dropped = fans.splice(0, Math.max(1, Math.floor(count / 5)));
dropped.forEach((f) => f.ws.terminate());
const steady = fans.length;
await new Promise((r) => setTimeout(r, 7000));
const back = await Promise.all(dropped.map((f) => open(f.base, f.seqs.at(-1) ?? f.since)));
await new Promise((r) => setTimeout(r, ms / 2));

const last = Math.min(...fans.map((f) => f.seqs.at(-1) ?? 0));
const spread: number[] = [], delay: number[] = [];
for (const [seq, a] of arrivals) if (seq <= last && a.at.length >= steady) {
  const live = a.at.sort((x, y) => x - y).slice(0, steady);
  spread.push(live[live.length - 1] - live[0]);
  delay.push(Math.max(0, live[live.length - 1] + clock.offset - a.sent));
}
const times = [...arrivals.values()].map((a) => a.sent).sort((a, b) => a - b);
const gap = Math.max(...times.slice(1).map((t, i) => t - times[i]));
const checks: [string, boolean, string][] = [
  ['every fan got every ball in order', fans.every((f) => inOrder(f) && f.seqs.length > 0), `${last - from} balls`],
  ['reconnected fans missed nothing', back.every((f) => inOrder(f) && f.seqs.length > 0), `${back.length} fans`],
  ['bowled to last fan under 1 s', Math.max(...delay) < 1000, `worst ${Math.round(Math.max(...delay))} ms, first to last fan ${Math.max(...spread)} ms`],
  ['a ball at least every 3 s', gap <= 3000, `longest gap ${gap} ms`],
];
for (const [name, ok, note] of checks) console.log(`${ok ? 'PASS' : 'FAIL'}  ${name} (${note})`);
process.exit(checks.every((c) => c[1]) ? 0 : 1);
