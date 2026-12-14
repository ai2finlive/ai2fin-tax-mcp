/**
 * Finland, through the protocol surface. embracingearth.space
 *
 * Runs with no engine checkout: the anchors are Verohallinto's own published
 * examples ("Esimerkkejä palkan, eläkkeen ja etuuden veroprosenteista" — a
 * Helsinki resident aged 17–64 who belongs to the Evangelical Lutheran church),
 * reproduced to the CENT through income_tax_estimate's tax-card fields. The
 * engine parity for every other combination lives in incomeParity.test.mjs.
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

async function rpc(method, params) {
  const res = await worker.fetch(
    new Request('https://taxmcp.ai2fin.com', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    }),
    {}, {},
  );
  const text = await res.text();
  return JSON.parse(text.startsWith('data:') ? text.slice(text.indexOf('{')) : text);
}
const call = async (name, args) => {
  const body = await rpc('tools/call', { name, arguments: args });
  assert.ok(!body.error, `${name} protocol error: ${JSON.stringify(body.error)}`);
  return body.result;
};
const text = (r) => r.content.map((c) => c.text).join('\n');

describe("Verohallinto's published examples, to the cent", () => {
  const VERO = {
    '2026': [[10000, 0, 0], [16000, 2.5, 0.5], [20000, 278.5, 1.5], [30000, 2530.49, 8.5], [40000, 5511.99, 14], [50000, 9361.96, 19], [60000, 13244.84, 22.5], [70000, 17415.6, 25]],
    '2025': [[10000, 0, 0], [16000, 2.5, 0.5], [20000, 270.5, 1.5], [30000, 2967.23, 10], [40000, 6183.08, 15.5], [50000, 10009.13, 20.5], [60000, 13950.51, 23.5], [70000, 18159.64, 26]],
  };
  for (const [taxYear, rows] of Object.entries(VERO)) {
    for (const [income, withheld, rate] of rows) {
      test(`${taxYear} · ${income} € in Helsinki, church member → ${withheld} € on a ${rate}% tax card`, async () => {
        const r = await call('income_tax_estimate', { country: 'FI', income, taxYear, municipality: 'Helsinki', church: 'evangelical-lutheran', age: 40 });
        assert.ok(!r.isError, text(r));
        assert.equal(r.structuredContent.taxCardWithheld, withheld);
        assert.equal(r.structuredContent.taxCardRate, rate);
      });
    }
  }
});

describe('income_tax_estimate for Finland', () => {
  test('is advertised with the Finland-only arguments', async () => {
    const tool = (await rpc('tools/list')).result.tools.find((t) => t.name === 'income_tax_estimate');
    assert.ok(tool.inputSchema.properties.country.enum.includes('FI'));
    for (const p of ['municipality', 'church', 'age']) assert.ok(tool.inputSchema.properties[p], `missing ${p}`);
    for (const p of ['taxCardRate', 'taxCardWithheld', 'assumptions']) assert.ok(tool.outputSchema.properties[p], `missing output ${p}`);
  });

  test('without a municipality, uses the published national average and says so', async () => {
    const r = await call('income_tax_estimate', { country: 'FI', income: 50000, taxYear: '2026' });
    const s = r.structuredContent;
    assert.equal(s.municipality, 'national average');
    assert.equal(s.municipalRate, 0.076);
    assert.equal(s.churchRate, 0);
    assert.match(s.assumptions.join(' '), /national average of 7\.6%/);
    assert.match(text(r), /Tax card \(veroprosentti\)/);
    assert.equal(s.currency, 'EUR');
    assert.match(s.sourceUrl, /^https:\/\/www\.vero\.fi\//);
  });

  test('takes Swedish names, and names the municipality it used', async () => {
    const r = await call('income_tax_estimate', { country: 'FI', income: 50000, taxYear: '2026', municipality: 'Åbo' });
    assert.equal(r.structuredContent.municipality, 'Turku');
    assert.equal(r.structuredContent.municipalRate, 0.071);
  });

  test('church tax needs a municipality — asked for, not guessed', async () => {
    const r = await call('income_tax_estimate', { country: 'FI', income: 50000, church: 'evangelical-lutheran' });
    assert.equal(r.isError, true);
    assert.match(text(r), /municipality/);
  });

  test('an unknown municipality is an error that says what to pass', async () => {
    const r = await call('income_tax_estimate', { country: 'FI', income: 50000, municipality: 'Atlantis' });
    assert.equal(r.isError, true);
    assert.match(text(r), /Finnish or Swedish name/);
  });

  test('Åland is refused rather than taxed on the mainland scale', async () => {
    const r = await call('income_tax_estimate', { country: 'FI', income: 50000, municipality: 'Mariehamn' });
    assert.equal(r.isError, true);
    assert.match(text(r), /Åland/);
  });

  test('a tax year it does not hold is refused, 2027 included', async () => {
    const r = await call('income_tax_estimate', { country: 'FI', income: 50000, taxYear: '2027' });
    assert.equal(r.isError, true);
    assert.match(text(r), /2026, 2025/);
  });

  test('age must be a whole number in range', async () => {
    for (const age of [40.5, 12, 150]) {
      const r = await call('income_tax_estimate', { country: 'FI', income: 50000, age });
      assert.equal(r.isError, true, `age ${age} should be refused`);
    }
  });

  test('the other five countries are untouched by the new arguments', async () => {
    const plain = (await call('income_tax_estimate', { country: 'AU', income: 90000, taxYear: '2025-26' })).structuredContent;
    assert.equal(plain.takeHome, 70412);
    assert.equal(plain.taxCardRate, undefined);
    // Only the income basis — every country now states it first.
    assert.equal(plain.assumptions.length, 1);
    assert.match(plain.assumptions[0], /^Computed on gross income/);
  });
});

describe('income_tax_estimate — income basis, self-employed income and typed years', () => {
  test('India: a salary gets the ₹75,000 standard deduction and says so; freelance profit does not', async () => {
    const salary = (await call('income_tax_estimate', { country: 'IN', income: 1410000, taxYear: '2026-27' })).structuredContent;
    assert.equal(salary.taxYear, '2026-27 (AY 2027-28)'); // the plain year the Act uses resolves
    assert.equal(salary.totalTax, 83460);
    assert.equal(salary.incomeBasis, 'employment');
    assert.match(salary.assumptions[0], /incomeType "self-employed"/);
    const freelance = (await call('income_tax_estimate', { country: 'IN', income: 1410000, taxYear: 'Tax Year 2026-27', incomeType: 'self-employed' })).structuredContent;
    assert.equal(freelance.totalTax, 95160);
    assert.equal(freelance.taxable, 1410000);
    assert.equal(freelance.incomeBasis, 'self-employed');
  });

  test('UK: self-employed profit pays Class 4, not employee Class 1', async () => {
    const r = (await call('income_tax_estimate', { country: 'GB', income: 50000, taxYear: '2026/27', incomeType: 'self-employed' })).structuredContent;
    assert.deepEqual(r.levies, [{ name: 'National Insurance (Class 4)', amount: 2246 }]);
    assert.equal(r.totalTax, 9732);
  });

  test('a country that does not model self-employed income refuses rather than return a salaried figure', async () => {
    const us = await call('income_tax_estimate', { country: 'US', income: 80000, incomeType: 'self-employed' });
    assert.equal(us.isError, true);
    assert.match(us.content[0].text, /self-employment tax/);
    const fi = await call('income_tax_estimate', { country: 'FI', income: 50000, incomeType: 'self-employed' });
    assert.equal(fi.isError, true);
    assert.match(fi.content[0].text, /YEL/);
  });

  test('US says when the figure is federal only', async () => {
    const r = (await call('income_tax_estimate', { country: 'US', income: 80000 })).structuredContent;
    assert.ok(r.assumptions.some((a) => a.startsWith('Federal tax only')));
  });

  test('typed years resolve; unknown ones are still refused with the years on file', async () => {
    const sg = (await call('income_tax_estimate', { country: 'SG', income: 80000, taxYear: 'YA 2027' })).structuredContent;
    assert.equal(sg.taxYear, '2026 (YA 2027)');
    const pk = (await call('income_tax_estimate', { country: 'PK', income: 3000000, taxYear: 'Tax Year 2027' })).structuredContent;
    assert.equal(pk.taxYear, '2026-27');
    const bad = await call('income_tax_estimate', { country: 'IN', income: 100000, taxYear: '2026-28' });
    assert.equal(bad.isError, true);
    assert.match(bad.content[0].text, /Available: /);
  });

  test('an unknown incomeType is refused', async () => {
    const r = await call('income_tax_estimate', { country: 'AU', income: 90000, incomeType: 'freelance' });
    assert.equal(r.isError, true);
  });
});

describe('cgt_estimate for Finland', () => {
  test('uses the deemed acquisition cost when it is larger, and explains why', async () => {
    const r = await call('cgt_estimate', { country: 'FI', proceeds: 10000, costBase: 1000, taxYear: '2026' });
    const s = r.structuredContent;
    assert.equal(s.method, 'deemed');
    assert.equal(s.costDeducted, 2000);
    assert.equal(s.cgtPayable, 2400);
    assert.equal(s.discountApplied, false);
    assert.match(s.notes.join(' '), /deemed acquisition cost \(20%/);
  });

  test('the 1 000 € small-disposals rule', async () => {
    const s = (await call('cgt_estimate', { country: 'FI', proceeds: 900, costBase: 100 })).structuredContent;
    assert.equal(s.smallDisposalsExempt, true);
    assert.equal(s.cgtPayable, 0);
  });

  test('34% above 30 000 € of capital income', async () => {
    const s = (await call('cgt_estimate', { country: 'FI', proceeds: 100000, costBase: 60000, otherCapitalIncome: 10000, taxYear: '2026' })).structuredContent;
    assert.equal(s.cgtPayable, 12800);
  });

  test('Australia is still the default, with its required arguments', async () => {
    const au = (await call('cgt_estimate', { income: 90000, proceeds: 30000, costBase: 10000, heldMoreThan12Months: true })).structuredContent;
    assert.equal(au.country, 'AU');
    assert.equal(au.method, undefined);
    const missing = await call('cgt_estimate', { proceeds: 30000, costBase: 10000 });
    assert.equal(missing.isError, true, 'AU without income/heldMoreThan12Months must still be refused');
  });

  test('countries outside CGT coverage are refused', async () => {
    assert.equal((await call('cgt_estimate', { country: 'AF', proceeds: 1, costBase: 0 })).isError, true);
  });
});

describe('Finland across the rest of the server', () => {
  test('company tax is a flat 20%, with the 2027 proposal noted but not applied', async () => {
    const r = await call('company_tax_estimate', { country: 'FI', profit: 100000, smallBusiness: true });
    assert.equal(r.structuredContent.rateApplied, 0.2);
    assert.equal(r.structuredContent.tax, 20000);
    assert.match(r.structuredContent.note, /18%.*HE 151\/2026/);
  });

  test('tax_rate_lookup lists both reduced VAT rates and the headline income and company rates', async () => {
    const s = (await call('tax_rate_lookup', { country: 'FI' })).structuredContent;
    assert.equal(s.standardRate, 0.255);
    assert.deepEqual(s.reducedRates, [0.135, 0.1]);
    assert.match(s.incomeTopRate, /52%/);
    assert.match(s.companyRate, /^20%/);
  });

  test('the neighbours a Finnish reader compares with have headline rates, not dashes', async () => {
    const rows = (await call('compare_countries', { countries: ['FI', 'SE', 'NO', 'DK', 'EE', 'LV', 'LT', 'IS'] })).structuredContent.rows;
    for (const row of rows) {
      assert.notEqual(row.incomeTopRate, '—', `${row.code} income`);
      assert.notEqual(row.companyRate, '—', `${row.code} company`);
    }
  });

  test('the server instructions tell the assistant Finland is covered in depth', async () => {
    const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } });
    assert.match(init.result.instructions, /Finland is covered in depth/);
    assert.equal(init.result.serverInfo.version, '0.6.0');
  });
});
