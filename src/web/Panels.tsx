import { useEffect, useRef, useState, type FormEvent } from 'react';
import { BUCKETS, type Bucket } from '../shared/cricket';
import { matchApi, messageOf, type ChatMessage, type Poll, type Prediction, type User } from './api';
import { nextOver, useChat, useLeaders, type LiveMatch } from './useLiveMatch';

export interface PanelProps { live: LiveMatch; user: User | null; onLogin: () => void }

const Loading = ({ what }: { what: string }) => <div className="skeleton" role="status" aria-label={`Loading ${what}`} />;
const Failed = ({ error, retry }: { error: string; retry: () => void }) => <div className="note"><p>{error}</p><button onClick={retry}>Try again</button></div>;
const sameOver = (p: Prediction, n: { game: number; innings: number; over: number } | null) => !!n && p.game === n.game && p.innings === n.innings && p.over === n.over;

export function Predict({ live, user, onLogin }: PanelProps) {
  const last = live.balls.at(-1), team = live.cards.at(-1)?.battingTeam;
  const next = nextOver(last, live.info?.oversPerInnings ?? 20);
  const [mine, setMine] = useState<Prediction[] | null>(null);
  const [error, setError] = useState('');
  const [sending, setSending] = useState<Bucket | null>(null);

  const load = () => { if (user) matchApi<{ predictions: Prediction[] }>('/predictions/me').then((d) => { setMine(d.predictions); }, (e) => setError(messageOf(e))); };
  useEffect(() => { setMine(null); setError(''); load(); }, [user?.id]);
  useEffect(() => live.subscribe((m) => { if (m.type === 'over_result') load(); }), [user?.id]);
  useEffect(() => setError(''), [next?.over, next?.innings]);

  // Shown only after your own call, so the crowd does not make it for you.
  const [poll, setPoll] = useState<Poll | null>(null);
  const samePoll = !!poll && !!next && poll.game === next.game && poll.innings === next.innings && poll.over === next.over;
  useEffect(() => live.subscribe((m) => { if (m.type === 'poll') setPoll(m.poll); }), []);

  const picked = mine?.find((p) => sameOver(p, next));
  const choose = async (bucket: Bucket) => {
    if (!user) return onLogin();
    if (!next) return;
    setSending(bucket); setError('');
    try {
      const { prediction, poll: now } = await matchApi<{ prediction: Prediction; poll: Poll }>('/predictions', { innings: next.innings, over: next.over, bucket });
      setMine((m) => [prediction, ...(m ?? [])]);
      setPoll(now);
    } catch (e) { setError(messageOf(e)); load(); }
    setSending(null);
  };
  const pickedId = picked?.id;
  useEffect(() => {
    if (pickedId && next && !samePoll) matchApi<{ poll: Poll }>(`/predictions/poll?game=${next.game}&innings=${next.innings}&over=${next.over}`).then((d) => setPoll(d.poll), () => {});
  }, [pickedId]);
  const newBatting = next && last && (next.innings !== last.innings || next.game !== last.game);

  return (
    <>
      <h2>Call the next over</h2>
      {next ? (
        <>
          <p className="lede">How many runs will come in <b>over {next.over + 1}{newBatting ? ` of ${next.game !== last!.game ? 'the next game' : 'the second innings'}` : team ? ` for ${team}` : ''}</b>?</p>
          <div className="buckets" role="group" aria-label={`Runs in over ${next.over + 1}`}>
            {BUCKETS.map((b) => (
              <button key={b} className="bucket" disabled={!!picked || !!sending || live.connection !== 'live'} aria-pressed={picked?.bucket === b} onClick={() => choose(b)}>
                <span>{b.replace('-', '–')}</span><small>{picked?.bucket === b ? 'Your call' : sending === b ? 'Sending' : 'runs'}</small>
              </button>
            ))}
          </div>
          {picked && samePoll && (
            <div className="poll">
              <h3>How {poll.total === 1 ? '1 fan' : `${poll.total} fans`} called it</h3>
              <ul>{BUCKETS.map((b) => { const share = poll.total ? Math.round((poll.counts[b] * 100) / poll.total) : 0; return (
                <li key={b}><span>{b.replace('-', '–')}</span><span className="bar" aria-hidden><i style={{ width: `${share}%` }} /></span><b>{share}%</b></li>); })}</ul>
            </div>
          )}
          <p className="hint" role="status">
            {error || (picked ? 'Locked in. Points land when the over ends.' : next.ballsLeft === 0 ? 'Closing now: this over starts with the next ball.' : `Closes in ${next.ballsLeft} ball${next.ballsLeft === 1 ? '' : 's'}, when the over starts.`)}
          </p>
        </>
      ) : <p className="lede">Last over of the game. Predictions open again when the next one starts.</p>}
      <p className="rule">10 points for the right range, 3 if you are one range away.</p>
      {!user && <button className="primary" onClick={onLogin}>Log in to predict</button>}
      {user && !!mine?.length && (
        <>
          <h3>Your calls</h3>
          <ul className="calls">{mine.slice(0, 8).map((p) => (
            <li key={p.id}><span>Over {p.over + 1}, innings {p.innings}</span><span>{p.bucket.replace('-', '–')}{p.status === 'scored' && <small> went for {p.actualRuns}</small>}</span>
              <b className={p.points === 10 ? 'hit' : ''}>{p.status === 'pending' ? 'Waiting' : p.status === 'void' ? 'Not bowled' : `+${p.points}`}</b></li>
          ))}</ul>
        </>
      )}
      {user && mine?.length === 0 && <p className="note">Pick a range above to make your first call.</p>}
    </>
  );
}

export function Leaders({ live, user }: PanelProps) {
  const { data, error, load } = useLeaders(live);
  return (
    <>
      <h2>Leaderboard</h2>
      {error && !data ? <Failed error={error} retry={load} /> : !data ? <Loading what="leaderboard" /> : !data.length ? <p className="note">Nobody has called an over yet. Make the first call and you lead.</p> : (
        <ol className="leaders">{data.slice(0, 50).map((l) => (
          <li key={l.userId} className={l.userId === user?.id ? 'me' : ''}><span className="rank">{l.rank}</span><span className="who">{l.name}{l.userId === user?.id && ' (you)'}<small>{l.correct} right of {l.predictions}</small></span><b>{l.points}</b></li>
        ))}</ol>
      )}
    </>
  );
}

export function Chat({ live, user, onLogin }: PanelProps) {
  const { data, setData, error, load } = useChat(live);
  const [text, setText] = useState('');
  const [problem, setProblem] = useState('');
  const [sending, setSending] = useState(false);
  const box = useRef<HTMLDivElement>(null), stick = useRef(true);
  useEffect(() => { if (stick.current && box.current) box.current.scrollTop = box.current.scrollHeight; }, [data]);

  const send = async (e: FormEvent) => {
    e.preventDefault();
    if (!text.trim() || sending) return;
    setSending(true); setProblem('');
    try {
      const { message } = await matchApi<{ message: ChatMessage }>('/chat', { text });
      stick.current = true;
      setData((d) => (d && !d.some((m) => m.id === message.id) ? [...d, message] : d));
      setText('');
    } catch (err) { setProblem(messageOf(err)); }
    setSending(false);
  };
  return (
    <div className="chat">
      <h2>Fan chat</h2>
      <div className="chat-log" role="log" aria-label="Chat messages" tabIndex={0} ref={box} onScroll={(e) => { const t = e.currentTarget; stick.current = t.scrollHeight - t.scrollTop - t.clientHeight < 60; }}>
        {error && !data ? <Failed error={error} retry={load} /> : !data ? <Loading what="chat" /> : !data.length ? <p className="note">Quiet in the stands. Say the first word.</p>
          : data.map((m) => <p key={m.id} className={m.userId === user?.id ? 'msg mine' : 'msg'}><b>{m.name}</b> {m.text}</p>)}
      </div>
      {user ? (
        <form className="say" onSubmit={send}>
          <label className="sr" htmlFor="chat-text">Message</label>
          <input id="chat-text" value={text} maxLength={300} autoComplete="off" placeholder="What did you make of that?" onChange={(e) => setText(e.target.value)} />
          <button className="primary" disabled={sending || !text.trim()}>Send</button>
        </form>
      ) : <button className="primary" onClick={onLogin}>Log in to chat</button>}
      <p className="hint" role="alert">{problem}</p>
    </div>
  );
}

const SUGGESTED = ['Who is the top scorer?', 'Best bowler so far?', 'How did the last wicket fall?', 'What is the run rate?', 'What do they need to win?'];
const Recognition = (window as any).SpeechRecognition ?? (window as any).webkitSpeechRecognition;

export function Ask({ live }: PanelProps) {
  const [turns, setTurns] = useState<{ q: string; a?: string; failed?: boolean }[]>([]);
  const [text, setText] = useState('');
  const [listening, setListening] = useState(false);
  const [note, setNote] = useState('');
  const busy = turns.some((t) => t.a === undefined);

  const askIt = async (question: string, aloud = false) => {
    const q = question.trim();
    if (!q || busy) return;
    setText(''); setNote('');
    setTurns((t) => [{ q }, ...t].slice(0, 10));
    const settle = (a: string, failed = false) => setTurns((t) => [{ q, a, failed }, ...t.slice(1)]);
    try {
      const { answer } = await matchApi<{ answer: string }>('/ask', { question: q });
      settle(answer);
      if (aloud && 'speechSynthesis' in window) { const u = new SpeechSynthesisUtterance(answer); u.lang = 'en-IN'; speechSynthesis.cancel(); speechSynthesis.speak(u); }
    } catch (e) { settle(messageOf(e), true); }
  };
  const listen = () => {
    const r = new Recognition();
    r.lang = 'en-IN';
    r.onresult = (e: any) => askIt(e.results[0][0].transcript, true);
    r.onerror = (e: any) => setNote(e.error === 'not-allowed' ? 'Allow the microphone in your browser to ask by voice.' : 'Did not catch that. Try again or type it.');
    r.onend = () => setListening(false);
    setNote(''); setListening(true); r.start();
  };
  return (
    <>
      <h2>Ask the match</h2>
      <p className="lede">Answers come only from the balls bowled in this game.</p>
      <form className="say" onSubmit={(e) => { e.preventDefault(); void askIt(text); }}>
        <label className="sr" htmlFor="ask-text">Your question</label>
        <input id="ask-text" value={text} maxLength={300} autoComplete="off" placeholder="Ask about a player, an over, the score" onChange={(e) => setText(e.target.value)} />
        {Recognition && <button type="button" className="mic" aria-pressed={listening} aria-label={listening ? 'Listening' : 'Ask by voice'} disabled={busy || listening} onClick={listen}>
          <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden><path fill="currentColor" d="M12 15a3 3 0 0 0 3-3V6a3 3 0 0 0-6 0v6a3 3 0 0 0 3 3Zm6-3a6 6 0 0 1-12 0H4a8 8 0 0 0 7 7.9V22h2v-2.1A8 8 0 0 0 20 12Z" /></svg></button>}
        <button className="primary" disabled={busy || !text.trim()}>Ask</button>
      </form>
      <p className="hint" role="status">{listening ? 'Listening. Ask your question.' : note}</p>
      <div className="suggested">{SUGGESTED.map((s) => <button key={s} disabled={busy || live.connection === 'offline'} onClick={() => askIt(s)}>{s}</button>)}</div>
      <div className="answers" aria-live="polite">{turns.map((t, i) => <div key={turns.length - i} className={t.failed ? 'turn failed' : 'turn'}><p className="q">{t.q}</p><p className="a">{t.a ?? 'Checking the scorebook'}</p></div>)}</div>
    </>
  );
}
