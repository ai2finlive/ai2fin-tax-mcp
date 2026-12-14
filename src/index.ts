/**
 * 2Fin public Tax MCP — a stateless, no-auth Cloudflare Worker that exposes
 * deterministic tax tools over the Model Context Protocol (JSON-RPC/HTTP).
 * embracingearth.space
 *
 * This is SEPARATE from the authenticated app MCP (app.ai2fin.com/mcp, OAuth,
 * user data). It computes over public rate data only, all generated from the
 * same @ai2/tax-plugins engine that powers the website by the site's gen:tax:
 * data/rates.json (GST/VAT ledger), data/coverage.json (what each capability
 * covers, with its own citations, plus US/Canadian sales tax) and
 * src/taxEngine.generated.js (the engine's income, company and capital-gains
 * calculators, bundled verbatim). Speaks as "Fin"; every answer carries a
 * not-tax-advice note.
 */
import rates from '../data/rates.json';
import finland from '../data/finland.json';
import facts from '../data/facts.json';
import coverage from '../data/coverage.json';
import * as engine from './taxEngine.generated.js';
import { renderLanding, type LandingFigures, type LandingAnalytics } from './landing';
import { relatedFactFor, factTopics, FACT_TOPICS, type FactTopic, type RelatedFact } from './relatedFact';
import { runWatch, alertText, shouldAlert, fingerprintInputOf, type WatchResult } from './watch';

interface Row {
  code: string;
  country: string;
  family: string;
  localName: string;
  standardRate: number;
  rateDisplay: string;
  reducedRates: number[];
  incomeTopRate: string;
  companyRate: string;
  /** Cited authority the RATE was verified against, or "—" when none is on file. */
  authority: string;
  /** Official URL the rate was checked against; "" when not yet backfilled. */
  sourceUrl: string;
  /** YYYY-MM-DD this country's rate was last checked. Per-country, not global. */
  citationDate: string;
  /** TRUE only when checked against an https authority source. False = published
   *  rate, citation pending — we must NOT print a verified tick for it. */
  verified: boolean;
  /** ISO date the CURRENT rate took effect. Where no change is on record this is
   *  the ledger's synthetic floor, meaning "in force at least since", not
   *  "changed on" — see the note in resolveRateAsOf. */
  effectiveFrom: string;
  /** Newest-first rate history, present ONLY for countries with a recorded
   *  change. Its absence means no change is on record, not that none happened. */
  history?: {
    standardRate: number;
    effectiveFrom: string;
    effectiveTo: string | null;
    /** The authority for THIS era, which is not always the one governing
     *  today. Ghana's 2024 rate comes from Act 1087; the current rate comes
     *  from Act 1151. Same authority, different instrument — and a historical
     *  answer has to be checkable against the instrument that set it. */
    authority?: string;
    sourceUrl?: string;
    /** When THIS era's citation was checked — not when the country's current
     *  row was. A historical answer verified in Aug 2026 says so; it does not
     *  borrow today's row's date. */
    citationDate?: string;
    verified?: boolean;
  }[];
}

const ROWS = rates as Row[];
const byCode = (c: unknown) => ROWS.find((r) => r.code === String(c ?? '').toUpperCase());

// ── Coverage, generated from the engine ───────────────────────────────────────
// Which countries each capability answers for, each with its OWN citation. The
// tool enums, the error messages that list countries, the landing page and the
// counts in every description are read from here, so none can drift from what
// the calculators actually do.
interface CapabilityCount { countries: number; verified: number; notCovered?: number }
interface SubnationalRow {
  country: string; region: string; name: string; taxName: string; standardRate: number; combinedRate: number;
  effectiveFrom: string; authority: string; sourceUrl: string; citationDate: string; verified: boolean;
}
interface CoverageCite { code: string; country: string; authority: string; sourceUrl: string; citationDate: string; verified: boolean }
interface Coverage {
  engineCommit: string;
  counts: { gstVat: CapabilityCount; incomeTax: CapabilityCount; companyTax: CapabilityCount; cgt: CapabilityCount; studentLoan: CapabilityCount; retirement: CapabilityCount };
  companyTaxNotCovered: string[];
  subnationalCountries: string[];
  subnational: SubnationalRow[];
  income: (CoverageCite & { currency: string; taxYear: string; regions: { code: string; name: string }[]; scope: string })[];
  company: (CoverageCite & { label: string; standardRate: number; smallCompanyRate?: number | null })[];
  cgt: (CoverageCite & { regime: string })[];
}
const COV = coverage as unknown as Coverage;
const COUNTS = COV.counts;
const INCOME_CODES = COV.income.map((x) => x.code).sort();
const COMPANY_CODES = COV.company.map((x) => x.code).sort();
const CGT_CODES = COV.cgt.map((x) => x.code).sort();
const SUBNATIONAL_COUNTRIES = [...COV.subnationalCountries].sort();
const countryName = (code: string) =>
  byCode(code)?.country ?? COV.income.find((x) => x.code === code)?.country ?? COV.company.find((x) => x.code === code)?.country ?? COV.cgt.find((x) => x.code === code)?.country ?? code;
const subnationalFor = (country: string) => COV.subnational.filter((s) => s.country === country);
function findSubnational(country: string, region: unknown): SubnationalRow | undefined {
  const want = String(region ?? '').trim().toUpperCase();
  return COV.subnational.find((s) => s.country === country && s.region === want);
}
/** The coverage line an error gives when a country is not covered — generated,
 *  so it cannot fall behind the data the way "AU, US, GB, IN and CA only" did. */
const coveredList = (codes: string[]) => `${codes.length} countries (${codes.join(', ')})`;

/** The ledger's synthetic coverage floor. A row starting here means "known true
 *  since at least this anchor", NOT "took effect on this date". */
const RATE_FLOOR = '2000-01-01';

/**
 * The standard rate in force in `country` on `date` (YYYY-MM-DD).
 *
 * Returns the matching slice plus how confident we can be about it, because the
 * honest answer differs by country: for the eight with a recorded change the
 * ledger genuinely knows what applied and when, while for the rest the only row
 * starts at the synthetic floor — so we know today's rate but have no record of
 * what came before it, and saying so is the difference between a useful answer
 * and a confidently wrong one.
 */
function resolveRateAsOf(row: Row, date: string): {
  standardRate: number;
  effectiveFrom: string;
  effectiveTo: string | null;
  /** true when a real dated change backs this answer, not just the floor. */
  dated: boolean;
  /** true when `date` precedes everything the ledger knows about. */
  beforeCoverage: boolean;
  /** When THIS standard rate took effect and when it stops — the run of
   *  contiguous rows sharing the rate, which can be wider than the matched row
   *  (see rateRun). `rateUntil` null = no change on record. */
  rateSince: string;
  rateUntil: string | null;
  /** Provenance for the matched ERA, when the generator shipped it. */
  authority?: string;
  sourceUrl?: string;
  citationDate?: string;
  verified?: boolean;
} | null {
  const slices = row.history?.length
    ? row.history
    : [{ standardRate: row.standardRate, effectiveFrom: row.effectiveFrom, effectiveTo: null }];

  // Half-open [effectiveFrom, effectiveTo) — the same rule the engine's ledger
  // resolver uses, so the two cannot disagree at a boundary.
  const i = slices.findIndex((s) => s.effectiveFrom <= date && (s.effectiveTo == null || date < s.effectiveTo));
  if (i < 0) {
    const earliest = slices[slices.length - 1];
    if (earliest && date < earliest.effectiveFrom) {
      const run = rateRun(slices, slices.length - 1);
      return { ...earliest, ...run, dated: run.rateSince !== RATE_FLOOR, beforeCoverage: true };
    }
    return null;
  }
  const run = rateRun(slices, i);
  return { ...slices[i]!, ...run, dated: run.rateSince !== RATE_FLOOR, beforeCoverage: false };
}

/**
 * The run of contiguous rows around slices[i] that share its standard rate.
 *
 * A ledger row is not a rate change. A new row opens whenever the INSTRUMENT or
 * ANY rate changes: Finland cut its reduced rate 14% → 13.5% on 1 Jan 2026 with
 * the standard rate unmoved at 25.5%, and Ghana's Act 1151 replaced Act 1087 the
 * same day without touching its 15%. The rows stay separate because each carries
 * the citation a historical answer must be checkable against — but "effective
 * from 2026-01-01" is the wrong answer to "when did Finland's 25.5% start", so
 * the prose and rateSince/rateUntil describe the run, and effectiveFrom/To keep
 * describing the row whose citation answered. `slices` is newest-first.
 */
function rateRun(slices: { standardRate: number; effectiveFrom: string; effectiveTo: string | null }[], i: number) {
  const rate = slices[i]!.standardRate;
  let rateSince = slices[i]!.effectiveFrom;
  let rateUntil = slices[i]!.effectiveTo;
  for (let j = i + 1; j < slices.length && slices[j]!.standardRate === rate && slices[j]!.effectiveTo === rateSince; j++) {
    rateSince = slices[j]!.effectiveFrom;
  }
  for (let j = i - 1; j >= 0 && rateUntil != null && slices[j]!.standardRate === rate && slices[j]!.effectiveFrom === rateUntil; j--) {
    rateUntil = slices[j]!.effectiveTo;
  }
  return { rateSince, rateUntil };
}
// Positive-first, verification-led framing. The second sentence is NOT optional
// boilerplate — it is the substance that keeps these tools on the safe side of
// three regimes at once: TASA/TPB registration (tax advice for fee or reward),
// the Corporations Act financial-product-advice regime for the superannuation
// tool (ASIC's calculator relief, Instrument 2022/603 / RG 276, is conditioned
// on exactly this general-guidance-plus-seek-advice framing), and Australian
// Consumer Law reliance. Reword freely for tone; do not drop the "general
// information, not personal tax or financial advice" substance. embracingearth.space
const DISCLAIMER =
  'Computed from published government rates — general information to plan with, not personal tax or financial advice. For decisions about your own situation, check with the authority or a registered adviser.';
const round2 = (n: number) => Math.round(n * 100) / 100;
const fmt = (n: number) => Math.round(n).toLocaleString('en-US');

// Source authority per country, so every tool carries provenance — like the website's ProvenanceBadge. The headline rate data
// was last confirmed against these authorities on VERIFIED_ON; every response
// gets an explicit verification line (specific authority, or a generic fallback).
// "Verified against X" describes OUR act of checking the published rates — never
// phrase it as authority endorsement (the ATO's copyright terms prohibit implying
// ATO/Commonwealth endorsement).
const VERIFIED_ON = '2026-06-01'; // ISO anchor for the confirmation date
const VERIFIED_LABEL = 'Jun 2026'; // human label — keep in step with VERIFIED_ON
// The AU superannuation + HELP/HECS modules were verified separately (newer).
const SUPER_HECS_VERIFIED_ON = '2026-07-03';
const SUPER_HECS_VERIFIED_LABEL = 'Jul 2026';
const STALE_AFTER_DAYS = 365;
// Freshness guard: once the data is materially old, stop asserting a verified
// date that has silently gone stale and ask the reader to re-check instead.
// (The durable fix is the shared @ai2/tax-plugins rate-watch layer; this keeps
// the standalone Worker honest until it reads that provenance directly.)
function isStale(verifiedOn: string = VERIFIED_ON): boolean {
  return (Date.now() - Date.parse(`${verifiedOn}T00:00:00Z`)) / 86_400_000 > STALE_AFTER_DAYS;
}
function freshness(verifiedOn: string = VERIFIED_ON, label: string = VERIFIED_LABEL): string {
  return isStale(verifiedOn)
    ? `verified ${label} — may be out of date; re-check with the authority`
    : `verified ${label}`;
}
/**
 * PER-COUNTRY PROVENANCE, read from the generated dataset.
 *
 * The rate ledger in @ai2/tax-plugins carries a cited authority, a URL, a
 * citation date and a verified flag for each country, and the generator now
 * passes all four into rates.json. So this resolves what was actually checked
 * for THIS country rather than falling back to a global constant.
 *
 * Why it matters: previously the authority came from a hand-kept 18-country
 * table, and the other 70 countries were described as verified against
 * "the national tax authority" — an affirmative claim with no subject. The
 * ledger names a real authority for 87 of 88.
 *
 * `verifiedOn`/`label` remain for the AU-only calculators (income, company, CGT,
 * super, HELP), which are not per-country rate data and carry their own dates.
 */
function rowProv(code: string): { authority: string; citationDate: string; verified: boolean } | null {
  const r = byCode(code);
  if (!r) return null;
  const authority = (r.authority || '').trim();
  // "—" is the generator's explicit "no authority on file" marker. Treated as
  // absent so we never present it as a source.
  const named = authority && authority !== '—' ? authority : '';
  return { authority: named, citationDate: r.citationDate || VERIFIED_ON, verified: Boolean(r.verified) && Boolean(named) };
}

/** Provenance block carried by every structured tool result (matches PROVENANCE_PROPS). */
function prov(
  code: string,
  verifiedOn: string = VERIFIED_ON,
): { source: string; dataVerifiedOn: string; mayBeStale: boolean; disclaimer: string } {
  const rp = rowProv(code);
  if (rp) {
    // THE STRUCTURED FIELD MUST SAY WHAT THE TEXT SAYS. Returning a bare
    // authority name here while the human-readable line said "citation pending"
    // let a machine consumer read an unverified row as verified — the same
    // failure this whole change exists to remove, just one layer down. When the
    // row is not verified the pending status is carried INSIDE the source
    // string, so no consumer can strip it: the authority is still named (it is
    // who publishes the rate) but never presented as having been verified.
    // Which rows these are moves as citations land: do not hand-list them
    // anywhere — the test beside this reads rates.json rather than restating it.
    if (!rp.verified) {
      return {
        source: rp.authority
          ? `published government rates (${rp.authority}); authority citation pending — not verified`
          : 'published government rates; authority citation pending — not verified',
        // Not a verification date, and must not be read as one. It is the date
        // the row was last touched, and the source string above says plainly
        // that no verification stands behind it.
        dataVerifiedOn: rp.citationDate,
        mayBeStale: true,
        disclaimer: DISCLAIMER,
      };
    }
    return {
      source: rp.authority,
      dataVerifiedOn: rp.citationDate,
      mayBeStale: isStale(rp.citationDate),
      disclaimer: DISCLAIMER,
    };
  }
  const m = META[String(code ?? '').toUpperCase()];
  return { source: m ? m.source : 'published government rates; authority citation pending', dataVerifiedOn: verifiedOn, mayBeStale: isStale(verifiedOn), disclaimer: DISCLAIMER };
}
/**
 * prov() plus the ledger row's citation URL — for the tools whose answer IS that
 * row (tax_rate_lookup, compute_gst_vat, each compare_countries row).
 *
 * Deliberately NOT folded into prov(): the AU calculators (income, company, CGT,
 * super, HELP) call prov('AU'), which resolves the GST row. Handing them that
 * row's URL would cite the ATO's GST page for a capital-gains answer — a
 * confident, wrong citation, which is worse than none.
 *
 * No URL for an unverified row either: a link reads as "checked against this",
 * which is precisely the claim prov() refuses to make for those rows.
 */
function rateProv(code: string): ReturnType<typeof prov> & { sourceUrl?: string } {
  const base = prov(code);
  const r = byCode(code);
  const url = (r?.sourceUrl || '').trim();
  return r && r.verified && url.toLowerCase().startsWith('https://') ? { ...base, sourceUrl: url } : base;
}
const META: Record<string, { source: string }> = {
  AU: { source: 'ATO — ato.gov.au' },
  NZ: { source: 'IRD — ird.govt.nz' },
  GB: { source: 'GOV.UK / HMRC — gov.uk' },
  IN: { source: 'Income Tax Department — incometax.gov.in' },
  US: { source: 'IRS — irs.gov' },
  CA: { source: 'CRA — canada.ca' },
  DE: { source: 'Bundesfinanzministerium — bundesfinanzministerium.de' },
  SG: { source: 'IRAS — iras.gov.sg' },
  FR: { source: 'DGFiP — impots.gouv.fr' },
  IE: { source: 'Revenue — revenue.ie' },
  NL: { source: 'Belastingdienst — belastingdienst.nl' },
  IT: { source: 'Agenzia delle Entrate — agenziaentrate.gov.it' },
  ES: { source: 'Agencia Tributaria — agenciatributaria.gob.es' },
  JP: { source: 'NTA — nta.go.jp' },
  ZA: { source: 'SARS — sars.gov.za' },
  AE: { source: 'FTA — tax.gov.ae' },
  CH: { source: 'ESTV — estv.admin.ch' },
  SE: { source: 'Skatteverket — skatteverket.se' },
};

/** Month label from an ISO date, e.g. "2026-06-24" → "Jun 2026". */
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function monthLabel(iso: string): string {
  const m = /^(\d{4})-(\d{2})/.exec(iso || '');
  return m ? `${MONTHS[Number(m[2]) - 1]} ${m[1]}` : VERIFIED_LABEL;
}

/**
 * The provenance line shown to a reader. Every supported country still gets an
 * explicit line — the sourced-response contract never silently drops — but the
 * line now states only what is true for that country.
 *
 * THE TICK IS EARNED, NOT DEFAULT. "✓ Verified against X" appears only when the
 * ledger names a real authority AND marks the row verified. Where it does not,
 * the line says the rate is published with its citation pending, which is both
 * honest and checkable. Previously a missing authority produced
 * "✓ Verified against the national tax authority" — an affirmative claim about
 * an act of verification that had not happened, for 70 of 88 countries.
 *
 * "Verified against X" describes OUR act of checking the published rates — never
 * phrase it as authority endorsement (the ATO's copyright terms prohibit implying
 * ATO/Commonwealth endorsement).
 */
function srcLine(code: string, verifiedOn: string = VERIFIED_ON, label: string = VERIFIED_LABEL): string {
  const rp = rowProv(code);
  if (rp) {
    const when = monthLabel(rp.citationDate);
    if (!rp.verified || !rp.authority) {
      return `Source: published government rates for ${String(code ?? '').toUpperCase()} · checked ${when} — authority citation pending; confirm with the national authority before you rely on it.`;
    }
    return isStale(rp.citationDate)
      ? `Source: ${rp.authority} · checked ${when} — may be out of date; re-check with the authority.`
      : `✓ Verified against ${rp.authority} · ${when}.`;
  }
  const m = META[String(code ?? '').toUpperCase()];
  if (!m) return `Source: published government rates · checked ${label} — authority citation pending.`;
  return isStale(verifiedOn)
    ? `Source: ${m.source} · verified ${label} — may be out of date; re-check with the authority.`
    : `✓ Verified against ${m.source} · ${label}.`;
}

/** The citation link as its own line — same gate as rateProv(), so text and
 *  structuredContent can never disagree about whether a link is on offer. */
function urlLine(code: string): string[] {
  const u = rateProv(code).sourceUrl;
  return u ? [`   ↳ ${u}`] : [];
}

// ── Sourced tax facts ─────────────────────────────────────────────────────────
// Generated from the website's editorial corpus (Website Front/content/taxFacts.ts)
// by scripts/sync-facts.mjs. Every fact carries its own source URL — the same
// "show the receipt" contract the rate answers keep. Don't hand-edit facts.json.
interface SourcedFact { fact: string; detail?: string; sourceName: string; sourceUrl: string; verifiedDate?: string; topic?: string; topics?: string[] }
interface CountryStory {
  originYear?: string; replaced?: string; originStory?: string; facts: SourcedFact[];
  /** Optional, read by src/relatedFact.ts: the start date where a source states the day, the starting rate, and the origin line's own source. */
  originDate?: string; originRate?: string; originSourceName?: string; originSourceUrl?: string;
}
interface FactsCorpus {
  primer: string;
  countries: Record<string, CountryStory>;
  global: (SourcedFact & { title: string })[];
}
const FACTS = facts as FactsCorpus;
const FACT_CODES = Object.keys(FACTS.countries);
const FACT_COUNT = Object.values(FACTS.countries).reduce((n, c) => n + c.facts.length, 0);
const FACTS_DISCLAIMER =
  'Background reading — historical and editorial facts, each linked to its own source. Not tax advice; for figures use the rate and calculator tools.';

/** rate_lookup: the source/date line and its link. The background fact that
 *  used to ride here (a random pick, sometimes unsourced) is now
 *  structuredContent.relatedFact plus one "Background:" line — see withRelatedFact. */
function metaLines(code: string): string[] {
  return [srcLine(code), ...urlLine(code)];
}

/** The fact topic each tool's answer belongs to. A tool missing from this map
 *  never carries a relatedFact. */
const TOOL_TOPIC: Record<string, FactTopic> = {
  compute_gst_vat: 'gst',
  tax_rate_lookup: 'gst',
  tax_rate_as_of: 'gst',
  compare_countries: 'gst',
  income_tax_estimate: 'income',
  company_tax_estimate: 'company',
  cgt_estimate: 'cgt',
  superannuation_estimate: 'super',
  student_loan_repayment: 'studentloan',
};
const TOPIC_WORDS: Record<FactTopic, string> = {
  gst: 'consumption tax', income: 'income tax', company: 'company tax', cgt: 'capital gains tax',
  super: 'superannuation', studentloan: 'study-loan repayment', general: 'tax system',
};
const utcToday = () => new Date().toISOString().slice(0, 10);

/** One sourced background fact for a country's answer, or null. Deterministic
 *  per (country, topic, UTC day) — see src/relatedFact.ts for the rules. */
function relatedFactNow(code: string, topic: FactTopic, dateISO: string = utcToday()): RelatedFact | null {
  const r = byCode(code);
  return relatedFactFor(code, topic, dateISO, FACTS, { country: r?.country ?? countryName(code), taxName: r?.localName });
}

/**
 * Attach at most one relatedFact to a successful tool result: in
 * structuredContent, and as ONE trailing text line labelled "Background".
 *
 * The line is a statement with its source — no instruction to the agent or the
 * reader (Meta's directory guideline 3.2: tool output must not instruct the
 * assistant). The figures above it never depend on it.
 */
function withRelatedFact(name: string, args: Record<string, unknown>, res: ToolResult): ToolResult {
  const topic = TOOL_TOPIC[name];
  const s = res.structured;
  if (!topic || res.isError || !s) return res;
  let rf: RelatedFact | null = null;
  if (name === 'compare_countries') {
    // One fact for the whole table: the first listed country that has one.
    for (const row of (s.rows as { code: string }[]) ?? []) {
      rf = relatedFactNow(row.code, topic);
      if (rf) break;
    }
  } else {
    // compute_gst_vat and tax_rate_lookup carry `code` (country is a name there),
    // the estimates carry the ISO code in `country`, and tax_rate_as_of has only
    // the name — so fall back to the validated argument.
    const iso = (v: unknown) => (typeof v === 'string' && /^[A-Za-z]{2}$/.test(v) ? v.toUpperCase() : '');
    const code = iso(s.code) || iso(s.country) || iso(args.country);
    rf = code ? relatedFactNow(code, topic) : null;
  }
  if (!rf || !rf.sourceUrl) return res;
  // A state or provincial answer gets the country-level fact, and says so.
  const national = (name === 'compute_gst_vat' || name === 'tax_rate_lookup') && s.region !== undefined;
  const relatedFact = { ...rf, ...(national ? { context: 'national' as const } : {}) };
  const line = `Background${national ? ' (national context)' : ''}: ${rf.fact} (Source: ${rf.sourceName} — ${rf.sourceUrl})`;
  return { ...res, text: `${res.text}\n${line}`, structured: { ...s, relatedFact } };
}

// ── Income, company and capital gains: the engine's own calculators ──────────
// These used to be hand-ported copies (AU NZ GB IN US income tables, a
// six-country company table, an Australia-only CGT) kept in step by parity
// tests. They now come from src/taxEngine.generated.js — the engine's compiled
// calculators, bundled verbatim by gen:tax — so a bracket change is a
// regeneration, never an edit here. Only Finland keeps a local port below,
// because it adds municipality, parish and tax-card detail the engine's
// shared result shape does not carry.

interface LineItem { name: string; amount: number; }
interface Band { upTo: number | null; rate: number; }

function progressive(income: number, bands: Band[]): number {
  let tax = 0, lower = 0;
  for (const b of bands) {
    const upper = b.upTo ?? Infinity;
    if (income > lower) tax += (Math.min(income, upper) - lower) * b.rate;
    lower = upper;
    if (income <= upper) break;
  }
  return tax;
}

function localToday(tz: string): string {
  const p = new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date());
  const g = (t: string) => p.find((x) => x.type === t)?.value ?? '';
  return `${g('year')}-${g('month')}-${g('day')}`;
}

/**
 * Provenance for a calculator answer, from THAT calculator's own citation —
 * never the GST/VAT row's. Income cites the income scheme, company tax the
 * company rate set, CGT the rule set that answered.
 *
 * Mirrors prov() for an unverified row: the authority is still named (it is
 * who publishes the figure) but the "not verified" status rides INSIDE the
 * source string so no consumer can strip it, mayBeStale is always true and no
 * link is offered, because a link reads as "checked against this".
 */
interface Citation { authority: string; url: string; citationDate: string; verified: boolean }
function capProv(c: Citation, confirmWith?: string): { source: string; dataVerifiedOn: string; mayBeStale: boolean; disclaimer: string; sourceUrl?: string } {
  const authority = (c.authority || '').trim() || 'the national tax authority';
  const url = (c.url || '').trim();
  const verified = c.verified === true && url.toLowerCase().startsWith('https://');
  if (!verified) {
    return {
      // "Confirm with" names the body, not the whole citation string (which can
      // carry an instrument and retrieval notes).
      source: `${authority} — not verified — confirm with ${confirmWith ?? (authority.split(/\s+[-–—]\s+|\s*\(/)[0]!.trim() || authority)} before you rely on it`,
      dataVerifiedOn: c.citationDate || '',
      mayBeStale: true,
      disclaimer: DISCLAIMER,
    };
  }
  return { source: authority, dataVerifiedOn: c.citationDate, mayBeStale: isStale(c.citationDate), disclaimer: DISCLAIMER, sourceUrl: url };
}
/** The reader-facing line for capProv(): a tick only when it is earned. */
function capSrcLines(c: Citation, confirmWith?: string): string[] {
  const p = capProv(c, confirmWith);
  const when = c.citationDate ? monthLabel(c.citationDate) : 'date not recorded';
  if (!p.sourceUrl) return [`Source: ${p.source} (checked ${when}).`];
  return [
    p.mayBeStale ? `Source: ${p.source} · checked ${when} — may be out of date; re-check with the authority.` : `✓ Verified against ${p.source} · ${when}.`,
    `   ↳ ${p.sourceUrl}`,
  ];
}

/** A state's or province's sales-tax row, as a citation. */
const regionCite = (r: SubnationalRow): Citation => ({ authority: r.authority, url: r.sourceUrl, citationDate: r.citationDate, verified: r.verified });
function regionOut(r: SubnationalRow) {
  const { source, dataVerifiedOn, mayBeStale, sourceUrl } = capProv(regionCite(r));
  return {
    code: r.region, name: r.name, taxName: r.taxName, standardRate: r.standardRate, combinedRate: r.combinedRate,
    effectiveFrom: r.effectiveFrom, source, dataVerifiedOn, mayBeStale, ...(sourceUrl ? { sourceUrl } : {}),
  };
}
/** Resolve a region argument, or say exactly what is on file instead. */
function pickRegion(country: string, region: unknown): { row: SubnationalRow } | { error: string } {
  if (!SUBNATIONAL_COUNTRIES.includes(country)) {
    return { error: `Fin holds state and provincial sales tax for ${SUBNATIONAL_COUNTRIES.join(' and ')} only — not ${country}. Omit region for the national rate.` };
  }
  const row = findSubnational(country, region);
  if (!row) return { error: `"${region}" is not a ${country === 'US' ? 'US state' : 'Canadian province or territory'} code Fin holds. Available: ${subnationalFor(country).map((x) => x.region).join(', ')}.` };
  return { row };
}
/** AU superannuation and HELP: their own ATO-checked scheme date, never the
 *  GST row's. The engine does not yet date these schemes (coverage counts them
 *  unverified), so the Worker keeps the date it checked them against the ATO. */
const AU_SCHEME_SOURCE = 'ATO — ato.gov.au';
function auSchemeProv() {
  return { source: AU_SCHEME_SOURCE, dataVerifiedOn: SUPER_HECS_VERIFIED_ON, mayBeStale: isStale(SUPER_HECS_VERIFIED_ON), disclaimer: DISCLAIMER };
}
function auSchemeLine(): string {
  return isStale(SUPER_HECS_VERIFIED_ON)
    ? `Source: ${AU_SCHEME_SOURCE} · verified ${SUPER_HECS_VERIFIED_LABEL} — may be out of date; re-check with the authority.`
    : `✓ Verified against ${AU_SCHEME_SOURCE} · ${SUPER_HECS_VERIFIED_LABEL}.`;
}

/** Small-company rates the tool applies to ALL of a company's income when
 *  smallBusiness is set: Australia's base-rate entity rate and India's s.115BAA
 *  concessional regime are an election about the whole company. Elsewhere the
 *  reduced rate is a profit band (UK small profits with marginal relief, the
 *  Canadian small-business deduction on the first $500k, …), so applying it to
 *  the whole profit would understate the tax: those are noted, not applied. */
const SMALL_RATE_COVERS_ALL_INCOME = new Set(['AU', 'IN']);

// ── Vendored AU student-loan (HELP/HECS) + superannuation ─────────────────────
// MIRRORS @ai2/tax-plugins data/studentLoan.ts + data/superannuation.ts. Both
// the plugin and this Worker reproduce the SAME ATO worked examples in their
// test suites, so identical constants here guarantee identical values across the
// core app and this free MCP. ATO-verified 2026-07-03 — keep the two in lockstep.
interface HelpBand { floor: number; rate: number; base?: number; wholeOfIncome?: boolean }
interface HelpScheme { effectiveFrom: string; taxYear: string; minThreshold: number; bands: HelpBand[] }
// Marginal system from 2025-26: repayment on income ABOVE the threshold; the top
// band reverts to a flat 10% of TOTAL repayment income (continuous by design).
const AU_HELP: HelpScheme[] = [
  { effectiveFrom: '2026-07-01', taxYear: '2026-27', minThreshold: 69528, bands: [
    { floor: 69528, rate: 0.15, base: 0 }, { floor: 129717, rate: 0.17, base: 9028 }, { floor: 186051, rate: 0.10, wholeOfIncome: true },
  ] },
  { effectiveFrom: '2025-07-01', taxYear: '2025-26', minThreshold: 67000, bands: [
    { floor: 67000, rate: 0.15, base: 0 }, { floor: 125000, rate: 0.17, base: 8700 }, { floor: 179286, rate: 0.10, wholeOfIncome: true },
  ] },
];
// resolveHelp/resolveSuper distinguish "no explicit taxYear → pick by date"
// from "explicit taxYear given but unknown" — the latter returns undefined so
// callers fail loudly (toolError) instead of silently substituting the newest
// scheme, which would answer a stale-year question with the wrong figures.
function resolveHelp(taxYear?: string): HelpScheme | undefined {
  if (taxYear) return AU_HELP.find((s) => s.taxYear === taxYear);
  const today = localToday('Australia/Sydney');
  return AU_HELP.find((s) => s.effectiveFrom <= today) ?? AU_HELP[AU_HELP.length - 1];
}
function estimateHelp(repaymentIncome: number, taxYear?: string) {
  const s = resolveHelp(taxYear);
  if (!s) return null;
  const income = repaymentIncome > 0 ? repaymentIncome : 0;
  let repayment = 0;
  if (income > s.minThreshold) {
    const band = [...s.bands].reverse().find((b) => income >= b.floor) ?? s.bands[0];
    repayment = band.wholeOfIncome ? income * band.rate : (band.base ?? 0) + (income - band.floor) * band.rate;
  }
  repayment = round2(repayment);
  return {
    country: 'AU', taxYear: s.taxYear, repaymentIncome: income, minThreshold: s.minThreshold,
    repayment, effectiveRate: income > 0 ? Math.round((repayment / income) * 10000) / 10000 : 0,
  };
}

interface SuperScheme {
  effectiveFrom: string; taxYear: string; sgRate: number; concessionalCap: number;
  contribTaxRate: number; div293Threshold: number; div293Rate: number;
  // Mutually exclusive per scheme: quarterly base (×4 annually) through
  // 2025-26, ANNUAL base from 2026-27 (Payday Super replaced the quarterly
  // calculation on 1 Jul 2026).
  maxBaseQuarter?: number; maxBaseAnnual?: number;
}
const AU_SUPER: SuperScheme[] = [
  // Payday Super annual base: $270,830 (ATO-published rounded-down annual
  // base; $32,500 concessional cap ÷ 12% ≈ $270,833.33).
  { effectiveFrom: '2026-07-01', taxYear: '2026-27', sgRate: 0.12, concessionalCap: 32500, contribTaxRate: 0.15, div293Threshold: 250000, div293Rate: 0.15, maxBaseAnnual: 270830 },
  { effectiveFrom: '2025-07-01', taxYear: '2025-26', sgRate: 0.12, concessionalCap: 30000, contribTaxRate: 0.15, div293Threshold: 250000, div293Rate: 0.15, maxBaseQuarter: 62500 },
  { effectiveFrom: '2024-07-01', taxYear: '2024-25', sgRate: 0.115, concessionalCap: 30000, contribTaxRate: 0.15, div293Threshold: 250000, div293Rate: 0.15, maxBaseQuarter: 65070 },
];
function resolveSuper(taxYear?: string): SuperScheme | undefined {
  if (taxYear) return AU_SUPER.find((s) => s.taxYear === taxYear);
  const today = localToday('Australia/Sydney');
  return AU_SUPER.find((s) => s.effectiveFrom <= today) ?? AU_SUPER[AU_SUPER.length - 1];
}
function estimateSuper(
  ote: number,
  opts: { salarySacrifice?: number; personalDeductible?: number; otherTaxableIncome?: number; taxYear?: string },
) {
  const s = resolveSuper(opts.taxYear);
  if (!s) return null;
  const earnings = Math.max(0, ote);
  const salarySacrifice = Math.max(0, opts.salarySacrifice ?? 0);
  const personalDeductible = Math.max(0, opts.personalDeductible ?? 0);
  const otherIncome = Math.max(0, opts.otherTaxableIncome ?? 0);
  const annualBaseCap = s.maxBaseAnnual ?? (s.maxBaseQuarter != null ? s.maxBaseQuarter * 4 : Infinity);
  const guaranteeableEarnings = Math.min(earnings, annualBaseCap);
  const guaranteeAmount = Math.round(guaranteeableEarnings * s.sgRate);
  const concessional = guaranteeAmount + salarySacrifice + personalDeductible;
  const capped = Math.min(concessional, s.concessionalCap);
  const excessConcessional = Math.max(0, concessional - s.concessionalCap);
  const contributionsTax = Math.round(capped * s.contribTaxRate);
  // Division 293 income = TAXABLE INCOME + low-tax (concessional) contributions.
  //
  // `earnings` used to be missing from this sum, which excluded salary — the
  // dominant component of taxable income for exactly the high-income EMPLOYEES
  // the surcharge exists to catch. An employee on $260,000 with $31,200 of SG
  // was reported as div293Applies:false ($31,200 tested against a $250,000
  // threshold) when the real figure is $291,200 and the surcharge is owed. The
  // tool under-reported the liability to zero, and only a caller who happened to
  // pass their whole salary as `otherTaxableIncome` got a correct answer.
  //
  // Salary sacrifice and personal deductible contributions are subtracted before
  // adding `concessional` back, because both REDUCE taxable income and then
  // reappear inside `concessional` — adding the gross salary alongside them
  // would count those dollars twice and overstate the surcharge. embracingearth.space
  //
  // Written in the ATO's own terms — "income for surcharge purposes" plus
  // LOW-TAX contributions, where low-tax means concessional MINUS excess. The
  // excess is not dropped: it is assessable income, so it moves into the income
  // side rather than the contributions side. `capped + excessConcessional`
  // equals `concessional`, so this is arithmetically identical to adding the
  // concessional total whole — but it now mirrors the legal definition line for
  // line, which is worth more than the shorter expression.
  //
  // Do NOT "simplify" this to `taxableIncome + capped` without the excess
  // add-back: that drops the excess from both sides and under-reports. On
  // $260,000 with $20,000 sacrificed it yields $3,375 where the correct figure
  // is $4,875 — the same direction of error this whole fix exists to remove.
  //
  // The two reductions bite at DIFFERENT points, which is why they are applied
  // separately rather than subtracted together from salary. Salary sacrifice is
  // an arrangement with an employer, so it can only ever reduce salary. A
  // personal deductible contribution is a deduction against TOTAL assessable
  // income, so it also relieves investment or business income. Taking both off
  // `earnings` alone overstated Division 293 income whenever the deduction
  // exceeded salary: with no salary and $260,000 of other income, a $20,000
  // deductible contribution produced $3,000 of surcharge where $1,500 is
  // correct, because the deduction was clamped away against a zero wage instead
  // of reducing the $260,000.
  const salaryAfterSacrifice = Math.max(0, earnings - salarySacrifice);
  const assessableIncome = salaryAfterSacrifice + otherIncome + excessConcessional;
  const taxableIncome = Math.max(0, assessableIncome - personalDeductible);
  const lowTaxContributions = capped;
  const combinedIncome = taxableIncome + lowTaxContributions;
  const div293Applies = combinedIncome > s.div293Threshold;
  const div293Tax = div293Applies
    ? Math.round(Math.min(combinedIncome - s.div293Threshold, capped) * s.div293Rate)
    : 0;
  // Excess contributions are the ONE signal that the standard cap may be the
  // wrong cap for this taxpayer. Carry-forward lets eligible people use unused
  // cap from earlier years, and contributions inside that higher cap are low-tax
  // rather than excess — which moves Division 293 a long way: $300,000 with
  // $60,000 sacrificed returns $4,875 here, where someone with $60,000 of
  // carried-forward cap actually owes $12,375.
  //
  // The tool has no input for carry-forward and says so in its description, but
  // a disclaimer the caller never sees is not much use when the number itself
  // looks confident. Returning the assumption alongside the figure turns a
  // silently-wrong answer into a stated one, in the same direction of caution as
  // the rest of this file. Only set when there IS excess, so the ordinary case
  // stays uncluttered. embracingearth.space
  const assumption =
    excessConcessional > 0
      ? 'Assumes the standard concessional cap with no carried-forward unused cap. If you are eligible to carry forward unused cap from earlier years, your cap is higher, less of this is excess, and the Division 293 figure here understates what you owe.'
      : undefined;

  return {
    country: 'AU', taxYear: s.taxYear, sgRate: s.sgRate, guaranteeableEarnings, guaranteeAmount,
    concessionalContributions: concessional, concessionalCap: s.concessionalCap, excessConcessional,
    contributionsTax, div293Applies, div293Tax,
    ...(assumption ? { assumption } : {}),
  };
}

// ── Finland: wage tax to the tax card, and capital gains ──────────────────────
// PORTED FROM @ai2/tax-plugins src/data/finland.ts — but only the arithmetic.
// Every PARAMETER (scales, deductions, contribution rates, the 308
// municipalities' rates, the Swedish-name aliases) arrives in data/finland.json,
// generated from the engine by the website's gen:tax, so a new tax year is a
// regeneration, not an edit here. test/incomeParity.test.mjs checks this port
// against the engine across incomes, municipalities, churches and ages, and
// test/finland.test.mjs pins it to Verohallinto's published examples to the cent.
interface FiBand { upTo: number | null; rate: number }
interface FiSource { what: string; instrument: string; url: string }
interface FiYear {
  taxYear: string; effectiveFrom: string; stateBands: FiBand[]; costDeduction: number;
  basicDeduction: { max: number; phaseOutRate: number };
  workCredit: { rate: number; max: number; age65Increase: number; phaseOut: { from: number; to: number | null; rate: number }[] };
  pension: { rate: number; elevated?: { rate: number; fromAge: number; toAge: number } };
  unemploymentRate: number; dailyAllowance: { rate: number; threshold: number }; medicalCareRate: number;
  yle: { rate: number; threshold: number; max: number }; averageMunicipalRate: number;
  sources: FiSource[]; citationDate: string;
}
interface FiCapitalYear {
  taxYear: string; effectiveFrom: string; rate: number; higherRate: number; threshold: number;
  deemedCost: { rate: number; longRate: number; longYears: number };
  smallDisposalsThreshold: number; lossCarryForwardYears: number; sources: FiSource[]; citationDate: string;
}
interface FiData {
  earnedIncomeYears: FiYear[];
  capitalIncomeYears: FiCapitalYear[];
  municipalities: Record<string, [string, number, number, number][]>;
  municipalSource: Record<string, { url: string; decision: string; given: string; averageMunicipalRate: number; citationDate: string }>;
  alandMunicipalities: string[];
  municipalityAliases: Record<string, string>;
  company: { label: string; authority: string; standardRate: number; note: string; source: string } | null;
}
const FI = finland as unknown as FiData;
const FI_ALAND = new Set(FI.alandMunicipalities);
/** Municipalities income_tax_estimate actually answers for: the newest year's
 *  table less Åland (out of scope). The landing page said 308 — the table's
 *  full length, Åland's 16 included — while the tool refuses those 16. */
const FI_MAINLAND_MUNICIPALITIES = (() => {
  const years = Object.keys(FI.municipalities).sort();
  return (FI.municipalities[years[years.length - 1]!] ?? []).filter((row) => !FI_ALAND.has(row[0])).length;
})();

interface FiMunicipality { name: string; municipalRate: number; lutheranRate: number; orthodoxRate: number; aland: boolean }
type FiChurch = 'none' | 'evangelical-lutheran' | 'orthodox';

/** A tax year by label, or by today's date in Helsinki. An explicit label that
 *  is not held is undefined — never a neighbouring year's figures. */
function fiYear(taxYear?: string): FiYear | undefined {
  if (taxYear) return FI.earnedIncomeYears.find((y) => y.taxYear === taxYear);
  const today = localToday('Europe/Helsinki');
  return FI.earnedIncomeYears.find((y) => y.effectiveFrom <= today) ?? FI.earnedIncomeYears[FI.earnedIncomeYears.length - 1];
}
const fiFold = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/\s+/g, ' ').trim();
const fiPct = (p: number) => Math.round(p * 100) / 10000; // 5.3 → 0.053, without 0.053000000000000005
/** Finnish or Swedish name, any case, with or without diacritics. */
function fiMunicipality(name: string, taxYear: string): FiMunicipality | null {
  const rows = FI.municipalities[taxYear];
  if (!rows || typeof name !== 'string') return null;
  const wanted = fiFold(name);
  const alias = FI.municipalityAliases[wanted];
  const row = rows.find((r) => r[0].toLowerCase() === name.trim().toLowerCase())
    ?? rows.find((r) => fiFold(r[0]) === wanted)
    ?? (alias ? rows.find((r) => r[0] === alias) : undefined);
  if (!row) return null;
  return { name: row[0], municipalRate: fiPct(row[1]), lutheranRate: fiPct(row[2]), orthodoxRate: fiPct(row[3]), aland: FI_ALAND.has(row[0]) };
}

interface FiOptions { localTaxRate?: number; churchTaxRate?: number; age?: number }
/** TyEL insurance ends at 68 / 69 / 70 depending on birth year (Vero, 4.3.1). */
const fiPensionUpperAge = (birthYear: number) => (birthYear <= 1957 ? 68 : birthYear <= 1961 ? 69 : 70);

/**
 * The whole computation, in Vero's order (see the engine's finland.ts header).
 * `cents` rounds each tax and contribution to the cent before summing, as the
 * assessment does; `exact` leaves them unrounded, which is what the engine's
 * whole-euro line items are rounded FROM — so parity uses `exact`.
 */
function fiWageTax(gross: number, y: FiYear, o: FiOptions, rounding: 'cents' | 'exact') {
  const c = rounding === 'cents' ? (n: number) => Math.round(+(n * 100).toFixed(6)) / 100 : (n: number) => n;
  const g = Number.isFinite(gross) && gross > 0 ? gross : 0;
  const age = o.age;
  const municipalRate = o.localTaxRate ?? y.averageMunicipalRate;
  const churchRate = o.churchTaxRate ?? 0;
  const birthYear = age == null ? null : Number(y.taxYear) - age;
  let pensionRate = y.pension.rate;
  if (age != null && birthYear != null) {
    if (age < 17 || age >= fiPensionUpperAge(birthYear)) pensionRate = 0;
    else if (y.pension.elevated && age >= y.pension.elevated.fromAge && age <= y.pension.elevated.toAge) pensionRate = y.pension.elevated.rate;
  }
  const unemploymentApplies = age == null || (age >= 18 && age <= 64);
  const dailyAllowanceAge = age == null || (age >= 16 && age <= 68);
  const yleApplies = age == null || age >= 18;
  const creditMax = y.workCredit.max + (age != null && age >= 66 ? y.workCredit.age65Increase : 0);

  const costDeduction = Math.min(g, y.costDeduction);
  const netEarnedIncome = g - costDeduction;
  const pension = c(g * pensionRate);
  const unemployment = c(unemploymentApplies ? g * y.unemploymentRate : 0);
  const dailyAllowance = c(dailyAllowanceAge && g >= y.dailyAllowance.threshold ? g * y.dailyAllowance.rate : 0);
  const beforeBasic = Math.max(0, netEarnedIncome - pension - unemployment - dailyAllowance);
  const basicDeduction = beforeBasic <= y.basicDeduction.max
    ? beforeBasic
    : Math.max(0, y.basicDeduction.max - y.basicDeduction.phaseOutRate * (beforeBasic - y.basicDeduction.max));
  const taxableIncome = Math.max(0, beforeBasic - basicDeduction);

  const stateTax = c(progressive(taxableIncome, y.stateBands));
  const municipalTax = c(taxableIncome * municipalRate);
  const churchTax = c(taxableIncome * churchRate);
  const medicalCare = c(taxableIncome * y.medicalCareRate);
  let phaseOut = 0;
  for (const band of y.workCredit.phaseOut) {
    const top = band.to ?? Infinity;
    if (netEarnedIncome > band.from) phaseOut += (Math.min(netEarnedIncome, top) - band.from) * band.rate;
  }
  const workCredit = c(Math.max(0, Math.min(g * y.workCredit.rate, creditMax) - phaseOut));
  const creditable = stateTax + municipalTax + churchTax + medicalCare;
  const workCreditUsed = Math.min(workCredit, creditable);
  const yleTax = c(yleApplies ? Math.min(y.yle.max, Math.max(0, (netEarnedIncome - y.yle.threshold) * y.yle.rate)) : 0);
  const taxCardTotal = c(creditable - workCreditUsed + yleTax + dailyAllowance);
  const totalDeductions = c(taxCardTotal + pension + unemployment);
  return {
    g, netEarnedIncome, pension, unemployment, dailyAllowance, basicDeduction, taxableIncome, stateTax, municipalTax,
    churchTax, medicalCare, workCredit, workCreditUsed, yleTax, taxCardTotal, totalDeductions, municipalRate, churchRate, pensionRate,
  };
}
/** The tax-card rate: tax-card total over gross, rounded UP to the next half point, max 60. */
function fiTaxCardRate(taxCardTotal: number, gross: number): number {
  if (gross <= 0) return 0;
  return Math.min(60, Math.ceil(Math.round(((taxCardTotal / gross) * 100) * 2 * 1e6) / 1e6) / 2);
}

/**
 * The shared income_tax_estimate shape for Finland, built the way the engine's
 * scheme hooks build it, so the whole-euro fields agree with
 * engine.calcIncomeTax exactly: state tax is `incomeTax`, the earned-income
 * credit the taxes could absorb is the one offset, and everything else is a
 * levy, each rounded to the euro from the exact breakdown.
 */
function estimateFinland(gross: number, y: FiYear, o: FiOptions) {
  const b = fiWageTax(gross, y, o, 'exact');
  const g = b.g;
  const deduction = Math.min(g, g - b.taxableIncome);
  const taxable = Math.max(0, g - deduction);
  const incomeTax = Math.round(progressive(taxable, y.stateBands));
  const used = Math.round(b.workCreditUsed);
  const offsets: LineItem[] = used > 0 ? [{ name: 'Earned income tax credit (työtulovähennys)', amount: used }] : [];
  const levies: LineItem[] = [
    { name: `Municipal tax (${+(b.municipalRate * 100).toFixed(2)}%)`, amount: Math.round(b.municipalTax) },
    { name: `Church tax (${+(b.churchRate * 100).toFixed(2)}%)`, amount: Math.round(b.churchTax) },
    { name: 'Health insurance: medical care contribution', amount: Math.round(b.medicalCare) },
    { name: 'Health insurance: daily allowance contribution', amount: Math.round(b.dailyAllowance) },
    { name: 'YLE tax', amount: Math.round(b.yleTax) },
    { name: `Employee pension contribution (TyEL ${+(b.pensionRate * 100).toFixed(2)}%)`, amount: Math.round(b.pension) },
    { name: 'Employee unemployment insurance contribution', amount: Math.round(b.unemployment) },
  ].filter((i) => i.amount > 0);
  const totalTax = Math.max(0, incomeTax - offsets.reduce((s, x) => s + x.amount, 0) + levies.reduce((s, x) => s + x.amount, 0));
  // The cent-exact tax card, as Vero would set it.
  const cents = fiWageTax(gross, y, o, 'cents');
  return {
    country: 'FI', currency: 'EUR', taxYear: y.taxYear, gross: g, taxable, incomeTax, offsets, levies, totalTax, takeHome: g - totalTax,
    taxCardRate: fiTaxCardRate(cents.taxCardTotal, g), taxCardWithheld: cents.taxCardTotal,
    separatelyWithheld: round2(cents.pension + cents.unemployment),
    municipalRate: b.municipalRate, churchRate: b.churchRate,
  };
}

function fiCapitalYear(taxYear?: string): FiCapitalYear | undefined {
  if (taxYear) return FI.capitalIncomeYears.find((y) => y.taxYear === taxYear);
  const today = localToday('Europe/Helsinki');
  return FI.capitalIncomeYears.find((y) => y.effectiveFrom <= today) ?? FI.capitalIncomeYears[FI.capitalIncomeYears.length - 1];
}
/** Extra capital income tax one disposal causes, in Finland (TVL 46, 48, 50, 124 §). */
function estimateFinnishGain(i: {
  proceeds: number; acquisitionCost: number; saleExpenses: number; yearsHeld?: number;
  otherCapitalIncome: number; capitalLosses: number; totalProceedsThisYear: number; taxYear?: string;
}) {
  const y = fiCapitalYear(i.taxYear);
  if (!y) return null;
  const long = (i.yearsHeld ?? 0) >= y.deemedCost.longYears;
  const deemedCostRate = long ? y.deemedCost.longRate : y.deemedCost.rate;
  const actual = i.acquisitionCost + i.saleExpenses;
  const deemed = i.proceeds * deemedCostRate;
  const method: 'actual' | 'deemed' = actual >= deemed ? 'actual' : 'deemed';
  const costDeducted = Math.max(actual, deemed);
  const gain = Math.max(0, i.proceeds - costDeducted);
  const loss = Math.max(0, actual - i.proceeds);
  const smallDisposalsExempt = i.totalProceedsThisYear <= y.smallDisposalsThreshold;
  const lossDeductible = loss > 0 && !(smallDisposalsExempt && i.acquisitionCost <= y.smallDisposalsThreshold);
  const lossesApplied = smallDisposalsExempt ? 0 : Math.min(i.capitalLosses, gain);
  const taxableGain = smallDisposalsExempt ? 0 : gain - lossesApplied;
  const tax = (x: number) => Math.min(Math.max(0, x), y.threshold) * y.rate + Math.max(0, x - y.threshold) * y.higherRate;
  const cgt = tax(i.otherCapitalIncome + taxableGain) - tax(i.otherCapitalIncome);
  const notes: string[] = [];
  if (method === 'deemed') notes.push(`The deemed acquisition cost (${deemedCostRate * 100}% of the sale price${long ? `, held ${y.deemedCost.longYears} years or more` : ''}) beat the actual cost, so it was used.`);
  if (i.yearsHeld === undefined && method === 'deemed') notes.push(`Assumed held under ${y.deemedCost.longYears} years; ${y.deemedCost.longYears}+ years raises the deemed cost to ${y.deemedCost.longRate * 100}%.`);
  if (smallDisposalsExempt && gain > 0) notes.push(`Tax-free: the year's sale prices total ${fmt(i.totalProceedsThisYear)} €, within the ${y.smallDisposalsThreshold} € small-disposals rule.`);
  if (loss > 0) {
    notes.push(lossDeductible
      ? `A loss of ${fmt(loss)} €: deductible from this year's capital gains and then other capital income, and carried forward ${y.lossCarryForwardYears} years.`
      : `A loss of ${fmt(loss)} € that is not deductible, because the year's sale prices and acquisition costs are both within ${y.smallDisposalsThreshold} €.`);
  }
  if (taxableGain > 0 && i.otherCapitalIncome + taxableGain > y.threshold) notes.push(`Capital income above ${fmt(y.threshold)} € is taxed at ${y.higherRate * 100}% instead of ${y.rate * 100}%.`);
  return { y, method, deemedCostRate, costDeducted, gain, loss, lossDeductible, smallDisposalsExempt, lossesApplied, taxableGain, cgt: round2(cgt), notes };
}

/** Provenance for a Finnish calculator answer: the instrument that set the
 *  figures, dated when they were checked — not the VAT row's citation. */
function fiProv(year: { citationDate: string; sources: FiSource[] }, primary: number) {
  const s = year.sources[primary] ?? year.sources[0]!;
  return {
    source: `Verohallinto / Finlex — ${year.sources.map((x) => x.instrument).join('; ')}`,
    dataVerifiedOn: year.citationDate,
    mayBeStale: isStale(year.citationDate),
    disclaimer: DISCLAIMER,
    sourceUrl: s.url,
  };
}

// Every tool is a pure, read-only calculation over the same verified dataset —
// the annotations below say so once, and each description then spends its words
// on what annotations can't carry: when to pick THIS tool over its siblings,
// coverage limits, and how it degrades (per Glama's TDQS rubric).
const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false, // fixed vendored dataset — no live/external calls
};

// Provenance fields shared by every structured result (and their schema), so
// agents consuming structuredContent still get the source + freshness contract.
const PROVENANCE_PROPS = {
  source: { type: 'string', description: "The national tax authority the figures were verified against (e.g. 'ATO — ato.gov.au')" },
  dataVerifiedOn: { type: 'string', description: 'ISO date the rate data was last confirmed against the authority' },
  mayBeStale: { type: 'boolean', description: 'True once the verification date is over a year old — re-confirm with the authority' },
  disclaimer: { type: 'string', description: 'General-information note that must accompany any figure shown to a person' },
  sourceUrl: { type: 'string', description: "https link to the authority page the rate was verified against. Present only on rate answers backed by a verified ledger row — absent (never empty) otherwise, so its presence is itself the claim" },
} as const;
const PROVENANCE_REQUIRED = ['source', 'dataVerifiedOn', 'mayBeStale', 'disclaimer'];

/** The optional relatedFact block (see withRelatedFact) — same shape on every tool. */
const relatedFactOut = (topic: FactTopic) => ({
  type: 'object',
  description: `One sourced background fact about the country's ${TOPIC_WORDS[topic]}; the figures do not depend on it. Absent when no sourced fact fits.`,
  properties: {
    kind: { type: 'string', enum: ['origin', 'story', 'anniversary'], description: "'origin' = when the tax began and what it replaced; 'anniversary' = the same, on the anniversary of its start date; 'story' = a dated story from the facts corpus" },
    topic: { type: 'string', enum: [...FACT_TOPICS], description: 'Which tax the fact is about' },
    country: { type: 'string', description: '2-letter ISO code of the country the fact is about' },
    fact: { type: 'string', description: 'The fact, in one or two sentences' },
    detail: { type: 'string', description: 'Longer supporting detail, when the corpus has it' },
    sourceName: { type: 'string', description: 'Who the fact is sourced to' },
    sourceUrl: { type: 'string', description: 'Link to that source — always present' },
    verifiedDate: { type: 'string', description: 'ISO date the fact was last checked against its source, when recorded' },
    context: { type: 'string', enum: ['national'], description: 'Present on a state or provincial answer: the fact is about the country as a whole' },
    more: { type: 'string', enum: ['tax_facts'], description: 'The tool that returns the full sourced fact set for this country' },
  },
  required: ['kind', 'topic', 'country', 'fact', 'sourceName', 'sourceUrl', 'more'],
  additionalProperties: false,
});
const RELATED_FACT_SENTENCE = ' Results may include one sourced background fact (relatedFact); the figures do not depend on it.';

const ISO_COUNTRY = { type: 'string', pattern: '^[A-Za-z]{2}$', minLength: 2, maxLength: 2 } as const;

/** Sub-national sales tax: which countries, and an example per country. */
const SUBNATIONAL_LINE = SUBNATIONAL_COUNTRIES.map((c) => `${c} (${subnationalFor(c).length} ${c === 'US' ? 'states incl. DC' : 'provinces and territories'})`).join(', ');
const REGION_ARG = {
  type: 'string', pattern: '^[A-Za-z]{2}$', minLength: 2, maxLength: 2,
  description: `Optional state or province code, for sub-national sales tax. Held for ${SUBNATIONAL_LINE}. E.g. 'ON' (Ontario) with country CA, or 'CA' (California) with country US. Answered from that state's or province's own cited rate; US figures are the state rate only — local sales taxes are not included.`,
  examples: ['ON', 'CA', 'NY'],
} as const;
const REGION_OUT = {
  type: 'object',
  description: 'Present only when region was passed: the state or provincial sales tax, with its OWN source and date',
  properties: {
    code: { type: 'string', description: 'State or province code' },
    name: { type: 'string', description: 'What applies there, in a sentence' },
    taxName: { type: 'string', description: "The tax's name, e.g. 'Ontario HST'" },
    standardRate: { type: 'number', description: 'The state or provincial rate alone, as a fraction' },
    combinedRate: { type: 'number', description: 'What a buyer pays in total: in Canada the provincial rate plus the 5% GST (or the single HST); in the US the state rate (local taxes not included)' },
    effectiveFrom: { type: 'string', description: 'ISO date the rate took effect' },
    source: { type: 'string', description: "Authority the regional rate was verified against — says 'not verified' when it was not" },
    dataVerifiedOn: { type: 'string', description: 'ISO date the regional rate was last checked' },
    mayBeStale: { type: 'boolean', description: 'True when that date is over a year old, or the rate is unverified' },
    sourceUrl: { type: 'string', description: 'https link to the authority page — present only for verified rates' },
  },
  required: ['code', 'name', 'taxName', 'standardRate', 'combinedRate', 'effectiveFrom', 'source', 'dataVerifiedOn', 'mayBeStale'],
  additionalProperties: false,
} as const;
const INCOME_REGION_LINE = COV.income.filter((x) => x.regions.length).map((x) => `${x.code}: ${x.regions.length === 1 ? x.regions[0]!.code + ' (' + x.regions[0]!.name + ')' : x.regions.length + ' regions, e.g. ' + x.regions.slice(0, 3).map((r) => r.code).join(', ')}`).join('; ');
/** FI is in the engine's CGT coverage and also has the local port; the set keeps it once. */
const CGT_ENUM = [...new Set([...CGT_CODES, 'FI'])].sort();

const TOOLS = [
  {
    name: 'tax_rate_as_of',
    title: 'Tax rate on a date',
    description:
      "Look up the GST/VAT standard rate that applied in a country ON A GIVEN DATE, rather than today's rate. " +
      'Use it when reconciling or amending a past transaction, invoice or return — several countries changed rate recently (Estonia twice since 2024, Finland, Kazakhstan, Russia, Romania, Slovakia, Ghana, Israel, Ecuador), so the rate today is not the rate that applied then. ' +
      'For the current rate use tax_rate_lookup. The answer states plainly whether a real dated change backs it or whether only the present rate is on record.' + RELATED_FACT_SENTENCE,
    annotations: { ...READ_ONLY_ANNOTATIONS, title: 'Tax rate on a date' },
    inputSchema: {
      type: 'object',
      properties: {
        country: { ...ISO_COUNTRY, description: '2-letter ISO country code, e.g. FI, EE, KZ' },
        date: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$', description: "The date to resolve the rate for, as YYYY-MM-DD, e.g. '2024-06-30'", examples: ['2024-06-30'] },
      },
      required: ['country', 'date'],
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        country: { type: 'string', description: 'Country the rate applies to' },
        date: { type: 'string', description: 'The date resolved' },
        standardRate: { type: 'number', description: 'Standard rate in force on that date, as a fraction (0.24 = 24%)' },
        standardRateDisplay: { type: 'string', description: 'The same rate formatted for reading' },
        effectiveFrom: { type: 'string', description: 'ISO date the dated record that answered took effect. A new record can open without the standard rate moving (a reduced-rate change, or a new instrument restating the same rate), so for when THIS rate took effect read rateSince' },
        effectiveTo: { type: ['string', 'null'], description: 'ISO date that record closed, or null if it is still open' },
        rateSince: { type: 'string', description: 'ISO date this standard rate took effect — the start of the unbroken run at this rate, which can be earlier than effectiveFrom' },
        rateUntil: { type: ['string', 'null'], description: 'ISO date this standard rate stops applying, or null when no change is on record' },
        isCurrent: { type: 'boolean', description: 'True when this is also the rate in force today' },
        datedChange: { type: 'boolean', description: 'True when a real recorded rate change backs this answer. FALSE means only the present rate is on record for this country, so an earlier change would not be visible here.' },
        relatedFact: relatedFactOut('gst'),
        ...PROVENANCE_PROPS,
      },
      required: ['country', 'date', 'standardRate', 'standardRateDisplay', 'effectiveFrom', 'effectiveTo', 'rateSince', 'rateUntil', 'isCurrent', 'datedChange', ...PROVENANCE_REQUIRED],
      additionalProperties: false,
    },
  },
  {
    name: 'tax_rate_lookup',
    title: 'Tax rate lookup',
    description:
      `Look up one country's headline tax rates: GST/VAT standard and reduced rates, top personal income tax rate, and company tax rate — national rates for ${ROWS.length} countries, plus state and provincial sales tax for ${SUBNATIONAL_COUNTRIES.join(' and ')} when you pass region. ` +
      'Use it for a single country; to see several countries side by side use compare_countries, and to apply GST/VAT to an amount use compute_gst_vat. ' +
      'Rates come from a fixed dataset verified against the national tax authority — every answer names its source and verification date, and an unsupported country returns a clear error rather than a guess.' + RELATED_FACT_SENTENCE,
    annotations: { ...READ_ONLY_ANNOTATIONS, title: 'Tax rate lookup' },
    inputSchema: {
      type: 'object',
      properties: {
        country: { ...ISO_COUNTRY, description: '2-letter ISO 3166-1 code of the country to look up (case-insensitive)', examples: ['AU', 'GB', 'DE'] },
        region: REGION_ARG,
      },
      required: ['country'],
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        country: { type: 'string', description: 'Country name' },
        code: { type: 'string', description: '2-letter ISO country code' },
        taxFamily: { type: 'string', description: "Consumption-tax family, e.g. 'GST', 'VAT' or a non-VAT system like retail sales tax" },
        taxLocalName: { type: 'string', description: "The tax's local name, e.g. 'GST', 'USt'" },
        standardRate: { type: 'number', description: 'Standard consumption-tax rate as a fraction (0.1 = 10%)' },
        standardRateDisplay: { type: 'string', description: 'Standard rate formatted for display' },
        reducedRates: { type: 'array', items: { type: 'number' }, description: 'Reduced rates as fractions; empty when none' },
        incomeTopRate: { type: 'string', description: 'Top personal income tax rate (display string; may note surcharges)' },
        companyRate: { type: 'string', description: 'Headline company tax rate (display string)' },
        region: REGION_OUT,
        relatedFact: relatedFactOut('gst'),
        ...PROVENANCE_PROPS,
      },
      required: ['country', 'code', 'taxFamily', 'taxLocalName', 'standardRate', 'standardRateDisplay', 'reducedRates', 'incomeTopRate', 'companyRate', ...PROVENANCE_REQUIRED],
      additionalProperties: false,
    },
  },
  {
    name: 'compute_gst_vat',
    title: 'GST/VAT calculator',
    description:
      "Add or remove a country's GST/VAT — or its other national consumption tax, such as Japan's consumption tax or Malaysia's SST — on a monetary amount, returning the net / tax / gross split. " +
      'Use it to convert between tax-exclusive and tax-inclusive prices (invoices, quotes, receipts); for the rates themselves use tax_rate_lookup. ' +
      `Pure arithmetic on the current standard rate, rounded to 2 decimals, in the local currency. Pass region for a state or provincial rate (${SUBNATIONAL_COUNTRIES.join(', ')}): in Canada that is GST plus the provincial tax, in the US the state sales tax. A country with no national rate (the US without a region, or a country with no consumption tax) returns an explanatory error instead of a wrong number.` + RELATED_FACT_SENTENCE,
    annotations: { ...READ_ONLY_ANNOTATIONS, title: 'GST/VAT calculator' },
    inputSchema: {
      type: 'object',
      properties: {
        country: { ...ISO_COUNTRY, description: '2-letter ISO 3166-1 code of the country whose GST/VAT rate applies (case-insensitive)', examples: ['AU', 'GB'] },
        amount: { type: 'number', minimum: 0, description: 'The monetary amount in the local currency — tax-exclusive when mode=add, tax-inclusive when mode=remove' },
        mode: { type: 'string', enum: ['add', 'remove'], default: 'add', description: "'add' puts tax on top of a net amount; 'remove' extracts the tax already inside a gross amount" },
        region: REGION_ARG,
      },
      required: ['country', 'amount'],
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        country: { type: 'string', description: 'Country name' },
        code: { type: 'string', description: '2-letter ISO country code' },
        taxLocalName: { type: 'string', description: "The tax's local name, e.g. 'GST', 'VAT'" },
        rate: { type: 'number', description: 'Standard rate applied, as a fraction' },
        mode: { type: 'string', enum: ['add', 'remove'], description: 'Which conversion was performed' },
        net: { type: 'number', description: 'Amount before tax (local currency, 2 dp)' },
        tax: { type: 'number', description: 'The GST/VAT portion (local currency, 2 dp)' },
        gross: { type: 'number', description: 'Amount including tax (local currency, 2 dp)' },
        region: { type: 'string', description: 'State or province whose rate was applied — present only when region was passed' },
        regionName: { type: 'string', description: 'What applies in that region, in a sentence' },
        relatedFact: relatedFactOut('gst'),
        ...PROVENANCE_PROPS,
      },
      required: ['country', 'code', 'taxLocalName', 'rate', 'mode', 'net', 'tax', 'gross', ...PROVENANCE_REQUIRED],
      additionalProperties: false,
    },
  },
  {
    name: 'compare_countries',
    title: 'Compare countries',
    description:
      'Compare headline tax rates — GST/VAT, top personal income tax and company tax — across several countries at once. ' +
      "Use it to shortlist or contrast jurisdictions (relocation, expansion, pricing); for one country's full detail use tax_rate_lookup, and to apply a rate to an amount use compute_gst_vat. " +
      `Pass income to add, per country, the income_tax_estimate result for that income (income tax, total tax, take-home, average rate, with its own source). The same number is read in each country's own currency and is not converted between currencies. Income tax is estimated for ${INCOME_CODES.length} countries; any other row reports 'not covered' for that part and still shows its headline rates. ` +
      'Codes the dataset does not cover are reported back in unmatchedCodes rather than silently dropped; every matched row cites its national tax authority.' + RELATED_FACT_SENTENCE,
    annotations: { ...READ_ONLY_ANNOTATIONS, title: 'Compare countries' },
    inputSchema: {
      type: 'object',
      properties: {
        countries: {
          type: 'array',
          items: { ...ISO_COUNTRY, description: '2-letter ISO 3166-1 country code (case-insensitive)' },
          minItems: 1,
          maxItems: 60,
          description: 'Countries to compare — two or more makes a meaningful comparison',
          examples: [['AU', 'GB', 'SG']],
        },
        income: {
          type: 'number', minimum: 0,
          description: "Optional gross annual income, before tax. The same number is applied in EACH country's own local currency — it is NOT converted (120000 means AUD 120,000 in AU, GBP 120,000 in GB and SGD 120,000 in SG). When given, each row adds an income-tax estimate for that income",
          examples: [120000],
        },
        taxYear: {
          type: 'string',
          description: "Optional, only with income: the tax-year label passed to the income-tax estimate for every country, e.g. '2025-26' (AU/NZ/GB/IN) or '2026' (calendar-year countries). Labels differ by country; a country without that year reports the years it has instead of a figure. Omit for each country's current tax year",
        },
      },
      required: ['countries'],
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        rows: {
          type: 'array',
          description: 'One row per matched country',
          items: {
            type: 'object',
            properties: {
              country: { type: 'string', description: 'Country name' },
              code: { type: 'string', description: '2-letter ISO country code' },
              taxLocalName: { type: 'string', description: 'Local consumption-tax name' },
              standardRateDisplay: { type: 'string', description: 'GST/VAT standard rate (display string)' },
              incomeTopRate: { type: 'string', description: 'Top personal income tax rate (display string)' },
              companyRate: { type: 'string', description: 'Headline company tax rate (display string)' },
              source: { type: 'string', description: "Authority this country's GST/VAT rate was verified against — says 'citation pending — not verified' when it was not" },
              dataVerifiedOn: { type: 'string', description: "ISO date this country's rate was last confirmed against the authority" },
              mayBeStale: { type: 'boolean', description: 'True when that date is over a year old, or the row is unverified' },
              sourceUrl: { type: 'string', description: 'https link to the authority page for the GST/VAT rate — present only for verified rows' },
              incomeTaxEstimate: {
                type: 'object',
                description: "Present only when income was passed: income_tax_estimate's result for this country, in this country's own currency",
                properties: {
                  status: { type: 'string', enum: ['computed', 'not-covered', 'unavailable'], description: "'computed' = figures below; 'not-covered' = income tax is not estimated for this country; 'unavailable' = covered, but not for these inputs (reason says why)" },
                  reason: { type: 'string', description: 'Why there is no figure (not-covered / unavailable only)' },
                  currency: { type: 'string', description: 'Currency of every monetary field' },
                  taxYear: { type: 'string', description: 'Tax year the brackets belong to' },
                  gross: { type: 'number', description: 'Gross annual income used' },
                  incomeTax: { type: 'number', description: 'Income tax before levies and offsets' },
                  totalTax: { type: 'number', description: 'Total tax after levies and offsets' },
                  takeHome: { type: 'number', description: 'Gross minus total tax' },
                  averageRate: { type: 'number', description: 'Total tax over gross, as a fraction' },
                  assumptions: { type: 'array', items: { type: 'string' }, description: 'Assumptions the figures depend on' },
                  source: { type: 'string', description: "The income-tax source for this country — says 'not verified' when it was not" },
                  dataVerifiedOn: { type: 'string', description: 'ISO date that source was last checked' },
                  mayBeStale: { type: 'boolean', description: 'True when that date is over a year old, or the source is unverified' },
                  sourceUrl: { type: 'string', description: 'https link to the income-tax source — present only when verified' },
                },
                required: ['status'],
                additionalProperties: false,
              },
            },
            required: ['country', 'code', 'taxLocalName', 'standardRateDisplay', 'incomeTopRate', 'companyRate', 'source'],
            additionalProperties: false,
          },
        },
        unmatchedCodes: { type: 'array', items: { type: 'string' }, description: 'Requested codes with no data — nothing was guessed for these' },
        relatedFact: relatedFactOut('gst'),
        ...PROVENANCE_PROPS,
      },
      required: ['rows', 'unmatchedCodes', ...PROVENANCE_REQUIRED],
      additionalProperties: false,
    },
  },
  {
    name: 'income_tax_estimate',
    title: 'Income tax estimate',
    description:
      `Estimate personal income tax and take-home pay from gross annual income for ${INCOME_CODES.length} countries, using the engine's effective-dated brackets with each country's own levies, offsets and social contributions as its scheme defines them. ` +
      `Covered: ${INCOME_CODES.join(', ')}. Any other country returns 'not covered' rather than a guess; its headline rates live in tax_rate_lookup. ` +
      `Pass region for a state, province or nation where the scheme has one (${INCOME_REGION_LINE}); without it the answer is national only and says so in its assumptions. ` +
      "For Finland pass `municipality` (Finnish or Swedish name, e.g. 'Tampere' or 'Helsingfors') for that municipality's own rate — otherwise the national average is used and the answer says so — plus `church` for a parish member and `age` where it changes the contributions; Finland also returns the tax-card rate (veroprosentti). " +
      'The figure is for EMPLOYMENT income (salary or wages) wherever a country applies an employee-only item — India\'s salary standard deduction, UK Class 1 National Insurance, US FICA — and the first assumption says so. For freelance or self-employed profit pass incomeType "self-employed": India and the UK compute it, countries where it is taxed the same answer it, and the rest refuse with what differs rather than return a salaried figure. ' +
      'This is a resident-individual estimate, not a filing calculation: relay the assumptions it returns. Each answer cites the income-tax source and date for that country — not the GST/VAT one. For AU HELP/HECS use student_loan_repayment.' + RELATED_FACT_SENTENCE,
    annotations: { ...READ_ONLY_ANNOTATIONS, title: 'Income tax estimate' },
    inputSchema: {
      type: 'object',
      properties: {
        country: { type: 'string', enum: INCOME_CODES, description: '2-letter ISO code of a covered country (upper case)' },
        income: { type: 'number', minimum: 0, description: 'Gross annual income in local currency, before tax' },
        taxYear: { type: 'string', description: "Tax year as people write it, e.g. '2026-27' or '2026/27' (AU/NZ/GB/IN), '2026' (calendar-year countries), 'YA 2027' (Singapore), 'Tax Year 2027' (Pakistan, which names a year by its end); omit for the current tax year. A year not on file is refused with the years on file" },
        region: { type: 'string', maxLength: 8, description: `Optional state, province or nation code, where the country's scheme has one: ${INCOME_REGION_LINE}` },
        incomeType: { type: 'string', enum: ['employment', 'self-employed'], description: 'What the income is: "employment" (salary or wages, the default) or "self-employed" (freelance or sole-trader profit after business expenses). Countries that do not model self-employed income refuse it with what differs instead of returning the employment figure' },
        municipality: { type: 'string', maxLength: 60, description: "Finland only: the municipality (kunta) of residence on 31 December of the previous year, in Finnish or Swedish, e.g. 'Helsinki', 'Espoo', 'Tampere', 'Åbo'. Sets the municipal and parish tax rates; omit to use the national average municipal rate" },
        church: { type: 'string', enum: ['none', 'evangelical-lutheran', 'orthodox'], default: 'none', description: "Finland only: parish membership, for church tax. Needs `municipality`, because each parish sets its own rate" },
        age: { type: 'integer', minimum: 15, maximum: 100, description: 'Finland only: age at the end of the tax year. Changes the employee pension and unemployment contributions and, from 66, the earned-income credit; omit to assume a working age (18–64 from 2026, when the 53–62 pension surcharge ended; 18–52 for 2025)' },
      },
      required: ['country', 'income'],
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        country: { type: 'string', description: 'Country estimated (2-letter ISO code)' },
        currency: { type: 'string', description: 'Currency of every monetary field' },
        taxYear: { type: 'string', description: 'Tax year the brackets belong to' },
        region: { type: 'string', description: 'State, province or nation whose tax was included — present only when region was passed' },
        gross: { type: 'number', description: 'Gross annual income used' },
        taxable: { type: 'number', description: 'Income after any pre-band deduction (UK personal allowance, IN standard deduction, US standard deduction)' },
        incomeTax: { type: 'number', description: 'Income tax before levies and offsets' },
        medicareLevy: { type: 'number', description: 'Kept for compatibility: AU Medicare levy only, 0 for every other country. See `levies` for the general figure.' },
        lito: { type: 'number', description: 'Kept for compatibility: AU Low Income Tax Offset only, 0 for every other country. See `offsets` for the general figure.' },
        offsets: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' }, amount: { type: 'number' } }, required: ['name', 'amount'] }, description: 'Credits that reduced the tax, by name — empty array when none apply' },
        levies: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' }, amount: { type: 'number' } }, required: ['name', 'amount'] }, description: 'Charges on top of the offset tax, by name (social contributions, regional tax) — empty array when none apply' },
        totalTax: { type: 'number', description: 'Total tax after levies and offsets' },
        takeHome: { type: 'number', description: 'Gross minus total tax' },
        marginalRate: { type: 'number', description: 'Marginal rate on the next unit of income, as a fraction' },
        averageRate: { type: 'number', description: 'Total tax over gross, as a fraction' },
        // Finland only. Absent for every other country.
        municipality: { type: 'string', description: 'Finland: the municipality whose rates were used, or "national average"' },
        municipalRate: { type: 'number', description: 'Finland: municipal income-tax rate applied, as a fraction' },
        churchRate: { type: 'number', description: 'Finland: church-tax rate applied, as a fraction (0 for a non-member)' },
        taxCardRate: { type: 'number', description: 'Finland: the withholding percentage (veroprosentti) Vero would put on the tax card — rounded up to the next half point. Employee pension and unemployment contributions are withheld on top of it' },
        taxCardWithheld: { type: 'number', description: 'Finland: the tax the tax card covers for the year, to the cent (state, municipal, church, health insurance and YLE tax, less the credit)' },
        separatelyWithheld: { type: 'number', description: 'Finland: employee pension and unemployment contributions for the year, to the cent — withheld by the employer on top of the tax card' },
        incomeBasis: { type: 'string', enum: ['employment', 'self-employed', 'any'], description: 'What income the figure was computed for: employment (employee-only items applied), self-employed, or any (nothing depends on the income type). The first assumption says the same in words' },
        assumptions: { type: 'array', items: { type: 'string' }, description: 'Assumptions the figures depend on — relay them with the numbers; the first is always the income basis' },
        relatedFact: relatedFactOut('income'),
        ...PROVENANCE_PROPS,
      },
      required: ['country', 'currency', 'taxYear', 'gross', 'taxable', 'incomeTax', 'medicareLevy', 'lito', 'offsets', 'levies', 'totalTax', 'takeHome', ...PROVENANCE_REQUIRED],
      additionalProperties: false,
    },
  },
  {
    name: 'company_tax_estimate',
    title: 'Company tax estimate',
    description:
      `Estimate company/corporate income tax on an annual profit at the headline rate for ${COMPANY_CODES.length} countries (${COUNTS.companyTax.verified} verified against the national authority; the rest are indicative OECD headline rates, and the answer says "not verified — confirm with" the authority). ` +
      'Use it for company profit questions; individuals belong to income_tax_estimate. ' +
      `smallBusiness applies the small-company rate only where it covers all of the company's income (${[...SMALL_RATE_COVERS_ALL_INCOME].join(', ')}); where the reduced rate is a profit band (UK small profits, the Canadian small-business deduction and similar) it is noted, not applied. ` +
      'Headline-rate arithmetic only: state and provincial tax, surcharges and marginal relief are named in the note, not computed. Each answer cites the company-tax source and date — not the GST/VAT one. A negative profit returns an explanation (losses carry forward), never a negative tax; a country not covered says so.' + RELATED_FACT_SENTENCE,
    annotations: { ...READ_ONLY_ANNOTATIONS, title: 'Company tax estimate' },
    inputSchema: {
      type: 'object',
      properties: {
        country: { type: 'string', enum: COMPANY_CODES, description: '2-letter ISO code of a covered country (upper case)' },
        profit: { type: 'number', description: 'Annual taxable profit in local currency; a negative value (a loss) returns an explanatory message instead of tax' },
        smallBusiness: { type: 'boolean', default: false, description: `Apply the small-company rate — honoured only where it covers all income (${[...SMALL_RATE_COVERS_ALL_INCOME].join(', ')}); elsewhere the reduced rate is noted instead` },
      },
      required: ['country', 'profit'],
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        country: { type: 'string', description: 'Country estimated (2-letter ISO code)' },
        taxLabel: { type: 'string', description: "The country's name for the tax, e.g. 'Corporation Tax'" },
        rateApplied: { type: 'number', description: 'Rate actually applied, as a fraction' },
        standardRate: { type: 'number', description: 'The standard (headline) rate, as a fraction' },
        smallCompanyRate: { type: 'number', description: 'The small-company rate on file, when there is one' },
        usedSmallRate: { type: 'boolean', description: 'Whether the small-company rate was applied' },
        tax: { type: 'number', description: 'Company tax on the profit (local currency, rounded)' },
        afterTax: { type: 'number', description: 'Profit after tax' },
        note: { type: 'string', description: 'What the headline calculation excludes (state/provincial tax, surcharge/cess, marginal relief …)' },
        effectiveFrom: { type: 'string', description: 'ISO date the rate set in use took effect' },
        relatedFact: relatedFactOut('company'),
        ...PROVENANCE_PROPS,
      },
      required: ['country', 'taxLabel', 'rateApplied', 'tax', 'afterTax', 'note', ...PROVENANCE_REQUIRED],
      additionalProperties: false,
    },
  },
  {
    name: 'cgt_estimate',
    title: 'Capital gains estimate',
    description:
      `Estimate capital gains tax on one sale of shares or property by a resident individual, for ${CGT_ENUM.length} countries (${CGT_ENUM.join(', ')}). ` +
      "Where the country's rule can be computed the answer is a figure; where it depends on facts the engine cannot model, the answer is the rule itself (rate, holding period, annual exemption, main residence) with the reason — never a borrowed number. Any other country returns 'not covered'. " +
      'Pass income (other taxable income for the year) where the gain is taxed at marginal rates, and heldMoreThan12Months or holdingMonths where the holding period matters (the Australian 50% discount, the US long-term rate). capitalLosses apply before any discount. ' +
      'Finland (FI) adds its own detail: the better of the actual cost or the deemed acquisition cost (hankintameno-olettama: 20% of the price, 40% after 10 years), the 1 000 € small-disposals rule and 30%/34% capital income tax — pass yearsHeld, and otherCapitalIncome if there is any; costBase may be omitted there. ' +
      'Each answer cites the capital-gains source and date for that country — not the GST/VAT one. For pay without an asset sale use income_tax_estimate. Non-resident rules are out of scope.' + RELATED_FACT_SENTENCE,
    annotations: { ...READ_ONLY_ANNOTATIONS, title: 'Capital gains estimate' },
    inputSchema: {
      type: 'object',
      properties: {
        country: { type: 'string', enum: CGT_ENUM, default: 'AU', description: '2-letter ISO code of a covered country (upper case); defaults to AU' },
        asset: { type: 'string', enum: ['shares', 'property'], default: 'shares', description: "What was sold: 'shares' (shares and funds) or 'property' (real estate). Rules differ by asset in many countries" },
        income: { type: 'number', minimum: 0, description: 'Other taxable income for the year, in local currency — sets the marginal rate where the gain is taxed as income (e.g. AU, US short-term). Required where the rule needs it; the answer says so' },
        proceeds: { type: 'number', minimum: 0, description: 'Sale price of the asset, in local currency' },
        costBase: { type: 'number', minimum: 0, description: 'What the asset cost, in local currency, including eligible incidental costs. Required except for FI, where omitting it uses the deemed acquisition cost (pass FI buying and selling costs as saleExpenses)' },
        capitalLosses: { type: 'number', minimum: 0, default: 0, description: 'Capital losses to offset — applied before any discount; FI: from this year or carried forward (five years)' },
        heldMoreThan12Months: { type: 'boolean', description: 'True when the asset was held at least 12 months (e.g. the AU 50% discount, the US long-term rate). Shorthand for holdingMonths: true = 12, false = 0' },
        holdingMonths: { type: 'integer', minimum: 0, description: 'Whole months the asset was held; overrides heldMoreThan12Months' },
        yearsHeld: { type: 'number', minimum: 0, description: 'FI: whole years owned — 10 or more raises the deemed acquisition cost from 20% to 40% of the price' },
        saleExpenses: { type: 'number', minimum: 0, default: 0, description: 'FI: brokerage, fees and other costs of buying and selling' },
        otherCapitalIncome: { type: 'number', minimum: 0, default: 0, description: 'FI: other capital income this year (dividends, rent, other gains) — decides how much of the gain falls above the 30 000 € threshold' },
        totalProceedsThisYear: { type: 'number', minimum: 0, description: "FI: the year's total sale prices, this sale included, for the 1 000 € small-disposals rule; omit when this is the only sale" },
        taxYear: { type: 'string', pattern: '^\\d{4}$', description: "FI: calendar tax year like '2026'; omit for the current year" },
      },
      required: ['proceeds'],
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        country: { type: 'string', description: 'Country estimated (2-letter ISO code)' },
        status: { type: 'string', enum: ['computed', 'rule-only'], description: "'computed' = a figure; 'rule-only' = the rule text and the reason no figure is given (cgtPayable and taxableGain are then null)" },
        taxYear: { type: ['string', 'null'], description: 'Tax year whose rules were used, when the rule is year-based' },
        currency: { type: 'string', description: 'Currency of every monetary field' },
        grossGain: { type: ['number', 'null'], description: 'Proceeds minus cost (FI: minus the larger of actual or deemed cost). Floored at 0, local currency' },
        lossOffset: { type: ['number', 'null'], description: 'Capital losses actually applied' },
        exemptionApplied: { type: ['number', 'null'], description: 'Annual exempt amount or allowance used, where there is one' },
        discountApplied: { type: 'boolean', description: 'Whether a discount or inclusion rate reduced the taxable gain (e.g. the AU 50% discount). Always false for FI' },
        taxableGain: { type: ['number', 'null'], description: 'Gain the tax was charged on; null when rule-only' },
        cgtPayable: { type: ['number', 'null'], description: 'Extra tax caused by the gain, in local currency; null when rule-only' },
        step: { type: ['string', 'null'], description: 'Which holding-period step applied, when the rule has steps' },
        reason: { type: ['string', 'null'], description: 'Why no figure was computed (rule-only), in plain words' },
        rule: {
          type: ['object', 'null'],
          description: "The country's rule as written, for relaying — especially when status is rule-only",
          properties: { rule: { type: 'string' }, holdingPeriod: { type: 'string' }, annualExemption: { type: 'string' }, mainResidence: { type: 'string' }, notes: { type: 'string' } },
        },
        assumptions: { type: 'array', items: { type: 'string' }, description: 'Assumptions the answer depends on — relay them with the figure' },
        method: { type: 'string', enum: ['actual', 'deemed'], description: 'FI: whether the actual cost or the deemed acquisition cost was deducted' },
        costDeducted: { type: 'number', description: 'FI: the cost deducted from the price' },
        loss: { type: 'number', description: 'FI: the loss on this sale, if any (only ever from the actual cost)' },
        lossDeductible: { type: 'boolean', description: 'FI: whether that loss can be deducted' },
        smallDisposalsExempt: { type: 'boolean', description: "FI: true when the year's sale prices total 1 000 € or less, making every gain tax-free" },
        notes: { type: 'array', items: { type: 'string' }, description: 'FI: rules that decided the answer, in plain words' },
        relatedFact: relatedFactOut('cgt'),
        ...PROVENANCE_PROPS,
      },
      required: ['country', 'status', 'taxYear', 'grossGain', 'lossOffset', 'discountApplied', 'taxableGain', 'cgtPayable', ...PROVENANCE_REQUIRED],
      additionalProperties: false,
    },
  },
  {
    name: 'student_loan_repayment',
    title: 'HELP/HECS repayment',
    description:
      'Estimate the compulsory annual study or training loan repayment (HELP, HECS, VSL, SFSS, SSL, AASL) for an Australian resident from their repayment income, using the marginal system introduced in 2025-26 with effective-dated thresholds that roll over each financial year. ' +
      'Use it for "how much HELP/HECS will I repay" questions in AU; it does not cover the loan balance, indexation or voluntary repayments, and applies to Australia only. ' +
      'Repayment income is broader than taxable income — it adds back reportable super contributions, reportable fringe benefits, net investment loss and exempt foreign income; pass that combined figure.' + RELATED_FACT_SENTENCE,
    annotations: { ...READ_ONLY_ANNOTATIONS, title: 'HELP/HECS repayment' },
    inputSchema: {
      type: 'object',
      properties: {
        repaymentIncome: { type: 'number', minimum: 0, description: 'ATO repayment income in AUD (taxable income + reportable super + reportable fringe benefits + net investment loss + exempt foreign income)' },
        taxYear: { type: 'string', pattern: '^\\d{4}-\\d{2}$', description: "Financial-year label like '2025-26'; omit to use the current Australian financial year", examples: ['2025-26', '2026-27'] },
      },
      required: ['repaymentIncome'],
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        country: { type: 'string', enum: ['AU'], description: 'Always AU — this tool is Australia-only' },
        taxYear: { type: 'string', description: 'Financial year whose thresholds were used' },
        repaymentIncome: { type: 'number', description: 'Repayment income used (AUD)' },
        minThreshold: { type: 'number', description: 'Income at or below which the repayment is nil (AUD)' },
        repayment: { type: 'number', description: 'Compulsory repayment for the year (AUD)' },
        effectiveRate: { type: 'number', description: 'repayment ÷ repayment income, as a fraction' },
        relatedFact: relatedFactOut('studentloan'),
        ...PROVENANCE_PROPS,
      },
      required: ['country', 'taxYear', 'repaymentIncome', 'minThreshold', 'repayment', 'effectiveRate', ...PROVENANCE_REQUIRED],
      additionalProperties: false,
    },
  },
  {
    name: 'superannuation_estimate',
    title: 'Australian super estimate',
    description:
      'Estimate Australian superannuation for an employee: the compulsory Superannuation Guarantee contribution (12% from 2025-26), concessional (before-tax) contributions cap usage, the 15% in-fund contributions tax, and the Division 293 high-earner surcharge — all effective-dated so a future budget year is picked automatically. ' +
      'Use it for "how much super will I get / can I contribute / will I be taxed" questions in AU; it does not model fund fees, insurance, investment returns, non-concessional contributions or carry-forward caps, and applies to Australia only. ' +
      'Salary sacrifice reduces salary; a personal deductible contribution is a deduction against total assessable income. Both add to the concessional total. The Division 293 threshold is tested against taxable income plus LOW-TAX contributions — that is, concessional contributions excluding any excess over the cap, since the excess is already counted inside taxable income. ordinaryEarnings therefore counts toward the threshold; pass otherTaxableIncome only for income beyond salary, such as investment or business income.' + RELATED_FACT_SENTENCE,
    annotations: { ...READ_ONLY_ANNOTATIONS, title: 'Australian super estimate' },
    inputSchema: {
      type: 'object',
      properties: {
        ordinaryEarnings: { type: 'number', minimum: 0, description: 'Ordinary time earnings the Superannuation Guarantee applies to, in AUD (usually salary/wages)' },
        salarySacrifice: { type: 'number', minimum: 0, default: 0, description: 'Voluntary before-tax (concessional) contributions in AUD' },
        personalDeductible: { type: 'number', minimum: 0, default: 0, description: 'Personal contributions claimed as a tax deduction in AUD (also concessional)' },
        otherTaxableIncome: { type: 'number', minimum: 0, default: 0, description: 'Other taxable income in AUD — only used to test the Division 293 high-earner threshold' },
        taxYear: { type: 'string', pattern: '^\\d{4}-\\d{2}$', description: "Financial-year label like '2025-26'; omit to use the current Australian financial year", examples: ['2025-26', '2026-27'] },
      },
      required: ['ordinaryEarnings'],
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        country: { type: 'string', enum: ['AU'], description: 'Always AU — this tool is Australia-only' },
        taxYear: { type: 'string', description: 'Financial year whose parameters were used' },
        sgRate: { type: 'number', description: 'Superannuation Guarantee rate applied, as a fraction' },
        guaranteeableEarnings: { type: 'number', description: 'Earnings the SG applied to after the maximum contribution base cap (AUD)' },
        guaranteeAmount: { type: 'number', description: 'Compulsory employer SG contribution for the year (AUD)' },
        concessionalContributions: { type: 'number', description: 'SG + salary sacrifice + personal deductible, all concessional (AUD)' },
        concessionalCap: { type: 'number', description: 'Concessional contributions cap for the year (AUD)' },
        excessConcessional: { type: 'number', description: 'Concessional contributions above the cap (AUD)' },
        contributionsTax: { type: 'number', description: '15% contributions tax on concessional contributions within the cap (AUD)' },
        div293Applies: { type: 'boolean', description: 'Whether the Division 293 high-earner surcharge applies' },
        div293Tax: { type: 'number', description: 'Division 293 surcharge (extra 15%), 0 when it does not apply (AUD)' },
        // Present ONLY when there are excess contributions, which is the one
        // case where the standard cap may not be this taxpayer's cap. Relay it
        // with the figure rather than reporting the number unqualified.
        assumption: { type: 'string', description: 'A stated assumption that materially affects the figures, when one applies (e.g. no carried-forward concessional cap)' },
        relatedFact: relatedFactOut('super'),
        ...PROVENANCE_PROPS,
      },
      required: ['country', 'taxYear', 'sgRate', 'guaranteeableEarnings', 'guaranteeAmount', 'concessionalContributions', 'concessionalCap', 'excessConcessional', 'contributionsTax', 'div293Applies', 'div293Tax', ...PROVENANCE_REQUIRED],
      additionalProperties: false,
    },
  },
  {
    name: 'tax_facts',
    title: 'Tax facts',
    description:
      "Sourced facts about a country's tax system: when and why its GST/VAT was introduced, what it replaced, and memorable, true stories (court cases, elections, odd rulings) — each fact linked to its own source. " +
      'Omit country for a primer on what a consumption tax is plus famous tax stories from history. Pass topic to keep only facts about one tax (each fact lists its topics). ' +
      'Use it for background, explainers, teaching or a conversation opener; for any rate or amount use tax_rate_lookup, compute_gst_vat or the estimate tools, because facts are dated stories, not live figures. ' +
      'Countries without curated facts return the list of countries that have them rather than an invented one.',
    annotations: { ...READ_ONLY_ANNOTATIONS, title: 'Tax facts' },
    inputSchema: {
      type: 'object',
      properties: {
        country: { ...ISO_COUNTRY, description: '2-letter ISO code, e.g. AU, GB, JP. Omit for the global primer and famous tax stories', examples: ['AU', 'GB', 'JP'] },
        topic: { type: 'string', enum: [...FACT_TOPICS], description: "Optional: only facts about this tax — 'gst' (GST/VAT and other consumption taxes), 'income', 'company', 'cgt', 'super', 'studentloan' or 'general'. Omit for every fact" },
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        scope: { type: 'string', enum: ['country', 'global'], description: 'Whether these are one country’s facts or the global set' },
        country: { type: 'string', description: 'Country name (country scope only)' },
        code: { type: 'string', description: '2-letter ISO code (country scope only)' },
        originYear: { type: 'string', description: 'Year the country’s GST/VAT began, when on record' },
        replaced: { type: 'string', description: 'The tax it replaced, when on record' },
        originStory: { type: 'string', description: 'How it came to be, in a paragraph' },
        primer: { type: 'string', description: 'What a consumption tax is (global scope only)' },
        facts: {
          type: 'array',
          description: 'The facts, each with its own source. Show the source alongside any fact you repeat',
          items: {
            type: 'object',
            properties: {
              title: { type: 'string' },
              fact: { type: 'string' },
              detail: { type: 'string' },
              sourceName: { type: 'string' },
              sourceUrl: { type: 'string' },
              verifiedDate: { type: 'string', description: 'ISO date the fact was last checked against its source, when recorded' },
              topics: { type: 'array', items: { type: 'string', enum: [...FACT_TOPICS] }, description: "Which taxes the fact is about. Country facts with no recorded topic are GST/VAT facts ('gst'); global stories with none are 'general'" },
            },
            required: ['fact', 'sourceName', 'sourceUrl', 'topics'],
          },
        },
        topic: { type: 'string', enum: [...FACT_TOPICS], description: 'The topic filter applied, when one was passed' },
        countriesWithFacts: { type: 'array', items: { type: 'string' }, description: 'Every country code that has curated facts' },
        disclaimer: { type: 'string', description: 'Note that must accompany facts shown to a person' },
      },
      required: ['scope', 'facts', 'countriesWithFacts', 'disclaimer'],
      additionalProperties: false,
    },
  },
];

/** A tool outcome: prose for the model to read, structured data matching the
 *  tool's outputSchema for programmatic consumers, or a correctable error
 *  (isError → the agent can fix its arguments and retry). */
interface ToolResult { text: string; structured?: Record<string, unknown>; isError?: boolean }
const toolError = (text: string): ToolResult => ({ text, isError: true });

/**
 * compare_countries' income column: income_tax_estimate's own result for one
 * country, cut down to the comparison fields. It calls the tool itself (not a
 * copy of its maths), so a figure here always equals what income_tax_estimate
 * returns for the same country, income and tax year.
 */
function compareIncome(code: string, income: number, taxYear?: string): Record<string, unknown> {
  if (!INCOME_CODES.includes(code)) {
    return { status: 'not-covered', reason: `Income tax is not estimated for ${countryName(code)}; its headline rates are shown.` };
  }
  const r = callToolInner('income_tax_estimate', { country: code, income, ...(taxYear ? { taxYear } : {}) });
  const s = r.structured as Record<string, any> | undefined;
  if (r.isError || !s) return { status: 'unavailable', reason: r.text };
  // Finland's local port does not return averageRate; derive it the way the engine defines it.
  const averageRate = typeof s.averageRate === 'number' ? s.averageRate : s.gross > 0 ? Math.round((s.totalTax / s.gross) * 10000) / 10000 : 0;
  return {
    status: 'computed', currency: s.currency, taxYear: s.taxYear, gross: s.gross,
    incomeTax: s.incomeTax, totalTax: s.totalTax, takeHome: s.takeHome, averageRate,
    ...(Array.isArray(s.assumptions) && s.assumptions.length ? { assumptions: s.assumptions } : {}),
    source: s.source, dataVerifiedOn: s.dataVerifiedOn, mayBeStale: s.mayBeStale,
    ...(s.sourceUrl ? { sourceUrl: s.sourceUrl } : {}),
  };
}
/** The one text line under a compare row that carries its income estimate. */
function compareIncomeLine(e: Record<string, any>, income: number): string {
  if (e.status === 'not-covered') return `   income tax on ${fmt(income)}: not covered — headline rates only`;
  if (e.status === 'unavailable') return `   income tax on ${fmt(income)}: no figure — ${e.reason}`;
  return `   income tax on ${fmt(e.gross)} ${e.currency} (${e.taxYear}): income tax ${fmt(e.incomeTax)}, total tax ${fmt(e.totalTax)}, take-home ${fmt(e.takeHome)}, average rate ${+(e.averageRate * 100).toFixed(1)}% — ${e.source}${e.sourceUrl ? ` (${e.sourceUrl})` : ''}`;
}

/** Every tool call goes through here: the tool's own answer, then at most one
 *  sourced background fact attached by withRelatedFact. */
function callTool(name: string, args: Record<string, unknown>): ToolResult {
  return withRelatedFact(name, args, callToolInner(name, args));
}

function callToolInner(name: string, args: Record<string, unknown>): ToolResult {
  if (name === 'tax_facts') {
    const cite = (f: SourcedFact) => `   ↳ ${f.sourceName} — ${f.sourceUrl}`;
    let topic: FactTopic | undefined;
    if (args.topic !== undefined && args.topic !== null && args.topic !== '') {
      const t = String(args.topic).toLowerCase();
      if (!(FACT_TOPICS as readonly string[]).includes(t)) return toolError(`topic must be one of ${FACT_TOPICS.join(', ')} — got "${args.topic}".`);
      topic = t as FactTopic;
    }
    // Every fact goes out with the topics it belongs to; the raw corpus fields
    // (`topic`/`topics`) are replaced by that one normalised list.
    const shape = <F extends SourcedFact>(f: F, fallback: FactTopic) => {
      const { topic: _t, topics: _ts, ...rest } = f;
      return { ...rest, topics: factTopics(f, fallback) };
    };
    const keep = (f: { topics: FactTopic[] }) => !topic || f.topics.includes(topic);
    if (args.country === undefined || args.country === null || args.country === '') {
      const global = FACTS.global.map((f) => shape(f, 'general')).filter(keep);
      if (topic && !global.length) {
        return toolError(`Fin has no famous tax stories tagged "${topic}". Omit topic for all of them, or pass a country.`);
      }
      const lines = [
        'What a consumption tax is:', FACTS.primer, '',
        `Famous tax stories${topic ? ` (${topic})` : ''}:`,
        ...global.flatMap((f) => [`• ${f.title}: ${f.fact}`, cite(f)]),
        '', `Country facts are on file for: ${FACT_CODES.join(', ')}.`, FACTS_DISCLAIMER,
      ];
      return {
        text: lines.join('\n'),
        structured: { scope: 'global', primer: FACTS.primer, ...(topic ? { topic } : {}), facts: global, countriesWithFacts: FACT_CODES, disclaimer: FACTS_DISCLAIMER },
      };
    }
    const code = String(args.country).toUpperCase();
    const story = FACTS.countries[code];
    if (!story) {
      const row = byCode(code);
      return toolError(
        `Fin has no curated facts for "${args.country}" yet${row ? ` (its rates are available — try tax_rate_lookup for ${row.country})` : ''}. ` +
          `Countries with facts: ${FACT_CODES.join(', ')}. Omit country for the global set.`,
      );
    }
    const name = byCode(code)?.country ?? code;
    const all = story.facts.map((f) => shape(f, 'gst'));
    const shown = all.filter(keep);
    if (topic && !shown.length) {
      const has = [...new Set(all.flatMap((f) => f.topics))].sort();
      return toolError(`Fin has no ${topic} facts for ${name} yet. Its facts cover: ${has.join(', ')}. Omit topic for all of them.`);
    }
    // The origin story is about the consumption tax, so a different topic filter leaves it out.
    const withOrigin = !topic || topic === 'gst';
    const lines = [`Tax facts — ${name}${topic ? ` (${topic})` : ''}:`];
    if (withOrigin && story.originYear) lines.push(`• Consumption tax since ${story.originYear}.`);
    if (withOrigin && story.replaced) lines.push(`• It replaced: ${story.replaced}`);
    if (withOrigin && story.originStory) lines.push(`• How it came to be: ${story.originStory}`);
    for (const f of shown) lines.push(`• ${f.fact}`, cite(f));
    lines.push(FACTS_DISCLAIMER);
    return {
      text: lines.join('\n'),
      structured: {
        scope: 'country', country: name, code, ...(topic ? { topic } : {}),
        ...(withOrigin && story.originYear ? { originYear: story.originYear } : {}),
        ...(withOrigin && story.replaced ? { replaced: story.replaced } : {}),
        ...(withOrigin && story.originStory ? { originStory: story.originStory } : {}),
        facts: shown, countriesWithFacts: FACT_CODES, disclaimer: FACTS_DISCLAIMER,
      },
    };
  }

  if (name === 'tax_rate_as_of') {
    const r = byCode(args.country);
    if (!r) return toolError(`Fin doesn't have tax data for "${args.country}". Try a 2-letter ISO code like AU, GB or DE.`);
    const date = String(args.date ?? '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return toolError(`Please pass the date as YYYY-MM-DD — got "${args.date}".`);
    // Reject impossible calendar dates: JS normalises 2025-02-29 to 1 March
    // rather than rejecting it, which would silently resolve the wrong day.
    const parsed = new Date(`${date}T00:00:00.000Z`);
    if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
      return toolError(`"${date}" is not a real calendar date.`);
    }

    const hit = resolveRateAsOf(r, date);
    if (!hit) return toolError(`Fin has no rate on record for ${r.country} on ${date}.`);

    const pct = `${+(hit.standardRate * 100).toFixed(2)}%`;
    // Judged on the RUN, not the row: Kazakhstan's 16% row closes on 1 Jan 2027
    // only because a reduced rate steps then, and reading the row's open end
    // reported the rate in force today as "applied until 2027".
    const today = new Date().toISOString().slice(0, 10);
    const isCurrent = hit.rateSince <= today && (hit.rateUntil == null || today < hit.rateUntil);
    const lines = [`${r.country} ${r.localName} on ${date}: ${pct}`];
    if (hit.beforeCoverage) {
      lines.push(`• ${date} is earlier than anything on record for ${r.country}; this is the earliest rate Fin holds.`);
    } else if (isCurrent) {
      lines.push(`• Still the rate in force today${hit.dated ? `, in effect since ${hit.rateSince}` : ''}${hit.rateUntil ? `; a change is on record from ${hit.rateUntil}` : ''}.`);
    } else if (hit.rateSince > today) {
      lines.push(`• Not yet in force: takes effect on ${hit.rateSince}${hit.rateUntil ? ` and applies until ${hit.rateUntil}` : ''}.`);
    } else {
      lines.push(`• Applied from ${hit.rateSince} until ${hit.rateUntil}.`);
    }
    if (!hit.dated) {
      // The honest caveat. Without it a floor-anchored row reads as though the
      // rate was verified as far back as 2000, which the ledger does not claim.
      lines.push(`• No earlier rate change is on record for ${r.country}, so Fin cannot confirm what applied before this. Check with the authority for historical periods.`);
    }
    // Cite the ERA that was resolved, not the country's current row. Citing
    // today's instrument for a 2024 answer is the same species of error as
    // returning today's RATE for a 2024 question — which is the whole reason
    // this tool exists.
    //
    // THE TWO RESPONSE FORMATS MUST AGREE. Both the prose and the structured
    // block are derived from the SAME object below, because a machine consumer
    // reads `source` and never sees the prose: letting the text carry era
    // provenance while structuredContent carried prov(code) — the CURRENT
    // country citation — would report a 2024 answer as verified against today's
    // page. That is the identical failure already fixed for pending citations,
    // one layer over, so it is closed the same way: one source of truth, no
    // second path to disagree on.
    const eraWindow = `${hit.effectiveFrom}${hit.effectiveTo ? `–${hit.effectiveTo}` : ' onwards'}`;

    // A country with ONE row has no eras to distinguish: that row spans all of
    // recorded time, so the country-level citation IS its citation and the
    // ordinary provenance line is correct. The era rules below only bite where
    // there is more than one row and picking the wrong one is possible — which
    // is the whole point. Getting this wrong regressed Australia from
    // "verified against ATO" to "no citation on record" in an earlier draft.
    const multiEra = (r.history?.length ?? 0) > 1;
    const eraProv = !multiEra
      ? { ...prov(r.code), sourceEra: eraWindow }
      : hit.authority
      ? {
          source: `${hit.authority}${hit.sourceUrl ? ` — ${hit.sourceUrl}` : ''}`,
          sourceAuthority: hit.authority,
          sourceUrl: hit.sourceUrl ?? '',
          sourceEra: eraWindow,
          // This era's own check date, never the current row's. The schema
          // requires a string, so a missing one degrades to the empty string
          // rather than to today's date, which would be a claim nobody made.
          dataVerifiedOn: hit.citationDate ?? '',
          mayBeStale: hit.verified === true ? isStale(hit.citationDate ?? VERIFIED_ON) : true,
          disclaimer: DISCLAIMER,
        }
      : {
          // No era citation on record. Do NOT fall through to the country-level
          // line: that would present today's verification as though it stood
          // behind a historical figure. Say plainly that it does not.
          source: `published rates for ${r.code} — no authority citation on record for ${eraWindow}; confirm with the national authority before you rely on it`,
          sourceAuthority: '',
          sourceUrl: '',
          sourceEra: eraWindow,
          dataVerifiedOn: '',
          mayBeStale: true,
          disclaimer: DISCLAIMER,
        };
    lines.push(!multiEra
      ? srcLine(r.code)
      : hit.authority
      ? `Source for ${eraWindow}: ${eraProv.source}`
      : `Source: ${eraProv.source}`);
    lines.push(DISCLAIMER);

    return {
      text: lines.join('\n'),
      structured: {
        country: r.country, date, standardRate: hit.standardRate, standardRateDisplay: pct,
        effectiveFrom: hit.effectiveFrom, effectiveTo: hit.effectiveTo,
        rateSince: hit.rateSince, rateUntil: hit.rateUntil,
        isCurrent, datedChange: hit.dated, ...eraProv,
      },
    };
  }

  if (name === 'tax_rate_lookup') {
    const r = byCode(args.country);
    if (!r) return toolError(`Fin doesn't have tax data for "${args.country}". Try a 2-letter ISO code like AU, GB or DE.`);
    let region: SubnationalRow | undefined;
    if (args.region !== undefined && args.region !== '') {
      const picked = pickRegion(r.code, args.region);
      if ('error' in picked) return toolError(picked.error);
      region = picked.row;
    }
    const reduced = r.reducedRates?.length ? r.reducedRates.map((x) => `${+(x * 100).toFixed(2)}%`).join(', ') : 'none';
    const lines = [
      `${r.country} (${r.code}):`,
      `• ${r.localName} (${r.family}) standard rate: ${r.rateDisplay}`,
      `• Reduced rates: ${reduced}`,
      `• Top personal income tax: ${r.incomeTopRate}`,
      `• Company tax: ${r.companyRate}`,
      ...metaLines(r.code),
    ];
    if (region) {
      lines.push(
        `• ${region.taxName} (${region.region}): ${pctText(region.standardRate)}${region.combinedRate !== region.standardRate ? `; ${pctText(region.combinedRate)} in total with the national rate` : ''} — ${region.name}`,
        ...capSrcLines(regionCite(region)),
      );
    }
    lines.push(DISCLAIMER);
    return {
      text: lines.join('\n'),
      structured: {
        country: r.country, code: r.code, taxFamily: r.family, taxLocalName: r.localName,
        standardRate: r.standardRate, standardRateDisplay: r.rateDisplay, reducedRates: r.reducedRates ?? [],
        incomeTopRate: r.incomeTopRate, companyRate: r.companyRate,
        ...(region ? { region: regionOut(region) } : {}),
        ...rateProv(r.code),
      },
    };
  }

  if (name === 'compute_gst_vat') {
    const r = byCode(args.country);
    if (!r) return toolError(`Fin doesn't have GST/VAT data for "${args.country}".`);
    let region: SubnationalRow | undefined;
    if (args.region !== undefined && args.region !== '') {
      const picked = pickRegion(r.code, args.region);
      if ('error' in picked) return toolError(picked.error);
      region = picked.row;
      if (!(region.combinedRate > 0)) return toolError(`${region.region}, ${r.country}: ${region.name} There is no sales tax to add or remove.`);
    } else if (!(r.standardRate > 0)) {
      // A national rate of 0 is "no national rate", not a 0% tax to compute.
      return toolError(
        SUBNATIONAL_COUNTRIES.includes(r.code)
          ? `${r.country} has no national ${r.family === 'Sales Tax' ? 'sales tax' : 'consumption tax'} — it is set by each ${r.code === 'US' ? 'state' : 'province'}. Pass region (e.g. ${subnationalFor(r.code).filter((x) => x.combinedRate > 0).slice(0, 3).map((x) => `'${x.region}'`).join(', ')}) for that rate.`
          : `${r.country} has no national consumption-tax rate on record (${r.family}), so there is nothing to compute. Try tax_rate_lookup for its other headline rates.`,
      );
    }
    const amount = Number(args.amount);
    if (!Number.isFinite(amount) || amount < 0) return toolError('Please pass a valid non-negative amount.');
    const mode = args.mode === 'remove' ? 'remove' : 'add';
    const rate = region ? region.combinedRate : r.standardRate;
    const taxName = region ? region.taxName : r.localName;
    let net: number, tax: number, gross: number;
    if (mode === 'remove') {
      gross = amount; tax = round2((amount * rate) / (1 + rate)); net = round2(gross - tax);
    } else {
      net = amount; tax = round2(amount * rate); gross = round2(net + tax);
    }
    const where = region ? `${region.region}, ${r.country}` : r.country;
    const text = [
      `${where} ${taxName} at ${pctText(rate)} (${mode === 'add' ? 'added to' : 'extracted from'} ${amount}):`,
      `• Price before tax: ${net}`,
      `• ${region ? 'Sales tax' : r.localName}: ${tax}`,
      `• Total including tax: ${gross}`,
      ...(region ? [`• ${region.name}`, ...capSrcLines(regionCite(region))] : [srcLine(r.code), ...urlLine(r.code)]),
      DISCLAIMER,
    ].join('\n');
    return {
      text,
      structured: {
        country: r.country, code: r.code, taxLocalName: taxName, rate, mode, net, tax, gross,
        ...(region ? { region: region.region, regionName: region.name, ...capProv(regionCite(region)) } : rateProv(r.code)),
      },
    };
  }

  if (name === 'compare_countries') {
    const codes = Array.isArray(args.countries) ? args.countries : [];
    const found = codes.map(byCode).filter(Boolean) as Row[];
    if (!found.length) {
      return toolError(
        codes.length
          ? `Fin has no data for ${codes.map((c) => `"${c}"`).join(', ')}. Pass 2-letter ISO country codes, e.g. ["AU","GB"].`
          : 'Pass an array of 2-letter ISO country codes, e.g. ["AU","GB"].',
      );
    }
    // Optional income: each covered row gets income_tax_estimate's own answer,
    // through the same code path that tool uses — no second copy of the maths.
    const hasIncome = args.income !== undefined && args.income !== null;
    const income = hasIncome ? Number(args.income) : undefined;
    if (hasIncome && !(Number.isFinite(income) && income! >= 0)) return toolError("income must be a non-negative number (gross annual income, in each country's own currency).");
    const taxYear = typeof args.taxYear === 'string' && args.taxYear ? args.taxYear : undefined;
    if (taxYear && !hasIncome) return toolError('taxYear applies to the income-tax estimate, so it needs income as well. Omit taxYear for headline rates only.');
    const estimates = new Map<string, Record<string, unknown>>();
    if (hasIncome) for (const r of found) estimates.set(r.code, compareIncome(r.code, income!, taxYear));
    const matched = new Set(found.map((r) => r.code));
    const unmatchedCodes = [...new Set(codes.map((c) => String(c ?? '').toUpperCase()).filter((c) => !matched.has(c)))];
    const lines = found.map((r) => {
      // Each row cites what the LEDGER says was checked for that country.
      const p = rateProv(r.code);
      const auth = ` — ${p.source}${p.sourceUrl ? ` (${p.sourceUrl})` : ''}`;
      const row = `${r.country}: ${r.localName} ${r.rateDisplay} | income top ${r.incomeTopRate} | company ${r.companyRate}${auth}`;
      const est = estimates.get(r.code);
      return est ? `${row}\n${compareIncomeLine(est, income!)}` : row;
    });
    if (unmatchedCodes.length) lines.push(`No data for: ${unmatchedCodes.join(', ')} — nothing was guessed for these.`);
    // The header's date is the OLDEST citation among the rows shown, so it never
    // claims a row is fresher than it is.
    const oldest = found.map((r) => rowProv(r.code)).filter((p) => p?.verified).map((p) => p!.citationDate).sort()[0];
    const incomeNote = hasIncome ? `; income tax on ${fmt(income!)} in each country's own currency, not converted` : '';
    const text = [`Tax comparison (headline rates, ${oldest ? freshness(oldest, monthLabel(oldest)) : freshness()}${incomeNote}):`, ...lines, DISCLAIMER].join('\n');
    return {
      text,
      structured: {
        rows: found.map((r) => ({
          country: r.country, code: r.code, taxLocalName: r.localName, standardRateDisplay: r.rateDisplay,
          incomeTopRate: r.incomeTopRate, companyRate: r.companyRate,
          ...(({ source, dataVerifiedOn, mayBeStale, sourceUrl }) => ({
            source, dataVerifiedOn, mayBeStale, ...(sourceUrl ? { sourceUrl } : {}),
          }))(rateProv(r.code)),
          ...(estimates.has(r.code) ? { incomeTaxEstimate: estimates.get(r.code) } : {}),
        })),
        unmatchedCodes,
        ...(hasIncome ? { income: income!, ...(taxYear ? { taxYear } : {}) } : {}),
        ...prov(''), // multi-country: the top-level source is the generic fallback; each row carries its own
      },
    };
  }

  if (name === 'income_tax_estimate') {
    const income = Number(args.income);
    if (!Number.isFinite(income)) return toolError('Please pass a valid numeric income.');
    const code = String(args.country ?? '').toUpperCase();
    // Finland keeps its local port: municipality, parish and the tax card are
    // detail the engine's shared result shape does not carry. Parity-tested.
    if (code === 'FI' && args.incomeType === 'self-employed') {
      return toolError(`Self-employed income is not modelled for Finland — this estimate is for wages. ${engine.getIncomeTaxScheme('FI')?.incomeBasis.selfEmployedNote ?? ''} Fin gives no self-employed figure for Finland rather than a salaried one; check with Vero or an adviser.`);
    }
    if (code === 'FI') return finlandIncome(income, args);
    if (!INCOME_CODES.includes(code)) {
      return toolError(`Fin does not cover income tax for "${args.country}" — not covered, so no figure is given. Covered: ${coveredList(INCOME_CODES)}. Use tax_rate_lookup for other countries' headline rates.`);
    }
    const years = engine.getIncomeTaxYears(code).map((y) => y.value);
    const typedYear = typeof args.taxYear === 'string' && args.taxYear ? args.taxYear : undefined;
    // Resolve the year as people type it ('2026-27', '2026/27', 'Tax Year
    // 2027', 'YA 2027') to the label on file — the engine's own rule, so the
    // Worker and the calculators can never disagree about which year was meant.
    const taxYear = typedYear ? engine.resolveIncomeTaxYear(code, typedYear) ?? undefined : undefined;
    if (typedYear && !taxYear) {
      return toolError(`Fin doesn't have ${code} income-tax brackets for "${typedYear}". Available: ${years.join(', ')}.`);
    }
    const incomeType = args.incomeType === undefined || args.incomeType === '' ? undefined : String(args.incomeType);
    if (incomeType !== undefined && incomeType !== 'employment' && incomeType !== 'self-employed') {
      return toolError(`incomeType must be "employment" or "self-employed", not "${incomeType}".`);
    }
    let regionCode: string | undefined;
    if (args.region !== undefined && args.region !== '') {
      const regions = engine.listIncomeTaxRegions(code);
      const want = String(args.region).trim().toUpperCase();
      const hit = regions.find((x) => x.code === want);
      if (!hit) {
        return toolError(regions.length
          ? `"${args.region}" is not a ${countryName(code)} region Fin computes. Available: ${regions.map((x) => `${x.code} (${x.name})`).join(', ')}.`
          : `Fin computes ${countryName(code)} income tax nationally only — it has no regional scheme to apply for "${args.region}". Omit region.`);
      }
      regionCode = hit.code;
    }
    let r: engine.EngineIncomeResult | null;
    try {
      const options = {
        ...(regionCode ? { region: regionCode } : {}),
        ...(incomeType ? { incomeType: incomeType as 'employment' | 'self-employed' } : {}),
      };
      r = engine.calcIncomeTax(code, Math.max(0, income), taxYear, Object.keys(options).length ? options : undefined);
    } catch (e) {
      // A self-employed request the engine does not model is refused with what
      // differs — relayed as-is, never swapped for the employment figure.
      if (incomeType === 'self-employed' && /^Self-employed income is not modelled/.test((e as Error).message)) {
        return toolError(`${(e as Error).message} Fin gives no self-employed figure for ${countryName(code)} rather than a salaried one; check with the tax authority or an adviser.`);
      }
      return toolError(`Could not estimate ${code} income tax: ${(e as Error).message}`);
    }
    if (!r) return toolError(`Fin could not compute ${code} income tax for ${taxYear ?? 'the current year'}. Available years: ${years.join(', ')}.`);
    const main: Citation = { authority: r.authorityName, url: r.source, citationDate: r.citationDate, verified: r.verified };
    const reg: Citation | null = r.region ? { authority: r.region.authorityName, url: r.region.source, citationDate: r.region.citationDate, verified: r.region.verified } : null;
    const lines = [`${r.country} income tax & take-home, ${r.taxYear}${r.region ? ` (${r.region.name})` : ''} (on ${fmt(r.gross)} ${r.currency}):`, `• Income tax: ${fmt(r.incomeTax)}`];
    for (const o of r.offsets) lines.push(`• ${o.name}: -${fmt(o.amount)}`);
    for (const l of r.levies) lines.push(`• ${l.name}: ${fmt(l.amount)}`);
    lines.push(`• Total tax: ${fmt(r.totalTax)}`, `• Take-home: ${fmt(r.takeHome)}`);
    if (r.assumptions?.length) lines.push(`• Assumed: ${r.assumptions.join(' ')}`);
    lines.push(...capSrcLines(main), ...(reg ? capSrcLines(reg) : []), DISCLAIMER);
    // One verdict for the structured block: verified only if every part is.
    const p = capProv(reg && !reg.verified ? { ...main, verified: false } : main);
    const sum = (items: LineItem[], test: (n: string) => boolean) => items.filter((i) => test(i.name)).reduce((t, i) => t + i.amount, 0);
    return {
      text: lines.join('\n'),
      structured: {
        country: code, currency: r.currency, taxYear: r.taxYear, ...(r.region ? { region: r.region.code } : {}),
        gross: r.gross, taxable: r.taxable, incomeTax: r.incomeTax,
        medicareLevy: code === 'AU' ? sum(r.levies, (n) => n.startsWith('Medicare levy')) : 0,
        lito: code === 'AU' ? sum(r.offsets, (n) => n === 'Low Income Tax Offset') : 0,
        offsets: r.offsets, levies: r.levies, totalTax: r.totalTax, takeHome: r.takeHome,
        marginalRate: r.marginalRate, averageRate: r.averageRate,
        incomeBasis: r.incomeBasis,
        ...(r.assumptions?.length ? { assumptions: r.assumptions } : {}),
        ...p,
      },
    };
  }

  if (name === 'company_tax_estimate') {
    const profit = Number(args.profit);
    if (!Number.isFinite(profit)) return toolError('Please pass a valid numeric profit.');
    if (profit < 0) return toolError('A loss is not taxed — company tax applies to positive profit only (losses generally carry forward, which this tool does not model).');
    const code = String(args.country ?? '').toUpperCase();
    if (!COMPANY_CODES.includes(code)) {
      const named = (engine.COMPANY_TAX_NOT_COVERED as Record<string, string>)[code];
      return toolError(
        `Fin does not cover company tax for ${named ? `${named} (${code}) — no rate on file that Fin can cite` : `"${args.country}"`}. ` +
          `Covered: ${coveredList(COMPANY_CODES)}.`,
      );
    }
    const small = args.smallBusiness === true;
    const applies = small && SMALL_RATE_COVERS_ALL_INCOME.has(code);
    const r = engine.getCompanyTaxRate(code, new Date(), { preferSmallRate: applies });
    if (!r) return toolError(`Fin has no company-tax rate in force today for ${countryName(code)}.`);
    const p = profit;
    const tax = Math.round(p * r.rate);
    const extra: string[] = [];
    if (small && !applies && r.smallCompanyRate != null) extra.push(`The ${pctText(r.smallCompanyRate)} small-company rate is not applied: it depends on thresholds this tool does not model, so the standard rate is used.`);
    if (small && r.smallCompanyRate == null) extra.push('No small-company rate is on file; the standard rate applies.');
    if (r.verificationNote) extra.push(r.verificationNote);
    const note = [r.note, ...extra].join(' ');
    const cite: Citation = { authority: r.verified ? r.authorityName : r.sourceAuthority || r.authorityName, url: r.source, citationDate: r.citationDate, verified: r.verified };
    const confirmWith = /OECD/i.test(cite.authority) ? `${countryName(code)}'s national tax authority` : undefined;
    const text = [
      `${countryName(code)} ${r.label} at ${pctText(r.rate)} (on ${fmt(p)} profit):`,
      `• Company tax: ${fmt(tax)}`,
      `• Profit after tax: ${fmt(p - tax)}`,
      `• ${note}`,
      ...capSrcLines(cite, confirmWith),
      DISCLAIMER,
    ].join('\n');
    return {
      text,
      structured: {
        country: code, taxLabel: r.label, rateApplied: r.rate, standardRate: r.standardRate,
        ...(r.smallCompanyRate != null ? { smallCompanyRate: r.smallCompanyRate } : {}),
        usedSmallRate: r.usedSmallRate, tax, afterTax: p - tax, note, effectiveFrom: r.effectiveFrom,
        ...capProv(cite, confirmWith),
      },
    };
  }

  if (name === 'cgt_estimate') {
    const code = args.country === undefined ? 'AU' : String(args.country).toUpperCase();
    // Finland keeps its local port: the deemed acquisition cost, the 1 000 €
    // rule and the loss rules are detail the engine result does not carry.
    if (code === 'FI') return finlandGain(args);
    if (!CGT_CODES.includes(code)) {
      return toolError(`Fin does not cover capital gains tax for "${args.country}" — not covered, so no figure is given. Covered: ${coveredList(CGT_ENUM)}.`);
    }
    const asset = args.asset === undefined ? 'shares' : String(args.asset);
    if (asset !== 'shares' && asset !== 'property') return toolError(`asset must be "shares" or "property" — got "${args.asset}".`);
    const proceeds = Number(args.proceeds);
    const costBase = Number(args.costBase);
    const losses = args.capitalLosses === undefined ? 0 : Number(args.capitalLosses);
    const income = args.income === undefined ? undefined : Number(args.income);
    if (![proceeds, costBase, losses].every((n) => Number.isFinite(n) && n >= 0) || (income !== undefined && !(Number.isFinite(income) && income >= 0))) {
      return toolError('Could not estimate CGT — pass proceeds and costBase (and income, heldMoreThan12Months where the rule needs them) as non-negative numbers.');
    }
    let holdingMonths: number | undefined;
    if (args.holdingMonths !== undefined) {
      holdingMonths = Number(args.holdingMonths);
      if (!Number.isInteger(holdingMonths) || holdingMonths < 0) return toolError('holdingMonths must be a whole number of months, 0 or more.');
    } else if (args.heldMoreThan12Months !== undefined) {
      if (typeof args.heldMoreThan12Months !== 'boolean') return toolError('heldMoreThan12Months must be true or false.');
      // The engine compares whole months held against the rule's threshold
      // (>= 12 for the AU discount and the US long-term rate), so true is 12.
      holdingMonths = args.heldMoreThan12Months ? 12 : 0;
    }
    let r: engine.EngineCgtResult;
    try {
      r = engine.estimateCapitalGainsTax({ country: code, asset, proceeds, costBase, capitalLosses: losses, holdingMonths, otherIncome: income });
    } catch (e) {
      return toolError(`Could not estimate CGT — ${(e as Error).message.replace(/otherIncome/g, 'income')}`);
    }
    const toolWords = (t: string | null) => String(t ?? '').replace(/acquiredOn \(or holdingMonths\)/g, 'heldMoreThan12Months (or holdingMonths)').replace(/otherIncome/g, 'income');
    if (r.status === 'not-covered') return toolError(`Fin does not cover ${asset} capital gains in ${r.countryName || code}${r.reason ? `: ${toolWords(r.reason)}` : ''}. Nothing was estimated.`);
    if (r.status === 'needs-input') return toolError(`Could not estimate ${r.countryName} CGT yet — ${toolWords(r.reason)}`);
    const cite: Citation = r.source
      ? { authority: r.source.authority, url: r.source.url, citationDate: r.source.citationDate, verified: r.source.verified && r.verified }
      : { authority: `${r.countryName}'s tax authority`, url: '', citationDate: '', verified: false };
    const rd = (n: number | null) => (n == null ? null : round2(n));
    const computed = r.status === 'computed' && r.tax != null;
    const netBeforeRelief = (r.gain ?? 0) - (r.lossesApplied ?? 0) - (r.exemptionApplied ?? 0);
    const discountApplied = computed && r.taxBase != null && r.taxBase < netBeforeRelief - 0.005;
    const head = `${r.countryName} capital gains tax on ${asset}${r.taxYear ? `, ${r.taxYear}` : ''} (resident individual; amounts in ${r.currency}):`;
    const lines = [head];
    if (computed) {
      lines.push(`• Gain: ${fmt(r.gain ?? 0)}`);
      if ((r.lossesApplied ?? 0) > 0) lines.push(`• Less capital losses: -${fmt(r.lossesApplied!)}`);
      if ((r.exemptionApplied ?? 0) > 0) lines.push(`• Less annual exemption: -${fmt(r.exemptionApplied!)}`);
      if (r.step) lines.push(`• ${r.step}`);
      lines.push(`• Taxable gain: ${fmt(r.taxBase ?? 0)}`, `• CGT payable: ${money2(r.tax!)}`);
    } else {
      lines.push(`• No figure: ${toolWords(r.reason) || 'the rule depends on facts this tool does not model.'}`);
    }
    if (r.rule) {
      lines.push(`• Rule: ${r.rule.rule}`, `• Holding period: ${r.rule.holdingPeriod}`);
      if (r.rule.annualExemption) lines.push(`• Annual exemption: ${r.rule.annualExemption}`);
      if (r.rule.mainResidence) lines.push(`• Main residence: ${r.rule.mainResidence}`);
      if (!computed && r.rule.notes) lines.push(`• Notes: ${r.rule.notes}`);
    }
    if (r.assumptions?.length) lines.push(`• Assumed: ${r.assumptions.join(' ')}`);
    lines.push(...capSrcLines(cite), DISCLAIMER);
    return {
      text: lines.join('\n'),
      structured: {
        country: code, status: computed ? 'computed' : 'rule-only', taxYear: r.taxYear ?? null, currency: r.currency,
        grossGain: rd(r.gain), lossOffset: rd(r.lossesApplied), exemptionApplied: rd(r.exemptionApplied), discountApplied,
        taxableGain: computed ? rd(r.taxBase) : null, cgtPayable: computed ? rd(r.tax) : null,
        step: r.step ?? null, reason: computed ? null : toolWords(r.reason) || null,
        rule: r.rule ? Object.fromEntries(Object.entries(r.rule).filter(([, v]) => typeof v === 'string')) : null,
        assumptions: r.assumptions ?? [],
        ...capProv(cite),
      },
    };
  }

  if (name === 'student_loan_repayment') {
    const repaymentIncome = Number(args.repaymentIncome);
    if (!Number.isFinite(repaymentIncome) || repaymentIncome < 0) {
      return toolError('Please pass a valid non-negative repayment income (AUD).');
    }
    const r = estimateHelp(repaymentIncome, typeof args.taxYear === 'string' ? args.taxYear : undefined);
    if (!r) {
      return toolError(
        `No HELP/HECS schedule for taxYear "${args.taxYear}". Supported: ${AU_HELP.map((s) => s.taxYear).join(', ')} (or omit taxYear for the current financial year).`,
      );
    }
    const lines = [
      `Australian HELP/HECS compulsory repayment, ${r.taxYear} (on ${fmt(r.repaymentIncome)} AUD repayment income):`,
    ];
    if (r.repayment > 0) {
      lines.push(
        `• Compulsory repayment: ${fmt(r.repayment)}`,
        `• Effective rate: ${+(r.effectiveRate * 100).toFixed(2)}% of repayment income`,
      );
    } else {
      lines.push(`• No compulsory repayment — repayment income is at or below the ${fmt(r.minThreshold)} threshold.`);
    }
    lines.push(auSchemeLine(), DISCLAIMER);
    return {
      text: lines.join('\n'),
      structured: {
        country: 'AU', taxYear: r.taxYear, repaymentIncome: r.repaymentIncome, minThreshold: r.minThreshold,
        repayment: r.repayment, effectiveRate: r.effectiveRate, ...auSchemeProv(),
      },
    };
  }

  if (name === 'superannuation_estimate') {
    const ote = Number(args.ordinaryEarnings);
    if (!Number.isFinite(ote) || ote < 0) return toolError('Please pass a valid non-negative ordinary earnings figure (AUD).');
    const numOpt = (v: unknown) => (v === undefined ? 0 : Number(v));
    const salarySacrifice = numOpt(args.salarySacrifice);
    const personalDeductible = numOpt(args.personalDeductible);
    const otherTaxableIncome = numOpt(args.otherTaxableIncome);
    if (![salarySacrifice, personalDeductible, otherTaxableIncome].every((n) => Number.isFinite(n) && n >= 0)) {
      return toolError('salarySacrifice, personalDeductible and otherTaxableIncome must be non-negative numbers.');
    }
    const r = estimateSuper(ote, {
      salarySacrifice, personalDeductible, otherTaxableIncome,
      taxYear: typeof args.taxYear === 'string' ? args.taxYear : undefined,
    });
    if (!r) {
      return toolError(
        `No superannuation schedule for taxYear "${args.taxYear}". Supported: ${AU_SUPER.map((s) => s.taxYear).join(', ')} (or omit taxYear for the current financial year).`,
      );
    }
    const lines = [
      `Australian superannuation, ${r.taxYear} (on ${fmt(r.guaranteeableEarnings)} AUD of ordinary earnings):`,
      `• Superannuation Guarantee (${+(r.sgRate * 100).toFixed(1)}%): ${fmt(r.guaranteeAmount)}`,
      `• Concessional contributions: ${fmt(r.concessionalContributions)} of ${fmt(r.concessionalCap)} cap`,
    ];
    if (r.excessConcessional > 0) lines.push(`• Over the concessional cap by: ${fmt(r.excessConcessional)}`);
    lines.push(`• Contributions tax (15%): ${fmt(r.contributionsTax)}`);
    if (r.div293Applies) lines.push(`• Division 293 surcharge: ${fmt(r.div293Tax)}`);
    // In the TEXT too, not just the structured field — an assistant reading this
    // aloud is the common case, and an assumption only present in the JSON is an
    // assumption the person asking never hears.
    if (r.assumption) lines.push(`• Note: ${r.assumption}`);
    lines.push(auSchemeLine(), DISCLAIMER);
    return {
      text: lines.join('\n'),
      structured: {
        country: 'AU', taxYear: r.taxYear, sgRate: r.sgRate, guaranteeableEarnings: r.guaranteeableEarnings,
        guaranteeAmount: r.guaranteeAmount, concessionalContributions: r.concessionalContributions,
        concessionalCap: r.concessionalCap, excessConcessional: r.excessConcessional,
        contributionsTax: r.contributionsTax, div293Applies: r.div293Applies, div293Tax: r.div293Tax,
        ...(r.assumption ? { assumption: r.assumption } : {}),
        ...auSchemeProv(),
      },
    };
  }

  return toolError(`Unknown tool: ${name}`);
}

const money2 = (n: number) => n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const pctText = (r: number) => `${+(r * 100).toFixed(2)}%`;

/** The source line for a Finnish calculator answer, stale-aware like srcLine. */
function fiSrcLine(y: { citationDate: string; sources: FiSource[] }, primary: number): string[] {
  const p = fiProv(y, primary);
  const when = monthLabel(y.citationDate);
  return [
    p.mayBeStale
      ? `Source: Verohallinto / Finlex · checked ${when} — may be out of date; re-check with Vero.`
      : `✓ Verified against Verohallinto and Finlex · ${when}.`,
    `   ↳ ${p.sourceUrl}`,
  ];
}

/** income_tax_estimate for Finland: validates the Finland-only arguments,
 *  resolves the municipality, and reports the tax card alongside take-home. */
function finlandIncome(income: number, args: Record<string, unknown>): ToolResult {
  const taxYear = typeof args.taxYear === 'string' ? args.taxYear : undefined;
  const y = fiYear(taxYear);
  if (!y) {
    return toolError(`Fin doesn't have Finnish income-tax figures for "${taxYear}". Available: ${FI.earnedIncomeYears.map((x) => x.taxYear).join(', ')}. A new year is added once its tax scale is law — 2027's is still a government proposal.`);
  }
  const church = args.church === undefined ? 'none' : String(args.church);
  if (!['none', 'evangelical-lutheran', 'orthodox'].includes(church)) {
    return toolError(`church must be "none", "evangelical-lutheran" or "orthodox" — got "${args.church}".`);
  }
  let muni: FiMunicipality | null = null;
  if (args.municipality !== undefined && args.municipality !== '') {
    muni = fiMunicipality(String(args.municipality), y.taxYear);
    if (!muni) {
      return toolError(`No Finnish municipality called "${args.municipality}" in Vero's ${y.taxYear} list. Use its Finnish or Swedish name (Helsinki or Helsingfors, Turku or Åbo), or omit municipality for the national average.`);
    }
    if (muni.aland) {
      return toolError(`${muni.name} is in Åland, which has its own state tax scale, basic deduction and media fee instead of YLE tax. Fin does not model Åland taxation — ask Vero or ÅSUB for an Åland figure.`);
    }
  }
  if (church !== 'none' && !muni) {
    return toolError('Church tax is set by each parish, so it needs `municipality` as well (e.g. "Helsinki"). Or leave `church` out.');
  }
  let age: number | undefined;
  if (args.age !== undefined) {
    age = Number(args.age);
    if (!Number.isInteger(age) || age < 15 || age > 100) return toolError('age must be a whole number from 15 to 100.');
  }
  const churchTaxRate = !muni || church === 'none' ? undefined : church === 'orthodox' ? muni.orthodoxRate : muni.lutheranRate;
  const r = estimateFinland(income, y, { localTaxRate: muni?.municipalRate, churchTaxRate, age });

  const where = muni ? `${muni.name} ${pctText(r.municipalRate)}` : `national average ${pctText(r.municipalRate)}`;
  const assumptions = [
    // The income basis leads, as it does for every engine country.
    `Computed as employment income (salary or wages). For self-employed or freelance income the tax is different and is not computed here: ${engine.getIncomeTaxScheme('FI')?.incomeBasis.selfEmployedNote ?? 'a self-employed person pays YEL pension contributions instead of the employee contributions.'}`,
    muni
      ? `Municipal tax at ${muni.name}'s ${y.taxYear} rate of ${pctText(r.municipalRate)}.`
      : `Municipal tax at the ${y.taxYear} national average of ${pctText(r.municipalRate)} — pass municipality for its own rate (Helsinki and Espoo are 5.3%, Tampere 7.6%).`,
    r.churchRate > 0 ? `Church tax at ${muni!.name}'s ${church === 'orthodox' ? 'Orthodox' : 'Evangelical Lutheran'} parish rate of ${pctText(r.churchRate)}.` : 'Not a parish member, so no church tax.',
    age === undefined
      ? `An employee aged 18–${y.pension.elevated ? y.pension.elevated.fromAge - 1 : 64} with wages only, no children and no other deductions (commuting, union fees and the like).`
      : `Age ${age} at the end of ${y.taxYear}, wages only, no children and no other deductions; a contribution that starts or stops on a birthday is applied for the whole year.`,
  ];
  const lines = [
    `Finland income tax & take-home, ${y.taxYear} (on ${fmt(r.gross)} EUR; ${where}${r.churchRate > 0 ? `, church ${pctText(r.churchRate)}` : ''}):`,
    `• State income tax: ${fmt(r.incomeTax)}`,
  ];
  for (const o of r.offsets) lines.push(`• ${o.name}: -${fmt(o.amount)}`);
  for (const l of r.levies) lines.push(`• ${l.name}: ${fmt(l.amount)}`);
  lines.push(
    `• Total tax and contributions: ${fmt(r.totalTax)}`,
    `• Take-home: ${fmt(r.takeHome)}`,
    `• Tax card (veroprosentti): ${r.taxCardRate}% — it covers ${money2(r.taxCardWithheld)} € of the year's tax; the pension and unemployment contributions (${money2(r.separatelyWithheld)} €) are withheld on top of it.`,
    `• Assumed: ${assumptions.join(' ')}`,
    ...fiSrcLine(y, 2),
    DISCLAIMER,
  );
  return {
    text: lines.join('\n'),
    structured: {
      country: 'FI', currency: 'EUR', taxYear: y.taxYear, gross: r.gross, taxable: r.taxable, incomeTax: r.incomeTax,
      medicareLevy: 0, lito: 0, offsets: r.offsets, levies: r.levies, totalTax: r.totalTax, takeHome: r.takeHome,
      municipality: muni ? muni.name : 'national average', municipalRate: r.municipalRate, churchRate: r.churchRate,
      taxCardRate: r.taxCardRate, taxCardWithheld: r.taxCardWithheld, separatelyWithheld: r.separatelyWithheld,
      incomeBasis: 'employment', assumptions, ...fiProv(y, 2),
    },
  };
}

/** cgt_estimate for Finland. */
function finlandGain(args: Record<string, unknown>): ToolResult {
  const num = (k: string, fallback?: number) => (args[k] === undefined ? fallback : Number(args[k]));
  const proceeds = num('proceeds');
  // Unknown cost → 0, which lets the deemed acquisition cost decide (it is
  // always at least 20% of the price). Said so in the notes below.
  const costUnknown = args.costBase === undefined;
  const acquisitionCost = num('costBase', 0);
  const saleExpenses = num('saleExpenses', 0);
  const capitalLosses = num('capitalLosses', 0);
  const otherCapitalIncome = num('otherCapitalIncome', 0);
  const yearsHeld = num('yearsHeld');
  const totalProceedsThisYear = num('totalProceedsThisYear', proceeds);
  const vals = { proceeds, costBase: acquisitionCost, saleExpenses, capitalLosses, otherCapitalIncome, yearsHeld, totalProceedsThisYear };
  for (const [k, v] of Object.entries(vals)) {
    if (k === 'yearsHeld' && v === undefined) continue;
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) return toolError(`${k} must be a non-negative number${k === 'proceeds' || k === 'costBase' ? ' — pass proceeds and costBase' : ''}.`);
  }
  if (totalProceedsThisYear! < proceeds!) return toolError("totalProceedsThisYear is the year's total sale prices INCLUDING this sale, so it cannot be less than proceeds.");
  const taxYear = typeof args.taxYear === 'string' ? args.taxYear : undefined;
  const r = estimateFinnishGain({
    proceeds: proceeds!, acquisitionCost: acquisitionCost!, saleExpenses: saleExpenses!, yearsHeld,
    otherCapitalIncome: otherCapitalIncome!, capitalLosses: capitalLosses!, totalProceedsThisYear: totalProceedsThisYear!, taxYear,
  });
  if (!r) return toolError(`Fin doesn't have Finnish capital-gains rules for "${taxYear}". Available: ${FI.capitalIncomeYears.map((x) => x.taxYear).join(', ')}.`);
  if (costUnknown) r.notes.unshift('No acquisition price was given, so the deemed acquisition cost was used — pass costBase if the actual cost (plus expenses) was higher, which would lower the tax.');
  const lines = [
    `Finnish capital gains tax, ${r.y.taxYear} (resident individual; amounts in EUR):`,
    `• Sale price: ${fmt(proceeds!)}`,
    `• Cost deducted: ${fmt(r.costDeducted)} (${r.method === 'deemed' ? `deemed acquisition cost, ${r.deemedCostRate * 100}% of the price` : 'actual cost plus expenses'})`,
    `• Gain: ${fmt(r.gain)}`,
  ];
  if (r.lossesApplied > 0) lines.push(`• Less capital losses: -${fmt(r.lossesApplied)}`);
  lines.push(`• Taxable gain: ${fmt(r.taxableGain)}`, `• Capital income tax on it: ${money2(r.cgt)}`);
  for (const n of r.notes) lines.push(`• ${n}`);
  lines.push(...fiSrcLine(r.y, 3), DISCLAIMER);
  return {
    text: lines.join('\n'),
    structured: {
      country: 'FI', taxYear: r.y.taxYear, grossGain: round2(r.gain), lossOffset: round2(r.lossesApplied), discountApplied: false,
      taxableGain: round2(r.taxableGain), cgtPayable: r.cgt, method: r.method, costDeducted: round2(r.costDeducted),
      loss: round2(r.loss), lossDeductible: r.lossDeductible, smallDisposalsExempt: r.smallDisposalsExempt, notes: r.notes,
      ...fiProv(r.y, 3),
    },
  };
}

/** Counts and code lists for discovery and the landing page. */
function coverageSummary() {
  return {
    gstVat: COUNTS.gstVat.countries,
    subnational: SUBNATIONAL_COUNTRIES,
    incomeTax: INCOME_CODES.length,
    companyTax: COMPANY_CODES.length,
    companyTaxVerified: COUNTS.companyTax.verified,
    cgt: COUNTS.cgt.countries,
    incomeCodes: INCOME_CODES,
    cgtCodes: CGT_ENUM,
    summary: COVERAGE_LINE,
  };
}
const SERVER_INFO = { name: 'ai2fin-tax', title: '2Fin Tax MCP', version: '0.6.0' };
// Newest first. initialize echoes the client's requested version when supported,
// otherwise answers with the newest we speak (per the MCP spec's negotiation).
const SUPPORTED_PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];
// Shown to the model on connect — introduces Fin (2Fin's mascot) and makes the
// public-vs-account split explicit so agents route account questions correctly.
/** The coverage sentence every surface uses — read from coverage.json, so a
 *  description can never claim more (or less) than the calculators answer. */
const COVERAGE_LINE =
  `standard national GST/VAT rates for ${COUNTS.gstVat.countries} countries; state and provincial sales tax for ${SUBNATIONAL_COUNTRIES.map((c) => (c === 'US' ? 'the US' : c === 'CA' ? 'Canada' : c)).join(' and ')}; ` +
  `income tax for ${COUNTS.incomeTax.countries} countries; company tax for ${COUNTS.companyTax.countries}; capital gains for ${COUNTS.cgt.countries}`;
const INSTRUCTIONS =
  "You're connected to the 2Fin Tax MCP — Fin, the friendly tax helper from 2Fin (ai2fin.com). " +
  `This is the FREE, PUBLIC tax server: ${COVERAGE_LINE} — each figure cited to its own source and date, ` +
  'with no login and no access to anyone’s account. Where a country or capability is not covered, or a rule ' +
  'cannot be computed, the tool says so (or returns the rule text) rather than guessing. ' +
  `Finland is covered in depth: income_tax_estimate takes a municipality (any of the ${FI_MAINLAND_MUNICIPALITIES} on the ` +
  'mainland, by Finnish or Swedish name), church membership and age, and returns the tax-card rate ' +
  '(veroprosentti) as well as take-home; cgt_estimate applies the deemed acquisition cost and the 1 000 € ' +
  'rule. Answer in the user’s language — the figures do not change. ' +
  `tax_facts serves sourced background — when and why a country’s GST/VAT began, what it replaced, and true stories ` +
  `(${FACT_COUNT} facts across ${FACT_CODES.length} countries) — for explainers, never for figures. ` +
  'When you repeat a figure or a fact, show its source and verified date from the answer: that receipt is the point ' +
  'of this server. If a tool says a country or year is not covered, say so rather than estimating. ' +
  'For your OWN data — transactions, categories, your real tax position — connect the separate, ' +
  'authenticated 2Fin app MCP at https://api.ai2fin.com/mcp instead. ' + DISCLAIMER;
const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

// A friendly signature on the human-facing responses, for anyone who reads
// headers. ASCII only — header values can't carry emoji / non-Latin1.
const BRAND_HEADER = { 'X-Powered-By': 'Fin the dolphin - 2Fin Tax MCP - ai2fin.com/tools' };

// ── The endpoint's three faces (for a browser GET it's the landing page) ──────
const EXAMPLE_CURL =
  "curl -s https://taxmcp.ai2fin.com -X POST -H 'content-type: application/json' " +
  `-d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":` +
  `{"name":"compute_gst_vat","arguments":{"country":"AU","amount":100}}}'`;

/** ASCII business card — shown when a terminal (curl/wget/httpie) hits GET. */
function asciiCard(): string {
  const t = TOOLS.map((x) => x.name);
  return `
  🐬  FIN'S TAX MCP  —  the tax brain your agent calls
  ${'─'.repeat(54)}

         _.--._                 source-cited tax tools for
      .-'      '-.              your assistant or agent.
     (    o       )             ${ROWS.length} countries · ${TOOLS.length} tools ·
      '-._    _.-'              every answer cites its national
          '--'                  tax authority, with a date.
  ~ ~ ~ ~ ~ ~ ~ ~ ~ ~ ~ ~ ~ ~ ~ ~ ~ ~ ~ ~ ~ ~ ~ ~ ~ ~ ~ ~ ~ ~

  TOOLS
    ${t.slice(0, 3).join('   ')}
    ${t.slice(3).join('   ')}

  CONNECT   add this URL in Claude → Settings → Connectors
            (ChatGPT, Cursor or your own agent too — no login, no key)

  TRY IT    ${EXAMPLE_CURL}

  BROWSER   open https://taxmcp.ai2fin.com for the full page 🌊
  YOUR DATA the authenticated 2Fin app MCP → https://api.ai2fin.com/mcp

  no login · no key · nothing stored · general info, not tax advice
`;
}

/** Branded JSON discovery — for a programmatic GET (an agent or a script). */
function jsonDiscovery() {
  return {
    name: SERVER_INFO.name,
    title: SERVER_INFO.title,
    greeting:
      "🐬 You found Fin's Tax MCP — the tax brain your agent calls. Every answer is source-cited to the national tax authority with a verified date.",
    version: SERVER_INFO.version,
    protocol: 'MCP (JSON-RPC 2.0 over HTTP) — POST your messages to this URL.',
    scope: 'Public tax rates & calculators only — no login, no account data, nothing stored.',
    accountServer:
      'For your own 2Fin data (transactions, live tax position), use the authenticated app MCP at https://api.ai2fin.com/mcp',
    countries: ROWS.length,
    coverage: coverageSummary(),
    tools: TOOLS.map((x) => ({ name: x.name, description: x.description })),
    quickstart: {
      connect:
        'Add https://taxmcp.ai2fin.com as a custom MCP connector in Claude (Settings → Connectors), ChatGPT, Cursor, or your own agent.',
      example: { method: 'tools/call', params: { name: 'compute_gst_vat', arguments: { country: 'AU', amount: 100 } } },
      curl: EXAMPLE_CURL,
    },
    web: 'https://ai2fin.com/tools/taxmcp',
    note: DISCLAIMER,
  };
}

const PUBLIC_ENDPOINT = 'https://taxmcp.ai2fin.com';
const SERVER_CARD_PATH = '/.well-known/mcp/server-card.json';

/**
 * MCP Server Card (SEP-1649) — what a client can know before it connects:
 * who the server is, where to POST, which capabilities initialize will
 * advertise (kept identical to the initialize reply below) and that there is
 * no auth. Built from SERVER_INFO, TOOLS and PROMPTS, so it cannot drift. 2fin
 */
function serverCard() {
  return {
    serverInfo: SERVER_INFO,
    description: `Free, public tax tools for agents: ${COVERAGE_LINE}. Answers include their source and, where it has been checked, the date it was verified.`,
    protocolVersion: SUPPORTED_PROTOCOLS[0],
    supportedProtocolVersions: SUPPORTED_PROTOCOLS,
    transport: { type: 'streamable-http', endpoint: PUBLIC_ENDPOINT },
    capabilities: { tools: { listChanged: false }, prompts: { listChanged: false } },
    authentication: { required: false, schemes: [] as string[], note: 'No login, no API key, nothing stored.' },
    tools: TOOLS.map((t) => ({ name: t.name, title: t.title })),
    prompts: PROMPTS.map((p) => ({ name: p.name, title: p.title })),
    documentationUrl: 'https://ai2fin.com/tools/taxmcp',
    accountServer: 'https://api.ai2fin.com/mcp',
    disclaimer: DISCLAIMER,
  };
}

/** llms.txt — the emerging convention agents & crawlers read to self-orient. */
function llmsTxt(): string {
  return [
    "# Fin's Tax MCP (2Fin)",
    '',
    `> A free, public Model Context Protocol server. Your assistant or agent calls it to look up and compute tax: ${COVERAGE_LINE}. Every answer is cited to its own source with a verified date. No login, no API key, nothing stored.`,
    '',
    '## Connect',
    '- Endpoint: https://taxmcp.ai2fin.com (MCP, JSON-RPC 2.0 over HTTP — POST messages here)',
    '- In Claude: Settings → Connectors → Add custom connector → paste the endpoint. Same idea in ChatGPT, Cursor, or any MCP agent.',
    '',
    '## Tools',
    ...TOOLS.map((x) => `- ${x.name}: ${x.description}`),
    '',
    '## Scope & data',
    '- Public rates & calculators only. For a 2Fin account holder’s own data, use the authenticated app MCP: https://api.ai2fin.com/mcp',
    `- ${DISCLAIMER}`,
    '',
    '## More',
    '- Human page: https://ai2fin.com/tools/taxmcp',
    '- Browser calculators: https://ai2fin.com/tools',
    '',
  ].join('\n');
}

// ── Prompts ───────────────────────────────────────────────────────────────────
// Ready-made starting points a client can list in its prompt picker, so someone
// who has just added the connector has something to click besides a blank box.
// Each one names the tool to use and asks for the source line, which is what
// a first-time user would not know to ask for.
interface PromptArg { name: string; description: string; required?: boolean }
const PROMPTS: { name: string; title: string; description: string; arguments: PromptArg[]; text: (a: Record<string, string>) => string }[] = [
  {
    name: 'gst_vat_on_amount',
    title: 'GST/VAT on an amount',
    description: 'Add or take out GST/VAT on a price, invoice or receipt, with the source shown.',
    arguments: [
      { name: 'country', description: 'Country, e.g. Australia or AU', required: true },
      { name: 'amount', description: 'The amount, e.g. 4400', required: true },
      { name: 'includesTax', description: '"yes" if the amount already includes the tax' },
    ],
    text: (a) =>
      `Using the 2Fin Tax tools (compute_gst_vat), ${/^y/i.test(a.includesTax ?? '') ? 'take the GST/VAT out of' : 'add GST/VAT to'} ${a.amount} in ${a.country}. ` +
      'Show the net, tax and total, and finish with the source authority, its link and the verified date from the answer.',
  },
  {
    name: 'take_home_pay',
    title: 'Take-home pay',
    description: `Income tax and take-home pay on a salary in any of ${INCOME_CODES.length} countries, with the source shown.`,
    arguments: [
      { name: 'country', description: `Country or ISO code — covered: ${INCOME_CODES.join(', ')}`, required: true },
      { name: 'income', description: 'Gross annual salary in local currency', required: true },
      { name: 'municipality', description: 'Finland only: your municipality, e.g. Tampere' },
    ],
    text: (a) =>
      `Using the 2Fin Tax tools (income_tax_estimate), what is the take-home pay on ${a.income} a year in ${a.country}` +
      `${a.municipality ? `, living in ${a.municipality}` : ''}? Break down the tax and levies` +
      `${/^(fi|finland)$/i.test(a.country ?? '') ? ' and give the tax-card rate (veroprosentti)' : ''}, then cite the source and verified date.`,
  },
  {
    name: 'compare_countries',
    title: 'Compare countries',
    description: 'Put several countries’ GST/VAT, income and company tax side by side.',
    arguments: [{ name: 'countries', description: 'Comma-separated, e.g. Germany, France, UK', required: true }],
    text: (a) =>
      `Using the 2Fin Tax tools (compare_countries), compare GST/VAT, top income tax and company tax for ${a.countries} in a table, ` +
      'with each row’s source authority. Say plainly if any country is not covered.',
  },
  {
    name: 'tax_story',
    title: 'The story behind a tax',
    description: 'When and why a country’s GST/VAT began, plus true tax stories — each with its source.',
    arguments: [{ name: 'country', description: 'Country, e.g. Australia — leave blank for famous tax stories worldwide' }],
    text: (a) =>
      `Using the 2Fin Tax tools (tax_facts${a.country ? '' : ', with no country'}), tell me the story behind ${a.country ? `${a.country}’s consumption tax` : 'some famous taxes in history'}. ` +
      'Keep it short and lively, and put the source next to each fact.',
  },
];

function rpc(id: unknown, result: unknown) {
  return { jsonrpc: '2.0', id, result };
}
function rpcError(id: unknown, code: number, message: string) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

function handle(msg: any): object | null {
  if (!msg || typeof msg !== 'object' || typeof msg.method !== 'string') {
    return rpcError(msg?.id ?? null, -32600, 'Invalid Request');
  }
  switch (msg.method) {
    case 'initialize': {
      const requested = typeof msg.params?.protocolVersion === 'string' ? msg.params.protocolVersion : '';
      const protocolVersion = SUPPORTED_PROTOCOLS.includes(requested) ? requested : SUPPORTED_PROTOCOLS[0];
      return rpc(msg.id, { protocolVersion, capabilities: { tools: { listChanged: false }, prompts: { listChanged: false } }, serverInfo: SERVER_INFO, instructions: INSTRUCTIONS });
    }
    case 'prompts/list':
      return rpc(msg.id, { prompts: PROMPTS.map(({ name, title, description, arguments: a }) => ({ name, title, description, arguments: a })) });
    case 'prompts/get': {
      const p = PROMPTS.find((x) => x.name === msg.params?.name);
      if (!p) return rpcError(msg.id ?? null, -32602, `Unknown prompt: ${String(msg.params?.name)}. Available: ${PROMPTS.map((x) => x.name).join(', ')}`);
      const raw = (msg.params?.arguments ?? {}) as Record<string, unknown>;
      const a: Record<string, string> = {};
      for (const [k, v] of Object.entries(raw)) if (v !== undefined && v !== null && String(v).trim()) a[k] = String(v).trim().slice(0, 200);
      const missing = p.arguments.filter((x) => x.required && !a[x.name]).map((x) => x.name);
      if (missing.length) return rpcError(msg.id ?? null, -32602, `Missing required argument(s) for ${p.name}: ${missing.join(', ')}`);
      return rpc(msg.id, { description: p.description, messages: [{ role: 'user', content: { type: 'text', text: p.text(a) } }] });
    }
    case 'notifications/initialized':
      return null; // notification, no response
    case 'ping':
      return rpc(msg.id, {});
    case 'tools/list':
      return rpc(msg.id, { tools: TOOLS });
    case 'tools/call': {
      const { name, arguments: args } = msg.params ?? {};
      // Unknown tool = a protocol-level mistake (invalid params), not a tool
      // execution error — per the MCP spec's two error channels.
      if (!TOOLS.some((t) => t.name === name)) {
        return rpcError(msg.id ?? null, -32602, `Unknown tool: ${String(name)}. Available: ${TOOLS.map((t) => t.name).join(', ')}`);
      }
      try {
        const r = callTool(name, args ?? {});
        if (r.isError) return rpc(msg.id, { content: [{ type: 'text', text: r.text }], isError: true });
        return rpc(msg.id, { content: [{ type: 'text', text: r.text }], structuredContent: r.structured });
      } catch (e) {
        return rpc(msg.id, { content: [{ type: 'text', text: `Error: ${(e as Error).message}` }], isError: true });
      }
    }
    default:
      return rpcError(msg.id ?? null, -32601, `Method not found: ${msg.method}`);
  }
}

/**
 * DATA HEALTH — what is this deployment actually serving, and how old is it?
 *
 * The liveness text ("swimming") answers "is the Worker up", which was never the
 * risk. The risk is a Worker that is up and confidently serving a dataset nobody
 * has refreshed: in 2026 the upstream freshness cron and the generated-data drift
 * guard both stopped running for eight weeks (an account-level Actions lock) and
 * nothing anywhere said so, because every check lived on the side that had died.
 * This report lives on the side that is still running.
 *
 * `fingerprint` is SHA-256 of JSON.stringify(rates) — deliberately the PARSED
 * dataset re-serialised, not the file bytes, so it is immune to CRLF/indent
 * differences between a Windows checkout, the mirror and the inlined bundle.
 * scripts/pipeline-health.mjs computes the same value for the source tree and
 * the public mirror; three equal fingerprints mean every hop is in step.
 *
 * Status is "degraded", never an error: stale data is still the best data on
 * offer and each answer already carries its own mayBeStale flag. `?strict=1`
 * turns degraded into a 503 for monitors that can only read a status code.
 */
let fingerprintMemo: Promise<string> | null = null;
/** What the fingerprint covers: every generated input an answer can come from.
 *  The object is built by fingerprintInputOf() in src/watch.ts so the scheduled
 *  watch hashes the mirror the same way; scripts/pipeline-health.mjs builds the
 *  identical object by hand — keep that one equal. */
function fingerprintInput(): string {
  return fingerprintInputOf({ rates, coverage, finland, engineCommit: engine.ENGINE_COMMIT });
}
function sha256Hex(text: string): Promise<string> {
  return crypto.subtle
    .digest('SHA-256', new TextEncoder().encode(text))
    .then((buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join(''));
}
function datasetFingerprint(): Promise<string> {
  fingerprintMemo ??= sha256Hex(fingerprintInput());
  return fingerprintMemo;
}
async function dataHealth(now: number = Date.now()) {
  const ageDays = (ymd: string) => Math.floor((now - Date.parse(`${ymd}T00:00:00Z`)) / 86_400_000);
  const verified = ROWS.filter((r) => rowProv(r.code)?.verified);
  const dates = verified.map((r) => r.citationDate).filter(Boolean).sort();
  const stale = verified.filter((r) => isStale(r.citationDate)).map((r) => r.code);
  const unverified = ROWS.filter((r) => !rowProv(r.code)?.verified).map((r) => r.code);
  const oldest = dates[0] ?? null;
  // Per capability: how old its oldest VERIFIED citation is. Cheap — a pass
  // over coverage.json — and it is the number that says which one needs a look.
  const capAge = (cites: { citationDate: string; verified: boolean }[]) => {
    const d = cites.filter((c) => c.verified && c.citationDate).map((c) => c.citationDate).sort();
    return { oldestCitation: d[0] ?? null, oldestCitationAgeDays: d[0] ? ageDays(d[0]) : null };
  };
  return {
    status: stale.length ? 'degraded' : 'ok',
    server: SERVER_INFO.version,
    engineCommit: engine.ENGINE_COMMIT,
    coverage: {
      gstVat: { ...COUNTS.gstVat, ...capAge(ROWS) },
      salesTaxSubnational: { countries: SUBNATIONAL_COUNTRIES, regions: COV.subnational.length, verified: COV.subnational.filter((x) => x.verified).length, ...capAge(COV.subnational) },
      incomeTax: { ...COUNTS.incomeTax, ...capAge(COV.income) },
      companyTax: { ...COUNTS.companyTax, ...capAge(COV.company) },
      cgt: { ...COUNTS.cgt, ...capAge(COV.cgt) },
      studentLoan: COUNTS.studentLoan,
      retirement: COUNTS.retirement,
    },
    dataset: {
      rows: ROWS.length,
      fingerprint: await datasetFingerprint(),
      verifiedRows: verified.length,
      unverifiedCodes: unverified,
      oldestCitation: oldest,
      newestCitation: dates[dates.length - 1] ?? null,
      oldestCitationAgeDays: oldest ? ageDays(oldest) : null,
      staleAfterDays: STALE_AFTER_DAYS,
      staleCodes: stale,
    },
    source: 'https://github.com/embracingearth-space/ai2-tax-plugins',
  };
}

/**
 * LANDING FIGURES, computed from the tools themselves.
 *
 * The page's worked examples used to be typed in by hand, and they rotted: the
 * AU take-home example kept quoting 2025-26 after 1 July 2026, when the tool
 * itself had moved on to 2026-27, and the source labels said "Jun 2026" over
 * rows checked in August. A page that sells "every figure has a receipt" cannot
 * carry figures nobody re-checks — so each example is now the live answer.
 */
type Num = Record<string, unknown>;
const pick = (name: string, args: Record<string, unknown>): Num => (callTool(name, args).structured ?? {}) as Num;
let landingFiguresMemo: LandingFigures | null = null;
function landingFigures(): LandingFigures {
  if (landingFiguresMemo) return landingFiguresMemo;
  const gst = pick('compute_gst_vat', { country: 'AU', amount: 4400, mode: 'remove' });
  const au = pick('income_tax_estimate', { country: 'AU', income: 90000 });
  const fi = pick('income_tax_estimate', { country: 'FI', income: 50000, municipality: 'Tampere' });
  const cgt = pick('cgt_estimate', { country: 'FI', proceeds: 12000, yearsHeld: 11 });
  const cmp = pick('compare_countries', { countries: ['DE', 'FR', 'GB'] }) as { rows?: Num[] };
  const auRow = byCode('AU')!;
  const levy = ((au.levies as { name: string; amount: number }[]) ?? []).find((l) => /medicare/i.test(l.name));
  const vat = (cmp.rows ?? []).map((r) => ({
    country: String(r.country),
    rate: String(r.standardRateDisplay),
    authority: String(r.source ?? '').split(/\s[—-]\s/)[0]!,
  }));
  landingFiguresMemo = {
    gst: { net: Number(gst.net), tax: Number(gst.tax), gross: Number(gst.gross), rate: `${Math.round(Number(gst.rate) * 100)}%`, label: monthLabel(auRow.citationDate) },
    au: { takeHome: Number(au.takeHome), incomeTax: Number(au.incomeTax), medicare: levy?.amount ?? 0, taxYear: String(au.taxYear) },
    fi: {
      takeHome: Number(fi.takeHome), taxCardRate: Number(fi.taxCardRate), taxCardWithheld: Number(fi.taxCardWithheld),
      separatelyWithheld: Number(fi.separatelyWithheld), taxYear: String(fi.taxYear),
    },
    fiMunicipalities: FI_MAINLAND_MUNICIPALITIES,
    cgt: { tax: Number(cgt.cgtPayable), cost: Number(cgt.costDeducted), gain: Number(cgt.taxableGain) },
    vat,
    vatLabel: monthLabel((cmp.rows ?? []).map((r) => String(r.dataVerifiedOn)).sort()[0] ?? VERIFIED_ON),
    facts: { count: FACT_COUNT, countries: FACT_CODES.length, global: FACTS.global.length, featured: featuredFacts() },
  };
  return landingFiguresMemo;
}
/** Three facts for the page — fixed picks so the page is stable between loads,
 *  each falling back to the country's first fact if the corpus is re-ordered. */
function featuredFacts(): LandingFigures['facts']['featured'] {
  const want: [string, RegExp][] = [['AU', /birthday cake/i], ['JP', /./], ['IN', /midnight/i]];
  return want.flatMap(([code, re]) => {
    const list = FACTS.countries[code]?.facts ?? [];
    const f = list.find((x) => re.test(x.fact)) ?? list[0];
    return f ? [{ code, country: byCode(code)?.country ?? code, fact: f.fact, sourceName: f.sourceName, sourceUrl: f.sourceUrl }] : [];
  });
}

/** Regions where analytics needs opt-in first. Kept identical to the website's
 *  lib/consent.ts and the core app's analyticsConsent.ts — change all three. */
const OPT_IN_COUNTRIES = new Set([
  'AT', 'BE', 'BG', 'HR', 'CY', 'CZ', 'DK', 'EE', 'FI', 'FR', 'DE', 'GR', 'HU',
  'IE', 'IT', 'LV', 'LT', 'LU', 'MT', 'NL', 'PL', 'PT', 'RO', 'SK', 'SI', 'ES', 'SE',
  'IS', 'LI', 'NO', 'GB', 'IN',
]);
/** Page analytics, only where it may run without a consent banner. This page has
 *  no banner, so an opt-in region — or an unknown one — gets no analytics at
 *  all: the safe failure is silence, never tracking. Unset key → off too. */
function analyticsFor(req: Request, env: Env): LandingAnalytics | null {
  const key = (env?.POSTHOG_KEY ?? '').trim();
  if (!/^phc_[A-Za-z0-9]+$/.test(key)) return null;
  const cc = String((req as Request & { cf?: { country?: string } }).cf?.country ?? req.headers.get('cf-ipcountry') ?? '').toUpperCase();
  if (!/^[A-Z]{2}$/.test(cc) || cc === 'XX' || cc === 'T1' || OPT_IN_COUNTRIES.has(cc)) return null;
  const host = /^https:\/\/[a-z0-9.-]+$/.test(env?.POSTHOG_HOST ?? '') ? env.POSTHOG_HOST! : 'https://us.i.posthog.com';
  return { key, host };
}
interface Env {
  POSTHOG_KEY?: string;
  POSTHOG_HOST?: string;
  /** KV namespace holding the last scheduled-watch result (wrangler.toml [[kv_namespaces]] WATCH). */
  WATCH?: KVNamespace;
  /** Secret: Slack-compatible incoming webhook; `{ text }` is POSTed when the watch needs a human or its status flips. */
  ALERT_WEBHOOK_URL?: string;
  /** Secret, optional: lifts GitHub's anonymous rate limit on the cron hop. */
  GITHUB_TOKEN?: string;
  /** Var, optional: where the live Worker is (defaults to https://taxmcp.ai2fin.com). */
  WATCH_LIVE_URL?: string;
}

const WATCH_KEY = 'latest';
/**
 * SCHEDULED WATCH. The freshness guards were GitHub Actions, and Actions have
 * been dead in the org since a billing lock in July 2026 — the last successful
 * rate-watch ran 81 days before this was written and nothing alerted. This
 * runs the same hops from inside the Worker on a Cloudflare cron (wrangler.toml
 * [triggers]), stores the latest result in KV for GET /health/watch, and posts
 * to ALERT_WEBHOOK_URL when something needs a human or the status flips.
 * NEVER throws: an exception here would just be one more silent guard.
 */
async function runScheduledWatch(env: Env): Promise<WatchResult | null> {
  const log = (msg: string, extra?: unknown) => console.log(`[watch] ${msg}`, extra === undefined ? '' : JSON.stringify(extra));
  try {
    const result = await runWatch({
      fetch: (url, init) => fetch(url, init),
      sha256Hex,
      local: { fingerprint: await datasetFingerprint(), rows: ROWS },
      staleAfterDays: STALE_AFTER_DAYS,
      githubToken: env.GITHUB_TOKEN?.trim() || undefined,
      liveUrl: /^https?:\/\//.test(env.WATCH_LIVE_URL ?? '') ? env.WATCH_LIVE_URL : undefined,
    });
    log(`status=${result.status} needsHuman=${result.needsHuman}`, result.problems);

    let previous: { status?: string } | null = null;
    if (env.WATCH) {
      try {
        previous = (await env.WATCH.get(WATCH_KEY, 'json')) as { status?: string } | null;
      } catch (e) {
        log(`could not read previous result from KV: ${e instanceof Error ? e.message : String(e)}`);
      }
      try {
        await env.WATCH.put(WATCH_KEY, JSON.stringify(result));
      } catch (e) {
        log(`could not store result in KV: ${e instanceof Error ? e.message : String(e)}`);
      }
    } else {
      log('no WATCH KV binding — result not stored; /health/watch will say never-run');
    }

    if (shouldAlert(result, previous)) {
      const text = alertText(result, previous?.status ?? null);
      const url = (env.ALERT_WEBHOOK_URL ?? '').trim();
      if (/^https:\/\//.test(url)) {
        try {
          const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }) });
          log(`alert posted: ${res.status}`);
        } catch (e) {
          log(`alert POST failed: ${e instanceof Error ? e.message : String(e)}`);
        }
      } else {
        log('alert wanted but ALERT_WEBHOOK_URL is not set:\n' + text);
      }
    }
    return result;
  } catch (e) {
    log(`watch itself crashed: ${e instanceof Error ? e.stack ?? e.message : String(e)}`);
    return null;
  }
}

export default {
  async fetch(req: Request, env: Env = {}): Promise<Response> {
    if (req.method === 'OPTIONS') return new Response(null, { headers: cors });
    if (req.method === 'GET') {
      const path = new URL(req.url).pathname.replace(/\/+$/, '') || '/';
      const headers = { ...cors, ...BRAND_HEADER };

      // /.well-known/* is a namespace agents probe for capabilities (RFC 8615).
      // Only the MCP Server Card lives here. Every other well-known path answers
      // 404 JSON: the catch-all below used to answer ANY path 200, so
      // /.well-known/oauth-protected-resource looked like auth metadata for a
      // server that has no auth at all. 2fin
      if (path === '/.well-known' || path.startsWith('/.well-known/')) {
        if (path === SERVER_CARD_PATH) {
          return new Response(`${JSON.stringify(serverCard(), null, 2)}\n`, {
            headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=3600', ...headers },
          });
        }
        return new Response(`${JSON.stringify({ error: 'not_found', path, serverCard: `${PUBLIC_ENDPOINT}${SERVER_CARD_PATH}`, auth: 'none' })}\n`, {
          status: 404,
          headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers },
        });
      }

      // Tiny self-orientation routes for monitors and agents.
      // The last scheduled-watch result (see runScheduledWatch). Public: it
      // carries no secrets — hop states, row counts and a fingerprint.
      if (path === '/health/watch') {
        let stored: unknown = null;
        try {
          stored = env.WATCH ? await env.WATCH.get(WATCH_KEY, 'json') : null;
        } catch {
          stored = null;
        }
        const body = stored ?? { status: 'never-run', needsHuman: null, note: 'the scheduled watch has not stored a result yet (no run, or no WATCH KV binding)' };
        return new Response(`${JSON.stringify(body, null, 2)}\n`, {
          headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers },
        });
      }
      if (path === '/health' || path === '/healthz') {
        const report = await dataHealth();
        const strict = new URL(req.url).searchParams.has('strict');
        return new Response(`${JSON.stringify(report, null, 2)}\n`, {
          status: strict && report.status !== 'ok' ? 503 : 200,
          headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers },
        });
      }
      if (path === '/ping') {
        return new Response("🐬 swimming — Fin's Tax MCP is up.\n", { headers: { 'Content-Type': 'text/plain; charset=utf-8', ...headers } });
      }
      if (path === '/llms.txt') {
        return new Response(llmsTxt(), { headers: { 'Content-Type': 'text/plain; charset=utf-8', ...headers } });
      }
      // A real robots.txt (previously this fell through to the ASCII card,
      // which parses as "no rules" but reads as sloppy). One page, all welcome.
      if (path === '/robots.txt') {
        return new Response('User-agent: *\nAllow: /\n\n# Single-page MCP endpoint. Human docs: https://ai2fin.com/tools/taxmcp\n', {
          headers: { 'Content-Type': 'text/plain; charset=utf-8', ...headers },
        });
      }

      // One endpoint, three faces — chosen by who's asking:
      //   • a browser (Accept: text/html)     → the marketing landing page
      //   • a terminal (curl/wget/httpie UA)  → an ASCII business card
      //   • an agent/script (everything else) → branded JSON discovery
      // The MCP protocol itself is POST (below) — except for one GET: a
      // Streamable HTTP client (the official SDK, and directory health checkers
      // built on it, e.g. Glama's) opens `GET` with `Accept: text/event-stream`
      // after initialize to start a server-to-client stream. The spec says the
      // server MUST answer that with an SSE stream or 405. Answering 200 with a
      // discovery card made the SDK read it as a stream, reconnect and give up,
      // so checkers marked a healthy server "unhealthy" (Glama, Oct 2026).
      // This server has nothing to push, so: 405, as the spec allows. 2fin
      // Media types are case-insensitive (RFC 9110), so compare lower-cased.
      const accept = (req.headers.get('accept') || '').toLowerCase();
      const ua = req.headers.get('user-agent') || '';
      if (accept.includes('text/event-stream') && !accept.includes('text/html')) {
        return new Response(null, { status: 405, headers: { Allow: 'POST, OPTIONS', ...headers } });
      }
      if (accept.includes('text/html')) {
        const analytics = analyticsFor(req, env);
        return new Response(
          renderLanding({ countryCount: ROWS.length, coverage: coverageSummary(), tools: TOOLS.map((t) => t.name), figures: landingFigures(), analytics }),
          // The HTML varies by visitor region (analytics on or off), so no shared cache may keep one copy for all.
          { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'private, no-store', ...headers } },
        );
      }
      if (/\b(curl|wget|httpie)\b/i.test(ua)) {
        return new Response(asciiCard(), { headers: { 'Content-Type': 'text/plain; charset=utf-8', ...headers } });
      }
      return new Response(JSON.stringify(jsonDiscovery(), null, 2), { headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers } });
    }
    if (req.method !== 'POST') {
      return new Response(
        "🐬 Fin didn't catch that. POST a JSON-RPC message to call a tool, or open https://taxmcp.ai2fin.com in a browser. Tools: " + TOOLS.map((t) => t.name).join(', ') + '.\n',
        { status: 405, headers: { 'Content-Type': 'text/plain; charset=utf-8', Allow: 'GET, POST, OPTIONS', ...cors, ...BRAND_HEADER } },
      );
    }

    let body: any;
    try {
      body = await req.json();
    } catch {
      return Response.json(rpcError(null, -32700, 'Parse error'), { headers: cors });
    }

    // Support a single message or a batch.
    if (Array.isArray(body)) {
      const out = body.map(handle).filter(Boolean);
      return Response.json(out, { headers: cors });
    }
    const res = handle(body);
    if (res === null) return new Response(null, { status: 202, headers: cors });
    return Response.json(res, { headers: cors });
  },

  /** Cloudflare cron (wrangler.toml [triggers]). Awaited, so the run completes
   *  before the invocation ends; never throws — see runScheduledWatch. */
  async scheduled(_event: ScheduledEvent, env: Env = {}, _ctx?: ExecutionContext): Promise<void> {
    await runScheduledWatch(env);
  },
};
