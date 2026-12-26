import compression from 'compression';
import cors from 'cors';
import express, { type NextFunction, type Request, type Response } from 'express';
import helmet from 'helmet';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';
import { BUCKETS } from '../shared/cricket.js';
import { ask, factsFrom } from './ai/ask.js';
import type { Llm } from './ai/llm.js';
import { aiBlocks, rulesBlock } from './ai/moderation.js';
import { identify, login, requireAdmin, requireUser, signup } from './auth.js';
import type { Bus } from './bus.js';
import type { Db } from './db.js';
import { HttpError } from './errors.js';
import type { Hub } from './hub.js';
import type { Live } from './live.js';
import type { Matches } from './matches.js';
import type { Push } from './push.js';
import { FORCED } from './sim/engine.js';

const email = z.string().trim().toLowerCase().max(200).pipe(z.email('Enter a valid email address.'));
const text = (label: string, max: number) => z.string(`${label} is required.`).trim().min(1, `${label} is required.`).max(max, `${label} can be at most ${max} characters.`);
const Signup = z.object({ email, password: z.string().min(6, 'Use at least 6 characters for the password.').max(200), name: text('Name', 60) });
const Login = z.object({ email, password: z.string().min(1).max(200) });
const Prediction = z.object({ innings: z.int().min(1).max(2), over: z.int().min(0), bucket: z.enum(BUCKETS, `Bucket must be one of ${BUCKETS.join(', ')}.`) });
const Simulate = z.object({ balls: z.int().min(1).max(12).default(1), outcome: z.enum(FORCED).optional() });
const Subscription = z.object({
  endpoint: z.url({ protocol: /^https$/, hostname: /(^|\.)(googleapis\.com|mozilla\.com|windows\.com|apple\.com)$/ }),
  keys: z.object({ p256dh: z.string().max(200), auth: z.string().max(100) }),
});

function parse<T extends z.ZodType>(schema: T, body: unknown): z.infer<T> {
  const result = schema.safeParse(body ?? {});
  if (!result.success) throw new HttpError(400, 'invalid_input', result.error.issues[0].message);
  return result.data;
}

export interface Services { db: Db; matches: Matches; live: Live; hub: Hub; bus: Bus; llm: Llm; push: Push }

export function createApp({ db, matches, live, hub, bus, llm, push }: Services) {
  const app = express();
  app.set('trust proxy', 1);
  app.use(helmet({ contentSecurityPolicy: { directives: { 'connect-src': ["'self'", 'ws:', 'wss:'], 'upgrade-insecure-requests': null } } }));
  app.use(cors()); // no cookies are used, so any origin may call the API with a bearer token
  app.use(compression());

  const api = express.Router();
  api.use(express.json({ limit: '10kb' }));
  api.get('/health', (_req, res) => { res.json({ status: 'ok' }); });
  api.use(identify(db));

  const limit = async (key: string, max: number, windowMs: number, message: string) => {
    const wait = await bus.limit(key, max, windowMs);
    if (wait > 0) throw new HttpError(429, 'rate_limited', message, Math.ceil(wait / 1000));
  };

  api.post('/auth/signup', async (req, res) => {
    res.status(201).json(await signup(db, parse(Signup, req.body)));
  });
  api.post('/auth/login', async (req, res) => {
    const input = parse(Login, req.body);
    await limit(`login:${req.ip}:${input.email}`, 10, 60_000, 'Too many login attempts. Wait a minute and try again.');
    res.json(await login(db, input));
  });
  api.get('/auth/me', requireUser, (req, res) => { res.json({ user: req.user }); });

  api.get('/matches', async (_req, res) => { res.json({ matches: await matches.list() }); });
  api.get('/matches/:id', async (req, res) => {
    hub.touch();
    res.json({ ...(await matches.snapshot(req.params.id)), viewers: hub.viewers(req.params.id) });
  });
  api.get('/matches/:id/balls', async (req, res) => {
    hub.touch();
    const { since } = parse(z.object({ since: z.coerce.number('since must be a whole number.').int().min(0).max(2_000_000_000).default(0) }), req.query);
    await matches.get(req.params.id);
    res.json({ balls: await matches.ballsSince(req.params.id, since) });
  });

  api.post('/matches/:id/predictions', requireUser, async (req, res) => {
    const id = String(req.params.id);
    const prediction = await matches.predict(id, req.user!.id, parse(Prediction, req.body));
    res.status(201).json({ prediction, poll: await matches.poll(id, prediction) });
    live.queueLeaderboard(id);
    live.queuePoll(id, prediction);
  });
  api.get('/matches/:id/predictions/me', requireUser, async (req, res) => {
    res.json({ predictions: await matches.myPredictions(String(req.params.id), req.user!.id) });
  });
  api.get('/matches/:id/predictions/poll', async (req, res) => {
    const p = parse(z.object({ innings: z.coerce.number().int().min(1).max(2), over: z.coerce.number().int().min(0).max(100), game: z.coerce.number().int().min(1).max(1e9).optional() }), req.query);
    const { state } = await matches.get(req.params.id);
    res.json({ poll: await matches.poll(req.params.id, { ...p, game: p.game ?? state.game }) });
  });
  api.get('/matches/:id/leaderboard', async (req, res) => {
    const { game } = parse(z.object({ game: z.coerce.number().int().optional() }), req.query);
    await matches.get(req.params.id);
    res.json({ leaderboard: await matches.leaderboard(req.params.id, game) });
  });

  api.get('/matches/:id/chat', async (req, res) => {
    const rows = await db.query(
      `SELECT c.id, c.text, c.created_at AS "createdAt", u.id AS "userId", u.name FROM chat_messages c JOIN users u ON u.id = c.user_id
       WHERE c.match_id = $1 ORDER BY c.id DESC LIMIT 50`, [req.params.id]);
    res.json({ messages: rows.reverse() });
  });
  api.post('/matches/:id/chat', requireUser, async (req, res) => {
    const id = String(req.params.id), user = req.user!;
    const { text: message } = parse(z.object({ text: text('Message', 300) }), req.body);
    await matches.get(id);
    const blocked = () => new HttpError(422, 'message_blocked', 'That message was not sent because it looks abusive. Keep it about the cricket.');
    // Cheap rules first, then the limit, then the model: a flood never reaches the paid step.
    if (rulesBlock(message)) throw blocked();
    await limit(`chat:${user.id}`, 5, 10_000, 'You can send 5 messages every 10 seconds. Wait a moment.');
    if (await aiBlocks(llm, message)) throw blocked();
    const [row] = await db.query('INSERT INTO chat_messages (match_id, user_id, text) VALUES ($1,$2,$3) RETURNING id, created_at AS "createdAt"', [id, user.id, message]);
    const sent = { id: row.id, text: message, createdAt: row.createdAt, userId: user.id, name: user.name };
    bus.publish({ matchId: id, message: { type: 'chat', message: sent } });
    res.status(201).json({ message: sent });
  });

  api.post('/matches/:id/ask', async (req, res) => {
    const { question } = parse(z.object({ question: text('Question', 300) }), req.body);
    await limit(`ask:${req.user?.id ?? req.ip}`, 20, 60_000, 'That is a lot of questions. Try again in a minute.');
    res.json(await ask(question, factsFrom(await matches.snapshot(req.params.id)), llm));
  });
  api.get('/matches/:id/summaries', async (req, res) => {
    const rows = await db.query('SELECT data FROM summaries WHERE match_id = $1 ORDER BY game DESC, innings DESC LIMIT 4', [req.params.id]);
    res.json({ summaries: rows.map((r) => r.data) });
  });

  /** Bowl extra balls right now, optionally with a chosen outcome. */
  api.post('/matches/:id/simulate', requireAdmin, async (req, res) => {
    const { balls: count, outcome } = parse(Simulate, req.body);
    const balls = [];
    for (let i = 0; i < count; i++) balls.push(await live.bowl(String(req.params.id), outcome));
    res.json({ balls });
  });

  api.get('/push/key', (_req, res) => { res.json({ publicKey: push.publicKey }); });
  api.post('/matches/:id/push', async (req, res) => {
    const id = String(req.params.id);
    await matches.get(id);
    await limit(`push:${req.ip}`, 20, 60_000, 'Too many attempts. Wait a minute.');
    await push.subscribe(id, parse(Subscription, req.body));
    res.status(201).json({ subscribed: true });
  });
  api.delete('/matches/:id/push', async (req, res) => {
    await push.unsubscribe(parse(z.object({ endpoint: z.string().max(1000) }), req.body).endpoint);
    res.json({ subscribed: false });
  });
  api.use((_req, _res) => { throw new HttpError(404, 'not_found', 'There is nothing at this address.'); });

  api.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof HttpError) {
      if (err.retryAfter) res.set('Retry-After', String(err.retryAfter));
      return void res.status(err.status).json({ error: err.message, code: err.code });
    }
    if (err?.type === 'entity.parse.failed') return void res.status(400).json({ error: 'The request body is not valid JSON.', code: 'invalid_json' });
    if (err?.type === 'entity.too.large') return void res.status(413).json({ error: 'The request body is too large.', code: 'too_large' });
    console.error(err);
    res.status(500).json({ error: 'Something went wrong on our side. Try again.', code: 'server_error' });
  });
  app.use('/api', api);

  const web = resolve('dist/web');
  if (existsSync(web)) {
    app.use(express.static(web, { setHeaders: (res, path) => { res.setHeader('Cache-Control', path.includes('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache'); } }));
    app.get('/{*path}', (_req, res) => { res.sendFile(resolve(web, 'index.html')); });
  }
  return app;
}
