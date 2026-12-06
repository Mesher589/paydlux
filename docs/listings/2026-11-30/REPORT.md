# paydlux third-party listing report — 2026-11-30

Target: check.paydlux.com (OpenAPI service) + @paydlux/agent MCP server.
Rules applied: no paid placement anywhere; no category "payment processor"; individual/sole-proprietor paths; no KYC venues attempted; never claim "audited".

| # | Venue | URL | Status | Evidence |
|---|-------|-----|--------|----------|
| 1 | Official MCP Registry | https://registry.modelcontextprotocol.io/v0/servers?search=paydlux | submitted-live | `io.github.Mesher589/paydlux` v0.1.31, `status: active`, publishedAt 2026-11-25T23:47:27Z (API readback 2026-11-30). npm latest is 0.1.32 — refresh needs owner device login, exact steps in `mcp-registry-version-bump.md` |
| 2 | LobeHub Market | https://market.lobehub.com/s/plugins/mesher589-paydlux | submitted-live | API readback 2026-11-30: `isValidated:true, isClaimed:true, installCount:2`. Note: `deploymentOptions:[]` still — see `lobehub-note.md` |
| 3 | mcpservers.org (Awesome MCP Servers) | https://mcpservers.org (listing pending) | submitted-live (awaiting review ≤2 weeks, free plan) | Form submitted 2026-11-30 with free plan (no login, contact founder@paydlux.com). On-page confirmation: “Submission Successful! Your MCP server "Paydlux" has been submitted successfully. Review within 2 weeks.” Exact field text in `submitted-mcpservers-org.md` |
| 4 | APIs.guru / openapi-directory (OpenAPI) | https://github.com/APIs-guru/openapi-directory/issues/4822 | submitted-live (official request route, open) | Issue #4822 “Add "Paydlux Check" API” with the exact official add-api form payload (format openapi, official true, url https://paydlux.com/openapi.json, category application_development). Body verified by readback. Label could not be self-applied (non-collaborator) — maintainers triage via issue queue |
| 5 | X402blockchains/awesome-x402 | https://github.com/X402blockchains/awesome-x402/pull/31 | submitted-live (PR open, awaiting maintainer) | PR #31, 1 line added under “Developer tools”, affiliation disclosed in PR body |
| 6 | X402blockchains/x402-registry | https://github.com/X402blockchains/x402-registry/pull/64 | submitted-live (PR open, awaiting review) | PR #64 “List Paydlux Check”, full proposal at `proposals/paydlux-check.md` (scheme stellar-exact, native XLM, first-party 402 door) |
| 7 | michielpost/x402-dev (x402dev.com list) | https://github.com/michielpost/x402-dev/blob/master/Projects.md | submitted-live (already listed) | “paydlux check” entry present on `master` Projects.md line 124 with correct terms/pricing (verified by raw fetch 2026-11-30) — no action needed |
| 8 | AlternativeTo | https://alternativeto.net/software/paydlux/about/ | submitted-live (pre-existing, owner-managed) | Listing exists, added by the “Paydlux” account Nov 26 2026; category Development; 8 alternatives; indexed (appears on Stripe/CoinGate/NOWPayments alternative pages). No action this round |
| 9 | Glama | https://glama.ai/mcp/servers (no paydlux profile) | prepared-awaiting-owner | Submission requires GitHub OAuth by the repo owner (owner-verification per Glama methodology; personal repo auto-associates, glama.json not needed). Fields in `paste-ready/glama.md`. Verified 2026-11-30: search returns zero paydlux results |
| 10 | punkpeye/awesome-mcp-servers | https://github.com/punkpeye/awesome-mcp-servers | blocked-by-dependency (until #9) | CONTRIBUTING requires a backlink to a Glama listing, checked before merge. Entry text ready in `paste-ready/awesome-mcp-servers.md`; open PR after Glama listing exists |
| 11 | Smithery | https://smithery.ai | prepared-awaiting-owner | Not listed (no site:smithery.ai result); registry API unauthenticated query errored. Needs owner GitHub sign-in. Fields in `paste-ready/smithery.md` |
| 12 | MCP Market (mcpmarket.com) | https://mcpmarket.com/submit | prepared-awaiting-owner | Free path = enter GitHub repo + account “Connect”; the only visible submit CTA is the $29 paid promotion — declined per no-paid-placement rule, not clicked past checkout boundary. Fields in `paste-ready/mcpmarket.md` |
| 13 | mcp.so | https://mcp.so/submit | prepared-awaiting-owner | Free listing exists behind “Sign In” (GitHub); paid instant-listing route $39 declined. Fields in `paste-ready/mcp-so.md` |
| 14 | PulseMCP | https://www.pulsemcp.com/submit | prepared-awaiting-owner | Submit URL returns Access Denied (Cloudflare); venue directs to hello@pulsemcp.com. Ready-to-send email text in `paste-ready/pulsemcp-email.md` |
| 15 | Docker MCP Catalog | https://hub.docker.com/mcp | prepared-awaiting-owner | Requires Docker ID + server config PR; paste fields in `paste-ready/docker-mcp-catalog.md` |
| 16 | cursor.directory | https://cursor.directory | skipped-format-mismatch | Now a Cursor-plugin marketplace; no free third-party MCP-server submit path found in this pass |
| 17 | public-apis (GitHub catalog) | https://github.com/public-apis/public-apis | skipped-criteria | Catalog wants free/no-key APIs; paydlux core is metered (free endpoint is a teaser verdict) and no fitting category |

## Canonical facts used in every submission (verified live 2026-11-30)
- Product: open-source (MIT) payment infrastructure for AI agents; 402/x402 handshake; spending mandate enforced on the Stellar ledger.
- Checker: https://check.paydlux.com vets a 402 endpoint's terms before an agent pays — 0.08 XLM per report, ledger-verified proof; free quick verdict `POST /free`.
- Machine-readable: https://paydlux.com/.well-known/mcp/server-card.json, https://paydlux.com/openapi.json, https://paydlux.com/llms.txt, npm `@paydlux/agent` (latest 0.1.32), MCP registry name `io.github.Mesher589/paydlux`.
- Not audited (never stated); no registered company — individual/sole-proprietor; categories chosen: software/developer-tools/Finance — never “payment processor”.

## Follow-ups for owner (in priority order)
1. Glama submit (GitHub OAuth, ~2 min) → unblocks the awesome-mcp-servers PR (text ready).
2. MCP Registry refresh to 0.1.32 (`mcp-registry-version-bump.md`, device login required — chain login+publish).
3. LobeHub: republish so README enrichment fills `deploymentOptions` (`lobehub-note.md`).
4. Smithery / mcp.so / MCP Market sign-ins; send PulseMCP email. All paste text saved under `paste-ready/`.
