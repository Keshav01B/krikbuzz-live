import { useEffect, useMemo, useRef, useState } from 'react';
import { buildScorecard, missedSummary, type Ball, type Missed } from '../shared/cricket';
import { MATCH_ID, matchApi, messageOf, store, type ChatMessage, type Leader, type MatchInfo, type Snapshot, type Summary } from './api';

export type Connection = 'connecting' | 'live' | 'reconnecting' | 'offline';
type Handler = (message: any) => void;

const MISSED_MIN = 4, MISSED_MAX = 500;

/** Where the next prediction goes, worked out from the last ball exactly as the server does. */
export function nextOver(last: Ball | undefined, overs: number) {
  if (!last) return { game: 1, innings: 1, over: 0, ballsLeft: 0 };
  if (last.inningsComplete) return last.innings === 1 ? { game: last.game, innings: 2, over: 0, ballsLeft: 0 } : { game: last.game + 1, innings: 1, over: 0, ballsLeft: 0 };
  const ballsLeft = last.overComplete ? 0 : 6 - (last.isLegal ? last.ball : last.ball - 1);
  if (last.over + 1 < overs) return { game: last.game, innings: last.innings, over: last.over + 1, ballsLeft };
  return last.innings === 1 ? { game: last.game, innings: 2, over: 0, ballsLeft } : null;
}

export function useLiveMatch() {
  const cached = useRef(store.get<Snapshot>('snapshot'));
  const [info, setInfo] = useState<MatchInfo | null>(cached.current?.match ?? null);
  const [balls, setBalls] = useState<Ball[]>(cached.current?.balls ?? []);
  const [connection, setConnection] = useState<Connection>('connecting');
  const [error, setError] = useState('');
  const [viewers, setViewers] = useState(0);
  const [attempt, setAttempt] = useState(0);
  const [missed, setMissed] = useState<Missed | null>(null);
  const handlers = useRef(new Set<Handler>());

  useEffect(() => {
    let socket: WebSocket | null = null, timer = 0, tries = 0, closed = false, lastSeq = 0, caughtUpAt = 0;
    let game: Ball[] = cached.current?.balls ?? [];
    /** Set while the fan is not looking: network gone, tab hidden, or app closed. Collects what they miss. */
    let away: { from: number; balls: Ball[] } | null = null;
    const early = new Map<number, Partial<Ball>>(); // commentary that beat its ball here

    const leave = () => { if (lastSeq && !away) away = { from: lastSeq, balls: [] }; };
    /** Show the card once every missed ball is in. A few balls is a blink, not an absence. */
    const comeBack = () => {
      if (!away || document.visibilityState === 'hidden' || !caughtUpAt || lastSeq < caughtUpAt) return;
      if (away.balls.length >= MISSED_MIN) setMissed(missedSummary(away.balls, game));
      away = null;
    };

    const load = async () => {
      const s = await matchApi<Snapshot>('');
      if (closed) return;
      setInfo(s.match); setBalls(s.balls); setViewers(s.viewers ?? 0); setError('');
      lastSeq = s.balls.at(-1)?.seq ?? s.match.lastSeq;
      game = s.balls;
      // Reopening the app: the saved copy says where this fan left off.
      const seen = cached.current?.balls.at(-1)?.seq ?? 0;
      cached.current = null;
      if (seen && lastSeq - seen >= MISSED_MIN && lastSeq - seen <= MISSED_MAX) {
        const { balls: since } = await matchApi<{ balls: Ball[] }>(`/balls?since=${seen}`).catch(() => ({ balls: [] as Ball[] }));
        if (!closed && since.length) setMissed(missedSummary(since.filter((b) => b.seq <= lastSeq), game));
      }
    };

    const onBall = (b: Ball) => {
      if (b.seq <= lastSeq) return;
      lastSeq = b.seq;
      const ball = early.has(b.seq) ? { ...b, ...early.get(b.seq) } : b;
      early.delete(b.seq);
      game = game.length && game[game.length - 1].game === ball.game ? [...game, ball] : [ball];
      if (away && away.balls.length < MISSED_MAX) away.balls.push(ball);
      setBalls((old) => (old.length && old[old.length - 1].game === ball.game ? [...old, ball] : [ball]));
      comeBack();
    };

    const retry = () => {
      if (closed) return;
      caughtUpAt = 0;
      leave();
      setConnection(navigator.onLine ? 'reconnecting' : 'offline');
      // Spread out, so a server restart is not followed by every fan reconnecting in the same instant.
      timer = window.setTimeout(connect, Math.min(8000, 500 * 2 ** tries++) * (0.5 + Math.random() / 2));
    };

    const connect = async () => {
      clearTimeout(timer);
      if (closed) return;
      try {
        if (!lastSeq) await load();
      } catch (e) {
        setError(messageOf(e));
        return retry();
      }
      if (closed) return;
      // `since` makes the server replay everything missed before it sends anything live.
      const ws = new WebSocket(`${location.origin.replace('http', 'ws')}/ws?matchId=${MATCH_ID}&since=${lastSeq}`);
      socket = ws;
      ws.onopen = () => { tries = 0; setConnection('live'); setError(''); };
      ws.onclose = () => { if (socket === ws) retry(); };
      ws.onmessage = (event) => {
        const m = JSON.parse(event.data);
        if (m.type === 'ball') onBall(m);
        else if (m.type === 'hello') { caughtUpAt = m.lastSeq; comeBack(); }
        else if (m.type === 'commentary') {
          const line = { commentary: m.text, commentarySource: m.source, commentaryHi: m.textHi, commentaryHiSource: m.sourceHi };
          if (m.ballSeq > lastSeq) early.set(m.ballSeq, line);
          else setBalls((old) => old.map((b) => (b.seq === m.ballSeq ? { ...b, ...line } : b)));
        } else if (m.type === 'viewers') setViewers(m.count);
        else if (m.type === 'gap' || m.type === 'reset') { lastSeq = 0; ws.close(); }
        handlers.current.forEach((h) => h(m));
      };
    };

    const wake = () => {
      if (document.visibilityState === 'hidden') return leave();
      comeBack();
      if (document.visibilityState === 'visible' && socket?.readyState !== WebSocket.OPEN && socket?.readyState !== WebSocket.CONNECTING) { tries = 0; void connect(); }
    };
    const drop = () => { setConnection('offline'); socket?.close(); };
    window.addEventListener('online', wake);
    window.addEventListener('offline', drop);
    document.addEventListener('visibilitychange', wake);
    void connect();
    return () => {
      closed = true;
      clearTimeout(timer);
      window.removeEventListener('online', wake);
      window.removeEventListener('offline', drop);
      document.removeEventListener('visibilitychange', wake);
      socket?.close();
    };
  }, [attempt]);

  useEffect(() => { if (info && balls.length) store.set('snapshot', { match: info, balls, scorecard: [] }); }, [info, balls]);

  const cards = useMemo(() => buildScorecard(balls), [balls]);
  const subscribe = useRef((h: Handler) => { handlers.current.add(h); return () => { handlers.current.delete(h); }; }).current;
  return { info, balls, cards, connection, error, viewers, missed, dismissMissed: () => setMissed(null), subscribe, retry: () => setAttempt((n) => n + 1) };
}
export type LiveMatch = ReturnType<typeof useLiveMatch>;

/** Loads a list, then keeps it current from the socket. */
export function useFeed<T>(path: string, pick: (data: any) => T, live: LiveMatch, onMessage: (message: any, current: T) => T | undefined) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState('');
  const latest = useRef(onMessage);
  latest.current = onMessage;
  const load = () => { setError(''); matchApi(path).then((d) => setData(pick(d)), (e) => setError(messageOf(e))); };
  useEffect(() => { if (live.connection === 'live') load(); else if (live.connection === 'offline' && !data) setError('No connection. This loads when you are back online.'); }, [path, live.connection]);
  useEffect(() => live.subscribe((m) => setData((d) => (d === null ? d : latest.current(m, d) ?? d))), []);
  return { data, setData, error, load };
}
export const useChat = (live: LiveMatch) => useFeed<ChatMessage[]>('/chat', (d) => d.messages, live, (m, list) =>
  m.type === 'chat' && !list.some((x) => x.id === m.message.id) ? [...list, m.message].slice(-100) : undefined);
export const useLeaders = (live: LiveMatch) => useFeed<Leader[]>('/leaderboard', (d) => d.leaderboard, live, (m) => (m.type === 'leaderboard' ? m.leaderboard : undefined));
export const useSummaries = (live: LiveMatch) => useFeed<Summary[]>('/summaries', (d) => d.summaries, live, (m, list) => (m.type === 'innings_summary' ? [m.summary, ...list].slice(0, 4) : undefined));
