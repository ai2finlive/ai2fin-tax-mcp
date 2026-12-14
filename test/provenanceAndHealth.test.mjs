/**
 * Source links on rate answers, and the /health data report. embracingearth.space
 *
 * WHY THESE EXIST. rates.json has carried an authority URL for every row since
 * the ledger was wired in, but only tax_rate_as_of ever emitted it: the three
 * tools people actually call named an authority and gave no way to check it.
 * compare_countries was worse — it cited a hand-kept 18-country table and called
 * the other 70 "the national tax authority". These pin the repaired contract,
 * and read rates.json rather than restating it, so they stay true as rows change.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const staged = join(mkdtempSync(join(tmpdir(), 'taxmcp-test-')), 'worker.mjs');
writeFileSync(staged, readFileSync(join(root, 'dist', 'worker.js')));
const worker = (await import(pathToFileURL(staged).href)).default;
const RATES = JSON.parse(readFileSync(join(root, 'data', 'rates.json'), 'utf8'));

async function callTool(name, args) {
  const res = await worker.fetch(
    new Request('https://taxmcp.ai2fin.com', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    }),
    {},
    {},
  );
  const text = await res.text();
  return JSON.parse(text.startsWith('data:') ? text.slice(text.indexOf('{')) : text).result;
}
const get = (path) => worker.fetch(new Request(`https://taxmcp.ai2fin.com${path}`), {}, {});

const verifiedRow = RATES.find((r) => r.verified && /^https:\/\//.test(r.sourceUrl || '') && (r.family === 'GST' || r.family === 'VAT') && r.standardRate > 0);
const unverifiedRow = RATES.find((r) => !r.verified);

describe('source links on rate answers', () => {
  test('tax_rate_lookup links the verified row to its authority page, in both channels', async () => {
    const r = await callTool('tax_rate_lookup', { country: verifiedRow.code });
    assert.equal(r.structuredContent.sourceUrl, verifiedRow.sourceUrl);
    assert.ok(r.content[0].text.includes(verifiedRow.sourceUrl), 'the text answer must carry the same link');
  });

  test('compute_gst_vat carries the link too', async () => {
    const r = await callTool('compute_gst_vat', { country: verifiedRow.code, amount: 100, mode: 'add' });
    assert.equal(r.structuredContent.sourceUrl, verifiedRow.sourceUrl);
  });

  test('an unverified row gets NO link — a link reads as "checked against this"', { skip: !unverifiedRow }, async () => {
    const r = await callTool('tax_rate_lookup', { country: unverifiedRow.code });
    assert.equal('sourceUrl' in r.structuredContent, false);
    assert.match(r.structuredContent.source, /not verified/);
  });

  test('the AU calculators do not borrow the GST row link', async () => {
    const au = RATES.find((x) => x.code === 'AU');
    const r = await callTool('cgt_estimate', { income: 90000, proceeds: 30000, costBase: 20000, heldMoreThan12Months: true });
    assert.notEqual(r.structuredContent.sourceUrl, au.sourceUrl, 'the GST page is not a citation for a CGT answer');
    assert.match(r.structuredContent.sourceUrl ?? '', /capital-gains/, 'a CGT answer cites the CGT rule it applied');
  });

  test('compare_countries cites the ledger per row — never a subject-less authority', async () => {
    // Request in chunks of 60: that is the `maxItems` the compare_countries
    // input schema declares (src/index.ts), and a test is the last place that
    // should exercise a tool outside its own published contract. The previous
    // `RATES.slice(0, 88)` sent every row in one call — it passes only because
    // maxItems is not enforced at runtime today, so the test would start
    // failing the moment validation was added, for a reason that had nothing
    // to do with what it is checking. Chunking keeps the assertion over the
    // FULL dataset while each request stays inside the contract.
    const MAX_ITEMS = 60;
    const codes = RATES.map((r) => r.code);
    const chunks = [];
    for (let i = 0; i < codes.length; i += MAX_ITEMS) chunks.push(codes.slice(i, i + MAX_ITEMS));
    const rows = [];
    for (const chunk of chunks) {
      const res = await callTool('compare_countries', { countries: chunk });
      rows.push(...res.structuredContent.rows);
    }
    assert.equal(rows.length, RATES.length);
    for (const row of rows) {
      const src = RATES.find((x) => x.code === row.code);
      assert.notEqual(row.source, 'the national tax authority', `${row.code} has no named source`);
      assert.equal(row.dataVerifiedOn, src.citationDate, `${row.code} citation date`);
      if (src.verified && /^https:\/\//.test(src.sourceUrl || '')) assert.equal(row.sourceUrl, src.sourceUrl);
      else assert.equal('sourceUrl' in row, false, `${row.code} is unverified and must not link`);
    }
  });
});

describe('/health reports the data, not just the process', () => {
  test('the fingerprint is reproducible from the generated inputs: rates, coverage, finland and the engine commit', async () => {
    const body = await (await get('/health')).json();
    const coverage = JSON.parse(readFileSync(join(root, 'data', 'coverage.json'), 'utf8'));
    const finland = JSON.parse(readFileSync(join(root, 'data', 'finland.json'), 'utf8'));
    const engineCommit = /^export const ENGINE_COMMIT = "([0-9a-f]+)";$/m.exec(readFileSync(join(root, 'src', 'taxEngine.generated.js'), 'utf8'))[1];
    assert.equal(engineCommit, coverage.engineCommit, 'the bundled engine and coverage.json must come from one gen:tax run');
    assert.equal(body.engineCommit, engineCommit);
    const expected = createHash('sha256').update(JSON.stringify({ rates: RATES, coverage, finland, engineCommit })).digest('hex');
    assert.equal(body.dataset.fingerprint, expected);
    assert.equal(body.dataset.rows, RATES.length);
    assert.deepEqual(body.dataset.unverifiedCodes.sort(), RATES.filter((r) => !r.verified || !r.authority || r.authority === '—').map((r) => r.code).sort());
  });

  test('degrades — and ?strict=1 turns that into a 503 — once a citation passes a year', async (t) => {
    const newest = RATES.map((r) => r.citationDate).sort().at(-1);
    t.mock.timers.enable({ apis: ['Date'], now: Date.parse(`${newest}T00:00:00Z`) + 400 * 86_400_000 });
    const soft = await get('/health');
    assert.equal(soft.status, 200, 'stale data is still served; liveness stays green');
    const body = await soft.json();
    assert.equal(body.status, 'degraded');
    assert.ok(body.dataset.staleCodes.length > 0);
    assert.equal((await get('/health?strict=1')).status, 503);
  });

  test('fresh data is ok, and /ping stays a plain liveness string', async (t) => {
    // Anchor to the OLDEST citation, not the newest. Anchoring to newest + 1 day
    // silently assumes every citation falls inside one staleness window: the
    // moment the dataset's citation dates span more than STALE_AFTER_DAYS, the
    // oldest row is stale under that clock, /health returns `degraded`, and this
    // test fails for a reason unrelated to what it asserts. Today the dates span
    // a single day so it passes either way — this is about the assertion staying
    // true of the thing it names, not a live failure.
    // Oldest + 1 day makes every row at most one day old; later citations simply
    // produce a negative age, which is not stale.
    const oldest = RATES.map((r) => r.citationDate).filter(Boolean).sort().at(0);
    t.mock.timers.enable({ apis: ['Date'], now: Date.parse(`${oldest}T00:00:00Z`) + 86_400_000 });
    assert.equal((await (await get('/health?strict=1')).json()).status, 'ok');
    assert.match(await (await get('/ping')).text(), /swimming/);
  });
});
