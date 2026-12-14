<img src="assets/logo-400.png" alt="2Fin" width="72" align="right" />

# 2Fin Tax MCP

**Source-cited tax for your assistant.**

Free, no-login tax tools for any assistant that speaks the [Model Context Protocol](https://modelcontextprotocol.io): GST/VAT, income, company and capital gains tax, with every answer cited to the national tax authority and the date it was checked.

- **Endpoint:** `https://taxmcp.ai2fin.com` (streamable HTTP, JSON-RPC, no API key, stateless)
- **Source of truth:** the same tax engine behind the free calculators at [ai2fin.com/tools](https://ai2fin.com/tools/compare)
- **General information, not tax advice.** Each answer says so, and names the authority to confirm with.

## Connect it

The same URL works everywhere. Paste it once and the 10 tools appear.

**Claude** (claude.ai and Claude Desktop): Settings → Connectors → Add custom connector → `https://taxmcp.ai2fin.com`

**Claude Code:**

```bash
claude mcp add --transport http 2fin-tax https://taxmcp.ai2fin.com
```

**ChatGPT** (developer mode): open [chatgpt.com/plugins](https://chatgpt.com/plugins) → **+** → **Add custom MCP server**. Use `https://taxmcp.ai2fin.com` as the Server URL, choose **No authentication**, then create it and install it.

**Cursor:** add to `.cursor/mcp.json` (or `~/.cursor/mcp.json` for every project):

```json
{ "mcpServers": { "2fin-tax": { "url": "https://taxmcp.ai2fin.com" } } }
```

**VS Code** (Copilot): run **MCP: Add Server** from the Command Palette, choose **HTTP**, and enter `https://taxmcp.ai2fin.com`.

**stdio.** For clients that only run local servers, this repo's connector relays stdio to the hosted endpoint (Node 18+, no dependencies):

```json
{
  "mcpServers": {
    "2fin-tax": { "command": "npx", "args": ["-y", "github:ai2finlive/ai2fin-tax-mcp"] }
  }
}
```

or with Docker:

```bash
docker build -t 2fin-tax-mcp . && docker run -i --rm 2fin-tax-mcp
```

## Try asking

- "An Australian invoice is $4,400 including GST. How much of that is GST?"
- "Compare VAT, top income tax and company tax in Germany, Ireland and Estonia."
- "What is take-home pay on €60,000 a year in Tampere, Finland?"

Each answer names the authority behind the figure, such as the ATO, Revenue or Verohallinto, with the date it was verified.

## Coverage

| Capability | Countries |
| --- | --- |
| GST/VAT standard rates | 193 |
| Income tax and take-home | 57 |
| Company tax | 139 |
| Capital gains tax | 71 |
| State and provincial sales tax | US and Canada |
| HELP/HECS and superannuation | Australia |

In full: standard national GST/VAT rates for 193 countries; state and provincial sales tax for the US and Canada; income tax for 57 countries; company tax for 139; capital gains for 71.

A country outside a tool's coverage gets "not covered", never a guess. Where a figure is not verified against the authority, the answer says "not verified — confirm with" that authority.

## Tools

| Tool | Title | What it does |
| --- | --- | --- |
| `tax_rate_lookup` | Tax rate lookup | Headline GST/VAT, top income tax and company tax rates for 193 countries, plus US state and Canadian provincial sales tax. |
| `tax_rate_as_of` | Tax rate on a date | The GST/VAT standard rate that applied in a country on a given date. |
| `compute_gst_vat` | GST/VAT calculator | Add or remove a country's GST/VAT (or other national consumption tax) on an amount: net, tax and gross. |
| `compare_countries` | Compare countries | GST/VAT, top income tax and company tax side by side across several countries. |
| `income_tax_estimate` | Income tax estimate | Income tax and take-home pay for 57 countries over effective-dated brackets, with each country's levies and offsets. |
| `company_tax_estimate` | Company tax estimate | Company tax on an annual profit for 139 countries, marking which are verified against the national authority. |
| `cgt_estimate` | Capital gains estimate | Capital gains tax on one sale of shares or property by a resident individual, for 71 countries. |
| `student_loan_repayment` | HELP/HECS repayment | The compulsory annual Australian study-loan repayment from repayment income, effective-dated by financial year. |
| `superannuation_estimate` | Australian super estimate | Superannuation Guarantee, concessional cap usage, contributions tax and Division 293. |
| `tax_facts` | Tax facts | When and why a country's GST/VAT began, and other true, sourced stories about its tax system. |

All tools are read-only and idempotent, and each declares an output schema.

## Quick check

```bash
curl -s https://taxmcp.ai2fin.com -X POST -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"compute_gst_vat","arguments":{"country":"AU","amount":100,"mode":"add"}}}'
```

## What's in this repo

The hosted server does the computing. This repo is the public home of the listing and a small stdio connector ([`bin/stdio-proxy.mjs`](bin/stdio-proxy.mjs)) that forwards JSON-RPC to the endpoint. It contains no tax logic or data. Set `TAX_MCP_URL` to point it at another deployment.

```bash
npm test   # connector tests (local stand-in endpoint, no network)
```

## Privacy

The endpoint is stateless: it computes over public rate data and stores nothing you send.

## License

MIT for the code in this repo. See [LICENSE](LICENSE).

---

For your own books (transactions, receipts and your real tax position), connect the 2Fin app MCP, the **Intelligent ledger for your assistant**: <https://ai2fin.com/assistant-ledger>.
