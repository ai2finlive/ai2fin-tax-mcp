#!/usr/bin/env node
/**
 * End-to-end health of the tax-data pipeline — every hop, from one command.
 *
 *   node scripts/pipeline-health.mjs [--json] [--skip-live] [--max-cron-age-days 9]
 *
 * THE PIPELINE
 *
 *   ai2-tax-plugins (ledger)  --gen:tax-->  tax-mcp/data/rates.json  --deploy-->  taxmcp.ai2fin.com
 *          ^                                          |
 *   rate-watch cron                                   +--sync-->  public mirror (ai2fin-tax-mcp)
 *
 * WHY THIS EXISTS. Every guard on this pipeline — the rate-watch freshness cron,
 * the generated-data drift check, the quality gates — is a GitHub Action. From
 * 27 July 2026 an account-level billing lock stopped every Action in the org from
 * starting. For eight weeks nothing watched the rates, and nothing said so: a
 * guard that does not run raises no alarm, and "no news" read as "all clear".
 * Over the same stretch the public mirror sat 38 countries and every source
 * citation behind the live server, which no check compares at all.
 *
 * So this script asks the questions the guards cannot ask about themselves, and
 * it runs ANYWHERE — a laptop, a cron box, a scheduled agent — precisely so that
 * it does not share a failure domain with what it watches:
 *
 *   1. cron       Did rate-watch actually RUN and SUCCEED recently? (dead-man's switch)
 *   2. mirror     Does the public mirror serve the same dataset as this tree?
 *   3. live       Does the deployed Worker serve the same dataset as this tree?
 *   4. citations  Is any verified citation past the staleness threshold?
 *
 * (Hop 0 — this tree vs the engine — needs a build of the engine, so it stays
 * with `npm run check:tax-drift` in the website package. This script reports it
 * as not-checked rather than pretending.)
 *
 * Datasets are compared by the same fingerprint the Worker publishes at /health:
 * SHA-256 of JSON.stringify({ rates, coverage, finland, engineCommit }) over the
 * PARSED files — immune to CRLF and indentation. engineCommit is the
 * ENGINE_COMMIT line of src/taxEngine.generated.js. Keep this in step with
 * fingerprintInputOf() in src/watch.ts (which src/index.ts's /health uses).
 *
 * THE SAME HOPS ALSO RUN INSIDE THE WORKER on a Cloudflare cron (src/watch.ts,
 * `scheduled()` in src/index.ts, result at GET /health/watch) so the watch no
 * longer depends on a laptop remembering to run this. The logic is kept as two
 * copies on purpose: this file must stay plain .mjs with no build step, and
 * the Worker's copy is TypeScript inlined by scripts/bundle-worker.mjs. The
 * difference in what they compare: this script holds the CHECKED-OUT tree up
 * against the mirror and the live Worker; the Worker holds its own BUILD up
 * against the mirror and the deployed /health. Change a hop in both.
 *
 * Exit 0 = every checked hop healthy · 1 = something needs a human · 2 = the
 * check itself could not run (network, rate limit). "Could not check" is never
 * folded into "healthy": that conflation is the bug this file exists to end.
 *
 * No dependencies. Node 18+. GITHUB_TOKEN is optional (lifts the 60 req/hr limit).
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { argv, env } from 'node:process';

const ENGINE = 'embracingearth-space/ai2-tax-plugins';
const MIRROR = 'embracingearth-space/ai2fin-tax-mcp';
const LIVE = 'https://taxmcp.ai2fin.com';
const STALE_AFTER_DAYS = 365; // keep in step with src/index.ts and rateWatch's default

const flag = (name) => argv.includes(name);
const opt = (name, fallback) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : fallback);
const asJson = flag('--json');
const skipLive = flag('--skip-live');
// Weekly cron + two days' grace. GitHub delays scheduled runs under load; one
// late run is noise, a missed week is signal.
const maxCronAgeDays = Number(opt('--max-cron-age-days', 9));

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const fingerprint = (d) =>
  createHash('sha256').update(JSON.stringify({ rates: d.rates, coverage: d.coverage, finland: d.finland, engineCommit: d.engineCommit })).digest('hex');
const commitOf = (engineSrc) => /^export const ENGINE_COMMIT = "([0-9a-f]+)";$/m.exec(engineSrc)?.[1] ?? null;
const daysSince = (iso) => Math.floor((Date.now() - Date.parse(iso)) / 86_400_000);

async function getJson(url) {
  const headers = { 'user-agent': 'tax-mcp-pipeline-health', accept: 'application/json' };
  if (env.GITHUB_TOKEN && url.startsWith('https://api.github.com/')) headers.authorization = `Bearer ${env.GITHUB_TOKEN}`;
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} — ${url}`);
  return res.json();
}

/** Each check resolves to { hop, state: 'ok'|'fail'|'unknown', detail, fix? } and never throws. */
const guard = (hop, fn) => fn().catch((e) => ({ hop, state: 'unknown', detail: `could not check: ${e.message}` }));

const readData = (name) => JSON.parse(readFileSync(join(root, 'data', name), 'utf8'));
const local = readData('rates.json');
const localData = {
  rates: local,
  coverage: readData('coverage.json'),
  finland: readData('finland.json'),
  engineCommit: commitOf(readFileSync(join(root, 'src', 'taxEngine.generated.js'), 'utf8')),
};
const localPrint = fingerprint(localData);

const checks = [
  guard('cron', async () => {
    const { workflow_runs: runs } = await getJson(
      `https://api.github.com/repos/${ENGINE}/actions/workflows/rate-watch.yml/runs?per_page=20`,
    );
    if (!runs?.length) {
      return { hop: 'cron', state: 'fail', detail: 'rate-watch has never run', fix: `Check Actions is enabled on ${ENGINE}.` };
    }
    const latest = runs[0];
    const okIndex = runs.findIndex((r) => r.conclusion === 'success');
    const lastOk = okIndex === -1 ? null : runs[okIndex];
    if (!lastOk || daysSince(lastOk.created_at) > maxCronAgeDays) {
      return {
        hop: 'cron',
        state: 'fail',
        detail: lastOk
          ? `last SUCCESSFUL rate-watch run was ${daysSince(lastOk.created_at)} days ago (${lastOk.created_at.slice(0, 10)}); ${okIndex} run(s) since have not succeeded — latest: ${latest.conclusion ?? latest.status}`
          : `no successful rate-watch run in the last ${runs.length} runs — latest: ${latest.conclusion ?? latest.status}`,
        fix:
          `Open ${latest.html_url} — a job with zero steps never started (billing lock, Actions disabled, or the schedule auto-disabled after 60 days without a push). ` +
          `Until it is fixed, run it by hand in ${ENGINE}: npm ci && npm run build && npm run build:tools && node scripts/rate-watch/run.cjs`,
      };
    }
    return { hop: 'cron', state: 'ok', detail: `rate-watch last succeeded ${daysSince(lastOk.created_at)} day(s) ago` };
  }),

  guard('mirror', async () => {
    const raw = (path) => `https://raw.githubusercontent.com/${MIRROR}/main/${path}`;
    const rows = await getJson(raw('data/rates.json'));
    const engineRes = await fetch(raw('src/taxEngine.generated.js'), { headers: { 'user-agent': 'tax-mcp-pipeline-health' }, signal: AbortSignal.timeout(20_000) });
    // Only a real 404 is "missing in the mirror" (true drift). Any other
    // failure — timeout, DNS, 5xx — throws, and guard() reports it as
    // "could not check", never as "mirror differs".
    const orMissing = (p) => getJson(p).catch((err) => {
      if (/^404 /.test(err?.message ?? '')) return null;
      throw err;
    });
    if (!engineRes.ok && engineRes.status !== 404) throw new Error(`${engineRes.status} ${engineRes.statusText} — ${raw('src/taxEngine.generated.js')}`);
    const mirrorData = {
      rates: rows,
      coverage: await orMissing(raw('data/coverage.json')),
      finland: await orMissing(raw('data/finland.json')),
      engineCommit: engineRes.ok ? commitOf(await engineRes.text()) : null,
    };
    if (fingerprint(mirrorData) === localPrint) return { hop: 'mirror', state: 'ok', detail: `public mirror matches (${rows.length} rows)` };
    const cited = rows.filter((r) => r.sourceUrl).length;
    return {
      hop: 'mirror',
      state: 'fail',
      detail: `public mirror differs — ${rows.length} rows (${cited} with a source link) vs ${local.length} here`,
      // Name the repository the command belongs to. scripts/sync-mirror.mjs is
      // `export-ignore`d in .gitattributes, so it does NOT exist in the public
      // mirror — a mirror user reading this text would be told to run a file
      // they do not have. Remediation has to be actionable for whoever is
      // actually reading it.
      fix: 'In the maintainers\' source repo: node tax-mcp/scripts/sync-mirror.mjs   (runs the drift check first; refuses to delete mirror-only files)',
    };
  }),

  skipLive
    ? Promise.resolve({ hop: 'live', state: 'unknown', detail: 'skipped (--skip-live)' })
    : guard('live', async () => {
        // NO .catch() here. It used to be `.catch(() => null)`, which mapped every
        // transport failure — DNS, connection refused, the 20s timeout, any non-OK
        // status — onto the same branch as a reachable endpoint that answers
        // without a fingerprint. The report then blamed an out-of-date Worker and
        // told the operator to deploy, and the script exited 1 instead of 2.
        // That is precisely the conflation the contract at the top of this file
        // exists to end: "could not check" is its own state, never folded into
        // another one. Letting the error propagate lets guard() classify it as
        // `unknown`, which is what exit 2 means.
        const h = await getJson(`${LIVE}/health`);
        const print = h?.dataset?.fingerprint;
        if (!print) {
          return {
            hop: 'live',
            state: 'fail',
            detail: `${LIVE}/health publishes no dataset fingerprint — the deployed Worker predates this check`,
            fix: 'Deploy the current Worker (merge to release, or `npm run deploy`).',
          };
        }
        if (print !== localPrint) {
          return {
            hop: 'live',
            state: 'fail',
            detail: `live Worker serves a different dataset — ${h.dataset.rows} rows, server ${h.server}`,
            fix: 'Deploy: the Cloudflare build ships tax-mcp/ from the release branch.',
          };
        }
        return { hop: 'live', state: 'ok', detail: `live Worker matches (${h.dataset.rows} rows, server ${h.server})` };
      }),

  guard('citations', async () => {
    const verified = local.filter((r) => r.verified && r.citationDate);
    const age = (r) => daysSince(`${r.citationDate}T00:00:00Z`);
    const stale = verified.filter((r) => age(r) > STALE_AFTER_DAYS).map((r) => r.code);
    const oldest = verified.reduce((a, b) => (a.citationDate <= b.citationDate ? a : b));
    const pending = local.filter((r) => !r.verified).map((r) => r.code);
    const tail =
      `${verified.length}/${local.length} verified; oldest citation ${oldest.citationDate} (${age(oldest)}d)` +
      (pending.length ? `; citation pending: ${pending.join(' ')}` : '');
    return stale.length
      ? {
          hop: 'citations',
          state: 'fail',
          detail: `${stale.length} citation(s) over ${STALE_AFTER_DAYS} days old: ${stale.join(' ')} — ${tail}`,
          fix: `Re-verify each against its sourceUrl, bump citationDate in ${ENGINE} src/data/rateLedger.data.ts, then run gen:tax.`,
        }
      : { hop: 'citations', state: 'ok', detail: tail };
  }),
];

const results = await Promise.all(checks);
results.unshift({
  hop: 'engine',
  state: 'unknown',
  detail: 'not checked here — run `npm run check:tax-drift` in "Website Front" (needs an engine build)',
});

const failed = results.filter((r) => r.state === 'fail');
// 'engine' is unknown by design and --skip-live is a choice; any OTHER unknown
// means this run proved nothing about that hop.
const blind = results.filter((r) => r.state === 'unknown' && r.hop !== 'engine' && !(r.hop === 'live' && skipLive));

if (asJson) {
  console.log(JSON.stringify({ fingerprint: localPrint, rows: local.length, results }, null, 2));
} else {
  const mark = { ok: '✓', fail: '✗', unknown: '?' };
  console.log(`Tax-data pipeline health — ${new Date().toISOString().slice(0, 10)}`);
  console.log(`  source dataset: ${local.length} rows · ${localPrint.slice(0, 16)}…\n`);
  for (const r of results) {
    console.log(`  ${mark[r.state]} ${r.hop.padEnd(10)} ${r.detail}`);
    if (r.fix) console.log(`      → ${r.fix}`);
  }
  console.log(
    failed.length
      ? `\n${failed.length} hop(s) need a human.`
      : blind.length
        ? `\nNo failures found, but ${blind.length} hop(s) could not be checked — this is NOT an all-clear.`
        : '\nAll checked hops healthy.',
  );
}
// exitCode, not exit(): on Windows exit() straight after a fetch trips a libuv assertion.
process.exitCode = failed.length ? 1 : blind.length ? 2 : 0;
