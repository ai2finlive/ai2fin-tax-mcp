/**
 * The scheduled pipeline watch: src/watch.ts (pure hops) and the Worker's
 * scheduled() + GET /health/watch around it. 2fin
 *
 * WHY THESE EXIST. The guards on the tax-data pipeline were GitHub Actions,
 * and when Actions stopped (org billing lock, July 2026) nothing noticed for
 * weeks: a guard that does not run raises no alarm. The watch now runs inside
 * the Worker on a Cloudflare cron. These pin its contract — every hop lands in
 * ok / fail / unknown, "could not check" is NEVER folded into healthy, an alert
 * goes out only when something needs a human or the status flips, and the
 * cron handler never throws, whatever the network does.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const staged = join(mkdtempSync(join(tmpdir(), 'taxmcp-watch-')), 'worker.mjs');
writeFileSync(staged, readFileSync(join(root, 'dist', 'worker.js')));
const worker = (await import(pathToFileURL(staged).href)).default;
// Written by `npm run bundle` (which `npm test` runs first) from src/watch.ts.
const { runWatch, fingerprintInputOf, shouldAlert, alertText, engineCommitOf } = await import(pathToFileURL(join(root, 'dist', 'watch.mjs')).href);

const sha256Hex = async (s) => createHash('sha256').update(s).digest('hex');
const DAY = 86_400_000;
const NOW = Date.parse('2026-10-10T03:17:00Z');
const iso = (daysAgo) => new Date(NOW - daysAgo * DAY).toISOString();
const ymd = (daysAgo) => iso(daysAgo).slice(0, 10);

// ── A tiny fixture pipeline ──────────────────────────────────────────────────
const ROWS = [
  { code: 'AA', verified: true, citationDate: ymd(10), sourceUrl: 'https://example.org/aa' },
  { code: 'BB', verified: true, citationDate: ymd(20), sourceUrl: 'https://example.org/bb' },
  { code: 'CC', verified: false, citationDate: ymd(5) },
];
const COVERAGE = { engineCommit: 'abc123', income: [] };
const FINLAND = { municipalities: {} };
const ENGINE_SRC = '// generated\nexport const ENGINE_COMMIT = "abc123";\nexport const x = 1;\n';
const LOCAL_PRINT = await sha256Hex(fingerprintInputOf({ rates: ROWS, coverage: COVERAGE, finland: FINLAND, engineCommit: 'abc123' }));

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const text = (body, status = 200) => new Response(body, { status });
const runsJson = (runs) => json({ workflow_runs: runs });
const okRun = (daysAgo) => ({ conclusion: 'success', status: 'completed', created_at: iso(daysAgo), html_url: 'https://github.com/x/y/actions/runs/1' });
const deadRun = (daysAgo) => ({ conclusion: null, status: 'queued', created_at: iso(daysAgo), html_url: 'https://github.com/x/y/actions/runs/2' });

/** A fetch that routes by URL substring — later entries win, so a spread
 *  override beats the healthy default; unmatched URLs 404. Records calls. */
function fakeFetch(routes) {
  const calls = [];
  const f = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    for (const [needle, handler] of Object.entries(routes).reverse()) {
      if (String(url).includes(needle)) return typeof handler === 'function' ? handler(url, init) : handler;
    }
    return text('not found', 404);
  };
  f.calls = calls;
  return f;
}
const healthyRoutes = () => ({
  'api.github.com/repos/embracingearth-space/ai2-tax-plugins/actions/workflows/rate-watch.yml/runs': () => runsJson([okRun(2), okRun(9)]),
  'raw.githubusercontent.com/embracingearth-space/ai2fin-tax-mcp/main/data/rates.json': () => json(ROWS),
  'raw.githubusercontent.com/embracingearth-space/ai2fin-tax-mcp/main/data/coverage.json': () => json(COVERAGE),
  'raw.githubusercontent.com/embracingearth-space/ai2fin-tax-mcp/main/data/finland.json': () => json(FINLAND),
  'raw.githubusercontent.com/embracingearth-space/ai2fin-tax-mcp/main/src/taxEngine.generated.js': () => text(ENGINE_SRC),
  'https://taxmcp.ai2fin.com/health': () => json({ server: '1.2.3', dataset: { fingerprint: LOCAL_PRINT, rows: ROWS.length } }),
});
const deps = (fetch, extra = {}) => ({
  fetch,
  sha256Hex,
  now: () => NOW,
  local: { fingerprint: LOCAL_PRINT, rows: ROWS },
  staleAfterDays: 365,
  ...extra,
});
const states = (r) => Object.fromEntries(Object.entries(r.hops).map(([k, v]) => [k, v.state]));

describe('runWatch — every hop healthy', () => {
  test('all four hops ok, nothing for a human, the result names the dataset', async () => {
    const r = await runWatch(deps(fakeFetch(healthyRoutes())));
    assert.deepEqual(states(r), { cron: 'ok', mirror: 'ok', citations: 'ok', live: 'ok' });
    assert.equal(r.status, 'ok');
    assert.equal(r.needsHuman, false);
    assert.deepEqual(r.problems, []);
    assert.equal(r.checkedAt, new Date(NOW).toISOString());
    assert.deepEqual(r.dataset, { rows: 3, fingerprint: LOCAL_PRINT });
    assert.match(r.hops.mirror.detail, /3 rows/);
    assert.match(r.hops.live.detail, /3 rows/);
    assert.match(r.hops.citations.detail, /2\/3 verified/);
    assert.match(r.hops.citations.detail, /citation pending: CC/);
  });

  test('the fingerprint input is the shape /health hashes — rates, coverage, finland, engineCommit', () => {
    assert.equal(fingerprintInputOf({ rates: 1, coverage: 2, finland: 3, engineCommit: 'x' }), '{"rates":1,"coverage":2,"finland":3,"engineCommit":"x"}');
    assert.equal(engineCommitOf(ENGINE_SRC), 'abc123');
    assert.equal(engineCommitOf('nothing here'), null);
  });

  test('GITHUB_TOKEN goes to api.github.com only', async () => {
    const f = fakeFetch(healthyRoutes());
    await runWatch(deps(f, { githubToken: 'ghp_test' }));
    for (const c of f.calls) {
      const auth = c.init.headers?.authorization;
      if (c.url.startsWith('https://api.github.com/')) assert.equal(auth, 'Bearer ghp_test');
      else assert.equal(auth, undefined, `token leaked to ${c.url}`);
    }
  });
});

describe('cron hop — the dead-man switch', () => {
  test('a successful run inside the window is ok', async () => {
    const r = await runWatch(deps(fakeFetch({ ...healthyRoutes(), 'rate-watch.yml/runs': () => runsJson([okRun(8)]) })));
    assert.equal(r.hops.cron.state, 'ok');
  });
  test('last success older than the window fails, naming the age and the fix', async () => {
    const r = await runWatch(deps(fakeFetch({ ...healthyRoutes(), 'rate-watch.yml/runs': () => runsJson([deadRun(1), deadRun(8), okRun(81)]) })));
    assert.equal(r.hops.cron.state, 'fail');
    assert.match(r.hops.cron.detail, /81 days ago/);
    assert.match(r.hops.cron.detail, /2 run\(s\) since have not succeeded/);
    assert.match(r.hops.cron.fix, /run it by hand/);
    assert.equal(r.needsHuman, true);
    assert.equal(r.status, 'fail');
    assert.ok(r.problems.some((p) => p.startsWith('cron:')));
  });
  test('no successful run at all fails; never run fails', async () => {
    const a = await runWatch(deps(fakeFetch({ ...healthyRoutes(), 'rate-watch.yml/runs': () => runsJson([deadRun(1)]) })));
    assert.equal(a.hops.cron.state, 'fail');
    assert.match(a.hops.cron.detail, /no successful rate-watch run/);
    const b = await runWatch(deps(fakeFetch({ ...healthyRoutes(), 'rate-watch.yml/runs': () => runsJson([]) })));
    assert.equal(b.hops.cron.state, 'fail');
    assert.match(b.hops.cron.detail, /never run/);
  });
  test('a rate-limited GitHub API is "could not check" — unknown, and NOT healthy', async () => {
    const r = await runWatch(deps(fakeFetch({ ...healthyRoutes(), 'rate-watch.yml/runs': () => json({ message: 'rate limit' }, 403) })));
    assert.equal(r.hops.cron.state, 'unknown');
    assert.match(r.hops.cron.detail, /could not check: 403/);
    assert.equal(r.status, 'unknown');
    assert.equal(r.needsHuman, true, 'a blind watch must ask for a human, not report all-clear');
    assert.ok(r.problems.some((p) => /^cron:.*NOT an all-clear/.test(p)));
  });
  test('maxCronAgeDays is honoured', async () => {
    const f = fakeFetch({ ...healthyRoutes(), 'rate-watch.yml/runs': () => runsJson([okRun(8)]) });
    assert.equal((await runWatch(deps(f, { maxCronAgeDays: 7 }))).hops.cron.state, 'fail');
    assert.equal((await runWatch(deps(f, { maxCronAgeDays: 9 }))).hops.cron.state, 'ok');
  });
});

describe('mirror hop — the public dataset vs this build', () => {
  test('a mirror with different rows fails and reports both row counts', async () => {
    const r = await runWatch(deps(fakeFetch({ ...healthyRoutes(), 'main/data/rates.json': () => json(ROWS.slice(0, 2)) })));
    assert.equal(r.hops.mirror.state, 'fail');
    assert.match(r.hops.mirror.detail, /2 rows \(2 with a source link\) vs 3 here/);
    assert.match(r.hops.mirror.fix, /sync-mirror\.mjs --push/);
  });
  test('a mirror missing a generated file (real 404) is drift, not a blind spot', async () => {
    const r = await runWatch(deps(fakeFetch({ ...healthyRoutes(), 'main/data/coverage.json': () => text('gone', 404) })));
    assert.equal(r.hops.mirror.state, 'fail');
  });
  test('a mirror missing the engine module (404) is drift too', async () => {
    const r = await runWatch(deps(fakeFetch({ ...healthyRoutes(), 'main/src/taxEngine.generated.js': () => text('gone', 404) })));
    assert.equal(r.hops.mirror.state, 'fail');
  });
  test('a 5xx or a thrown transport error is unknown — never "mirror differs"', async () => {
    const a = await runWatch(deps(fakeFetch({ ...healthyRoutes(), 'main/data/finland.json': () => text('boom', 502) })));
    assert.equal(a.hops.mirror.state, 'unknown');
    assert.match(a.hops.mirror.detail, /could not check: 502/);
    const b = await runWatch(deps(fakeFetch({ ...healthyRoutes(), 'main/data/rates.json': () => { throw new TypeError('fetch failed'); } })));
    assert.equal(b.hops.mirror.state, 'unknown');
    assert.match(b.hops.mirror.detail, /fetch failed/);
    assert.equal(b.needsHuman, true);
  });
});

describe('live hop — the deployed Worker vs this build', () => {
  test('no fingerprint at /health fails (old deploy)', async () => {
    const r = await runWatch(deps(fakeFetch({ ...healthyRoutes(), 'taxmcp.ai2fin.com/health': () => json({ status: 'ok' }) })));
    assert.equal(r.hops.live.state, 'fail');
    assert.match(r.hops.live.detail, /no dataset fingerprint/);
  });
  test('a different fingerprint fails with both row counts', async () => {
    const r = await runWatch(deps(fakeFetch({ ...healthyRoutes(), 'taxmcp.ai2fin.com/health': () => json({ server: '0.9', dataset: { fingerprint: 'deadbeef', rows: 155 } }) })));
    assert.equal(r.hops.live.state, 'fail');
    assert.match(r.hops.live.detail, /155 rows \(server 0\.9\) vs 3 here/);
  });
  test('unreachable is unknown', async () => {
    const r = await runWatch(deps(fakeFetch({ ...healthyRoutes(), 'taxmcp.ai2fin.com/health': () => { throw new Error('The operation was aborted due to timeout'); } })));
    assert.equal(r.hops.live.state, 'unknown');
    assert.match(r.hops.live.detail, /timeout/);
  });
  test('liveUrl override is used (trailing slash tolerated)', async () => {
    const f = fakeFetch({ ...healthyRoutes(), 'https://preview.example/health': () => json({ server: 'p', dataset: { fingerprint: LOCAL_PRINT, rows: 3 } }) });
    const r = await runWatch(deps(f, { liveUrl: 'https://preview.example/' }));
    assert.equal(r.hops.live.state, 'ok');
    assert.ok(f.calls.some((c) => c.url === 'https://preview.example/health'));
  });
});

describe('citations hop — the bundled data itself', () => {
  test('a verified citation past the threshold fails, listing the codes', async () => {
    const rows = [...ROWS, { code: 'ZZ', verified: true, citationDate: ymd(400), sourceUrl: 'https://example.org/zz' }, { code: 'YY', verified: true, citationDate: ymd(366) }];
    const r = await runWatch(deps(fakeFetch(healthyRoutes()), { local: { fingerprint: LOCAL_PRINT, rows } }));
    assert.equal(r.hops.citations.state, 'fail');
    assert.match(r.hops.citations.detail, /^2 citation\(s\) over 365 days old: ZZ YY/);
    assert.match(r.hops.citations.detail, /oldest citation .* \(400d\)/);
    assert.match(r.hops.citations.fix, /rateLedger\.data\.ts/);
  });
  test('an UNVERIFIED old row does not count as stale — it is "pending", not rotten', async () => {
    const rows = [...ROWS, { code: 'ZZ', verified: false, citationDate: ymd(900) }];
    const r = await runWatch(deps(fakeFetch(healthyRoutes()), { local: { fingerprint: LOCAL_PRINT, rows } }));
    assert.equal(r.hops.citations.state, 'ok');
    assert.match(r.hops.citations.detail, /pending: CC ZZ/);
  });
  test('staleAfterDays is honoured', async () => {
    const r = await runWatch(deps(fakeFetch(healthyRoutes()), { staleAfterDays: 15 }));
    assert.equal(r.hops.citations.state, 'fail');
    assert.match(r.hops.citations.detail, /over 15 days old: BB/);
  });
});

describe('alert policy', () => {
  const okResult = { status: 'ok', needsHuman: false, checkedAt: new Date(NOW).toISOString(), hops: { cron: { state: 'ok', detail: 'fine' } } };
  const badResult = { ...okResult, status: 'fail', needsHuman: true, hops: { cron: { state: 'fail', detail: 'dead', fix: 'poke it' } } };
  test('first healthy run: silence. Healthy again after healthy: silence.', () => {
    assert.equal(shouldAlert(okResult, null), false);
    assert.equal(shouldAlert(okResult, { status: 'ok' }), false);
  });
  test('anything needing a human alerts, every run, until it is fixed', () => {
    assert.equal(shouldAlert(badResult, null), true);
    assert.equal(shouldAlert(badResult, { status: 'fail' }), true);
    assert.equal(shouldAlert({ ...okResult, status: 'unknown', needsHuman: true }, { status: 'unknown' }), true);
  });
  test('recovery alerts once — the status flipped', () => {
    assert.equal(shouldAlert(okResult, { status: 'fail' }), true);
    assert.match(alertText(okResult, 'fail'), /back to healthy \(was fail\)/);
  });
  test('the message is one line per hop with the fix indented', () => {
    const t = alertText(badResult, null);
    assert.match(t, /^Tax MCP watch: something needs a human/);
    assert.match(t, /✗ cron: dead\n    → poke it/);
  });
});

// ── The Worker around it: scheduled(), KV, webhook, GET /health/watch ─────────
const get = (path, env = {}) => worker.fetch(new Request(`https://taxmcp.ai2fin.com${path}`), env, {});
const fakeKV = (store = new Map()) => ({
  store,
  async get(key, type) {
    const v = store.get(key) ?? null;
    return v !== null && type === 'json' ? JSON.parse(v) : v;
  },
  async put(key, value) {
    store.set(key, value);
  },
});
const realHealth = await (await get('/health')).json();
const realRows = JSON.parse(readFileSync(join(root, 'data', 'rates.json'), 'utf8'));
/** Routes under which the REAL bundled dataset is healthy on every hop. */
// scheduled() reads the real clock, not the fixture NOW, so the healthy run is
// dated from Date.now(): an okRun(1) pinned to NOW aged past the 9-day window
// nine days after the fixture date and turned the "healthy" tests red.
const realHealthyRoutes = () => ({
  'rate-watch.yml/runs': () => runsJson([{ ...okRun(1), created_at: new Date(Date.now() - DAY).toISOString() }]),
  'main/data/rates.json': () => text(readFileSync(join(root, 'data', 'rates.json'), 'utf8')),
  'main/data/coverage.json': () => text(readFileSync(join(root, 'data', 'coverage.json'), 'utf8')),
  'main/data/finland.json': () => text(readFileSync(join(root, 'data', 'finland.json'), 'utf8')),
  'main/src/taxEngine.generated.js': () => text(readFileSync(join(root, 'src', 'taxEngine.generated.js'), 'utf8')),
  'taxmcp.ai2fin.com/health': () => json(realHealth),
});
async function withFetch(f, fn) {
  const orig = globalThis.fetch;
  globalThis.fetch = f;
  try {
    return await fn();
  } finally {
    globalThis.fetch = orig;
  }
}
const scheduledEvent = { cron: '17 3 * * *', scheduledTime: NOW, type: 'scheduled' };
const ctx = { waitUntil() {}, passThroughOnException() {} };

describe('the Worker: scheduled() + /health/watch', () => {
  test('GET /health/watch with nothing stored says never-run (200, no secrets)', async () => {
    const res = await get('/health/watch');
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.status, 'never-run');
    const kvRes = await get('/health/watch', { WATCH: fakeKV() });
    assert.equal((await kvRes.json()).status, 'never-run');
  });

  test('/health itself is unchanged by the watch', async () => {
    assert.equal(realHealth.dataset.rows, realRows.length);
    assert.ok(realHealth.dataset.fingerprint);
    assert.equal('needsHuman' in realHealth, false);
  });

  test('a healthy first run stores the result, posts nothing, and /health/watch serves it', async () => {
    const kv = fakeKV();
    const f = fakeFetch(realHealthyRoutes());
    await withFetch(f, () => worker.scheduled(scheduledEvent, { WATCH: kv, ALERT_WEBHOOK_URL: 'https://hooks.example/abc' }, ctx));
    const stored = JSON.parse(kv.store.get('latest'));
    assert.equal(stored.status, 'ok', JSON.stringify(stored.problems));
    assert.equal(stored.needsHuman, false);
    assert.equal(stored.dataset.rows, realRows.length);
    assert.equal(stored.dataset.fingerprint, realHealth.dataset.fingerprint, 'the watch and /health must agree on the fingerprint');
    assert.equal(f.calls.filter((c) => c.url.startsWith('https://hooks.example/')).length, 0, 'no alert for a healthy first run');
    const body = await (await get('/health/watch', { WATCH: kv })).json();
    assert.equal(body.needsHuman, false);
    assert.deepEqual(Object.keys(body.hops).sort(), ['citations', 'cron', 'live', 'mirror']);
    assert.equal(JSON.stringify(body).includes('hooks.example'), false, 'the public result must not carry the webhook');
  });

  test('a run that needs a human POSTs one Slack-style { text } to the webhook', async () => {
    const kv = fakeKV();
    kv.store.set('latest', JSON.stringify({ status: 'ok' }));
    const f = fakeFetch({ ...realHealthyRoutes(), 'rate-watch.yml/runs': () => runsJson([deadRun(3), okRun(81)]), 'https://hooks.example/abc': () => text('ok') });
    await withFetch(f, () => worker.scheduled(scheduledEvent, { WATCH: kv, ALERT_WEBHOOK_URL: 'https://hooks.example/abc' }, ctx));
    const posts = f.calls.filter((c) => c.url === 'https://hooks.example/abc');
    assert.equal(posts.length, 1);
    assert.equal(posts[0].init.method, 'POST');
    const payload = JSON.parse(posts[0].init.body);
    assert.deepEqual(Object.keys(payload), ['text']);
    assert.match(payload.text, /needs a human/);
    // scheduled() runs on the real clock, not the fixture NOW, so the day count
    // grows by one every day; the exact count is pinned by the runWatch tests above.
    assert.match(payload.text, /✗ cron: last SUCCESSFUL rate-watch run was \d+ days ago/);
    assert.equal(JSON.parse(kv.store.get('latest')).status, 'fail');
  });

  test('recovery (fail → ok) alerts once; ok → ok is silent', async () => {
    const kv = fakeKV();
    kv.store.set('latest', JSON.stringify({ status: 'fail' }));
    const f = fakeFetch({ ...realHealthyRoutes(), 'https://hooks.example/abc': () => text('ok') });
    await withFetch(f, () => worker.scheduled(scheduledEvent, { WATCH: kv, ALERT_WEBHOOK_URL: 'https://hooks.example/abc' }, ctx));
    assert.equal(f.calls.filter((c) => c.url === 'https://hooks.example/abc').length, 1);
    assert.match(JSON.parse(f.calls.find((c) => c.url === 'https://hooks.example/abc').init.body).text, /back to healthy \(was fail\)/);
    const g = fakeFetch({ ...realHealthyRoutes(), 'https://hooks.example/abc': () => text('ok') });
    await withFetch(g, () => worker.scheduled(scheduledEvent, { WATCH: kv, ALERT_WEBHOOK_URL: 'https://hooks.example/abc' }, ctx));
    assert.equal(g.calls.filter((c) => c.url === 'https://hooks.example/abc').length, 0);
  });

  test('a blind run (every hop unreachable) is stored as unknown and alerts — not an all-clear', async () => {
    const kv = fakeKV();
    const f = fakeFetch({ '': () => { throw new TypeError('fetch failed'); }, 'https://hooks.example/abc': () => text('ok') });
    await withFetch(f, () => worker.scheduled(scheduledEvent, { WATCH: kv, ALERT_WEBHOOK_URL: 'https://hooks.example/abc' }, ctx));
    const stored = JSON.parse(kv.store.get('latest'));
    assert.equal(stored.status, 'unknown');
    assert.equal(stored.needsHuman, true);
    assert.equal(stored.hops.citations.state, 'ok', 'the bundled-data hop needs no network');
    assert.equal(f.calls.filter((c) => c.url === 'https://hooks.example/abc').length, 1);
  });

  test('scheduled() never throws: no KV, no webhook, a webhook that throws, a KV that throws, fetch missing', async () => {
    await withFetch(fakeFetch(realHealthyRoutes()), () => worker.scheduled(scheduledEvent, {}, ctx));
    await withFetch(fakeFetch({ ...realHealthyRoutes(), 'rate-watch.yml/runs': () => runsJson([]) }), () => worker.scheduled(scheduledEvent, {}, ctx));
    await withFetch(
      fakeFetch({ ...realHealthyRoutes(), 'rate-watch.yml/runs': () => runsJson([]), 'https://hooks.example/abc': () => { throw new Error('webhook down'); } }),
      () => worker.scheduled(scheduledEvent, { ALERT_WEBHOOK_URL: 'https://hooks.example/abc' }, ctx),
    );
    const brokenKV = { async get() { throw new Error('kv read'); }, async put() { throw new Error('kv write'); } };
    await withFetch(fakeFetch(realHealthyRoutes()), () => worker.scheduled(scheduledEvent, { WATCH: brokenKV }, ctx));
    await withFetch(undefined, () => worker.scheduled(scheduledEvent, { WATCH: fakeKV() }, ctx));
    await withFetch(() => { throw new Error('sync throw'); }, () => worker.scheduled(scheduledEvent, undefined, undefined));
    // A webhook that is not https is ignored, not called.
    const f = fakeFetch({ ...realHealthyRoutes(), 'rate-watch.yml/runs': () => runsJson([]) });
    await withFetch(f, () => worker.scheduled(scheduledEvent, { ALERT_WEBHOOK_URL: 'http://plain.example/x' }, ctx));
    assert.equal(f.calls.some((c) => c.url.includes('plain.example')), false);
  });

  test('/health/watch survives a KV that throws', async () => {
    const res = await get('/health/watch', { WATCH: { async get() { throw new Error('kv'); } } });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).status, 'never-run');
  });
});
