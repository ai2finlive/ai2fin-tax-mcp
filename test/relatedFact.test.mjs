/**
 * relatedFact: one sourced background fact beside a tax answer — relevant,
 * deterministic, and offered as data, never as an instruction. 2fin
 *
 * WHY THESE EXIST. tax_rate_lookup used to append a RANDOM fact (sometimes an
 * unsourced one) and nothing else carried any. Directory reviewers (Meta's
 * connector guideline 3.2) reject tool output that instructs the assistant, so
 * the fact now rides in structuredContent.relatedFact plus one neutral
 * "Background:" line, is the same on a retry the same day, and never shows up
 * under an answer it has nothing to do with (a GST story under a take-home
 * figure). The picker is pure, so most rules are pinned with a fixture corpus;
 * the rest go through the real Worker.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const staged = join(mkdtempSync(join(tmpdir(), 'taxmcp-related-')), 'worker.mjs');
writeFileSync(staged, readFileSync(join(root, 'dist', 'worker.js')));
const worker = (await import(pathToFileURL(staged).href)).default;
// Written by `npm run bundle` (which `npm test` runs first) from src/relatedFact.ts.
const { relatedFactFor, factTopics } = await import(pathToFileURL(join(root, 'dist', 'relatedFact.mjs')).href);
const FACTS = JSON.parse(readFileSync(join(root, 'data', 'facts.json'), 'utf8'));

async function call(name, args) {
  const res = await worker.fetch(
    new Request('https://taxmcp.ai2fin.com', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    }),
  );
  return (await res.json()).result;
}
async function tools() {
  const res = await worker.fetch(
    new Request('https://taxmcp.ai2fin.com', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) }),
  );
  return (await res.json()).result.tools;
}
const bgLines = (r) => r.content[0].text.split('\n').filter((l) => l.startsWith('Background'));

// ── A fixture corpus, so the rules are pinned without the real data file ──────
const story = (n, extra = {}) => ({ fact: `Story ${n}.`, sourceName: `Source ${n}`, sourceUrl: `https://example.org/${n}`, ...extra });
const FIX = {
  countries: {
    // Origin line sourced, plus a start date; two untagged (= gst) stories.
    AA: {
      originYear: '2000', originDate: '2000-07-01', originRate: '10%',
      replaced: 'The federal Wholesale Sales Tax (WST), a tax levied at the wholesaling point since 1930',
      originSourceName: 'Origin source', originSourceUrl: 'https://example.org/origin',
      facts: [story(1), story(2)],
    },
    // Origin year but NO origin source: the origin line must stay dark.
    BB: { originYear: '1991 (took effect 1 January)', replaced: 'A hidden manufacturers’ tax', facts: [story(3), story(4), story(5), story(6), story(7)] },
    // Topic-tagged facts for the estimate tools.
    CC: {
      originYear: '1973', originSourceName: 'Origin source', originSourceUrl: 'https://example.org/cc-origin',
      facts: [story(8), story(9, { topic: 'income' }), story(10, { topics: ['super', 'income'] }), story(11, { topic: 'company' })],
    },
    // A fact with no source URL must never be emitted.
    DD: { facts: [{ fact: 'Unsourced.', sourceName: 'Nobody', sourceUrl: '' }] },
  },
};
const NAMES = { country: 'Aland', taxName: 'GST' };

describe('relatedFactFor — the pure picker', () => {
  test('deterministic: same country, topic and UTC date → the same fact', () => {
    for (let i = 0; i < 5; i++) {
      assert.deepEqual(relatedFactFor('BB', 'gst', '2026-10-10', FIX), relatedFactFor('BB', 'gst', '2026-10-10', FIX));
    }
  });

  test('rotates: across a run of dates the pick is not stuck on one fact', () => {
    const seen = new Set();
    for (let d = 1; d <= 28; d++) seen.add(relatedFactFor('BB', 'gst', `2026-02-${String(d).padStart(2, '0')}`, FIX).fact);
    assert.ok(seen.size > 1, `only ever picked ${[...seen]}`);
  });

  test('no Math.random: the picker is stable even when Math.random is sabotaged', () => {
    const real = Math.random;
    try {
      Math.random = () => { throw new Error('Math.random must not be used'); };
      assert.ok(relatedFactFor('BB', 'gst', '2026-10-10', FIX));
    } finally {
      Math.random = real;
    }
  });

  test('a GST answer prefers the origin line when the corpus sources it', () => {
    const r = relatedFactFor('AA', 'gst', '2026-10-10', FIX, NAMES);
    assert.equal(r.kind, 'origin');
    assert.equal(r.fact, "Aland's GST began on 1 July 2000 at 10%, replacing the federal Wholesale Sales Tax (WST).");
    assert.equal(r.sourceUrl, 'https://example.org/origin');
    assert.equal(r.more, 'tax_facts');
  });

  test('anniversary: when originDate matches the UTC month-day, the origin line carries the age', () => {
    const r = relatedFactFor('AA', 'gst', '2026-07-01', FIX, NAMES);
    assert.equal(r.kind, 'anniversary');
    assert.equal(r.fact, "Aland's GST turns 26 today: it began on 1 July 2000 at 10%, replacing the federal Wholesale Sales Tax (WST).");
    // A bare originYear never triggers it — a year says nothing about the day.
    assert.notEqual(relatedFactFor('CC', 'gst', '2026-01-01', FIX).kind, 'anniversary');
  });

  test('an origin line with no source of its own falls back to a sourced story', () => {
    const r = relatedFactFor('BB', 'gst', '2026-10-10', FIX);
    assert.equal(r.kind, 'story');
    assert.match(r.sourceUrl, /^https:\/\/example\.org\/[3-7]$/);
  });

  test('estimate topics: no tagged fact → null; a tagged fact → that fact; never a GST story', () => {
    assert.equal(relatedFactFor('AA', 'income', '2026-10-10', FIX), null);
    assert.equal(relatedFactFor('BB', 'super', '2026-10-10', FIX), null);
    assert.equal(relatedFactFor('CC', 'cgt', '2026-10-10', FIX), null);
    const company = relatedFactFor('CC', 'company', '2026-10-10', FIX);
    assert.deepEqual([company.kind, company.topic, company.fact], ['story', 'company', 'Story 11.']);
    assert.equal(relatedFactFor('CC', 'super', '2026-10-10', FIX).fact, 'Story 10.');
    const income = relatedFactFor('CC', 'income', '2026-10-10', FIX);
    assert.ok(['Story 9.', 'Story 10.'].includes(income.fact));
  });

  test('a fact with no topic counts as gst', () => {
    assert.deepEqual(factTopics({}), ['gst']);
    assert.deepEqual(factTopics({ topic: 'income' }), ['income']);
    assert.deepEqual(factTopics({ topics: ['super', 'income'] }), ['super', 'income']);
    assert.deepEqual(factTopics({ topic: 'nonsense' }), ['gst']);
    // CC's untagged Story 8 is a GST story; its tagged ones are not — but its origin line wins for gst.
    assert.equal(relatedFactFor('CC', 'gst', '2026-10-10', FIX).kind, 'origin');
    const noOrigin = { countries: { CC: { ...FIX.countries.CC, originSourceUrl: undefined } } };
    assert.equal(relatedFactFor('CC', 'gst', '2026-10-10', noOrigin).fact, 'Story 8.');
  });

  test('never without a source; null for an unknown country, topic or date', () => {
    assert.equal(relatedFactFor('DD', 'gst', '2026-10-10', FIX), null);
    assert.equal(relatedFactFor('ZZ', 'gst', '2026-10-10', FIX), null);
    assert.equal(relatedFactFor('AA', 'weather', '2026-10-10', FIX), null);
    assert.equal(relatedFactFor('AA', 'gst', 'today', FIX), null);
  });

  test('on the real corpus: every country yields a fact for each topic it has one for, always with a source', () => {
    const TOPICS = ['gst', 'income', 'company', 'cgt', 'super', 'studentloan'];
    for (const code of Object.keys(FACTS.countries)) {
      const c = FACTS.countries[code];
      for (const topic of TOPICS) {
        // A country can carry facts for some topics only (FI has income facts and
        // no consumption-tax story), so require a fact exactly where one exists.
        const has = c.facts.some((f) => factTopics(f).includes(topic)) || (topic === 'gst' && !!c.originSourceUrl);
        for (const date of ['2026-01-01', '2026-07-01', '2026-10-10']) {
          const r = relatedFactFor(code, topic, date, FACTS);
          if (!has) {
            assert.equal(r, null, `${code}/${topic} has no fact but got one`);
            continue;
          }
          assert.ok(r, `${code}/${topic} has facts but got none`);
          assert.equal(r.topic, topic, `${code}/${topic} returned a ${r.topic} fact`);
          assert.match(r.sourceUrl, /^https?:\/\//, `${code}/${topic} emitted a fact without a source`);
          assert.ok(r.sourceName.trim(), `${code}/${topic} emitted a fact without a source name`);
        }
      }
    }
  });
});

describe('relatedFact on tool answers', () => {
  const GST_CALLS = [
    ['compute_gst_vat', { country: 'AU', amount: 100 }],
    ['tax_rate_lookup', { country: 'AU' }],
    ['tax_rate_as_of', { country: 'AU', date: '2024-06-30' }],
    ['compare_countries', { countries: ['AU', 'GB', 'SG'] }],
  ];
  const ESTIMATE_CALLS = [
    ['income_tax_estimate', { country: 'AU', income: 90000 }],
    ['company_tax_estimate', { country: 'AU', profit: 100000 }],
    ['cgt_estimate', { country: 'AU', income: 90000, proceeds: 30000, costBase: 20000, heldMoreThan12Months: true }],
    ['superannuation_estimate', { ordinaryEarnings: 100000 }],
    ['student_loan_repayment', { repaymentIncome: 90000 }],
  ];

  test('present on the four consumption-tax tools, sourced, as data plus one Background line', async () => {
    for (const [name, args] of GST_CALLS) {
      const r = await call(name, args);
      assert.ok(!r.isError, `${name}: ${r.content?.[0]?.text}`);
      const rf = r.structuredContent.relatedFact;
      assert.ok(rf, `${name} has no relatedFact`);
      assert.equal(rf.topic, 'gst');
      assert.equal(rf.more, 'tax_facts');
      assert.match(rf.sourceUrl, /^https?:\/\//, `${name} emitted a fact without its source`);
      const lines = bgLines(r);
      assert.equal(lines.length, 1, `${name} should carry exactly one Background line`);
      assert.ok(lines[0].includes(rf.fact) && lines[0].includes(rf.sourceUrl), `${name}: the line must carry the fact and its source`);
      assert.equal(r.content[0].text.split('\n').at(-1), lines[0], `${name}: the Background line trails the answer`);
    }
  });

  test('the five estimate tools carry only a fact of their own topic, never a GST one, and always sourced', async () => {
    const TOPIC = { income_tax_estimate: 'income', company_tax_estimate: 'company', cgt_estimate: 'cgt', superannuation_estimate: 'super', student_loan_repayment: 'studentloan' };
    for (const [name, args] of ESTIMATE_CALLS) {
      const r = await call(name, args);
      assert.ok(!r.isError, `${name}: ${r.content?.[0]?.text}`);
      const rf = r.structuredContent.relatedFact;
      if (!rf) continue; // no fact tagged for this topic in this country: nothing is said
      assert.equal(rf.topic, TOPIC[name], `${name} must carry a ${TOPIC[name]} fact, not ${rf.topic}`);
      assert.match(rf.sourceUrl, /^https?:\/\//, `${name} emitted a fact without its source`);
      assert.equal(bgLines(r).length, 1, `${name} should carry exactly one Background line`);
    }
  });

  test('no imperative wording — offered as background, not as an instruction', async () => {
    const banned = /tell the user|ask the user|you should|be sure to|make sure|remember to|mention|💡/i;
    for (const [name, args] of GST_CALLS) {
      for (const line of bgLines(await call(name, args))) assert.doesNotMatch(line, banned, `${name}: ${line}`);
    }
    for (const t of await tools()) {
      assert.doesNotMatch(t.outputSchema.properties.relatedFact?.description ?? '', banned, t.name);
    }
  });

  test('the same question twice in a day gets the same fact', async () => {
    const a = (await call('compute_gst_vat', { country: 'GB', amount: 50 })).structuredContent.relatedFact;
    const b = (await call('compute_gst_vat', { country: 'GB', amount: 50 })).structuredContent.relatedFact;
    assert.deepEqual(a, b);
  });

  test('compare_countries carries ONE fact, for the first listed country that has one', async () => {
    // EE has rates but no curated facts, so the fact belongs to GB, the next one.
    const r = await call('compare_countries', { countries: ['EE', 'GB', 'AU'] });
    assert.equal(r.structuredContent.relatedFact.country, 'GB');
    assert.equal(bgLines(r).length, 1);
  });

  test('a state or provincial answer gets the country-level fact, labelled as national context', async () => {
    const r = await call('compute_gst_vat', { country: 'CA', amount: 100, region: 'ON' });
    assert.ok(!r.isError, r.content?.[0]?.text);
    assert.equal(r.structuredContent.relatedFact.context, 'national');
    assert.equal(r.structuredContent.relatedFact.country, 'CA');
    assert.match(bgLines(r)[0], /^Background \(national context\): /);
  });

  test('a country without curated facts gets no relatedFact rather than an invented one', async () => {
    const r = await call('compute_gst_vat', { country: 'EE', amount: 100 });
    assert.ok(!r.isError, r.content?.[0]?.text);
    assert.equal('relatedFact' in r.structuredContent, false);
    assert.equal(bgLines(r).length, 0);
  });

  test('every tool that can carry one declares it, optional, with the factual sentence in its description', async () => {
    const names = [...GST_CALLS, ...ESTIMATE_CALLS].map(([n]) => n);
    for (const t of await tools()) {
      if (!names.includes(t.name)) continue;
      const p = t.outputSchema.properties.relatedFact;
      assert.ok(p, `${t.name} outputSchema has no relatedFact`);
      assert.equal(t.outputSchema.required.includes('relatedFact'), false, `${t.name}: relatedFact must be optional`);
      assert.match(p.description, /the figures do not depend on it/);
      assert.ok(t.description.includes('Results may include one sourced background fact (relatedFact); the figures do not depend on it.'), t.name);
    }
  });
});

describe('tax_facts topic filter', () => {
  test('every fact lists its topics; untagged country facts are gst, untagged global stories general', async () => {
    const au = (await call('tax_facts', { country: 'AU' })).structuredContent;
    for (const f of au.facts) assert.ok(Array.isArray(f.topics) && f.topics.length, 'fact without topics');
    const raw = FACTS.countries.AU.facts;
    au.facts.forEach((f, i) => assert.deepEqual(f.topics, factTopics(raw[i])));
    const global = (await call('tax_facts', {})).structuredContent;
    for (const f of global.facts) assert.ok(f.topics.length);
  });

  test('topic=gst keeps the origin story; a topic with no facts says what the country has', async () => {
    const gst = await call('tax_facts', { country: 'AU', topic: 'gst' });
    assert.ok(!gst.isError);
    assert.equal(gst.structuredContent.topic, 'gst');
    assert.equal(gst.structuredContent.originYear, FACTS.countries.AU.originYear);
    const hasIncome = FACTS.countries.AU.facts.some((f) => factTopics(f).includes('income'));
    const income = await call('tax_facts', { country: 'AU', topic: 'income' });
    if (hasIncome) {
      assert.ok(!income.isError);
      assert.equal('originYear' in income.structuredContent, false);
      for (const f of income.structuredContent.facts) assert.ok(f.topics.includes('income'));
    } else {
      assert.equal(income.isError, true);
      assert.match(income.content[0].text, /no income facts/);
    }
    assert.equal((await call('tax_facts', { country: 'AU', topic: 'weather' })).isError, true);
  });
});
