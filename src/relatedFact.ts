/**
 * relatedFact — at most one sourced background fact to sit beside a tax answer.
 * 2fin
 *
 * WHAT THIS IS FOR. A rate or a take-home figure is the answer; a dated story
 * about where that tax came from is context a reader may enjoy. It is offered
 * as DATA (structuredContent.relatedFact plus one neutral "Background:" line),
 * never as an instruction to the agent — directory rules for MCP connectors
 * (e.g. Meta's guideline 3.2) forbid tool output that steers what the agent
 * says or does. Nothing in this module produces imperative prose.
 *
 * PURE ON PURPOSE. The corpus is an argument, not an import, so the tests can
 * hand it a small fixture and the Worker hands it data/facts.json. No clock and
 * no randomness either: the caller passes the date.
 *
 * THE RULES, in the order they are tried for a country:
 *   1. anniversary — topic 'gst' only. When the corpus records a structured
 *      `originDate` (YYYY-MM-DD) whose month-day is today's and the origin line
 *      has its own source, the origin line is phrased with the tax's age.
 *      A bare `originYear` never triggers this: a year says nothing about the day.
 *   2. topic 'gst': the origin line ("X's GST began in 2000, replacing …"),
 *      when the corpus records a source for it (`originSourceName` +
 *      `originSourceUrl`); otherwise a GST story fact. A fact with no `topic`
 *      counts as 'gst', because every fact in the corpus before topics existed
 *      is about GST/VAT.
 *   3. any other topic (income, company, cgt, super, studentloan, general): a
 *      fact tagged with exactly that topic, or null. Never a GST fact — a
 *      take-home or super answer does not carry a GST story.
 *   Among several candidates of the same rank, one is picked by a stable hash
 *   of (country, topic, UTC date): the same question on the same day gets the
 *   same fact (so a retry is consistent) and the pick moves daily.
 *
 * THE SOURCE CONTRACT. Nothing is returned without a sourceName and an http(s)
 * sourceUrl. The corpus records no source for `originYear` / `replaced` /
 * `originStory`, and borrowing one (a story fact's link, or the tax
 * authority's rate page) would attribute a claim to a page that was never
 * checked for it. So the origin line stays dark until the corpus carries its
 * own `originSourceName` / `originSourceUrl`, and a story fact — which always
 * has its own source — answers instead.
 */

export type FactTopic = 'gst' | 'income' | 'company' | 'cgt' | 'super' | 'studentloan' | 'general';
export const FACT_TOPICS: readonly FactTopic[] = ['gst', 'income', 'company', 'cgt', 'super', 'studentloan', 'general'];

export interface CorpusFact {
  fact: string;
  detail?: string;
  sourceName: string;
  sourceUrl: string;
  verifiedDate?: string;
  /** One topic, or several via `topics`. Absent = the corpus default ('gst' for country facts). */
  topic?: string;
  topics?: string[];
}
export interface CorpusCountry {
  originYear?: string;
  /** ISO YYYY-MM-DD the tax took effect, only where a source states the day. */
  originDate?: string;
  /** Rate it started at, as written, e.g. "10%". */
  originRate?: string;
  replaced?: string;
  originStory?: string;
  /** The source for the origin line. Without both, no origin line is emitted. */
  originSourceName?: string;
  originSourceUrl?: string;
  facts: CorpusFact[];
}
export interface FactCorpus { countries: Record<string, CorpusCountry> }

export interface RelatedFact {
  kind: 'origin' | 'story' | 'anniversary';
  topic: FactTopic;
  country: string;
  fact: string;
  detail?: string;
  sourceName: string;
  sourceUrl: string;
  verifiedDate?: string;
  more: 'tax_facts';
}

/** Display names the origin line needs; codes are used when absent. */
export interface FactNames { country?: string; taxName?: string }

const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

const isTopic = (t: unknown): t is FactTopic => typeof t === 'string' && (FACT_TOPICS as readonly string[]).includes(t);

/** The topics a fact belongs to; `fallback` when it carries none. */
export function factTopics(f: Pick<CorpusFact, 'topic' | 'topics'>, fallback: FactTopic = 'gst'): FactTopic[] {
  const raw = [...(Array.isArray(f.topics) ? f.topics : []), ...(f.topic ? [f.topic] : [])].filter(isTopic);
  return raw.length ? [...new Set(raw)] : [fallback];
}

const httpUrl = (u: unknown) => typeof u === 'string' && /^https?:\/\/\S+$/i.test(u.trim());
const sourced = (f: CorpusFact) =>
  Boolean(f && typeof f.fact === 'string' && f.fact.trim() && typeof f.sourceName === 'string' && f.sourceName.trim() && httpUrl(f.sourceUrl));

/** 32-bit FNV-1a — small, stable across runtimes, good enough to spread a pick. */
function fnv1a(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** The first clause of `replaced`, cut at the first top-level ", " / ";" / " — "
 *  (commas inside parentheses do not count), or '' when there is nothing that
 *  was replaced or the clause is too long for one short sentence. */
function replacedClause(replaced: string | undefined): string {
  const s = (replaced ?? '').trim();
  if (!s || /^(n\/a|none|no prior|nothing)\b/i.test(s)) return '';
  let depth = 0;
  let end = s.length;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '(') depth++;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    else if (depth === 0 && (ch === ';' || (ch === ',' && s[i + 1] === ' ') || (ch === '—' && s[i - 1] === ' '))) {
      end = ch === '—' ? i - 1 : i;
      break;
    }
  }
  const clause = s.slice(0, end).trim().replace(/[.\s]+$/, '').replace(/^(The|A|An) /, (m) => m.toLowerCase());
  return clause.length > 0 && clause.length <= 140 ? clause : '';
}

const possessive = (name: string) => (/s$/i.test(name) ? `${name}'` : `${name}'s`);

/** The origin line, or null when the corpus cannot back it with a source. */
function originLine(code: string, c: CorpusCountry, names: FactNames, today: RegExpExecArray):
  { fact: string; anniversary: boolean; sourceName: string; sourceUrl: string } | null {
  const sourceName = (c.originSourceName ?? '').trim();
  const sourceUrl = (c.originSourceUrl ?? '').trim();
  if (!sourceName || !httpUrl(sourceUrl)) return null;
  const d = ISO_DATE.exec(c.originDate ?? '');
  const year = d ? d[1] : /^(\d{4})\b/.exec((c.originYear ?? '').trim())?.[1];
  if (!year) return null;
  const when = d ? `on ${Number(d[3])} ${MONTH_NAMES[Number(d[2]) - 1]} ${d[1]}` : `in ${year}`;
  const rate = (c.originRate ?? '').trim();
  const clause = replacedClause(c.replaced);
  const body = `began ${when}${rate ? ` at ${rate}` : ''}${clause ? `, replacing ${clause}` : ''}.`;
  const subject = `${possessive(names.country || code)} ${names.taxName || 'consumption tax'}`;
  const age = d ? Number(today[1]) - Number(d[1]) : 0;
  if (d && d[2] === today[2] && d[3] === today[3] && age > 0) {
    return { fact: `${subject} turns ${age} today: it ${body}`, anniversary: true, sourceName, sourceUrl };
  }
  return { fact: `${subject} ${body}`, anniversary: false, sourceName, sourceUrl };
}

/**
 * One sourced background fact for `countryCode` under `topic` on `dateISO`
 * (UTC, YYYY-MM-DD), or null when the corpus has nothing that fits.
 */
export function relatedFactFor(
  countryCode: string,
  topic: FactTopic,
  dateISO: string,
  corpus: FactCorpus,
  names: FactNames = {},
): RelatedFact | null {
  const code = String(countryCode ?? '').trim().toUpperCase();
  const c = corpus?.countries?.[code];
  const today = ISO_DATE.exec(String(dateISO ?? ''));
  if (!c || !today || !isTopic(topic)) return null;

  const base = { topic, country: code };
  const more = 'tax_facts' as const;
  const origin = topic === 'gst' ? originLine(code, c, names, today) : null;
  if (origin?.anniversary) {
    return { kind: 'anniversary', ...base, fact: origin.fact, sourceName: origin.sourceName, sourceUrl: origin.sourceUrl, more };
  }

  const pool = (Array.isArray(c.facts) ? c.facts : []).filter(sourced).filter((f) => factTopics(f).includes(topic));
  const pick = (): RelatedFact | null => {
    if (!pool.length) return null;
    const f = pool[fnv1a(`${code}|${topic}|${dateISO}`) % pool.length]!;
    return {
      kind: 'story', ...base, fact: f.fact.trim(),
      ...(f.detail ? { detail: f.detail } : {}),
      sourceName: f.sourceName.trim(), sourceUrl: f.sourceUrl.trim(),
      ...(f.verifiedDate ? { verifiedDate: f.verifiedDate } : {}),
      more,
    };
  };

  if (topic !== 'gst') return pick();
  if (origin) return { kind: 'origin', ...base, fact: origin.fact, sourceName: origin.sourceName, sourceUrl: origin.sourceUrl, more };
  return pick();
}
