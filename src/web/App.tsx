import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api, matchApi, messageOf, setToken, store, type Session, type User } from './api';
import { MatchDetail, MissedCard, Scoreboard } from './MatchPane';
import { Ask, Chat, Leaders, Predict } from './Panels';
import { useLiveMatch } from './useLiveMatch';

const TABS = [['match', 'Match'], ['predict', 'Predict'], ['chat', 'Chat'], ['ask', 'Ask'], ['leaders', 'Leaders']] as const;
type Tab = (typeof TABS)[number][0];

export function App() {
  const live = useLiveMatch();
  const [tab, setTab] = useState<Tab>('match');
  const [user, setUser] = useState<User | null>(() => store.get<Session>('session')?.user ?? null);
  const [authOpen, setAuthOpen] = useState(false);

  const setSession = (s: Session | null) => { store.set('session', s); setToken(s?.token ?? null); setUser(s?.user ?? null); };
  useEffect(() => {
    const expired = () => { setSession(null); setAuthOpen(true); };
    window.addEventListener('session-expired', expired);
    return () => window.removeEventListener('session-expired', expired);
  }, []);

  // On wide screens the match is always on the left, so the side panel needs something else to show.
  const side = tab === 'match' ? 'predict' : tab;
  const props = { live, user, onLogin: () => setAuthOpen(true) };
  const last = live.balls.at(-1);

  return (
    <div className={`app tab-${tab}`}>
      <a className="skip" href="#main">Skip to the match</a>
      <header className="top">
        <span className="logo">Krikbuzz <b>Live</b></span>
        <Status live={live} />
        <Alerts />
        {user ? <button className="quiet" onClick={() => setSession(null)} title={`Logged in as ${user.name}`}>Log out</button> : <button className="quiet" onClick={() => setAuthOpen(true)}>Log in</button>}
      </header>
      {live.connection !== 'live' && live.balls.length > 0 && live.connection !== 'connecting' && (
        <p className="banner" role="status">{live.connection === 'offline' ? 'You are offline. This is the last score we have; missed balls load when you are back.' : 'Reconnecting. Missed balls will load in order.'}</p>
      )}
      <main id="main" tabIndex={-1}>
        {!last ? (
          live.error ? <div className="note big"><p>{live.error}</p><button className="primary" onClick={live.retry}>Try again</button></div>
            : live.info ? <p className="note big">The first ball is about to be bowled.</p>
            : <div className="skeleton tall" role="status" aria-label="Loading the match" />
        ) : (
          <>
            <div className="match-side">
              <Scoreboard live={live} />
              <MissedCard live={live} />
              {user?.role === 'admin' && <AdminBar />}
              <div className="detail"><MatchDetail live={live} /></div>
            </div>
            <aside className="panel" aria-label="Fan zone">
              {side === 'predict' && <Predict {...props} />}
              {side === 'chat' && <Chat {...props} />}
              {side === 'ask' && <Ask {...props} />}
              {side === 'leaders' && <Leaders {...props} />}
            </aside>
          </>
        )}
      </main>
      <nav className="tabs" aria-label="Sections">
        {TABS.map(([id, label]) => <button key={id} className={`tab-button for-${id}`} aria-current={tab === id || (id === side && tab === 'match') ? 'page' : undefined} data-active={tab === id} onClick={() => setTab(id)}>{label}</button>)}
      </nav>
      {/* Screen readers hear wickets and over ends, not every ball: one line each 2.5 seconds would be unusable. */}
      <p className="sr" aria-live="polite">{last && (last.isWicket ? `Wicket. ${last.playerOut} is out. ${last.score.runs} for ${last.score.wickets}.` : last.overComplete ? `End of over ${last.over + 1}. ${last.battingTeam} ${last.score.runs} for ${last.score.wickets}.` : '')}</p>
      {authOpen && <AuthDialog onClose={() => setAuthOpen(false)} onSession={(s) => { setSession(s); setAuthOpen(false); }} />}
    </div>
  );
}

function Status({ live }: { live: ReturnType<typeof useLiveMatch> }) {
  const text = { live: 'Live', connecting: 'Connecting', reconnecting: 'Reconnecting', offline: 'Offline' }[live.connection];
  return <span className={`status ${live.connection}`}>{text}{live.connection === 'live' && live.viewers > 0 && <small>{live.viewers} watching</small>}</span>;
}

/** Wicket alerts, shown only where the browser supports them. */
function Alerts() {
  const supported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  const [on, setOn] = useState(false);
  const [note, setNote] = useState('');
  useEffect(() => { if (supported) navigator.serviceWorker.getRegistration().then((r) => r?.pushManager.getSubscription()).then((s) => setOn(!!s), () => {}); }, []);
  if (!supported) return null;
  const toggle = async () => {
    setNote('');
    try {
      const reg = await navigator.serviceWorker.getRegistration();
      if (!reg) throw new Error('Wicket alerts are not ready yet. Reload and try again.');
      const current = await reg.pushManager.getSubscription();
      if (current) {
        await matchApi('/push', { endpoint: current.endpoint }, 'DELETE');
        await current.unsubscribe();
        return setOn(false);
      }
      if ((await Notification.requestPermission()) !== 'granted') throw new Error('Allow notifications in your browser to get wicket alerts.');
      const { publicKey } = await api<{ publicKey: string }>('/push/key');
      const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: publicKey });
      await matchApi('/push', sub.toJSON());
      setOn(true);
    } catch (e) { setNote(messageOf(e)); }
  };
  return (
    <span className="alerts">
      <button className="quiet" aria-pressed={on} aria-label="Wicket alerts" title={on ? 'Wicket alerts are on' : 'Get wicket alerts'} onClick={toggle}>
        <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden><path fill={on ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" d="M6 17V10.5a6 6 0 0 1 12 0V17l1.5 2h-15L6 17Zm4 4h4" /></svg>
      </button>
      {note && <span className="pop" role="alert">{note}</span>}
    </span>
  );
}

function AdminBar() {
  const [note, setNote] = useState('');
  const run = (outcome?: string) => matchApi('/simulate', outcome ? { outcome } : {}).then(() => setNote(''), (e) => setNote(messageOf(e)));
  return (
    <div className="admin" role="group" aria-label="Admin: bowl a ball now">
      <span>Bowl now</span>
      <button onClick={() => run()}>Any</button>
      {['four', 'six', 'wicket', 'wide'].map((o) => <button key={o} onClick={() => run(o)}>{o[0].toUpperCase() + o.slice(1)}</button>)}
      {note && <span role="alert">{note}</span>}
    </div>
  );
}

function AuthDialog({ onClose, onSession }: { onClose: () => void; onSession: (s: Session) => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [mode, setMode] = useState<'login' | 'signup'>('login');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => { ref.current?.showModal(); }, []);
  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = Object.fromEntries(new FormData(e.currentTarget));
    setBusy(true); setError('');
    try { onSession(await api<Session>(`/auth/${mode}`, form)); } catch (err) { setError(messageOf(err)); setBusy(false); }
  };
  const signup = mode === 'signup';
  return (
    <dialog ref={ref} onClose={onClose} aria-labelledby="auth-title" onClick={(e) => { if (e.target === ref.current) ref.current?.close(); }}>
      <form onSubmit={submit}>
        <h2 id="auth-title">{signup ? 'Create your account' : 'Log in'}</h2>
        {signup && <label>Name<input name="name" required maxLength={60} autoComplete="name" /><small>Shown in chat and on the leaderboard.</small></label>}
        <label>Email<input name="email" type="email" required autoComplete="email" /></label>
        <label>Password<input name="password" type="password" required minLength={signup ? 6 : 1} autoComplete={signup ? 'new-password' : 'current-password'} />{signup && <small>At least 6 characters.</small>}</label>
        <p className="hint" role="alert">{error}</p>
        <button className="primary" disabled={busy}>{signup ? 'Create account' : 'Log in'}</button>
        <button type="button" className="quiet" onClick={() => { setMode(signup ? 'login' : 'signup'); setError(''); }}>{signup ? 'I already have an account' : 'Create an account instead'}</button>
        <button type="button" className="quiet" onClick={() => ref.current?.close()}>Close</button>
      </form>
    </dialog>
  );
}
