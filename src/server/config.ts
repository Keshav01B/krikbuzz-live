import { randomBytes } from 'node:crypto';

const int = (name: string, fallback: number) => {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && process.env[name] ? n : fallback;
};

const production = process.env.NODE_ENV === 'production';
if (production && !process.env.JWT_SECRET) throw new Error('JWT_SECRET is required in production');

export const config = {
  production,
  port: int('PORT', 3000),
  databaseUrl: process.env.DATABASE_URL ?? '',
  redisUrl: process.env.REDIS_URL ?? '',
  jwtSecret: process.env.JWT_SECRET ?? randomBytes(32).toString('hex'),
  adminEmail: process.env.ADMIN_EMAIL ?? '',
  adminPassword: process.env.ADMIN_PASSWORD ?? '',
  /** Must stay under 3000: the brief asks for at least one ball every 3 seconds. */
  ballIntervalMs: Math.min(int('BALL_INTERVAL_MS', 2500), 2900),
  oversPerInnings: int('OVERS_PER_INNINGS', 20),
  /** Finished games of the looping match whose balls are kept for replay. */
  retainGames: int('RETAIN_GAMES', 6),
  commentaryGapMs: int('COMMENTARY_GAP_MS', 15000),
  commentaryDailyCalls: int('COMMENTARY_DAILY_CALLS', 400),
  pushContact: process.env.PUSH_CONTACT ?? 'mailto:admin@example.com',
};
