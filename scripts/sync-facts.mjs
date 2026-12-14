#!/usr/bin/env node
/**
 * Regenerate data/facts.json from the website's sourced tax-facts corpus.
 *
 *   node scripts/sync-facts.mjs          # write data/facts.json
 *   node scripts/sync-facts.mjs --check  # exit 1 if data/facts.json is out of date
 *
 * WHY A COPY. The corpus is editorial content the site owns
 * (Website Front/content/taxFacts.ts — every fact carries a real source URL),
 * and the Worker cannot import it: the mirror repo ships tax-mcp/ on its own,
 * and the dashboard bundle is one dependency-free file. So the Worker reads a
 * generated JSON copy, the same way it reads rates.json, and this script is the
 * only thing that writes it. The website's jest suite
 * (__tests__/taxMcpFacts.test.ts) fails when the two disagree.
 *
 * Needs Node 22.18+ / 23.6+ (native TypeScript type stripping) to import the
 * .ts corpus directly. 2fin
 */
import { writeFileSync, readFileSync, existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const corpusPath = join(root, '..', 'Website Front', 'content', 'taxFacts.ts');
const outPath = join(root, 'data', 'facts.json');

if (!existsSync(corpusPath)) {
  console.log('• Website Front/content/taxFacts.ts not present — skipped (mirror checkout?)');
  process.exit(0);
}

const { countryFacts, globalPhenomena, whatIsConsumptionTax } = await import(pathToFileURL(corpusPath).href);

/** Shape the Worker reads. Keys sorted so the diff only moves when content does. */
export function buildFacts(corpus) {
  const countries = {};
  for (const code of Object.keys(corpus.countryFacts).sort()) {
    const c = corpus.countryFacts[code];
    countries[code] = {
      ...(c.originYear ? { originYear: c.originYear } : {}),
      ...(c.originDate ? { originDate: c.originDate } : {}),
      ...(c.replaced ? { replaced: c.replaced } : {}),
      ...(c.originStory ? { originStory: c.originStory } : {}),
      facts: c.facts.map((f) => ({
        fact: f.fact,
        ...(f.detail ? { detail: f.detail } : {}),
        sourceName: f.sourceName,
        sourceUrl: f.sourceUrl,
        // The GST/VAT corpus predates `topic`; every fact the Worker reads carries one.
        topic: f.topic ?? 'gst',
        ...(f.verifiedDate ? { verifiedDate: f.verifiedDate } : {}),
      })),
    };
  }
  const global = corpus.globalPhenomena.map((p) => ({
    title: p.title,
    fact: p.fact,
    ...(p.detail ? { detail: p.detail } : {}),
    sourceName: p.sourceName,
    sourceUrl: p.sourceUrl,
  }));
  return { primer: corpus.whatIsConsumptionTax, countries, global };
}

const next = `${JSON.stringify(buildFacts({ countryFacts, globalPhenomena, whatIsConsumptionTax }), null, 2)}\n`;

if (process.argv.includes('--check')) {
  const current = existsSync(outPath) ? readFileSync(outPath, 'utf8').replace(/\r\n/g, '\n') : '';
  if (current !== next) {
    console.error('✗ tax-mcp/data/facts.json is out of date — run: node tax-mcp/scripts/sync-facts.mjs');
    process.exit(1);
  }
  console.log('✓ tax-mcp/data/facts.json matches the corpus');
} else {
  writeFileSync(outPath, next);
  const n = Object.values(JSON.parse(next).countries).reduce((s, c) => s + c.facts.length, 0);
  console.log(`✓ Wrote ${Object.keys(JSON.parse(next).countries).length} countries, ${n} facts → tax-mcp/data/facts.json`);
}
