import type { Ball, Bucket, InningsCard } from '../shared/cricket';

export const MATCH_ID = 'demo';
export interface User { id: string; email: string; name: string; role: 'fan' | 'admin' }
export interface Session { token: string; user: User }
export interface MatchInfo { id: string; name: string; venue: string; oversPerInnings: number; lastSeq: number; game: number; teams: { name: string; short: string; players: string[] }[] }
export interface Snapshot { match: MatchInfo; scorecard: InningsCard[]; balls: Ball[]; viewers?: number }
export interface ChatMessage { id: number; text: string; createdAt: string; userId: string; name: string }
export interface Leader { rank: number; userId: string; name: string; points: number; correct: number; predictions: number }
export interface Prediction { id: number; game: number; innings: number; over: number; bucket: Bucket; status: 'pending' | 'scored' | 'void'; points: number; actualRuns: number | null }
export interface Poll { game: number; innings: number; over: number; counts: Record<Bucket, number>; total: number }
export interface Summary { game: number; innings: number; battingTeam: string; summary: string; highlights: string[]; source: 'ai' | 'template' }

export class ApiError extends Error { constructor(public status: number, public code: string, message: string) { super(message); } }

/** Storage can be missing or full (private windows), and the app must still work. */
export const store = {
  get<T>(key: string): T | null { try { return JSON.parse(localStorage.getItem(key) ?? 'null'); } catch { return null; } },
  set(key: string, value: unknown) { try { value === null ? localStorage.removeItem(key) : localStorage.setItem(key, JSON.stringify(value)); } catch { /* carry on without it */ } },
};

let token: string | null = store.get<Session>('session')?.token ?? null;
export const setToken = (t: string | null) => { token = t; };

export async function api<T>(path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST'): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`/api${path}`, {
      method, body: body === undefined ? undefined : JSON.stringify(body),
      headers: { ...(body !== undefined && { 'content-type': 'application/json' }), ...(token && { authorization: `Bearer ${token}` }) },
    });
  } catch {
    throw new ApiError(0, 'offline', 'No connection. Check your network and try again.');
  }
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && data.code === 'bad_token') window.dispatchEvent(new Event('session-expired'));
  if (!res.ok) throw new ApiError(res.status, data.code ?? 'error', data.error ?? 'Something went wrong. Try again.');
  return data;
}
export const matchApi = <T,>(path: string, body?: unknown, method?: string) => api<T>(`/matches/${MATCH_ID}${path}`, body, method);
export const messageOf = (e: unknown) => (e instanceof Error ? e.message : 'Something went wrong. Try again.');
