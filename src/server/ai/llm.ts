import type { Db } from '../db.js';

interface Provider { name: string; url: string; key: string; model: string; extra?: Record<string, unknown>; blockedUntil: number }
export interface LlmRequest { feature: string; system: string; user: string; maxTokens?: number; timeoutMs: number }

/**
 * One small client for any OpenAI-compatible chat API. Providers are tried in order. One that fails or hits its
 * quota is rested, so a dead provider costs one slow request rather than slowing every request.
 */
export class Llm {
  private providers: Provider[];

  constructor(private db: Db, env: NodeJS.ProcessEnv = process.env, private fetcher: typeof fetch = fetch) {
    const known: Record<string, Omit<Provider, 'name' | 'blockedUntil'>> = {
      custom: { url: env.LLM_BASE_URL ?? '', key: env.LLM_API_KEY ?? '', model: env.LLM_MODEL ?? '' },
      gemini: {
        url: 'https://generativelanguage.googleapis.com/v1beta/openai', key: env.GEMINI_API_KEY ?? '',
        model: env.GEMINI_MODEL || 'gemini-3.5-flash-lite',
      },
      groq: {
        url: 'https://api.groq.com/openai/v1', key: env.GROQ_API_KEY ?? '',
        model: env.GROQ_MODEL || 'openai/gpt-oss-20b', extra: { reasoning_effort: 'low' },
      },
      openrouter: { url: 'https://openrouter.ai/api/v1', key: env.OPENROUTER_API_KEY ?? '', model: env.OPENROUTER_MODEL || 'openrouter/free' },
    };
    this.providers = (env.LLM_ORDER || 'custom,gemini,groq,openrouter').split(',').map((n) => n.trim())
      .filter((n) => known[n]?.key && known[n].url).map((name) => ({ name, ...known[name], blockedUntil: 0 }));
  }

  get configured() { return this.providers.length > 0; }
  available(feature: string) { return this.providersFor(feature).some((p) => p.blockedUntil < Date.now()); }

  /**
   * Groq's free plan allows few calls a day, and commentary would spend them all in minutes. So Groq is kept
   * for fans who are waiting on an answer, and commentary uses the others unless Groq is the only key.
   */
  private providersFor(feature: string) {
    const groq = this.providers.filter((p) => p.name === 'groq'), rest = this.providers.filter((p) => p.name !== 'groq');
    if (feature === 'commentary') return rest.length ? rest : groq;
    if (feature === 'ask' || feature === 'moderation') return [...groq, ...rest];
    return this.providers;
  }
  get names() { return this.providers.map((p) => `${p.name}:${p.model}`); }

  /** Returns the parsed JSON object, or null if no provider answered in time. Callers always have a fallback. */
  async json(req: LlmRequest): Promise<any | null> {
    const deadline = Date.now() + req.timeoutMs;
    for (const p of this.providersFor(req.feature)) {
      const left = deadline - Date.now();
      if (p.blockedUntil > Date.now()) continue;
      if (left < 300) break;
      this.count(req.feature);
      try {
        const res = await this.fetcher(`${p.url}/chat/completions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${p.key}` },
          signal: AbortSignal.timeout(left),
          body: JSON.stringify({
            model: p.model, temperature: 0.7, max_tokens: req.maxTokens ?? 600, response_format: { type: 'json_object' }, ...p.extra,
            messages: [{ role: 'system', content: req.system }, { role: 'user', content: req.user }],
          }),
        });
        if (!res.ok) {
          const wait = Number(res.headers.get('retry-after')) * 1000 || (res.status === 429 ? 60_000 : 120_000);
          p.blockedUntil = Date.now() + Math.min(wait, 3_600_000);
          console.warn(`llm ${p.name} ${res.status}, resting ${Math.round(wait / 1000)}s:`, (await res.text()).slice(0, 200));
          continue;
        }
        const text: string = ((await res.json()) as any).choices?.[0]?.message?.content ?? '';
        return JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));
      } catch (e) {
        const timedOut = (e as Error).name === 'TimeoutError';
        if (!timedOut && !(e instanceof SyntaxError)) p.blockedUntil = Date.now() + 15_000;
        console.warn(`llm ${p.name} ${req.feature}: ${(e as Error).message}`);
      }
    }
    return null;
  }

  private count(feature: string) {
    this.db.query(
      `INSERT INTO llm_usage (day, feature, calls) VALUES (current_date, $1, 1)
       ON CONFLICT (day, feature) DO UPDATE SET calls = llm_usage.calls + 1`, [feature],
    ).catch((e) => console.error('llm usage', e.message));
  }

  async callsToday(feature: string): Promise<number> {
    const [row] = await this.db.query('SELECT calls FROM llm_usage WHERE day = current_date AND feature = $1', [feature]);
    return row?.calls ?? 0;
  }
}
