/**
 * Tax MCP calculator tests — embracingearth.space
 *
 * WHY THIS FILE EXISTS. A Division 293 error shipped to production and survived:
 * `superannuation_estimate` left salary out of the surcharge test entirely, so a
 * salaried user on $260k was told the surcharge did not apply and that they owed
 * nothing. Nothing failed, because nothing was checking. The figures this server
 * returns are the whole product — an untested calculator is an unverified tax
 * answer, served for free, with no login, to assistants acting on someone's
 * behalf.
 *
 * WHAT IS TESTED, AND HOW. These drive the REAL JSON-RPC surface — the same
 * `POST` an MCP client makes — through the Worker's own exported `fetch`. Not the
 * internal helpers: a test that reaches past the protocol can pass while the
 * thing users actually call is broken. `npm test` runs `npm run bundle` first, so
 * these always execute against a freshly transpiled artifact and a stale
 * dist/worker.js cannot quietly pass.
 *
 * No test framework and no dependencies: node:test and node:assert are in the
 * runtime already, and this server's whole point is that it deploys as one
 * dependency-free module.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

// dist/worker.js is an ES module, but this package has no `"type": "module"`, so
// Node loads a bare .js here as CommonJS and chokes on `export default`. Adding
// `"type": "module"` would change how wrangler and every script in this package
// are interpreted, to fix a test-only concern — so the bundle is copied to a
// .mjs in a temp dir and imported from there instead. Nothing in the repo
// changes, and the bytes under test are exactly the shipped artifact's.
const staged = join(mkdtempSync(join(tmpdir(), 'taxmcp-test-')), 'worker.mjs');
writeFileSync(staged, readFileSync(join(root, 'dist', 'worker.js')));
const worker = (await import(pathToFileURL(staged).href)).default;

/** Call one tool over the real JSON-RPC surface and return its structured result. */
async function callTool(name, args) {
  const res = await worker.fetch(
    new Request('https://taxmcp.ai2fin.com', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: args },
      }),
    }),
  );
  assert.equal(res.status, 200, `${name} should answer 200`);
  const body = await res.json();
  assert.ok(!body.error, `${name} returned a protocol error: ${JSON.stringify(body.error)}`);
  return body.result;
}

const superFor = (args) => callTool('superannuation_estimate', args).then((r) => r.structuredContent);

describe('superannuation_estimate — Division 293', () => {
  // THE REGRESSION. Salary was absent from the surcharge test, so this exact
  // input returned div293Applies:false and div293Tax:0. $260,000 of salary plus
  // $31,200 of SG is $291,200 against a $250,000 threshold.
  test('counts salary — a $260k employee on SG alone is over the threshold', async () => {
    const r = await superFor({ ordinaryEarnings: 260000 });
    assert.equal(r.div293Applies, true, 'salary must be part of Division 293 income');
    assert.equal(r.div293Tax, 4680);
  });

  test('a $200k employee on SG alone stays under', async () => {
    const r = await superFor({ ordinaryEarnings: 200000 });
    assert.equal(r.div293Applies, false);
    assert.equal(r.div293Tax, 0);
  });

  test('crosses the threshold only once SG is added, not before', async () => {
    // $240,000 salary is under $250,000 on its own; + $28,800 SG it is not.
    const r = await superFor({ ordinaryEarnings: 240000 });
    assert.equal(r.div293Applies, true);
    assert.equal(r.div293Tax, 2820);
  });

  // THE GUARD ON THE FIX. Sacrificed dollars leave salary and reappear inside
  // `concessional`. Adding gross salary alongside them would count them twice and
  // OVERSTATE the surcharge — the opposite error, equally wrong. Combined income
  // must match the no-sacrifice case exactly.
  test('salary sacrifice is not double-counted', async () => {
    const plain = await superFor({ ordinaryEarnings: 260000 });
    const sacrificed = await superFor({ ordinaryEarnings: 260000, salarySacrifice: 20000 });
    assert.equal(sacrificed.div293Applies, true);
    // Same combined income either way; only the capped concessional total moves,
    // which is why the tax differs while the threshold test does not.
    assert.equal(plain.div293Tax, 4680);
    assert.equal(sacrificed.div293Tax, 4875);
  });

  test('personal deductible contributions are not double-counted either', async () => {
    const r = await superFor({ ordinaryEarnings: 260000, personalDeductible: 20000 });
    assert.equal(r.div293Applies, true);
    assert.equal(r.div293Tax, 4875);
  });

  test('income passed as otherTaxableIncome still works (the old workaround)', async () => {
    const r = await superFor({ ordinaryEarnings: 0, otherTaxableIncome: 260000, salarySacrifice: 20000 });
    assert.equal(r.div293Applies, true);
    assert.equal(r.div293Tax, 3000);
  });
});

describe('superannuation_estimate — guarantee and caps', () => {
  test('applies the 12% guarantee rate', async () => {
    const r = await superFor({ ordinaryEarnings: 90000 });
    assert.equal(r.sgRate, 0.12);
    assert.equal(r.guaranteeAmount, 10800);
  });

  // Literals, not formulas rebuilt from the same response: an assertion that
  // recomputes the expected value from the response it is checking moves in
  // lockstep with a wrong implementation and passes anyway.
  test('reports excess over the concessional cap rather than silently capping', async () => {
    const r = await superFor({ ordinaryEarnings: 100000, salarySacrifice: 40000 });
    assert.equal(r.concessionalContributions, 52000); // $12,000 SG + $40,000
    assert.equal(r.concessionalCap, 32500);
    assert.equal(r.excessConcessional, 19500);
  });

  test('contributions tax is charged on the capped amount, at 15%', async () => {
    const r = await superFor({ ordinaryEarnings: 90000 });
    assert.equal(r.concessionalContributions, 10800);
    assert.equal(r.contributionsTax, 1620); // 15% of $10,800
  });
});

describe('superannuation_estimate — excess contributions and the Division 293 base', () => {
  // Division 293 is charged on LOW-TAX contributions (concessional minus
  // excess), and the excess is assessable income rather than being discarded.
  // Moving the excess to the income side without adding it back — i.e. testing
  // `taxableIncome + capped` alone — under-reports, which is the same direction
  // of error this suite exists to catch. These pin the correct figures so that
  // "simplification" cannot land silently.
  test('$260k with $20k sacrificed owes $4,875, not $3,375', async () => {
    const r = await superFor({ ordinaryEarnings: 260000, salarySacrifice: 20000 });
    assert.equal(r.excessConcessional, 18700); // $31,200 SG + $20,000 - $32,500 cap
    assert.equal(r.div293Tax, 4875);
  });

  test('$300k with $60k sacrificed owes $4,875, not $3,375', async () => {
    const r = await superFor({ ordinaryEarnings: 300000, salarySacrifice: 60000 });
    assert.equal(r.div293Applies, true);
    assert.equal(r.div293Tax, 4875);
  });

  // A personal deductible contribution is a deduction against TOTAL assessable
  // income, not just salary. Clamping it against a zero wage left the other
  // income undiminished and overstated the surcharge.
  test('a personal deductible contribution relieves non-salary income too', async () => {
    const r = await superFor({ ordinaryEarnings: 0, otherTaxableIncome: 260000, personalDeductible: 20000 });
    // $260,000 - $20,000 deduction = $240,000 taxable, + $20,000 low-tax = $260,000.
    assert.equal(r.div293Applies, true);
    assert.equal(r.div293Tax, 1500); // 15% of the $10,000 over the threshold
  });

  test('salary sacrifice cannot reduce income the taxpayer never earned as salary', async () => {
    // Same shape as above but sacrificed rather than deducted: sacrifice is an
    // employer arrangement, so with no salary it reduces nothing.
    const r = await superFor({ ordinaryEarnings: 0, otherTaxableIncome: 260000, salarySacrifice: 20000 });
    assert.equal(r.div293Tax, 3000);
  });

  // The standard cap is not every taxpayer's cap: carry-forward can raise it,
  // which makes less of the total "excess" and moves Division 293 a long way
  // ($300k with $60k sacrificed returns $4,875 here; with $60k of carried-forward
  // cap the real figure is $12,375). The tool takes no carry-forward input, so
  // the assumption travels with the number instead of only living in the docs.
  test('flags the cap assumption whenever there are excess contributions', async () => {
    const result = await callTool('superannuation_estimate', { ordinaryEarnings: 300000, salarySacrifice: 60000 });
    const r = result.structuredContent;
    assert.ok(r.excessConcessional > 0);
    assert.match(r.assumption, /carried-forward/i);
    assert.match(r.assumption, /understates/i);

    // And in the TEXT, which is the form an assistant actually reads out. The
    // whole argument for this field is that a caveat living only in the JSON is
    // one the person asking never hears — so the text is the assertion that
    // matters, and checking only the structured field would let exactly that
    // regression through.
    const text = result.content.map((c) => c.text).join('\n');
    assert.match(text, /carried-forward/i);
  });

  test('stays quiet when the standard cap is the right cap', async () => {
    const r = await superFor({ ordinaryEarnings: 90000 });
    assert.equal(r.excessConcessional, 0);
    assert.equal(r.assumption, undefined, 'no excess means no assumption to state');
  });

  test('excess contributions alone do not push someone over the threshold', async () => {
    // $100k salary with $40k sacrificed is $112,000 of Division 293 income —
    // nowhere near $250,000, however the excess is accounted for.
    const r = await superFor({ ordinaryEarnings: 100000, salarySacrifice: 40000 });
    assert.equal(r.div293Applies, false);
    assert.equal(r.div293Tax, 0);
  });
});

describe('student_loan_repayment', () => {
  test('nothing is owed below the minimum threshold', async () => {
    const r = (await callTool('student_loan_repayment', { repaymentIncome: 40000 })).structuredContent;
    assert.equal(r.repayment, 0);
  });

  test('repayment is marginal — charged on income above the threshold only', async () => {
    const r = (await callTool('student_loan_repayment', { repaymentIncome: 80000 })).structuredContent;
    assert.ok(r.repayment > 0);
    // The marginal system means the effective rate must stay well under the
    // headline marginal rate; a flat-rate regression would blow past this.
    assert.ok(r.effectiveRate < 0.05, `effective rate ${r.effectiveRate} looks like a flat rate`);
    assert.ok(r.repayment < 80000 - r.minThreshold, 'repayment cannot exceed income above threshold');
  });
});

describe('compute_gst_vat', () => {
  test('adds 10% GST for AU', async () => {
    const r = (await callTool('compute_gst_vat', { country: 'AU', amount: 100 })).structuredContent;
    assert.equal(r.net, 100);
    assert.equal(r.tax, 10);
    assert.equal(r.gross, 110);
  });

  test('backs GST out of a gross amount without drift', async () => {
    const r = (await callTool('compute_gst_vat', { country: 'AU', amount: 110, mode: 'remove' })).structuredContent;
    assert.equal(r.mode, 'remove');
    assert.equal(r.net, 100);
    assert.equal(r.tax, 10);
  });

  test('add then remove round-trips to the original amount', async () => {
    const added = (await callTool('compute_gst_vat', { country: 'AU', amount: 249.95 })).structuredContent;
    const back = (await callTool('compute_gst_vat', { country: 'AU', amount: added.gross, mode: 'remove' })).structuredContent;
    assert.equal(back.net, 249.95, 'rounding must not drift across a round trip');
  });
});

describe('graceful degradation', () => {
  test('an unsupported country is a clear error, never a guessed rate', async () => {
    const res = await worker.fetch(
      new Request('https://taxmcp.ai2fin.com', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0', id: 1, method: 'tools/call',
          params: { name: 'tax_rate_lookup', arguments: { country: 'ZZ' } },
        }),
      }),
    );
    const body = await res.json();
    // The contract is: flag it as an error and say so in words, rather than
    // returning a plausible-looking rate for a country there is no data for.
    assert.equal(body.result?.isError, true, 'an unsupported country must be flagged isError');
    const text = body.result.content.map((c) => c.text).join(' ');
    assert.match(text, /ZZ/, 'the refusal should name what was asked for');
    assert.doesNotMatch(text, /\d+(\.\d+)?\s*%/, 'must not state a rate for a country it has no data for');
  });

  test('an unknown tool is rejected at the protocol level', async () => {
    const res = await worker.fetch(
      new Request('https://taxmcp.ai2fin.com', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0', id: 1, method: 'tools/call',
          params: { name: 'not_a_tool', arguments: {} },
        }),
      }),
    );
    const body = await res.json();
    assert.ok(body.error, 'unknown tool must be a JSON-RPC error');
    assert.equal(body.error.code, -32602);
  });
});

describe('every answer carries its provenance', () => {
  // The disclaimer and source line are load-bearing for ASIC/TASA/ACL, not
  // decoration — a figure served without them is a compliance problem.
  test('superannuation_estimate names its source and disclaims advice', async () => {
    const r = await superFor({ ordinaryEarnings: 90000 });
    assert.match(r.source, /ATO/);
    assert.ok(r.dataVerifiedOn, 'must state when the data was verified');
    assert.match(r.disclaimer, /not personal tax or financial advice/i);
  });

  /**
   * THE STRUCTURED FIELD MUST SAY WHAT THE TEXT SAYS. A machine consumer reads
   * `source`, not the prose, so a bare authority name there while the human line
   * says "citation pending" lets an unverified row be read as verified. The row
   * set is taken from rates.json rather than hand-listed, because which
   * countries are pending changes as citations land — a list written here would
   * pass while silently covering the wrong countries.
   */
  test('a pending-citation country never reports as verified in structured output', async () => {
    const rates = JSON.parse(await readFile(new URL('../data/rates.json', import.meta.url), 'utf8'));
    const pending = rates.filter((r) => r.authority && r.authority !== '—' && !r.verified);
    assert.ok(pending.length > 0, 'fixture check: rates.json should still carry pending rows');

    for (const row of pending) {
      const r = (await callTool('tax_rate_lookup', { country: row.code })).structuredContent;
      assert.match(
        r.source,
        /citation pending — not verified/,
        `${row.code}: structured source must carry the pending status, got ${JSON.stringify(r.source)}`,
      );
      assert.equal(r.mayBeStale, true, `${row.code}: an unverified row is always mayBeStale`);
      // The authority is still named — it IS who publishes the rate — but only
      // inside the pending string, where no consumer can strip it off.
      assert.ok(r.source.includes(row.authority), `${row.code}: should still name the publisher`);
    }
  });

  test('a verified country reports its authority cleanly, with no pending marker', async () => {
    const r = (await callTool('tax_rate_lookup', { country: 'AU' })).structuredContent;
    assert.doesNotMatch(r.source, /citation pending/);
    assert.match(r.source, /ATO/);
  });
});

/**
 * TAX-YEAR HANDLING. Two failures lived here, both silent by construction.
 *
 * NZ had only its 2025-26 bracket set defined. Its tax year turns over on
 * 1 April, so from 1 April 2026 the resolver kept returning that set and
 * labelling it current — this server answered "2025-26" for months into
 * 2026-27. The bands happened to be frozen across the two years, so the
 * figures stayed right while the year was wrong; the same rollover with a
 * rate change would have been a wrong answer served as fact.
 *
 * And an explicit taxYear that did not exist fell through to today's set, so
 * a question about 2019-20 came back with current-year figures and no error —
 * while student_loan_repayment and superannuation_estimate had long refused
 * exactly that. These lock all three behaviours in place.
 */
describe('tax-year resolution', () => {
  test('NZ answers the tax year that is actually current, not a stale one', async () => {
    const r = await callTool('income_tax_estimate', { country: 'NZ', income: 80000 });
    // NZ runs 1 Apr – 31 Mar. Whatever "now" is when this runs, the answer must
    // not be a year that has already ended.
    const year = r.structuredContent.taxYear;
    assert.match(year, /^\d{4}-\d{2}$/, 'a tax year label should be returned');
    const startYear = Number(year.slice(0, 4));
    // Derive "now" in Pacific/Auckland, which is what the Worker resolves
    // against. Using UTC here would fail for the ~11-13 hours when Auckland has
    // crossed into 1 April but UTC is still 31 March — the test would demand the
    // previous tax year while production correctly returned the new one.
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'Pacific/Auckland', year: 'numeric', month: '2-digit',
    }).formatToParts(new Date());
    const nzYear = Number(parts.find((p) => p.type === 'year').value);
    const nzMonth = Number(parts.find((p) => p.type === 'month').value);
    const nzYearStart = nzMonth >= 4 ? nzYear : nzYear - 1;
    assert.equal(startYear, nzYearStart, `NZ should answer the current tax year, got ${year}`);
  });

  test('an explicit unknown tax year is refused, not silently answered', async () => {
    const r = await callTool('income_tax_estimate', { country: 'AU', income: 100000, taxYear: '2019-20' });
    assert.equal(r.isError, true, 'an unavailable tax year must be flagged isError');
    const text = r.content.map((c) => c.text).join(' ');
    assert.match(text, /2019-20/, 'the refusal should name the year that was asked for');
    assert.match(text, /2026-27/, 'and list the years it does have');
    assert.doesNotMatch(text, /Take-home/i, 'it must not return a computed answer for a year it lacks');
  });

  test('an explicit tax year that IS available still resolves to that year', async () => {
    const r = await callTool('income_tax_estimate', { country: 'AU', income: 90000, taxYear: '2025-26' });
    assert.equal(r.isError, undefined, 'a supported past year should still answer');
    assert.equal(r.structuredContent.taxYear, '2025-26');
  });
});
