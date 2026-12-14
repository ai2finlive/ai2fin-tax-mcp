/**
 * Coverage from the engine: every country list, count and citation the Worker
 * states comes from data/coverage.json (and the bundled engine), not from a
 * hand-kept table. embracingearth.space
 *
 * These read coverage.json rather than restating it, so they stay true as the
 * engine grows — and the static-file test at the end fails the moment
 * server.json, README, REGISTRY or LAUNCH state a count the data does not.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const staged = join(mkdtempSync(join(tmpdir(), 'taxmcp-test-')), 'worker.mjs');
writeFileSync(staged, readFileSync(join(root, 'dist', 'worker.js')));
const worker = (await import(pathToFileURL(staged).href)).default;
const COVERAGE = JSON.parse(readFileSync(join(root, 'data', 'coverage.json'), 'utf8'));
const RATES = JSON.parse(readFileSync(join(root, 'data', 'rates.json'), 'utf8'));

async function rpc(method, params) {
  const res = await worker.fetch(new Request('https://taxmcp.ai2fin.com', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  }), {}, {});
  return res.json();
}
const call = async (name, args) => (await rpc('tools/call', { name, arguments: args })).result;
const text = (r) => (r.content ?? []).map((c) => c.text).join('\n');
const gstRow = (code) => RATES.find((r) => r.code === code);

describe('tool enums come from coverage.json', () => {
  test('income, company and CGT country enums are the coverage lists', async () => {
    const { tools } = (await rpc('tools/list', {})).result;
    const enumOf = (n) => tools.find((t) => t.name === n).inputSchema.properties.country.enum;
    assert.deepEqual(enumOf('income_tax_estimate'), COVERAGE.income.map((x) => x.code).sort());
    assert.deepEqual(enumOf('company_tax_estimate'), COVERAGE.company.map((x) => x.code).sort());
    assert.deepEqual(enumOf('cgt_estimate'), [...new Set([...COVERAGE.cgt.map((x) => x.code), 'FI'])].sort());
  });

  test('descriptions state the generated counts', async () => {
    const { tools } = (await rpc('tools/list', {})).result;
    const d = (n) => tools.find((t) => t.name === n).description;
    assert.match(d('income_tax_estimate'), new RegExp(`for ${COVERAGE.counts.incomeTax.countries} countries`));
    assert.match(d('company_tax_estimate'), new RegExp(`for ${COVERAGE.counts.companyTax.countries} countries`));
    assert.match(d('cgt_estimate'), new RegExp(`for ${COVERAGE.counts.cgt.countries} countries`));
  });

  test('the server instructions carry the coverage line, and never say "Australia only"', async () => {
    const { instructions } = (await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } })).result;
    assert.match(instructions, new RegExp(`GST/VAT rates for ${COVERAGE.counts.gstVat.countries} countries`));
    assert.match(instructions, new RegExp(`income tax for ${COVERAGE.counts.incomeTax.countries} countries`));
    assert.doesNotMatch(instructions, /Australia only|AI2Fin/);
  });
});

describe('income_tax_estimate beyond the old six', () => {
  test('Guatemala works, with its own source — not Australia, not the GST row', async () => {
    const r = await call('income_tax_estimate', { country: 'GT', income: 100000 });
    assert.ok(!r.isError, text(r));
    const s = r.structuredContent;
    assert.equal(s.country, 'GT');
    assert.equal(s.currency, 'GTQ');
    assert.ok(s.totalTax > 0);
    const cov = COVERAGE.income.find((x) => x.code === 'GT');
    assert.equal(s.dataVerifiedOn, cov.citationDate);
    if (cov.verified) assert.equal(s.sourceUrl, cov.sourceUrl);
    else assert.match(s.source, /not verified — confirm with/);
  });

  test('an uncovered country is "not covered" with the generated list — never a figure', async () => {
    const r = await call('income_tax_estimate', { country: 'ZZ', income: 100000 });
    assert.equal(r.isError, true);
    assert.match(text(r), /not covered/);
    assert.match(text(r), new RegExp(`${COVERAGE.counts.incomeTax.countries} countries`));
    assert.doesNotMatch(text(r), /AU, NZ, GB, IN, US and FI only/);
  });

  test('a Canadian province adds its tax, and cites it', async () => {
    const national = (await call('income_tax_estimate', { country: 'CA', income: 90000 })).structuredContent;
    const on = await call('income_tax_estimate', { country: 'CA', income: 90000, region: 'ON' });
    assert.ok(!on.isError, text(on));
    assert.equal(on.structuredContent.region, 'ON');
    assert.ok(on.structuredContent.totalTax > national.totalTax);
    assert.match(text(on), /Ontario/);
  });

  test('an unknown region is refused with the regions on file', async () => {
    const r = await call('income_tax_estimate', { country: 'US', income: 90000, region: 'XX' });
    assert.equal(r.isError, true);
    assert.match(text(r), /CA \(California\)/);
  });
});

describe('company_tax_estimate', () => {
  test('Finland is present at 20%', async () => {
    const r = await call('company_tax_estimate', { country: 'FI', profit: 100000 });
    assert.equal(r.structuredContent.rateApplied, 0.2);
  });

  test('a not-covered country names itself and is refused', async () => {
    const code = COVERAGE.companyTaxNotCovered[0];
    const r = await call('company_tax_estimate', { country: code, profit: 100000 });
    assert.equal(r.isError, true);
    assert.doesNotMatch(text(r), /AU, US, GB, IN and CA only/);
  });

  test('the GB small-profits rate is noted, not applied to the whole profit', async () => {
    const r = (await call('company_tax_estimate', { country: 'GB', profit: 100000, smallBusiness: true })).structuredContent;
    assert.equal(r.rateApplied, 0.25);
    assert.equal(r.usedSmallRate, false);
    assert.match(r.note, /not applied/);
  });

  test('AU base-rate entity applies to all income', async () => {
    const r = (await call('company_tax_estimate', { country: 'AU', profit: 100000, smallBusiness: true })).structuredContent;
    assert.equal(r.rateApplied, 0.25);
  });
});

describe('cgt_estimate from the engine', () => {
  test('a rule-only country shows the rule and the reason, not a number', async () => {
    const r = await call('cgt_estimate', { country: 'GT', proceeds: 30000, costBase: 20000, income: 50000, heldMoreThan12Months: false });
    assert.ok(!r.isError, text(r));
    const s = r.structuredContent;
    assert.equal(s.status, 'rule-only');
    assert.equal(s.cgtPayable, null);
    assert.ok(s.rule && s.rule.rule.length > 0);
    assert.ok(s.reason);
    assert.match(text(r), /Rule: /);
    assert.match(text(r), /Holding period: /);
    assert.match(s.source, /not verified — confirm with/);
  });

  test('an uncovered country is refused and never falls back to Australia', async () => {
    const r = await call('cgt_estimate', { country: 'AF', proceeds: 30000, costBase: 20000 });
    assert.equal(r.isError, true);
    assert.match(text(r), /not covered/);
    assert.doesNotMatch(text(r), /Australia/);
  });

  test('the AU 50% discount still applies when held 12 months, and not otherwise', async () => {
    const held = (await call('cgt_estimate', { income: 90000, proceeds: 30000, costBase: 20000, heldMoreThan12Months: true })).structuredContent;
    const short = (await call('cgt_estimate', { income: 90000, proceeds: 30000, costBase: 20000, heldMoreThan12Months: false })).structuredContent;
    assert.equal(held.discountApplied, true);
    assert.equal(held.taxableGain, 5000);
    assert.equal(short.discountApplied, false);
    assert.equal(short.taxableGain, 10000);
  });
});

describe('each tax type cites its own source, not the GST row', () => {
  test('AU income, company and CGT each differ from the AU GST/VAT citation', async () => {
    const gst = gstRow('AU');
    const answers = [
      (await call('income_tax_estimate', { country: 'AU', income: 90000 })).structuredContent,
      (await call('company_tax_estimate', { country: 'AU', profit: 100000 })).structuredContent,
      (await call('cgt_estimate', { income: 90000, proceeds: 30000, costBase: 20000, heldMoreThan12Months: true })).structuredContent,
    ];
    for (const a of answers) {
      assert.ok(a.sourceUrl, 'a verified capability carries its own link');
      assert.notEqual(a.sourceUrl, gst.sourceUrl);
    }
    assert.equal(new Set(answers.map((a) => a.sourceUrl)).size, 3, 'income, company and CGT cite three different pages');
  });

  test('an unverified income scheme is never ticked', async () => {
    const cov = COVERAGE.income.find((x) => !x.verified);
    if (!cov) return;
    const r = await call('income_tax_estimate', { country: cov.code, income: 50000 });
    assert.match(r.structuredContent.source, /not verified — confirm with/);
    assert.equal(r.structuredContent.mayBeStale, true);
    assert.equal('sourceUrl' in r.structuredContent, false);
    assert.doesNotMatch(text(r), /✓/);
  });
});

describe('compute_gst_vat across consumption-tax families', () => {
  test('Japan’s consumption tax computes, labelled with its own name', async () => {
    const r = await call('compute_gst_vat', { country: 'JP', amount: 1000 });
    assert.ok(!r.isError, text(r));
    assert.equal(r.structuredContent.rate, gstRow('JP').standardRate);
    assert.equal(r.structuredContent.taxLocalName, gstRow('JP').localName);
  });

  test('a country with no national rate is refused, plainly', async () => {
    const none = RATES.find((x) => !(x.standardRate > 0) && x.code !== 'US');
    const r = await call('compute_gst_vat', { country: none.code, amount: 100 });
    assert.equal(r.isError, true);
    assert.match(text(r), /no national/);
  });

  test('the US without a region asks for one', async () => {
    const r = await call('compute_gst_vat', { country: 'US', amount: 100 });
    assert.equal(r.isError, true);
    assert.match(text(r), /pass region/i);
  });
});

describe('state and provincial sales tax', () => {
  test('California (country US, region CA) computes at the state rate with its own source', async () => {
    const row = COVERAGE.subnational.find((x) => x.country === 'US' && x.region === 'CA');
    const r = await call('compute_gst_vat', { country: 'US', region: 'CA', amount: 100 });
    assert.ok(!r.isError, text(r));
    assert.equal(r.structuredContent.rate, row.combinedRate);
    assert.equal(r.structuredContent.region, 'CA');
    assert.equal(r.structuredContent.dataVerifiedOn, row.citationDate);
    if (row.verified) assert.equal(r.structuredContent.sourceUrl, row.sourceUrl);
  });

  test('Ontario (country CA, region ON) computes at the combined rate', async () => {
    const row = COVERAGE.subnational.find((x) => x.country === 'CA' && x.region === 'ON');
    const r = (await call('compute_gst_vat', { country: 'CA', region: 'ON', amount: 100 })).structuredContent;
    assert.equal(r.rate, row.combinedRate);
    assert.equal(r.tax, Math.round(100 * row.combinedRate * 100) / 100);
  });

  test('tax_rate_lookup returns the region block beside the national rates', async () => {
    const r = (await call('tax_rate_lookup', { country: 'CA', region: 'BC' })).structuredContent;
    assert.equal(r.code, 'CA');
    assert.equal(r.region.code, 'BC');
    assert.equal(r.region.standardRate, 0.07);
    assert.ok(r.region.source);
  });

  test('a region for a country without sub-national data is refused', async () => {
    const r = await call('tax_rate_lookup', { country: 'DE', region: 'BY' });
    assert.equal(r.isError, true);
  });

  test('a state with no sales tax is refused for compute, not answered as 0%', async () => {
    const r = await call('compute_gst_vat', { country: 'US', region: 'OR', amount: 100 });
    assert.equal(r.isError, true);
  });
});

describe('/health carries the engine and the coverage', () => {
  test('engineCommit and per-capability counts', async () => {
    const body = await (await worker.fetch(new Request('https://taxmcp.ai2fin.com/health'), {}, {})).json();
    assert.equal(body.engineCommit, COVERAGE.engineCommit);
    assert.equal(body.coverage.incomeTax.countries, COVERAGE.counts.incomeTax.countries);
    assert.equal(body.coverage.companyTax.countries, COVERAGE.counts.companyTax.countries);
    assert.equal(body.coverage.cgt.countries, COVERAGE.counts.cgt.countries);
    assert.equal(body.coverage.salesTaxSubnational.regions, COVERAGE.subnational.length);
    assert.ok('oldestCitationAgeDays' in body.coverage.incomeTax);
  });
});

/**
 * STATIC FILES CANNOT DRIFT. server.json, README, REGISTRY and LAUNCH are read
 * by directories and people without running the Worker, so they carry the
 * numbers as text. This asserts that text equals data/coverage.json today, and
 * that no other "N countries" count survives in them.
 */
describe('static listing files state the coverage.json numbers', () => {
  const c = COVERAGE.counts;
  const line = `standard national GST/VAT rates for ${c.gstVat.countries} countries; state and provincial sales tax for the US and Canada; income tax for ${c.incomeTax.countries} countries; company tax for ${c.companyTax.countries}; capital gains for ${c.cgt.countries}`;
  const allowed = new Set([c.gstVat.countries, c.incomeTax.countries, c.companyTax.countries, c.cgt.countries, RATES.length]);
  const read = (f) => readFileSync(join(root, f), 'utf8').replace(/\r\n/g, '\n');

  // mirror/README.md is the source of the public repo's README (copied there by
  // hand: that repo is a listing plus a stdio connector, not a sync of this tree).
  for (const f of ['README.md', 'REGISTRY.md', 'LAUNCH.md', 'mirror/README.md']) {
    test(`${f} carries the coverage sentence and no stale country count`, () => {
      const s = read(f).replace(/\s*\n\s*/g, ' ');
      assert.ok(s.includes(line), `${f} must state: ${line}`);
      for (const m of s.matchAll(/\b(\d+)\+? countries\b/g)) assert.ok(allowed.has(Number(m[1])), `${f}: "${m[0]}" is not a coverage.json count`);
      assert.doesNotMatch(s, /Australia only/);
    });
  }

  test('server.json description states the coverage.json numbers within the registry limit', () => {
    const d = JSON.parse(read('server.json')).description;
    assert.ok(d.length <= 100, `registry descriptions are limited to 100 characters (${d.length})`);
    assert.equal(Number(/GST\/VAT for (\d+) countries/.exec(d)?.[1]), c.gstVat.countries);
    assert.equal(Number(/income tax (\d+)/.exec(d)?.[1]), c.incomeTax.countries);
    assert.equal(Number(/company (\d+)/.exec(d)?.[1]), c.companyTax.countries);
    assert.equal(Number(/CGT (\d+)/.exec(d)?.[1]), c.cgt.countries);
  });
});
