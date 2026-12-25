import { Redis } from 'ioredis';
import { EventEmitter } from 'node:events';
import type { Ball } from '../shared/cricket.js';

export type LiveMessage = Ball | { type: string; [key: string]: unknown };
export interface BusEvent { matchId: string; message: LiveMessage }

/** Carries live messages between server instances. Every instance, the sender included, receives each event. */
export interface Bus {
  publish(event: BusEvent): void;
  subscribe(fn: (event: BusEvent) => void): void;
  /** Sliding window. Returns 0 if allowed, otherwise the milliseconds until a slot frees up. */
  limit(key: string, max: number, windowMs: number): Promise<number>;
  close(): Promise<void>;
}

export function openBus(redisUrl: string): Bus {
  return redisUrl ? redisBus(redisUrl) : memoryBus();
}

export function memoryBus(): Bus {
  const emitter = new EventEmitter();
  const hits = new Map<string, number[]>();
  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [k, times] of hits) if (!times.length || now - times[times.length - 1] > 600_000) hits.delete(k);
  }, 60_000).unref();
  return {
    publish: (e) => void emitter.emit('event', e),
    subscribe: (fn) => void emitter.on('event', fn),
    async limit(key, max, windowMs) {
      const now = Date.now();
      const recent = (hits.get(key) ?? []).filter((t) => now - t < windowMs);
      hits.set(key, recent);
      if (recent.length >= max) return recent[0] + windowMs - now;
      recent.push(now);
      return 0;
    },
    close: async () => clearInterval(sweep),
  };
}

// Atomic, so parallel requests on different instances cannot slip past the limit.
const LIMIT_LUA = `
local now, window, max = tonumber(ARGV[1]), tonumber(ARGV[2]), tonumber(ARGV[3])
redis.call('ZREMRANGEBYSCORE', KEYS[1], 0, now - window)
if redis.call('ZCARD', KEYS[1]) >= max then
  return math.max(1, tonumber(redis.call('ZRANGE', KEYS[1], 0, 0, 'WITHSCORES')[2]) + window - now)
end
redis.call('ZADD', KEYS[1], now, ARGV[4])
redis.call('PEXPIRE', KEYS[1], window)
return 0`;

function redisBus(url: string): Bus {
  const CHANNEL = 'krikbuzz:live';
  const pub = new Redis(url, { maxRetriesPerRequest: 1 });
  const sub = new Redis(url, { maxRetriesPerRequest: null });
  const local = memoryBus();
  let subscribed = false;
  for (const c of [pub, sub]) c.on('error', (e) => console.error('redis', e.message));
  sub.on('ready', () => sub.subscribe(CHANNEL).then(() => { subscribed = true; }, () => {}));
  sub.on('close', () => { subscribed = false; });
  sub.on('message', (_channel, raw) => local.publish(JSON.parse(raw)));
  return {
    publish(e) {
      // If Redis is down this instance's fans still get the ball; other instances recover it from the database.
      // A ball delivered twice is harmless because every client drops a seq it already has.
      if (!subscribed) local.publish(e);
      pub.publish(CHANNEL, JSON.stringify(e)).catch(() => { if (subscribed) local.publish(e); });
    },
    subscribe: local.subscribe,
    async limit(key, max, windowMs) {
      try {
        return Number(await pub.eval(LIMIT_LUA, 1, `krikbuzz:limit:${key}`, Date.now(), windowMs, max, `${Date.now()}-${Math.random()}`));
      } catch {
        return local.limit(key, max, windowMs);
      }
    },
    async close() { pub.disconnect(); sub.disconnect(); await local.close(); },
  };
}
