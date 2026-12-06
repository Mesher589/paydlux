## Canonical copy (verified 2026-11-30)
- Name (server): Paydlux — spend-limited payments for AI agents
- Name (API venue): Paydlux Check
- One-liner (<=60ch): 402 endpoint checks + spending caps on the Stellar ledger
- Short (<=160ch): Open-source payment infrastructure for AI agents: check.paydlux.com vets a 402 endpoint's terms before the agent pays; the spending mandate is enforced on the Stellar ledger.
- Medium: Payment infrastructure for AI agents: a 402/x402 endpoint checker that vets a paid endpoint's terms before the agent pays (0.08 XLM per report, ledger-verified proof; free quick verdict at POST /free), with a spending mandate enforced on the Stellar ledger. Open source, MIT.
- Long: AI agents pay per-call HTTP 402 endpoints with no idea whether the terms are sane, from raw wallets with no ceiling. Paydlux is open-source (MIT) payment infrastructure that fixes both sides: check.paydlux.com parses a 402 endpoint's own payment terms (payTo, asset, network, amount) and returns PAYABLE / NOT_PAYABLE / REFUSED as a report with a ledger-verified proof — 0.08 XLM on Stellar mainnet, and it refuses to vouch for terms it cannot read (free quick verdict at POST /free). The @paydlux/agent MCP server runs purchases through a spending mandate enforced as a Stellar ledger signer, so a human-set ceiling survives a compromised or prompt-injected agent. No accounts, no API keys: the ledger is the receipt.
- URLs: repo https://github.com/Mesher589/paydlux | site https://paydlux.com | checker https://check.paydlux.com | OpenAPI https://paydlux.com/openapi.json | llms.txt https://paydlux.com/llms.txt | server card https://paydlux.com/.well-known/mcp/server-card.json
- Install: npx @paydlux/agent mcp  (mcpServers JSON: {"mcpServers":{"paydlux":{"command":"npx","args":["@paydlux/agent","mcp"]}}})  | Node >= 20 | npm: @paydlux/agent (0.1.32)
- MCP Registry name: io.github.Mesher589/paydlux | License: MIT | Category: software / developer tools (NEVER "payment processor")
- Logo: https://paydlux.com/favicon.svg (square SVG) | OG image: https://paydlux.com/og-image.png
- Contact: founder@paydlux.com | Support: https://github.com/Mesher589/paydlux/issues
- Entity: individual / sole proprietor (no registered company; if a venue hard-requires company registration or gov-ID/KYC -> STOP, record blocked-KYC)
- Banned claims: "audited", fabricated metrics. Price facts: full report 0.08 XLM (~$0.01), quick verdict free.
- x402/payment facts (if asked): paid endpoint POST https://check.paydlux.com/check; terms via GET https://paydlux.com/api/check; scheme "stellar-exact", asset stellar:public (native XLM, 7 decimals), first-party facilitator (MIT code in repo).

## PulseMCP — submit URL is Cloudflare-blocked; venue directs to hello@pulsemcp.com
Ready-to-send email (owner sends from founder@paydlux.com):
To: hello@pulsemcp.com
Subject: MCP server submission: Paydlux (io.github.Mesher589/paydlux)
Body:
Hello,

Requesting a PulseMCP listing for Paydlux — open-source payment infrastructure for AI agents (MIT).

- GitHub: https://github.com/Mesher589/paydlux
- MCP server: @paydlux/agent (npm), stdio: npx -y @paydlux/agent mcp
- Official MCP Registry: io.github.Mesher589/paydlux (active)
- Server card: https://paydlux.com/.well-known/mcp/server-card.json
- What it does: vets a 402 endpoint's own terms before an agent pays (check.paydlux.com, 0.08 XLM per report with a ledger-verified proof on Stellar mainnet; free quick verdict at POST /free), and runs agent purchases through a spending mandate enforced as a Stellar ledger signer so a human-set ceiling survives a compromised agent.
- License: MIT. Pricing: 0.08 XLM (~$0.01) per full check; quick verdict free.
- Author: individual developer (no company entity).

Contact: founder@paydlux.com
