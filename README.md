# 2Fin Tax MCP

[![ai2finlive/ai2fin-tax-mcp MCP server](https://glama.ai/mcp/servers/ai2finlive/ai2fin-tax-mcp/badges/score.svg)](https://glama.ai/mcp/servers/ai2finlive/ai2fin-tax-mcp)

**Source-cited tax for your assistant.**

A free, public [Model Context Protocol](https://modelcontextprotocol.io) server. Your assistant can look up tax rates, add or remove GST/VAT, estimate income, company and capital gains tax, and compare countries. Every figure comes back with its source and the date it was checked.

- **Endpoint:** `https://taxmcp.ai2fin.com` (streamable HTTP)
- **No login, no API key.** It is stateless and stores nothing you send.
- **General information, not tax advice.** Each answer says so, and points to the authority to confirm with.

## Connect it

The same URL works everywhere. Paste it once and the 10 tools appear.

**Claude** (claude.ai and Claude Desktop): Settings → Connectors → Add custom connector → `https://taxmcp.ai2fin.com`

**Claude Code:**

```bash
claude mcp add --transport http ai2fin-tax https://taxmcp.ai2fin.com
```

**ChatGPT** (developer mode): open [chatgpt.com/plugins](https://chatgpt.com/plugins) → **+** → **Add custom MCP server**. Use `https://taxmcp.ai2fin.com` as the Server URL, choose **No authentication**, then create it and install it.

**Cursor:** add to `.cursor/mcp.json` (or `~/.cursor/mcp.json` for every project):

```json
{ "mcpServers": { "ai2fin-tax": { "url": "https://taxmcp.ai2fin.com" } } }
```

**VS Code** (Copilot): run **MCP: Add Server** from the Command Palette, choose **HTTP**, and enter `https://taxmcp.ai2fin.com`.

**Cline** and other clients: see [llms-install.md](llms-install.md).

> The public repo ([ai2finlive/ai2fin-tax-mcp](https://github.com/ai2finlive/ai2fin-tax-mcp)) shows its own README, kept here in [mirror/README.md](mirror/README.md). That repo is a listing plus a stdio connector, not a copy of this folder, so update it by copying that one file across.

## Try asking

- "An Australian invoice is $4,400 including GST. How much of that is GST?"
- "Compare VAT, top income tax and company tax in Germany, Ireland and Estonia."
- "What is take-home pay on €60,000 a year in Tampere, Finland?"

Each answer names the authority behind the figure, such as the ATO, Revenue or Verohallinto, with the date it was verified.

## Coverage

| Capability | Countries |
|---|---|
| GST/VAT standard rates | 193 |
| Income tax and take-home | 57 |
| Company tax | 139 |
| Capital gains tax | 71 |
| State and provincial sales tax | US and Canada |
| HELP/HECS and superannuation | Australia |

In full: standard national GST/VAT rates for 193 countries; state and provincial sales tax for the US and Canada; income tax for 57 countries; company tax for 139; capital gains for 71. The counts are generated from the engine's data (`data/coverage.json`), and a test fails if this page drifts from them.

A country outside a tool's coverage gets "not covered", never a guess. Every result carries a "general information, not tax advice" note and cites its OWN source and date: an income answer cites the income-tax authority, not the GST/VAT row. Unverified figures say "not verified — confirm with" the authority.

## Tools

| Tool | Title | What it does |
|---|---|---|
| `tax_rate_lookup` | Tax rate lookup | A country's GST/VAT, income and company tax rates; pass `region` for US state or Canadian provincial sales tax |
| `tax_rate_as_of` | Tax rate on a date | The GST/VAT rate that applied on a given date — for back-dated invoices and amended returns |
| `compute_gst_vat` | GST/VAT calculator | Add or remove a country's GST/VAT (or other national consumption tax, e.g. Japan's consumption tax, Malaysia's SST) on an amount; `region` for US/Canadian sales tax |
| `compare_countries` | Compare countries | Compare headline GST/VAT, income and company tax across countries — [ai2fin.com/tools/compare](https://ai2fin.com/tools/compare) as a callable; pass an optional `income` (read in each country's own currency, not converted) to add each country's `income_tax_estimate` result |
| `income_tax_estimate` | Income tax estimate | Income tax and take-home over the engine's effective-dated brackets for 57 countries, with `region` for US states, Canadian provinces and Scotland (Finland with municipality, church tax and the tax-card rate) |
| `company_tax_estimate` | Company tax estimate | Company tax at the headline rate for 139 countries (28 verified against the national authority, the rest marked indicative) |
| `cgt_estimate` | Capital gains estimate | Capital-gains tax for resident individuals in 71 countries — a figure where the rule can be computed, the rule text where it cannot; FI with the deemed acquisition cost, 30%/34% and the €1,000 rule |
| `student_loan_repayment` | HELP/HECS repayment | HELP/HECS compulsory repayment on the 2025-26 marginal system, effective-dated thresholds (AU) |
| `superannuation_estimate` | Australian super estimate | Super Guarantee, concessional cap, contributions tax and Division 293 surcharge (AU) |
| `tax_facts` | Tax facts | Sourced facts and origin stories — when and why each GST/VAT began, what it replaced, and true tax stories, each linked to its source; optional `topic` filter |

Every tool is read-only and idempotent, and makes no outside calls (`readOnlyHint`, `idempotentHint`, `openWorldHint: false`).

The GST/VAT tools' answers may also include one sourced background fact (`relatedFact`, plus one `Background:` line) about that country's tax, picked deterministically per country and UTC day; the figures never depend on it.

It also offers four ready-made **prompts** (`prompts/list`): GST/VAT on an amount, take-home pay, compare countries, and the story behind a tax.

## Data = single source

`data/rates.json`, `data/coverage.json` (what each capability covers, with its citations, plus US/Canadian sales tax), `src/taxEngine.generated.js` (the engine's income, company and CGT calculators, bundled verbatim) and `data/finland.json` (Finland's scales, contribution rates and all 308 municipal and parish rates — the tool answers for the 292 on the mainland; Åland is out of scope) are produced by the website's `gen:tax` pipeline — the same source behind the [calculator and comparison pages](https://ai2fin.com/tools/compare) — so the MCP, the widgets and the pages never disagree. Don't hand-edit them.

`data/facts.json` is generated from the website's sourced facts corpus (`Website Front/content/taxFacts.ts`) by `node scripts/sync-facts.mjs`; the website's test suite fails when the two drift.

## Run / deploy

```bash
cd tax-mcp
npm install
npm run dev      # local: POST JSON-RPC to http://localhost:8787
npm run deploy   # to Cloudflare; then map a route e.g. taxmcp.ai2fin.com
npm run bundle   # writes dist/worker.js — a single paste-ready file for the
                 # Cloudflare dashboard editor when the CLI isn't available
```

Full deploy steps (dashboard copy-paste **or** CLI): **[DEPLOY.md](DEPLOY.md)**.

Abuse protection is via the Cloudflare dashboard (rate limiting + WAF) — not auth.

## Scheduled health watch

The freshness guards on the tax-data pipeline used to be GitHub Actions, and Actions have been dead in the org since a billing lock in July 2026 — the last successful `rate-watch` run was 81 days old before anything noticed. So the Worker now watches the pipeline itself: a Cloudflare cron (`[triggers] crons = ["17 3 * * *"]` in `wrangler.toml`, daily at 03:17 UTC) runs `scheduled()` in `src/index.ts`, which drives the pure hops in `src/watch.ts`:

| Hop | Question | Fails when |
|---|---|---|
| `cron` | Did `rate-watch` in `embracingearth-space/ai2-tax-plugins` run **and succeed** in the last 9 days? (GitHub API; dead-man's switch) | No success inside the window — or never |
| `mirror` | Does the public mirror `embracingearth-space/ai2fin-tax-mcp` serve the dataset this Worker was built from? (same fingerprint as `/health`) | The fingerprints differ (row counts reported) |
| `live` | Does `https://taxmcp.ai2fin.com/health` publish this build's fingerprint? | The deployed Worker is a different build |
| `citations` | Is any verified citation in the bundled `rates.json` older than `STALE_AFTER_DAYS` (365)? | One or more are |

Every hop lands in exactly one of `ok`, `fail` or `unknown`. **`unknown` ("could not check" — timeout, rate limit, DNS) is never folded into healthy**: the run's `status` is then `unknown`, `needsHuman` is `true`, and the alert says so. A guard that cannot see must say so — that silence is the bug this exists to end.

Each run stores its result in the `WATCH` KV namespace and, when `needsHuman` is true **or the status flipped since the last run** (including the recovery), POSTs a Slack-compatible `{ "text": … }` to `ALERT_WEBHOOK_URL` if it is set. It always logs. `scheduled()` never throws.

**Read it:** `GET /health/watch` returns the last stored result (public; no secrets — hop states, row counts, fingerprint, `needsHuman`), or `{ "status": "never-run" }` while KV is empty. The existing `/health` is unchanged.

**One-time setup** (the dashboard-attached build deploys the cron trigger and the KV binding from `wrangler.toml`, so after this nothing needs clicking):

```bash
cd tax-mcp
npx wrangler kv namespace create WATCH      # paste the printed id into wrangler.toml [[kv_namespaces]]
npx wrangler secret put ALERT_WEBHOOK_URL   # Slack-compatible incoming webhook; optional (without it: logs only)
npx wrangler secret put GITHUB_TOKEN        # optional: lifts GitHub's 60 req/hr anonymous limit on the cron hop
```

Vars: `WATCH_LIVE_URL` (optional) overrides the live Worker URL the `live` hop fetches. To fire a run by hand: `npx wrangler dev --test-scheduled` then `curl 'http://localhost:8787/__scheduled?cron=17+3+*+*+*'`.

The watch does not fix anything: a `mirror` failure still means `node scripts/sync-mirror.mjs --push` by hand from this repo, and a `cron` failure means running `rate-watch` by hand in the engine repo until Actions are back. The laptop version of the same checks is `npm run health` (`scripts/pipeline-health.mjs`), which also compares against the checked-out tree rather than the deployed build.

## Quick check

A `GET` to the root returns server info; the MCP handshake is `POST` JSON-RPC (`initialize` → `tools/list` → `tools/call`). It pairs with the live comparison tool at [ai2fin.com/tools/compare](https://ai2fin.com/tools/compare).

```bash
curl -s https://taxmcp.ai2fin.com -X POST -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"compute_gst_vat","arguments":{"country":"AU","amount":100,"mode":"add"}}}'
```

---

For your own books (transactions, receipts and your real tax position), connect the 2Fin app MCP, the **Intelligent ledger for your assistant**: <https://ai2fin.com/assistant-ledger>.
