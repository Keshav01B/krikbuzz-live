import type { IncomingMessage, Server } from 'node:http';
import { randomUUID } from 'node:crypto';
import { WebSocket, WebSocketServer } from 'ws';
import type { Ball } from '../shared/cricket.js';
import type { Bus, LiveMessage } from './bus.js';
import type { Matches } from './matches.js';

interface Client { ws: WebSocket; lastSeq: number; replaying: boolean; held: Ball[]; alive: boolean }
interface Room { clients: Set<Client>; lastSeq: number; lastBallAt: number; work: Promise<void> }

const PAGE = 200;
/** A phone this far behind is dropped; it reconnects with its last seq and replays, rather than eating server memory. */
const MAX_BUFFERED = 2_000_000;

/** Fans every live message out to the WebSocket clients of this instance. */
export class Hub {
  private rooms = new Map<string, Room>();
  private wss = new WebSocketServer({ noServer: true, maxPayload: 1024, perMessageDeflate: false });
  private timers: NodeJS.Timeout[] = [];
  private lastHttpAudience = 0;
  private presence = new Map<string, { counts: Record<string, number>; at: number }>();
  readonly instance = randomUUID();

  constructor(private matches: Matches, private bus: Bus) {
    bus.subscribe(({ matchId, message }) => {
      if (message.type === 'presence') this.onPresence(message as any);
      else if (message.type === 'ball') this.onBall(matchId, message as Ball);
      else this.broadcast(matchId, message);
    });
    this.timers.push(setInterval(() => this.heartbeat(), 25_000), setInterval(() => this.announce(), 5_000), setInterval(() => this.watchdog(), 4_000));
  }

  attach(server: Server) {
    server.on('upgrade', (req, socket, head) => {
      if (new URL(req.url ?? '/', 'http://x').pathname !== '/ws') return socket.destroy();
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        ws.on('error', () => ws.terminate());
        this.join(ws, req).catch((e) => { console.error('ws join', e.message); ws.close(1011, 'Could not load the match'); });
      });
    });
  }

  /**
   * Replay without gaps or repeats: register first, holding live balls, then read history from the database,
   * then release what was held. Each client's lastSeq drops duplicates, so the overlap is safe.
   */
  private async join(ws: WebSocket, req: IncomingMessage) {
    const params = new URL(req.url!, 'http://x').searchParams;
    const matchId = params.get('matchId') ?? '';
    const rawSince = params.get('since');
    if (rawSince !== null && !/^\d{1,9}$/.test(rawSince)) return ws.close(4400, 'since must be a whole number');

    const client: Client = { ws, lastSeq: 0, replaying: true, held: [], alive: true };
    const room = this.room(matchId);
    room.clients.add(client);
    ws.on('close', () => { room.clients.delete(client); if (!room.clients.size) this.rooms.delete(matchId); });
    ws.on('pong', () => { client.alive = true; });
    ws.on('message', () => { client.alive = true; }); // the socket is read-only; writes go through the API

    let match;
    try { match = await this.matches.get(matchId); } catch { return ws.close(4404, 'No such match'); }

    let since = rawSince === null ? match.last_seq : Number(rawSince);
    this.send(client, { type: 'hello', matchId, lastSeq: match.last_seq, now: Date.now() });
    if (since > match.last_seq) { // the client remembers a match this database has never seen
      this.send(client, { type: 'reset', lastSeq: match.last_seq });
      since = match.last_seq;
    }
    client.lastSeq = since;
    for (;;) {
      const page = await this.matches.ballsSince(matchId, client.lastSeq, PAGE);
      if (page.length && since > 0 && page[0].seq > client.lastSeq + 1) this.send(client, { type: 'gap', from: client.lastSeq + 1, to: page[0].seq - 1 });
      for (const ball of page) this.sendBall(client, ball);
      if (page.length < PAGE || ws.readyState !== WebSocket.OPEN) break;
      await new Promise<void>((done) => ws.send('{"type":"replay"}', () => done())); // let the socket drain
    }
    for (const ball of client.held) this.sendBall(client, ball);
    client.held = [];
    client.replaying = false;
    room.lastSeq = Math.max(room.lastSeq, client.lastSeq);
  }

  private room(matchId: string): Room {
    let room = this.rooms.get(matchId);
    if (!room) this.rooms.set(matchId, (room = { clients: new Set(), lastSeq: 0, lastBallAt: Date.now(), work: Promise.resolve() }));
    return room;
  }

  /** Balls normally arrive in order. If the bus dropped or swapped one, fill the hole from the database first. */
  private onBall(matchId: string, ball: Ball) {
    const room = this.rooms.get(matchId);
    if (!room) return;
    room.work = room.work.then(async () => {
      if (ball.seq <= room.lastSeq) return;
      const hole = room.lastSeq > 0 && ball.seq > room.lastSeq + 1;
      const balls = hole ? await this.matches.ballsSince(matchId, room.lastSeq) : [ball];
      for (const b of balls) this.fanOut(room, b);
    }).catch((e) => console.error('fan-out', e.message)); // the next ball sees the hole and repairs it
  }

  private fanOut(room: Room, ball: Ball) {
    const text = JSON.stringify(ball); // serialise once, not once per client
    for (const c of room.clients) c.replaying ? c.held.push(ball) : this.sendBall(c, ball, text);
    room.lastSeq = ball.seq;
    room.lastBallAt = Date.now();
  }

  private sendBall(client: Client, ball: Ball, text = JSON.stringify(ball)) {
    if (ball.seq <= client.lastSeq) return;
    client.lastSeq = ball.seq;
    this.sendRaw(client, text);
  }

  private broadcast(matchId: string, message: LiveMessage) {
    const text = JSON.stringify(message);
    for (const c of this.rooms.get(matchId)?.clients ?? []) this.sendRaw(c, text);
  }

  private send(client: Client, message: LiveMessage) { this.sendRaw(client, JSON.stringify(message)); }

  private sendRaw(client: Client, text: string) {
    if (client.ws.readyState !== WebSocket.OPEN) return;
    if (client.ws.bufferedAmount > MAX_BUFFERED) return client.ws.terminate();
    client.ws.send(text);
  }

  private heartbeat() {
    for (const room of this.rooms.values()) for (const c of room.clients) {
      if (!c.alive) { c.ws.terminate(); continue; }
      c.alive = false;
      c.ws.ping();
    }
  }

  /** If the bus goes quiet (Redis outage), read new balls straight from the database. */
  private watchdog() {
    for (const [matchId, room] of this.rooms) {
      if (!room.lastSeq || Date.now() - room.lastBallAt < 4_000) continue;
      room.work = room.work.then(async () => {
        for (const b of await this.matches.ballsSince(matchId, room.lastSeq)) this.fanOut(room, b);
      }).catch((e) => console.error('watchdog', e.message));
    }
  }

  private announce() {
    const counts = Object.fromEntries([...this.rooms].map(([id, r]) => [id, r.clients.size]));
    this.bus.publish({ matchId: '*', message: { type: 'presence', instance: this.instance, counts } });
  }

  private onPresence(p: { instance: string; counts: Record<string, number> }) {
    this.presence.set(p.instance, { counts: p.counts, at: Date.now() });
    for (const id of this.rooms.keys()) this.broadcast(id, { type: 'viewers', count: this.viewers(id) });
  }

  /** Fans connected across all instances. */
  viewers(matchId: string) {
    let total = 0;
    for (const [id, p] of this.presence) {
      if (Date.now() - p.at > 15_000) this.presence.delete(id);
      else total += p.counts[matchId] ?? 0;
    }
    return total;
  }

  touch() { this.lastHttpAudience = Date.now(); }
  /** Is anyone reading? LLM calls for commentary are skipped when nobody is. */
  hasAudience(matchId: string) {
    return this.viewers(matchId) > 0 || !!this.rooms.get(matchId)?.clients.size || Date.now() - this.lastHttpAudience < 120_000;
  }

  close() {
    this.timers.forEach(clearInterval);
    for (const c of this.wss.clients) c.terminate();
    this.wss.close();
  }
}
