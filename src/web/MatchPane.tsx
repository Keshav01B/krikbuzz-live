import { useState } from 'react';
import { perOver, rankBowlers, type Ball, type InningsCard } from '../shared/cricket';
import { store } from './api';
import { useSummaries, type LiveMatch } from './useLiveMatch';

/** What goes on the ball's marker: runs, W, or the extra. */
function mark(b: Ball): { text: string; kind: string; label: string } {
  if (b.isWicket) return { text: 'W', kind: 'wicket', label: `wicket, ${b.playerOut}` };
  if (b.extraType === 'wide') return { text: b.extras > 1 ? `${b.extras}wd` : 'wd', kind: 'extra', label: `wide, ${b.extras}` };
  if (b.extraType === 'noball') return { text: b.runsBat ? `${b.runsBat}nb` : 'nb', kind: 'extra', label: `no-ball, ${b.runs} runs` };
  if (b.extraType) return { text: `${b.extras}${b.extraType === 'bye' ? 'b' : 'lb'}`, kind: 'extra', label: `${b.extras} ${b.extraType === 'bye' ? 'byes' : 'leg byes'}` };
  if (b.runsBat === 4) return { text: '4', kind: 'four', label: 'four' };
  if (b.runsBat === 6) return { text: '6', kind: 'six', label: 'six' };
  return b.runsBat ? { text: String(b.runsBat), kind: 'run', label: `${b.runsBat} run${b.runsBat > 1 ? 's' : ''}` } : { text: '0', kind: 'dot', label: 'no run' };
}
const Marker = ({ ball }: { ball: Ball }) => { const m = mark(ball); return <span className={`marker ${m.kind}`}><span aria-hidden>{m.text}</span><span className="sr">{m.label}</span></span>; };

/** Number plates like the ones hung by hand on a ground scoreboard. A plate turns only when its digit changes. */
function Plates({ value, min = 1, label }: { value: number | string; min?: number; label: string }) {
  const chars = String(value).padStart(min, ' ').split('');
  return (
    <span className="plates" role="img" aria-label={`${value} ${label}`}>
      {chars.map((c, i) => (c === '.' ? <span key={i} className="point" aria-hidden>.</span> : <span key={i} className="plate" aria-hidden><span key={c} className="digit">{c}</span></span>))}
    </span>
  );
}

export function Scoreboard({ live }: { live: LiveMatch }) {
  const { balls, cards, info } = live;
  const card = cards.at(-1), last = balls.at(-1);
  if (!card || !last || !info) return null;
  const over = balls.filter((b) => b.innings === last.innings && b.over === last.over);
  const batters = [last.striker, last.nonStriker].map((n) => card.batters.find((b) => b.name === n)!);
  const bowler = card.bowlers.find((b) => b.name === last.bowler)!;
  const need = card.target ? card.target - card.runs : 0, left = info.oversPerInnings * 6 - card.legalBalls;
  const first = cards.length > 1 ? cards[0] : null;

  return (
    <section className="board" aria-label="Scoreboard">
      <h1 className="board-team">{card.battingTeam} <small>v {card.bowlingTeam}</small></h1>
      <div className="board-score">
        <div className="hang"><Plates value={card.runs} min={3} label="runs" /><small>Runs</small></div>
        <div className="hang"><Plates value={card.wickets} label="wickets" /><small>Wickets</small></div>
        <div className="hang"><Plates value={card.overs} label="overs" /><small>Overs</small></div>
      </div>
      <p className="board-line">
        {last.result ?? (card.target && !card.complete
          ? <>Need <b>{need}</b> from <b>{left}</b> balls. Required rate {perOver(need, left).toFixed(2)}</>
          : card.complete ? <>Innings over. Target {card.runs + 1}</> : <>Run rate {card.runRate.toFixed(2)}</>)}
        {first && <span className="board-first">{first.battingTeam} {first.runs}/{first.wickets} ({first.overs})</span>}
      </p>
      <div className="over-strip">
        <span>Over {last.over + 1}</span>
        <ol aria-label={`Balls in over ${last.over + 1}`}>{over.map((b) => <li key={b.seq}><Marker ball={b} /></li>)}</ol>
        <b>{last.overRuns}</b>
      </div>
      <dl className="crease">
        {batters.map((b, i) => <div key={b.name}><dt>{b.name}{i === 0 && !b.out && <span className="bat" title="Faced the last ball"><span className="sr"> (faced the last ball)</span></span>}{b.out && <em> out</em>}</dt><dd><b>{b.runs}</b> ({b.balls})</dd></div>)}
        <div className="crease-bowler"><dt>{bowler.name}</dt><dd><b>{bowler.wickets}/{bowler.runs}</b> ({bowler.overs})</dd></div>
      </dl>
    </section>
  );
}

const LANGUAGES = { en: 'English', hi: 'Hinglish' } as const;
type Language = keyof typeof LANGUAGES;

const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export function MissedCard({ live }: { live: LiveMatch }) {
  const m = live.missed;
  if (!m) return null;
  return (
    <section className="missed" role="status" aria-label="What you missed">
      <h2>You missed {count(m.balls, 'ball')}</h2>
      <ul>
        {m.innings.map((i, n) => <li key={n}><b>{i.team}</b> {count(i.runs, 'run')}, {count(i.wickets, 'wicket')}</li>)}
        {m.out.length > 0 && <li>Out: {m.out.slice(-4).join(', ')}{m.out.length > 4 && ` and ${m.out.length - 4} more`}</li>}
        {m.milestones.map((t) => <li key={t}>{t}</li>)}
        {m.result && <li>{m.result}</li>}
      </ul>
      <button onClick={live.dismissMissed}>Got it</button>
    </section>
  );
}

function Feed({ balls }: { balls: Ball[] }) {
  const [shown, setShown] = useState(4);
  const [language, setLanguage] = useState<Language>(() => (store.get('language') === 'hi' ? 'hi' : 'en'));
  const choose = (l: Language) => { setLanguage(l); store.set('language', l); };
  const overs = new Map<string, Ball[]>();
  for (const b of balls) { const k = `${b.innings}-${b.over}`; overs.set(k, [...(overs.get(k) ?? []), b]); }
  const groups = [...overs.values()].reverse();
  return (
    <div className="feed">
      <div className="language" role="group" aria-label="Commentary language">
        <span>Commentary</span>
        {(Object.keys(LANGUAGES) as Language[]).map((l) => <button key={l} aria-pressed={language === l} onClick={() => choose(l)}>{LANGUAGES[l]}</button>)}
      </div>
      {groups.slice(0, shown).map((group) => {
        const end = group[group.length - 1];
        return (
          <section key={`${end.innings}-${end.over}`} aria-label={`Over ${end.over + 1}`}>
            <h3 className="over-head"><span>Over {end.over + 1}</span><span>{end.overRuns} runs</span><span>{end.battingTeam.split(' ')[0]} {end.score.runs}/{end.score.wickets}</span></h3>
            <ol className="balls">
              {[...group].reverse().map((b) => (
                <li key={b.seq} className={`ball ${b.isWicket ? 'is-wicket' : ''}`}>
                  <span className="ball-no">{b.over}.{b.ball}</span>
                  <Marker ball={b} />
                  <p><span className="ball-who">{b.bowler} to {b.striker}</span>{(language === 'hi' ? b.commentaryHi : b.commentary) && <span className="ball-text" lang={language === 'hi' ? 'hi-Latn' : undefined}>{language === 'hi' ? b.commentaryHi : b.commentary}</span>}</p>
                </li>
              ))}
            </ol>
          </section>
        );
      })}
      {groups.length > shown && <button className="quiet wide" onClick={() => setShown(shown + 6)}>Show earlier overs</button>}
    </div>
  );
}

function Card({ card }: { card: InningsCard }) {
  return (
    <section className="card-innings">
      <h3>{card.battingTeam} <b>{card.runs}/{card.wickets}</b> <span>({card.overs} overs, {card.runRate.toFixed(2)} an over)</span></h3>
      <table>
        <thead><tr><th scope="col">Batter</th><th scope="col"><abbr title="Runs">R</abbr></th><th scope="col"><abbr title="Balls">B</abbr></th><th scope="col">4s</th><th scope="col">6s</th><th scope="col"><abbr title="Strike rate">SR</abbr></th></tr></thead>
        <tbody>{card.batters.map((b) => <tr key={b.name}><th scope="row">{b.name}<small>{b.out ?? 'not out'}</small></th><td><b>{b.runs}</b></td><td>{b.balls}</td><td>{b.fours}</td><td>{b.sixes}</td><td>{b.strikeRate.toFixed(1)}</td></tr>)}</tbody>
      </table>
      <p className="extras">Extras {card.extras}</p>
      <table>
        <thead><tr><th scope="col">Bowler</th><th scope="col"><abbr title="Overs">O</abbr></th><th scope="col"><abbr title="Maidens">M</abbr></th><th scope="col"><abbr title="Runs">R</abbr></th><th scope="col"><abbr title="Wickets">W</abbr></th><th scope="col"><abbr title="Runs an over">Econ</abbr></th></tr></thead>
        <tbody>{rankBowlers(card.bowlers).map((b) => <tr key={b.name}><th scope="row">{b.name}</th><td>{b.overs}</td><td>{b.maidens}</td><td>{b.runs}</td><td><b>{b.wickets}</b></td><td>{b.economy.toFixed(2)}</td></tr>)}</tbody>
      </table>
      {card.fallOfWickets.length > 0 && <p className="fow"><b>Fall of wickets</b> {card.fallOfWickets.map((w) => `${w.wicket}-${w.runs} (${w.player}, ${w.overs})`).join(', ')}</p>}
    </section>
  );
}

function Summaries({ live }: { live: LiveMatch }) {
  const { data, error, load } = useSummaries(live);
  if (error && !data) return <div className="note"><p>{error}</p><button onClick={load}>Try again</button></div>;
  if (!data) return <div className="skeleton" role="status" aria-label="Loading summaries" />;
  if (!data.length) return <p className="note">A summary with three highlights appears here when an innings ends.</p>;
  return <>{data.map((s) => (
    <article className="summary" key={`${s.game}-${s.innings}`}>
      <h3>{s.battingTeam}, innings {s.innings}, game {s.game}</h3>
      <p>{s.summary}</p>
      <ul>{s.highlights.map((h) => <li key={h}>{h}</li>)}</ul>
      {s.source === 'ai' && <small>Written by AI from the scorecard</small>}
    </article>
  ))}</>;
}

const VIEWS = { feed: 'Ball by ball', card: 'Scorecard', summary: 'Summaries' } as const;

export function MatchDetail({ live }: { live: LiveMatch }) {
  const [view, setView] = useState<keyof typeof VIEWS>('feed');
  return (
    <>
      <div className="views" role="group" aria-label="Match views">
        {(Object.keys(VIEWS) as (keyof typeof VIEWS)[]).map((v) => <button key={v} aria-pressed={view === v} onClick={() => setView(v)}>{VIEWS[v]}</button>)}
      </div>
      {view === 'feed' && <Feed balls={live.balls} />}
      {view === 'card' && [...live.cards].reverse().map((c) => <Card key={c.innings} card={c} />)}
      {view === 'summary' && <Summaries live={live} />}
    </>
  );
}
