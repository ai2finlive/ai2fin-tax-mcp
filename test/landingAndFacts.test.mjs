/**
 * tax_facts, prompts, and the landing page's honesty contract. 2fin
 *
 * WHY THESE EXIST. The landing page advertised "nine tools" over eight cards,
 * "308 municipalities" for a calculator that refuses Åland's 16, and an AU
 * take-home figure from a tax year the server had already left. Each was a
 * literal someone typed once. The page now renders from the server's own data,
 * and these pin that it does — plus the region gate on page analytics, which
 * must fail silent, never fail tracking.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const staged = join(mkdtempSync(join(tmpdir(), 'taxmcp-landing-')), 'worker.mjs');
writeFileSync(staged, readFileSync(join(root, 'dist', 'worker.js')));
const worker = (await import(pathToFileURL(staged).href)).default;
const FACTS = JSON.parse(readFileSync(join(root, 'data', 'facts.json'), 'utf8'));

async function rpc(method, params, env = {}) {
  const res = await worker.fetch(
    new Request('https://taxmcp.ai2fin.com', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    }),
    env,
  );
  return res.json();
}
const call = async (name, args) => (await rpc('tools/call', { name, arguments: args })).result;
async function page({ country, env = {} } = {}) {
  const headers = { accept: 'text/html' };
  if (country) headers['cf-ipcountry'] = country;
  const res = await worker.fetch(new Request('https://taxmcp.ai2fin.com/', { headers }), env);
  return { res, html: await res.text() };
}
const KEY = { POSTHOG_KEY: 'phc_testKey123' };

describe('tax_facts', () => {
  test('is listed, read-only, and every tool has an output schema', async () => {
    const { result } = await rpc('tools/list', {});
    const t = result.tools.find((x) => x.name === 'tax_facts');
    assert.ok(t, 'tax_facts missing from tools/list');
    assert.equal(t.annotations.readOnlyHint, true);
    assert.equal(result.tools.length, 10);
  });

  // Directory scanners (the Claude connectors directory among them) read the
  // display name from annotations.title, not the top-level title, and flag a
  // tool without one. The four behaviour hints must ride along unchanged.
  test('every tool carries a short annotations.title and the same read-only hints', async () => {
    const { result } = await rpc('tools/list', {});
    const titles = new Set();
    for (const t of result.tools) {
      const title = t.annotations?.title;
      assert.equal(typeof title, 'string', `${t.name} has no annotations.title`);
      assert.ok(title.trim().length > 0 && title.length <= 40, `${t.name}: annotations.title should be a short human name, got "${title}"`);
      assert.notEqual(title, t.name, `${t.name}: annotations.title must be a human name, not the tool id`);
      // One name per tool: clients show the top-level title, directories the annotation.
      assert.equal(t.title, title, `${t.name}: top-level title and annotations.title differ`);
      titles.add(title);
      const { title: _ignored, ...hints } = t.annotations;
      assert.deepEqual(hints, { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }, `${t.name}: hints changed`);
    }
    assert.equal(titles.size, result.tools.length, 'two tools share an annotations.title');
  });

  test('a covered country returns its story and facts, each with an https source', async () => {
    const r = await call('tax_facts', { country: 'au' });
    assert.ok(!r.isError, r.content?.[0]?.text);
    const s = r.structuredContent;
    assert.equal(s.scope, 'country');
    assert.equal(s.code, 'AU');
    assert.equal(s.originYear, FACTS.countries.AU.originYear);
    assert.equal(s.facts.length, FACTS.countries.AU.facts.length);
    for (const f of s.facts) assert.match(f.sourceUrl, /^https:\/\//);
    // The text a model reads carries the source next to each fact.
    assert.match(r.content[0].text, new RegExp(FACTS.countries.AU.facts[0].sourceUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  });

  test('no country → the primer plus the global stories', async () => {
    const s = (await call('tax_facts', {})).structuredContent;
    assert.equal(s.scope, 'global');
    assert.equal(s.facts.length, FACTS.global.length);
    assert.ok(s.primer.length > 100);
    assert.deepEqual(s.countriesWithFacts, Object.keys(FACTS.countries));
  });

  test('an uncovered country is an error that names the covered ones — never an invented fact', async () => {
    const r = await call('tax_facts', { country: 'EE' });
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /no curated facts/);
    assert.match(r.content[0].text, /AU/);
    assert.match(r.content[0].text, /tax_rate_lookup/); // EE has rates, so point there
  });

  test('a rate lookup background fact comes from the sourced corpus, with its source — never a random 💡 line', async () => {
    const r = await call('tax_rate_lookup', { country: 'AU' });
    const lines = r.content[0].text.split('\n');
    assert.equal(lines.some((l) => l.startsWith('💡')), false, 'the old random fun-fact line is gone');
    const line = lines.find((l) => l.startsWith('Background: '));
    assert.ok(line, 'no background line');
    assert.match(line, /\(Source: .+ — https:\/\/\S+\)$/);
    assert.match(r.structuredContent.relatedFact.sourceUrl, /^https:\/\//);
  });
});

describe('prompts', () => {
  test('initialize advertises prompts, and prompts/list returns four with arguments', async () => {
    const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } });
    assert.ok(init.result.capabilities.prompts);
    assert.match(init.result.instructions, /tax_facts/);
    const { result } = await rpc('prompts/list', {});
    assert.deepEqual(result.prompts.map((p) => p.name), ['gst_vat_on_amount', 'take_home_pay', 'compare_countries', 'tax_story']);
    for (const p of result.prompts) assert.ok(Array.isArray(p.arguments));
  });

  test('prompts/get fills the template and names the tool to use', async () => {
    const { result } = await rpc('prompts/get', { name: 'take_home_pay', arguments: { country: 'FI', income: '50000', municipality: 'Tampere' } });
    const text = result.messages[0].content.text;
    assert.match(text, /income_tax_estimate/);
    assert.match(text, /Tampere/);
    assert.match(text, /veroprosentti/);
  });

  test('a missing required argument and an unknown prompt are protocol errors', async () => {
    assert.equal((await rpc('prompts/get', { name: 'gst_vat_on_amount', arguments: { country: 'AU' } })).error.code, -32602);
    assert.equal((await rpc('prompts/get', { name: 'nope' })).error.code, -32602);
  });
});

describe('cgt_estimate, Finland without a purchase price', () => {
  test('omitting costBase uses the deemed acquisition cost and says so', async () => {
    const r = await call('cgt_estimate', { country: 'FI', proceeds: 12000, yearsHeld: 11 });
    assert.ok(!r.isError, r.content?.[0]?.text);
    assert.equal(r.structuredContent.method, 'deemed');
    assert.equal(r.structuredContent.cgtPayable, 2160);
    assert.match(r.content[0].text, /No acquisition price was given/);
  });

  test('Australia still requires costBase', async () => {
    const r = await call('cgt_estimate', { country: 'AU', income: 80000, proceeds: 10000, heldMoreThan12Months: true });
    assert.equal(r.isError, true);
  });
});

describe('compare_countries header date', () => {
  test('is the oldest citation among the rows shown, not a global anchor', async () => {
    const r = await call('compare_countries', { countries: ['DE', 'FR', 'GB'] });
    const oldest = r.structuredContent.rows.map((x) => x.dataVerifiedOn).sort()[0];
    const [y, m] = oldest.split('-');
    const label = `${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][Number(m) - 1]} ${y}`;
    assert.match(r.content[0].text.split('\n')[0], new RegExp(label));
  });
});

describe('compare_countries with an income', () => {
  // The prompt this exists for: "Compare income tax on $120,000 in Australia,
  // the UK and Singapore" — one call, not three.
  const ROW_KEYS = ['code', 'companyRate', 'country', 'dataVerifiedOn', 'incomeTopRate', 'mayBeStale', 'source', 'sourceUrl', 'standardRateDisplay', 'taxLocalName'];

  test('each covered row carries the SAME take-home income_tax_estimate returns for that country', async () => {
    const r = await call('compare_countries', { countries: ['AU', 'GB', 'SG'], income: 120000 });
    assert.ok(!r.isError, r.content?.[0]?.text);
    assert.equal(r.structuredContent.income, 120000);
    for (const row of r.structuredContent.rows) {
      const est = (await call('income_tax_estimate', { country: row.code, income: 120000 })).structuredContent;
      const got = row.incomeTaxEstimate;
      assert.equal(got.status, 'computed', `${row.code}: ${got.reason}`);
      for (const k of ['currency', 'taxYear', 'gross', 'incomeTax', 'totalTax', 'takeHome', 'averageRate', 'source', 'dataVerifiedOn']) {
        assert.deepEqual(got[k], est[k], `${row.code} ${k}`);
      }
      assert.equal(got.sourceUrl, est.sourceUrl, `${row.code} sourceUrl`);
    }
    // In each country's own currency — nothing converted.
    assert.deepEqual(r.structuredContent.rows.map((x) => x.incomeTaxEstimate.currency), ['AUD', 'GBP', 'SGD']);
    assert.match(r.content[0].text.split('\n')[0], /in each country's own currency, not converted/);
  });

  test('a taxYear is passed through, and Finland (local port) matches too', async () => {
    const years = (await call('income_tax_estimate', { country: 'AU', income: 1, taxYear: 'nope' })).content[0].text.match(/Available: (.+)\./)[1].split(', ');
    const year = years[years.length - 1];
    const r = await call('compare_countries', { countries: ['AU', 'FI'], income: 50000, taxYear: year });
    const au = r.structuredContent.rows.find((x) => x.code === 'AU').incomeTaxEstimate;
    assert.equal(au.taxYear, year);
    assert.equal(au.takeHome, (await call('income_tax_estimate', { country: 'AU', income: 50000, taxYear: year })).structuredContent.takeHome);
    // FI does not have the AU-style label, so it says which years it has instead of a figure.
    const fi = r.structuredContent.rows.find((x) => x.code === 'FI').incomeTaxEstimate;
    assert.equal(fi.status, 'unavailable');
    assert.match(fi.reason, /Available/);
    const fiOnly = (await call('compare_countries', { countries: ['FI'], income: 50000 })).structuredContent.rows[0].incomeTaxEstimate;
    const fiEst = (await call('income_tax_estimate', { country: 'FI', income: 50000 })).structuredContent;
    assert.equal(fiOnly.takeHome, fiEst.takeHome);
    assert.equal(fiOnly.averageRate, Math.round((fiEst.totalTax / fiEst.gross) * 10000) / 10000);
  });

  test('a country outside income-tax coverage says not covered and still shows its headline rates', async () => {
    const r = await call('compare_countries', { countries: ['AU', 'HK'], income: 120000 });
    const hk = r.structuredContent.rows.find((x) => x.code === 'HK');
    assert.ok(hk, 'HK row missing');
    assert.equal(hk.incomeTaxEstimate.status, 'not-covered');
    assert.ok('standardRateDisplay' in hk && 'companyRate' in hk);
    assert.match(r.content[0].text, /income tax on 120,000: not covered — headline rates only/);
  });

  test('bad income, or taxYear without income, is a correctable error', async () => {
    assert.equal((await call('compare_countries', { countries: ['AU'], income: -5 })).isError, true);
    assert.equal((await call('compare_countries', { countries: ['AU'], income: 'lots' })).isError, true);
    assert.equal((await call('compare_countries', { countries: ['AU'], taxYear: '2025-26' })).isError, true);
  });

  test('without income nothing changes: same rows, same keys, same text apart from the Background line', async () => {
    const r = await call('compare_countries', { countries: ['DE', 'FR', 'GB', 'EE'] });
    const s = r.structuredContent;
    assert.equal('income' in s, false);
    assert.equal('taxYear' in s, false);
    for (const row of s.rows) {
      assert.equal('incomeTaxEstimate' in row, false);
      for (const k of Object.keys(row)) assert.ok(ROW_KEYS.includes(k), `unexpected row key ${k}`);
    }
    const lines = r.content[0].text.split('\n').filter((l) => !l.startsWith('Background'));
    assert.match(lines[0], /^Tax comparison \(headline rates, verified [A-Z][a-z]{2} \d{4}\):$/);
    assert.equal(lines.length, 1 + s.rows.length + 1, 'header, one line per row, disclaimer');
    s.rows.forEach((row, i) => assert.ok(lines[1 + i].startsWith(`${row.country}: ${row.taxLocalName} ${row.standardRateDisplay} | income top ${row.incomeTopRate} | company ${row.companyRate} — `)));
    assert.equal(lines.some((l) => /income tax on/.test(l)), false);
  });
});

describe('landing page', () => {
  test('has a card for every tool the server lists', async () => {
    const { result } = await rpc('tools/list', {});
    const { html } = await page();
    for (const t of result.tools) assert.match(html, new RegExp(`class="nm">${t.name}<`), `no card for ${t.name}`);
    assert.equal((html.match(/class="tool"/g) || []).length, result.tools.length);
    assert.match(html, /Ten tools your agent can reach for/);
  });

  test('worked examples are the live tool answers', async () => {
    const au = (await call('income_tax_estimate', { country: 'AU', income: 90000 })).structuredContent;
    const fi = (await call('income_tax_estimate', { country: 'FI', income: 50000, municipality: 'Tampere' })).structuredContent;
    const { html } = await page();
    assert.ok(html.includes(`About $${au.takeHome.toLocaleString('en-US')}`), 'AU take-home is not the live figure');
    assert.ok(html.includes(`(${au.taxYear})`));
    assert.ok(html.includes(`About &euro;${fi.takeHome.toLocaleString('en-US')} a year`));
  });

  test('states the mainland municipality count the calculator answers for', async () => {
    const { html } = await page();
    assert.match(html, /all 292 mainland municipalities/);
    assert.doesNotMatch(html, /308 municipalities/);
  });

  test('sells the facts, with source links', async () => {
    const { html } = await page();
    const n = Object.values(FACTS.countries).reduce((s, c) => s + c.facts.length, 0);
    assert.match(html, new RegExp(`${n} sourced facts across ${Object.keys(FACTS.countries).length} countries`));
    assert.ok((html.match(/<figure class="fact">/g) || []).length >= 3);
  });

  test('says plainly that pasting the link in a chat does not connect it', async () => {
    const { html } = await page();
    assert.match(html, /Pasting the link into a chat message won't connect it/);
    assert.match(html, /Add custom connector/);
    assert.match(html, /claude mcp add --transport http taxmcp https:\/\/taxmcp\.ai2fin\.com/);
  });

  test('is never cached in a shared cache (it varies by region)', async () => {
    const { res } = await page();
    assert.match(res.headers.get('cache-control') || '', /private/);
  });
});

describe('landing analytics region gate', () => {
  test('no key configured → no PostHog', async () => {
    const { html } = await page({ country: 'US' });
    assert.doesNotMatch(html, /posthog\.init/);
  });
  test('key + a non-opt-in region → PostHog, tagged site=taxmcp, no replay', async () => {
    const { html } = await page({ country: 'US', env: KEY });
    assert.match(html, /posthog\.init\("phc_testKey123"/);
    assert.match(html, /"disable_session_recording":true/);
    assert.match(html, /site:"taxmcp"/);
  });
  for (const cc of ['FI', 'GB', 'IN', 'DE', 'XX', 'T1', undefined]) {
    test(`key + ${cc ?? 'no country'} → no PostHog (opt-in or unknown region, and there is no banner)`, async () => {
      const { html } = await page({ country: cc, env: KEY });
      assert.doesNotMatch(html, /posthog\.init/);
    });
  }
  test('a malformed key is ignored rather than injected into the page', async () => {
    const { html } = await page({ country: 'US', env: { POSTHOG_KEY: 'phc_x");alert(1);//' } });
    assert.doesNotMatch(html, /posthog\.init/);
  });
});
