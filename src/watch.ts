/**
 * Scheduled health watch over the tax-data pipeline — the pure part. 2fin
 *
 * WHY THIS EXISTS. Every guard on this pipeline used to be a GitHub Action,
 * and from July 2026 an org-level billing lock stopped every Action from
 * starting. Nothing watched the rates for weeks, and nothing said so — a guard
 * that does not run raises no alarm. scripts/pipeline-health.mjs was the first
 * answer (a laptop can run it), but a laptop has to remember to. This module
 * is the same four questions, run INSIDE the Worker on a Cloudflare cron, so
 * the watch shares no failure domain with GitHub:
 *
 *   cron       did the engine repo's rate-watch workflow RUN and SUCCEED lately?
 *   mirror     does the public mirror serve the dataset this Worker was built from?
 *   live       does the deployed Worker at LIVE serve the same dataset as this build?
 *   citations  is any verified citation older than STALE_AFTER_DAYS?
 *
 * Each hop lands in exactly one of three states, and "could not check" is its
 * own state — never folded into healthy. That conflation is the bug this file
 * exists to end: a watch that cannot see must say so.
 *
 * Pure by construction: no imports, no globals read — fetch, the clock and the
 * bundled dataset are injected, so tests drive it with a fake fetch and
 * scripts/bundle-worker.mjs can inline it into the single-file Worker exactly
 * as it does src/relatedFact.ts. Keep it import-free.
 */

export type HopState = 'ok' | 'fail' | 'unknown';
export interface HopResult {
  state: HopState;
  detail: string;
  /** What a human should do; only on `fail`. */
  fix?: string;
}
export type HopName = 'cron' | 'mirror' | 'citations' | 'live';
export interface WatchResult {
  checkedAt: string;
  hops: Record<HopName, HopResult>;
  /** true when any hop failed OR could not be checked — a blind watch is not an all-clear. */
  needsHuman: boolean;
  /** 'ok' | 'fail' (something needs a human) | 'unknown' (no failure found, but a hop could not be checked). */
  status: 'ok' | 'fail' | 'unknown';
  problems: string[];
  dataset: { rows: number; fingerprint: string };
}

/** The slice of a rates.json row the watch reads. */
export interface WatchRow { code: string; verified?: boolean; citationDate?: string; sourceUrl?: string }

/** The generated inputs a dataset fingerprint covers — one object, so the
 *  Worker's /health, this watch and scripts/pipeline-health.mjs hash the same thing. */
export interface FingerprintInput { rates: unknown; coverage: unknown; finland: unknown; engineCommit: string | null }

export interface WatchDeps {
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
  /** SHA-256 hex of a string (crypto.subtle in the Worker; injected so tests can swap it). */
  sha256Hex: (text: string) => Promise<string>;
  now?: () => number;
  /** Everything this build ships: its fingerprint and the rows it was built from. */
  local: { fingerprint: string; rows: WatchRow[] };
  staleAfterDays: number;
  /** Lifts GitHub's 60 req/hr anonymous limit; optional. */
  githubToken?: string;
  /** Weekly cron + two days' grace, as the laptop script defaults. */
  maxCronAgeDays?: number;
  liveUrl?: string;
  engineRepo?: string;
  mirrorRepo?: string;
  timeoutMs?: number;
}

export const WATCH_DEFAULTS = {
  engineRepo: 'embracingearth-space/ai2-tax-plugins',
  mirrorRepo: 'embracingearth-space/ai2fin-tax-mcp',
  liveUrl: 'https://taxmcp.ai2fin.com',
  maxCronAgeDays: 9,
  timeoutMs: 20_000,
  userAgent: 'taxmcp-watch (+https://taxmcp.ai2fin.com/health/watch)',
} as const;

/** The exact string the dataset fingerprint hashes. src/index.ts's /health and
 *  scripts/pipeline-health.mjs build this identical object — keep them equal. */
export function fingerprintInputOf(d: FingerprintInput): string {
  return JSON.stringify({ rates: d.rates, coverage: d.coverage, finland: d.finland, engineCommit: d.engineCommit });
}

/** ENGINE_COMMIT as written into src/taxEngine.generated.js by gen:tax. */
export function engineCommitOf(engineSrc: string): string | null {
  return /^export const ENGINE_COMMIT = "([0-9a-f]+)";$/m.exec(engineSrc)?.[1] ?? null;
}

const daysBetween = (now: number, iso: string) => Math.floor((now - Date.parse(iso)) / 86_400_000);

/** Run every hop; never throws. A hop that throws is reported as `unknown`. */
export async function runWatch(deps: WatchDeps): Promise<WatchResult> {
  const now = deps.now ?? (() => Date.now());
  const engineRepo = deps.engineRepo ?? WATCH_DEFAULTS.engineRepo;
  const mirrorRepo = deps.mirrorRepo ?? WATCH_DEFAULTS.mirrorRepo;
  const liveUrl = (deps.liveUrl ?? WATCH_DEFAULTS.liveUrl).replace(/\/+$/, '');
  const maxCronAgeDays = deps.maxCronAgeDays ?? WATCH_DEFAULTS.maxCronAgeDays;
  const timeoutMs = deps.timeoutMs ?? WATCH_DEFAULTS.timeoutMs;

  const fetchRaw = async (url: string): Promise<Response> => {
    const headers: Record<string, string> = { 'user-agent': WATCH_DEFAULTS.userAgent, accept: 'application/json' };
    if (deps.githubToken && url.startsWith('https://api.github.com/')) headers.authorization = `Bearer ${deps.githubToken}`;
    const signal = typeof AbortSignal !== 'undefined' && 'timeout' in AbortSignal ? AbortSignal.timeout(timeoutMs) : undefined;
    return deps.fetch(url, { headers, signal });
  };
  const getJson = async (url: string): Promise<any> => {
    const res = await fetchRaw(url);
    if (!res.ok) throw new Error(`${res.status} ${res.statusText} — ${url}`);
    return res.json();
  };
  /** Only a real 404 is "missing" (true drift). Anything else — timeout, DNS,
   *  5xx — throws, and the hop reports "could not check", never "differs". */
  const orMissing = <T>(url: string): Promise<T | null> =>
    getJson(url).catch((err: unknown) => {
      if (/^404 /.test(err instanceof Error ? err.message : String(err))) return null;
      throw err;
    });
  const guard = async (fn: () => Promise<HopResult>): Promise<HopResult> => {
    try {
      return await fn();
    } catch (e) {
      return { state: 'unknown', detail: `could not check: ${e instanceof Error ? e.message : String(e)}` };
    }
  };

  const cron = guard(async () => {
    const { workflow_runs: runs } = await getJson(`https://api.github.com/repos/${engineRepo}/actions/workflows/rate-watch.yml/runs?per_page=20`);
    if (!Array.isArray(runs) || !runs.length) {
      return { state: 'fail', detail: 'rate-watch has never run', fix: `Check Actions is enabled on ${engineRepo}.` };
    }
    const latest = runs[0];
    const okIndex = runs.findIndex((r: any) => r.conclusion === 'success');
    const lastOk = okIndex === -1 ? null : runs[okIndex];
    const age = lastOk ? daysBetween(now(), lastOk.created_at) : null;
    if (!lastOk || age! > maxCronAgeDays) {
      return {
        state: 'fail',
        detail: lastOk
          ? `last SUCCESSFUL rate-watch run was ${age} days ago (${String(lastOk.created_at).slice(0, 10)}); ${okIndex} run(s) since have not succeeded — latest: ${latest.conclusion ?? latest.status}`
          : `no successful rate-watch run in the last ${runs.length} runs — latest: ${latest.conclusion ?? latest.status}`,
        fix:
          `Open ${latest.html_url} — a job with zero steps never started (billing lock, Actions disabled, or the schedule auto-disabled after 60 days without a push). ` +
          `Until it is fixed, run it by hand in ${engineRepo}: npm ci && npm run build && npm run build:tools && node scripts/rate-watch/run.cjs`,
      };
    }
    return { state: 'ok', detail: `rate-watch last succeeded ${age} day(s) ago` };
  });

  const mirror = guard(async () => {
    const raw = (path: string) => `https://raw.githubusercontent.com/${mirrorRepo}/main/${path}`;
    const rows = (await getJson(raw('data/rates.json'))) as WatchRow[];
    if (!Array.isArray(rows)) throw new Error(`mirror data/rates.json is not an array`);
    const engineRes = await fetchRaw(raw('src/taxEngine.generated.js'));
    if (!engineRes.ok && engineRes.status !== 404) throw new Error(`${engineRes.status} ${engineRes.statusText} — ${raw('src/taxEngine.generated.js')}`);
    const mirrorPrint = await deps.sha256Hex(
      fingerprintInputOf({
        rates: rows,
        coverage: await orMissing(raw('data/coverage.json')),
        finland: await orMissing(raw('data/finland.json')),
        engineCommit: engineRes.ok ? engineCommitOf(await engineRes.text()) : null,
      }),
    );
    if (mirrorPrint === deps.local.fingerprint) return { state: 'ok', detail: `public mirror matches this build (${rows.length} rows)` };
    const cited = rows.filter((r) => r.sourceUrl).length;
    return {
      state: 'fail',
      detail: `public mirror differs from this build — ${rows.length} rows (${cited} with a source link) vs ${deps.local.rows.length} here`,
      // The sync script is export-ignored from the mirror, so name the repo it lives in.
      fix: 'In the internal ai2fin-Website-Front repo: node tax-mcp/scripts/sync-mirror.mjs --push   (runs the drift check first; refuses to delete mirror-only files)',
    };
  });

  const live = guard(async () => {
    const h = await getJson(`${liveUrl}/health`);
    const print = h?.dataset?.fingerprint;
    if (!print) {
      return { state: 'fail', detail: `${liveUrl}/health publishes no dataset fingerprint — the deployed Worker predates this check`, fix: 'Deploy the current Worker (merge to release, or `npm run deploy`).' };
    }
    if (print !== deps.local.fingerprint) {
      return {
        state: 'fail',
        detail: `live Worker serves a different dataset than this build — ${h.dataset.rows} rows (server ${h.server}) vs ${deps.local.rows.length} here`,
        fix: 'Deploy: the Cloudflare build ships tax-mcp/ from the release branch. If this build IS the deployed one, the route points elsewhere.',
      };
    }
    return { state: 'ok', detail: `live Worker matches this build (${h.dataset.rows} rows, server ${h.server})` };
  });

  const citations = guard(async () => {
    const rows = deps.local.rows;
    const verified = rows.filter((r) => r.verified && r.citationDate);
    const age = (r: WatchRow) => daysBetween(now(), `${r.citationDate}T00:00:00Z`);
    const stale = verified.filter((r) => age(r) > deps.staleAfterDays).map((r) => r.code);
    const oldest = verified.length ? verified.reduce((a, b) => (a.citationDate! <= b.citationDate! ? a : b)) : null;
    const pending = rows.filter((r) => !r.verified).map((r) => r.code);
    const tail =
      `${verified.length}/${rows.length} verified` +
      (oldest ? `; oldest citation ${oldest.citationDate} (${age(oldest)}d)` : '') +
      (pending.length ? `; citation pending: ${pending.join(' ')}` : '');
    return stale.length
      ? {
          state: 'fail',
          detail: `${stale.length} citation(s) over ${deps.staleAfterDays} days old: ${stale.join(' ')} — ${tail}`,
          fix: `Re-verify each against its sourceUrl, bump citationDate in ${engineRepo} src/data/rateLedger.data.ts, then run gen:tax.`,
        }
      : { state: 'ok', detail: tail };
  });

  const hops: WatchResult['hops'] = {
    cron: await cron,
    mirror: await mirror,
    citations: await citations,
    live: await live,
  };
  const problems: string[] = [];
  for (const name of ['cron', 'mirror', 'citations', 'live'] as HopName[]) {
    const h = hops[name];
    if (h.state === 'fail') problems.push(`${name}: ${h.detail}${h.fix ? ` → ${h.fix}` : ''}`);
    else if (h.state === 'unknown') problems.push(`${name}: ${h.detail} (NOT an all-clear)`);
  }
  const anyFail = Object.values(hops).some((h) => h.state === 'fail');
  const anyUnknown = Object.values(hops).some((h) => h.state === 'unknown');
  const status: WatchResult['status'] = anyFail ? 'fail' : anyUnknown ? 'unknown' : 'ok';
  return {
    checkedAt: new Date(now()).toISOString(),
    hops,
    needsHuman: status !== 'ok',
    status,
    problems,
    dataset: { rows: deps.local.rows.length, fingerprint: deps.local.fingerprint },
  };
}

/** The Slack-compatible alert body: one line per hop, short enough to read on a phone. */
export function alertText(result: WatchResult, previousStatus: string | null): string {
  const mark: Record<HopState, string> = { ok: '✓', fail: '✗', unknown: '?' };
  const head =
    result.status === 'ok'
      ? `Tax MCP watch: back to healthy (was ${previousStatus ?? 'never run'})`
      : result.status === 'fail'
        ? 'Tax MCP watch: something needs a human'
        : 'Tax MCP watch: could not check every hop — not an all-clear';
  const lines = (Object.keys(result.hops) as HopName[]).map((n) => {
    const h = result.hops[n];
    return `${mark[h.state]} ${n}: ${h.detail}${h.fix ? `\n    → ${h.fix}` : ''}`;
  });
  return `${head} (${result.checkedAt.slice(0, 16)}Z)\n${lines.join('\n')}`;
}

/** Alert on a bad run, and on any change of status — including the recovery. */
export function shouldAlert(result: WatchResult, previous: { status?: string } | null): boolean {
  if (result.needsHuman) return true;
  return previous !== null && previous !== undefined && previous.status !== result.status;
}
