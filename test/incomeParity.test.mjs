/**
 * The Worker's bundled engine vs the installed @ai2/tax-plugins — parity.
 * embracingearth.space
 *
 * WHY THIS EXISTS. The Worker no longer hand-ports its income, company and
 * capital-gains arithmetic: gen:tax bundles the engine's compiled calculators
 * into src/taxEngine.generated.js, and scripts/bundle-worker.mjs inlines that
 * into dist/worker.js. What can still go wrong is the bundle: a stale
 * generated module (the engine moved, gen:tax was not re-run), a bundler that
 * wraps the module wrongly, or a tool that maps its arguments onto the engine
 * wrongly (income → otherIncome, heldMoreThan12Months → holdingMonths, the
 * small-company rule). So this drives the SHIPPED bundle over the real
 * JSON-RPC surface and compares every covered country with the engine the
 * website installs (TAX_PLUGINS_DIST env → Website Front's installed package
 * → whatever require resolves), field by field.
 *
 * Finland keeps a local port (municipality, parish, tax card), so it is
 * compared separately below with its personal circumstances.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readFileSync, writeFileSync, mkdtempSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const COVERAGE = JSON.parse(readFileSync(join(root, 'data', 'coverage.json'), 'utf8'));

const staged = join(mkdtempSync(join(tmpdir(), 'taxmcp-test-')), 'worker.mjs');
writeFileSync(staged, readFileSync(join(root, 'dist', 'worker.js')));
const worker = (await import(pathToFileURL(staged).href)).default;

async function rawCall(name, args) {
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
async function callTool(name, args) {
  const result = await rawCall(name, args);
  // A tool-level refusal arrives as isError:true with NO structuredContent. Say
  // what it was rather than dying on a TypeError further down.
  assert.ok(
    !result?.isError,
    `${name} ${JSON.stringify(args)} refused the call: ` + (result?.content ?? []).map((c) => c.text).join(' '),
  );
  return result;
}

function loadEngine() {
  const candidates = [
    process.env.TAX_PLUGINS_DIST && join(process.env.TAX_PLUGINS_DIST, 'index.js'),
    join(root, '..', 'Website Front', 'node_modules', '@ai2', 'tax-plugins', 'dist', 'index.js'),
    safeResolve('@ai2/tax-plugins'),
  ].filter((p) => p && existsSync(p));
  for (const p of candidates) {
    try {
      const mod = require(p);
      if (mod && typeof mod.calcIncomeTax === 'function' && typeof mod.estimateCapitalGainsTax === 'function') return mod;
    } catch { /* try next */ }
  }
  return null;
}
function safeResolve(spec) {
  try { return require.resolve(spec); } catch { return null; }
}

const engine = loadEngine();
const norm = (items) => [...items].map((i) => `${i.name}:${i.amount}`).sort();
const round2 = (n) => Math.round(n * 100) / 100;

describe('the bundle covers exactly what the engine covers', { skip: !engine ? 'engine not found — set TAX_PLUGINS_DIST' : false }, () => {
  test('income, company and CGT country lists agree with coverage.json', () => {
    assert.deepEqual([...engine.listIncomeTaxCountries()].sort(), COVERAGE.income.map((x) => x.code).sort());
    assert.deepEqual([...engine.listCompanyTaxCountries()].sort(), COVERAGE.company.map((x) => x.code).sort());
    assert.deepEqual([...engine.listCapitalGainsCountries()].sort(), COVERAGE.cgt.map((x) => x.code).sort());
  });
});

describe('income_tax_estimate parity with @ai2/tax-plugins', { skip: !engine ? 'engine not found — set TAX_PLUGINS_DIST' : false }, () => {
  const COUNTRIES = COVERAGE.income.map((x) => x.code).filter((c) => c !== 'FI');
  // 28011/28012/30000/32000/35013/35100 straddle the AU Medicare levy
  // low-income reduction; the large values reach the top bands of the
  // currencies with big nominal amounts (INR, JPY, KRW, IDR, VND).
  const PROBE_INCOMES = [0, 9100, 18200, 28011, 28012, 30000, 35013, 35100, 37500, 45000, 66667,
    90000, 200000, 1275000, 2500000, 25000000, 900000000];

  test('the engine actually loaded', () => {
    assert.ok(engine, 'expected @ai2/tax-plugins to resolve for this comparison to mean anything');
  });

  for (const code of COUNTRIES) {
    const years = engine ? engine.getIncomeTaxYears(code).map((y) => y.value) : [];
    test(`${code}: every year and income agrees with the engine`, async () => {
      assert.ok(years.length > 0, `no engine tax years found for ${code}`);
      for (const taxYear of years) {
        for (const gross of PROBE_INCOMES) {
          const remote = engine.calcIncomeTax(code, gross, taxYear);
          assert.ok(remote, `engine returned null for ${code} ${gross} @ ${taxYear}`);
          const local = (await callTool('income_tax_estimate', { country: code, income: gross, taxYear })).structuredContent;
          const at = `${code} ${gross} @ ${taxYear}`;
          assert.equal(local.taxYear, remote.taxYear, at);
          assert.equal(local.taxable, remote.taxable, at);
          assert.equal(local.incomeTax, remote.incomeTax, at);
          assert.equal(local.totalTax, remote.totalTax, at);
          assert.equal(local.takeHome, remote.takeHome, at);
          assert.deepEqual(norm(local.offsets), norm(remote.offsets), at);
          assert.deepEqual(norm(local.levies), norm(remote.levies), at);
        }
      }
    });
  }

  for (const c of COVERAGE.income.filter((x) => x.regions.length)) {
    test(`${c.code}: every region agrees with the engine`, async () => {
      for (const region of c.regions) {
        for (const gross of [30000, 90000, 400000]) {
          const remote = engine.calcIncomeTax(c.code, gross, undefined, { region: region.code });
          const local = (await callTool('income_tax_estimate', { country: c.code, income: gross, region: region.code })).structuredContent;
          const at = `${c.code}/${region.code} ${gross}`;
          assert.equal(local.region, region.code, at);
          assert.equal(local.totalTax, remote.totalTax, at);
          assert.equal(local.takeHome, remote.takeHome, at);
          assert.deepEqual(norm(local.levies), norm(remote.levies), at);
        }
      }
    });
  }
});

describe('company_tax_estimate parity with @ai2/tax-plugins', { skip: !engine ? 'engine not found' : false }, () => {
  const SMALL_ALL = new Set(['AU', 'IN']);
  test('every covered country, with and without smallBusiness', async () => {
    for (const { code } of COVERAGE.company) {
      for (const smallBusiness of [false, true]) {
        const remote = engine.getCompanyTaxRate(code, new Date(), { preferSmallRate: smallBusiness && SMALL_ALL.has(code) });
        assert.ok(remote, `engine has no rate for ${code}`);
        const local = (await callTool('company_tax_estimate', { country: code, profit: 1234567, smallBusiness })).structuredContent;
        const at = `${code} small=${smallBusiness}`;
        assert.equal(local.rateApplied, remote.rate, at);
        assert.equal(local.tax, Math.round(1234567 * remote.rate), at);
        assert.equal(local.dataVerifiedOn, remote.citationDate, `${at}: dated by the company rate's own citation`);
        if (remote.verified) assert.equal(local.sourceUrl, remote.source, at);
        else {
          assert.match(local.source, /not verified — confirm with/, at);
          assert.equal(local.mayBeStale, true, at);
          assert.equal('sourceUrl' in local, false, at);
        }
      }
    }
  });
});

describe('cgt_estimate parity with @ai2/tax-plugins', { skip: !engine ? 'engine not found' : false }, () => {
  test('every covered country, both assets, short and long holdings', async () => {
    let computed = 0, ruleOnly = 0;
    for (const { code } of COVERAGE.cgt.filter((x) => x.code !== 'FI')) {
      for (const asset of ['shares', 'property']) {
        for (const held of [false, true]) {
          const input = { country: code, asset, proceeds: 100000, costBase: 40000, capitalLosses: 5000, holdingMonths: held ? 12 : 0, otherIncome: 60000 };
          const remote = engine.estimateCapitalGainsTax(input);
          const r = await rawCall('cgt_estimate', { country: code, asset, proceeds: 100000, costBase: 40000, capitalLosses: 5000, heldMoreThan12Months: held, income: 60000 });
          const at = `${code} ${asset} held12=${held}`;
          if (remote.status === 'not-covered' || remote.status === 'needs-input') {
            assert.equal(r.isError, true, `${at}: ${remote.status} must be refused, never estimated`);
            continue;
          }
          assert.ok(!r.isError, `${at}: ${(r.content ?? []).map((c) => c.text).join(' ')}`);
          const local = r.structuredContent;
          if (remote.status === 'computed' && remote.tax != null) {
            computed++;
            assert.equal(local.status, 'computed', at);
            assert.equal(local.cgtPayable, round2(remote.tax), at);
            assert.equal(local.taxableGain, round2(remote.taxBase), at);
          } else {
            ruleOnly++;
            assert.equal(local.status, 'rule-only', at);
            assert.equal(local.cgtPayable, null, at);
            assert.equal(local.rule?.rule, remote.rule?.rule, at);
          }
          if (remote.source) assert.equal(local.dataVerifiedOn, remote.source.citationDate, `${at}: dated by the CGT rule's own citation`);
        }
      }
    }
    assert.ok(computed > 0 && ruleOnly > 0, `expected both computed and rule-only answers (got ${computed} / ${ruleOnly})`);
  });
});

/**
 * FINLAND WITH PERSONAL CIRCUMSTANCES. The matrix above runs Finland at the
 * defaults (national-average municipal rate, no church, no age). The port also
 * has to agree when the answer depends on WHERE someone lives, whether they
 * belong to a parish and how old they are — and each of those takes a
 * different path (the Swedish-name alias lookup, the parish column, the
 * 53–62 pension surcharge in 2025, the 65+ credit increase, the 64+ end of the
 * unemployment contribution). Every combination below is compared field by
 * field with engine.calcIncomeTax called with the same resolved rates.
 */
describe('income_tax_estimate parity for Finland with municipality, church and age', { skip: !engine || !engine.findFinnishMunicipality ? 'engine without the Finland module' : false }, () => {
  const MUNICIPALITIES = ['Helsinki', 'Helsingfors', 'Kauniainen', 'Tampere', 'Pomarkku', 'Pargas'];
  const CHURCHES = ['none', 'evangelical-lutheran', 'orthodox'];
  const AGES = [undefined, 17, 30, 55, 64, 66, 69];
  const INCOMES = [0, 15900, 17255, 30000, 50550, 90000, 250000];
  for (const taxYear of ['2025', '2026']) {
    for (const municipality of MUNICIPALITIES) {
      for (const church of CHURCHES) {
        for (const age of AGES) {
          test(`FI ${taxYear} ${municipality} ${church} age ${age ?? '—'}`, async () => {
            const m = engine.findFinnishMunicipality(municipality, taxYear);
            assert.ok(m, `engine does not know ${municipality}`);
            const churchTaxRate = church === 'none' ? undefined : church === 'orthodox' ? m.orthodoxRate : m.evangelicalLutheranRate;
            for (const gross of INCOMES) {
              const remote = engine.calcIncomeTax('FI', gross, taxYear, { localTaxRate: m.municipalRate, churchTaxRate, age });
              const args = { country: 'FI', income: gross, taxYear, municipality, ...(church === 'none' ? {} : { church }), ...(age === undefined ? {} : { age }) };
              const local = (await callTool('income_tax_estimate', args)).structuredContent;
              const at = `${gross} ${JSON.stringify(args)}`;
              assert.equal(local.taxable, remote.taxable, `taxable ${at}`);
              assert.equal(local.incomeTax, remote.incomeTax, `incomeTax ${at}`);
              assert.equal(local.totalTax, remote.totalTax, `totalTax ${at}`);
              assert.equal(local.takeHome, remote.takeHome, `takeHome ${at}`);
              assert.deepEqual(norm(local.offsets), norm(remote.offsets), `offsets ${at}`);
              assert.deepEqual(norm(local.levies), norm(remote.levies), `levies ${at}`);
              // And the cent-exact tax card agrees with the engine's own.
              const b = engine.finnishWageTax(gross, engine.resolveFinnishYear(taxYear), { localTaxRate: m.municipalRate, churchTaxRate, age });
              assert.equal(local.taxCardWithheld, b.taxCardTotal, `tax card ${at}`);
              assert.equal(local.taxCardRate, engine.finnishTaxCardRate(b), `tax-card rate ${at}`);
            }
          });
        }
      }
    }
  }

  test('capital gains agree with the engine across the rules that decide them', async () => {
    const CASES = [
      { proceeds: 10000, costBase: 1000 },
      { proceeds: 10000, costBase: 1000, yearsHeld: 12 },
      { proceeds: 10000, costBase: 7000, saleExpenses: 100 },
      { proceeds: 100000, costBase: 60000, otherCapitalIncome: 10000 },
      { proceeds: 1000, costBase: 100 },
      { proceeds: 1000, costBase: 100, totalProceedsThisYear: 1500 },
      { proceeds: 500, costBase: 900 },
      { proceeds: 5000, costBase: 9000 },
      { proceeds: 20000, costBase: 10000, capitalLosses: 3000 },
      { proceeds: 250000, costBase: 20000, yearsHeld: 25, otherCapitalIncome: 40000, taxYear: '2025' },
    ];
    for (const c of CASES) {
      const remote = engine.finnishCapitalGainTax({
        proceeds: c.proceeds, acquisitionCost: c.costBase, saleExpenses: c.saleExpenses, yearsHeld: c.yearsHeld,
        otherCapitalIncome: c.otherCapitalIncome, capitalLosses: c.capitalLosses, totalProceedsThisYear: c.totalProceedsThisYear, taxYear: c.taxYear ?? '2026',
      });
      const local = (await callTool('cgt_estimate', { country: 'FI', taxYear: '2026', ...c })).structuredContent;
      const at = JSON.stringify(c);
      assert.equal(local.cgtPayable, Math.round(remote.tax * 100) / 100, `tax ${at}`);
      assert.equal(local.method, remote.method, `method ${at}`);
      assert.equal(local.taxableGain, Math.round(remote.taxableGain * 100) / 100, `taxable ${at}`);
      assert.equal(local.lossDeductible, remote.lossDeductible, `loss rule ${at}`);
      assert.equal(local.smallDisposalsExempt, remote.smallDisposalsExempt, `1 000 € rule ${at}`);
    }
  });
});

if (!engine) {
  test('parity SKIPPED — @ai2/tax-plugins not found', () => {
    console.warn('⚠ incomeParity.test.mjs: @ai2/tax-plugins not found — the bundled engine was NOT cross-checked this run.');
  });
}
