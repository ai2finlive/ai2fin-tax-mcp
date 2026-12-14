/**
 * tax_rate_as_of — historical rate resolution. embracingearth.space
 *
 * WHY THIS TOOL EXISTS. The rate ledger has always been effective-dated: a rate
 * change appends a new row and closes the old one, which is precisely what lets
 * a past transaction resolve the rate that applied AT THE TIME. None of that
 * reached anyone — the generated rates.json carried only the current scalar, so
 * this server could not answer "what was the Finnish VAT rate in June 2024"
 * even though the answer sat upstream, verified. Anyone reconciling a prior-year
 * transaction or amending an old return needs exactly this.
 *
 * The boundary cases below are the whole point: eight countries changed rate
 * recently, and an off-by-one-day error at a transition is the difference
 * between a correct reconciliation and a wrong one.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const staged = join(mkdtempSync(join(tmpdir(), 'taxmcp-test-')), 'worker.mjs');
writeFileSync(staged, readFileSync(join(root, 'dist', 'worker.js')));
const worker = (await import(pathToFileURL(staged).href)).default;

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
  const body = JSON.parse(text.startsWith('data:') ? text.slice(text.indexOf('{')) : text);
  assert.ok(!body.error, `${name} returned a protocol error: ${JSON.stringify(body.error)}`);
  return body.result;
}
const asOf = (country, date) => callTool('tax_rate_as_of', { country, date });

describe('tax_rate_as_of resolves the rate in force on a date', () => {
  test('the tool is registered and listed', async () => {
    const res = await worker.fetch(
      new Request('https://taxmcp.ai2fin.com', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      }),
      {}, {},
    );
    const text = await res.text();
    const body = JSON.parse(text.startsWith('data:') ? text.slice(text.indexOf('{')) : text);
    const names = body.result.tools.map((t) => t.name);
    assert.ok(names.includes('tax_rate_as_of'), `tax_rate_as_of missing from tools/list: ${names.join(', ')}`);
  });

  test('Finland: 24% before the September 2024 rise', async () => {
    const r = await asOf('FI', '2024-06-30');
    assert.equal(r.structuredContent.standardRate, 0.24);
    assert.equal(r.structuredContent.isCurrent, false);
  });

  test('Finland: 25.5% ON the day it took effect, not the day after', async () => {
    // Half-open [effectiveFrom, effectiveTo) — the new rate applies from its
    // own start date. An inclusive-end bug would return 24% here.
    const r = await asOf('FI', '2024-09-01');
    assert.equal(r.structuredContent.standardRate, 0.255);
    assert.equal(r.structuredContent.effectiveFrom, '2024-09-01');
  });

  test('Finland: a reduced-rate cut does not re-date the standard rate', async () => {
    // Finland cut its REDUCED rate 14% → 13.5% on 1 Jan 2026, which opened a
    // new ledger row with the standard rate unmoved. The row starts in 2026;
    // the 25.5% rate started on 1 Sep 2024, and that is what a reader asking
    // "since when" must be told — in the prose and the structured block alike.
    const res = await asOf('FI', '2026-06-30');
    const s = res.structuredContent;
    assert.equal(s.standardRate, 0.255);
    assert.equal(s.effectiveFrom, '2026-01-01', 'the row that answered still names its own window');
    assert.equal(s.rateSince, '2024-09-01');
    assert.equal(s.rateUntil, null);
    assert.equal(s.isCurrent, true);
    const text = res.content.map((c) => c.text).join('\n');
    assert.match(text, /since 2024-09-01/);
    assert.doesNotMatch(text, /since 2026-01-01|effective from 2026-01-01/);
    // And the 2025 row is not reported as having "ended" on 1 Jan 2026.
    const mid = await asOf('FI', '2025-06-30');
    assert.equal(mid.structuredContent.rateSince, '2024-09-01');
    assert.equal(mid.structuredContent.rateUntil, null);
    assert.equal(mid.structuredContent.isCurrent, true);
    assert.doesNotMatch(mid.content.map((c) => c.text).join('\n'), /until 2026-01-01/);
  });

  test('Kazakhstan: 16% is in force today even though its row closes in 2027', async () => {
    // A reduced-rate step on 1 Jan 2027 closes the 2026 row. The standard rate
    // carries on at 16%, so "today" must not read as a rate that has ended.
    const s = (await asOf('KZ', '2026-06-01')).structuredContent;
    assert.equal(s.standardRate, 0.16);
    assert.equal(s.rateSince, '2026-01-01');
    assert.equal(s.rateUntil, null);
    assert.equal(s.isCurrent, true);
  });

  test('Kazakhstan: 12% on 31 Dec 2025, 16% on 1 Jan 2026', async () => {
    // The single most reconciliation-relevant boundary in the dataset today.
    assert.equal((await asOf('KZ', '2025-12-31')).structuredContent.standardRate, 0.12);
    assert.equal((await asOf('KZ', '2026-01-01')).structuredContent.standardRate, 0.16);
  });

  test('Estonia: resolves the MIDDLE slice of a three-step history', async () => {
    // 20% -> 22% (Jan 2024) -> 24% (Jul 2025). Picking a middle slice proves the
    // resolver is not just choosing the first or last row.
    const r = await asOf('EE', '2024-06-01');
    assert.equal(r.structuredContent.standardRate, 0.22);
    assert.equal(r.structuredContent.effectiveFrom, '2024-01-01');
    assert.equal(r.structuredContent.effectiveTo, '2025-07-01');
    assert.equal(r.structuredContent.isCurrent, false);
  });

  test("a date inside the current slice reports isCurrent, and today's rate matches tax_rate_lookup", async () => {
    const asOfToday = await asOf('FI', new Date().toISOString().slice(0, 10));
    const lookup = await callTool('tax_rate_lookup', { country: 'FI' });
    assert.equal(asOfToday.structuredContent.isCurrent, true);
    // The two tools must never disagree about today.
    assert.equal(asOfToday.structuredContent.standardRate, lookup.structuredContent.standardRate);
  });

  test('a country with NO recorded change says so rather than implying history', async () => {
    // The honest caveat. Australia's only row starts at the ledger's synthetic
    // floor, so we know today's rate but have no record of what preceded it —
    // claiming otherwise would be a confidently wrong answer.
    const r = await asOf('AU', '2015-06-30');
    assert.equal(r.structuredContent.standardRate, 0.1);
    assert.equal(r.structuredContent.datedChange, false);
    const text = r.content.map((c) => c.text).join(' ');
    assert.match(text, /no earlier rate change is on record/i);
  });

  test('a country WITH a recorded change is flagged as genuinely dated', async () => {
    assert.equal((await asOf('EE', '2024-06-01')).structuredContent.datedChange, true);
  });

  test('every answer carries provenance and the disclaimer', async () => {
    const r = await asOf('EE', '2024-06-01');
    const s = r.structuredContent;
    assert.ok(s.source && s.source.length > 0);
    assert.ok(s.dataVerifiedOn);
    assert.ok(s.disclaimer && /not personal tax or financial advice/i.test(s.disclaimer));
    assert.match(r.content.map((c) => c.text).join(' '), /not personal tax or financial advice/i);
  });
});

describe('tax_rate_as_of refuses bad input rather than guessing', () => {
  test('an impossible calendar date is rejected, not normalised', async () => {
    // JS turns 2025-02-29 into 1 March rather than rejecting it, which would
    // silently resolve a different day than the caller asked for.
    const r = await asOf('FI', '2025-02-29');
    assert.equal(r.isError, true);
    assert.match(r.content.map((c) => c.text).join(' '), /not a real calendar date/i);
  });

  test('a genuine leap day is accepted', async () => {
    const r = await asOf('FI', '2024-02-29');
    assert.notEqual(r.isError, true);
    assert.equal(r.structuredContent.standardRate, 0.24);
  });

  test('a non-ISO date shape is rejected', async () => {
    const r = await asOf('FI', '30-06-2024');
    assert.equal(r.isError, true);
  });

  test('an unsupported country is refused without stating a rate', async () => {
    const r = await asOf('ZZ', '2024-01-01');
    assert.equal(r.isError, true);
    assert.doesNotMatch(r.content.map((c) => c.text).join(' '), /\d+(\.\d+)?\s*%/);
  });
});

/**
 * The two windows that used to return a wrong number through THIS tool, pinned
 * at the protocol surface rather than in the engine — an engine fix that never
 * reaches the generated rates.json is a fix nobody can see.
 */
describe('the historical windows that were previously answered wrongly', () => {
  test('Ghana 2023-2025 is 15%, not "no VAT"', async () => {
    // The ledger had no row here at all: the 12.5% row ended when Act 1087
    // raised the rate and nothing replaced it until the Act 1151 row began in
    // 2026. Three years resolved to no row, which renders as 0 — a confident
    // claim that Ghana levied no VAT.
    assert.equal((await asOf('GH', '2022-06-01')).structuredContent.standardRate, 0.125);
    // The exact boundary, both sides: Act 1087's amendments take effect on
    // 1 January 2023, so 31 December 2022 is still 12.5%. A test that only
    // probes mid-year cannot tell a correct boundary from one a day out.
    assert.equal((await asOf('GH', '2022-12-31')).structuredContent.standardRate, 0.125);
    assert.equal((await asOf('GH', '2023-01-01')).structuredContent.standardRate, 0.15);
    assert.equal((await asOf('GH', '2024-06-01')).structuredContent.standardRate, 0.15);
    // Act 1151 keeps the 15% headline and changes the base, so the rate does
    // not move across 2026-01-01 even though the row does.
    assert.equal((await asOf('GH', '2025-12-31')).structuredContent.standardRate, 0.15);
    assert.equal((await asOf('GH', '2026-01-01')).structuredContent.standardRate, 0.15);
    assert.equal((await asOf('GH', '2026-06-01')).structuredContent.standardRate, 0.15);
    // The RATE does not move across 2026-01-01 but the ROW does, so the boundary
    // is only observable in the provenance — which is exactly why the era
    // citation has to be per-row and not per-country.
    assert.match((await asOf('GH', '2025-12-31')).structuredContent.sourceUrl, /VAT-AMENDMENT-2022/);
    assert.match((await asOf('GH', '2026-01-01')).structuredContent.sourceUrl, /tax-types\/vat/);
  });

  test('Ecuador 12-31 March 2024 is the 13% band, not 12%', async () => {
    // Twenty days: the Ley Organica para Enfrentar el Conflicto Armado Interno
    // took effect 12 March 2024 at 13%, and Decreto Ejecutivo 198 replaced it
    // with 15% from 1 April. The 12% row used to run straight through it.
    assert.equal((await asOf('EC', '2024-03-01')).structuredContent.standardRate, 0.12);
    assert.equal((await asOf('EC', '2024-03-11')).structuredContent.standardRate, 0.12); // day before
    assert.equal((await asOf('EC', '2024-03-12')).structuredContent.standardRate, 0.13); // first day
    assert.equal((await asOf('EC', '2024-03-31')).structuredContent.standardRate, 0.13); // last day
    assert.equal((await asOf('EC', '2024-04-01')).structuredContent.standardRate, 0.15); // Decreto 198
  });

  test('EVERY dated row the tool can reach names an authority', async () => {
    // The whole point of an as-of answer is that it can be checked, so this
    // enumerates the rows rather than sampling them. It previously probed four
    // hand-picked pairs under this name, which is the same overclaim the
    // ledger's own count assertions were written to stop.
    const rates = JSON.parse(await readFile(new URL('../data/rates.json', import.meta.url), 'utf8'));
    const probes = [];
    for (const row of rates) {
      for (const h of row.history ?? []) {
        // Probe AT effectiveFrom. The resolver uses half-open windows
        // [from, to), so effectiveFrom is always inside its own era — whereas
        // "one day later", which this used to do, lands in the NEXT era for any
        // window one day wide, and would then assert the wrong row's authority.
        // Ecuador's 13% band is twenty days; a one-day band is not far-fetched.
        assert.ok(h.authority, row.code + '@' + h.effectiveFrom + ' has no authority in rates.json');
        probes.push([row.code, h.effectiveFrom, h]);
      }
    }
    assert.ok(probes.length >= 20, `fixture check: expected many dated rows, got ${probes.length}`);

    for (const [country, date, era] of probes) {
      const res = await asOf(country, date);
      const r = res.structuredContent;
      const at = `${country}@${date}`;
      assert.equal(typeof r.standardRate, 'number', `${at} must resolve a rate`);
      assert.equal(r.standardRate, era.standardRate, `${at} must resolve THIS era's rate`);
      assert.equal(r.effectiveFrom, era.effectiveFrom, `${at} must resolve THIS era's row`);
      assert.equal(r.effectiveTo, era.effectiveTo, `${at} must resolve THIS era's end boundary`);

      // The full contract, not just the authority name. A missing sourceUrl or
      // a structured block still carrying the COUNTRY's provenance while the
      // prose carried the era's would both have passed the first version.
      assert.equal(r.sourceAuthority, era.authority, `${at} structured authority must be the era's`);
      assert.equal(r.sourceUrl, era.sourceUrl ?? '', `${at} structured URL must be the era's`);
      assert.equal(r.dataVerifiedOn, era.citationDate ?? '', `${at} verified-on must be the era's, not today's row's`);
      // The COMPLETE window, not just its opening date: startsWith would let a
      // wrong or missing end boundary through, and the end boundary is the half
      // of it that says when the citation stops applying.
      assert.equal(
        r.sourceEra,
        `${era.effectiveFrom}${era.effectiveTo ? `–${era.effectiveTo}` : ' onwards'}`,
        `${at} must name the complete era window it answered for`,
      );

      // And the two response formats must agree — a machine consumer reads
      // `source` and never sees the prose.
      const text = res.content.map((c) => c.text).join('\n');
      assert.ok(text.includes(era.authority), `${at} prose must cite the era authority (${era.authority}), got: ${text.slice(0, 300)}`);
      assert.ok(text.includes(r.source), `${at} prose and structured source must not diverge`);
    }
  });
});
