import * as webpush from 'web-push';
import { dismissalText, type Ball } from '../shared/cricket.js';
import { config } from './config.js';
import type { Db } from './db.js';

/** Wicket alerts through the browser's push service. The key pair is made once and kept in the database. */
export class Push {
  publicKey = '';
  constructor(private db: Db) {}

  async init() {
    await this.db.query("INSERT INTO settings VALUES ('vapid', $1) ON CONFLICT DO NOTHING", [JSON.stringify(webpush.generateVAPIDKeys())]);
    const [{ value }] = await this.db.query("SELECT value FROM settings WHERE key = 'vapid'");
    this.publicKey = value.publicKey;
    webpush.setVapidDetails(config.pushContact, value.publicKey, value.privateKey);
  }

  async subscribe(matchId: string, sub: { endpoint: string; keys: { p256dh: string; auth: string } }) {
    await this.db.query(
      'INSERT INTO push_subscriptions (endpoint, match_id, keys) VALUES ($1,$2,$3) ON CONFLICT (endpoint) DO UPDATE SET match_id = $2, keys = $3',
      [sub.endpoint, matchId, JSON.stringify(sub.keys)]);
  }
  async unsubscribe(endpoint: string) { await this.db.query('DELETE FROM push_subscriptions WHERE endpoint = $1', [endpoint]); }

  async wicket(b: Ball) {
    const subs = await this.db.query('SELECT endpoint, keys FROM push_subscriptions WHERE match_id = $1', [b.matchId]);
    const payload = JSON.stringify({
      title: `Wicket! ${b.playerOut} is out`, body: `${dismissalText(b)}. ${b.battingTeam} ${b.score.runs}/${b.score.wickets} (${b.score.overs})`,
    });
    await Promise.all(subs.map((s) => webpush.sendNotification({ endpoint: s.endpoint, keys: s.keys }, payload, { TTL: 60, timeout: 10_000 })
      .catch((e) => (e.statusCode === 404 || e.statusCode === 410 ? this.unsubscribe(s.endpoint) : console.warn('push', e.statusCode ?? e.message)))));
  }
}
