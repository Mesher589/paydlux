# Demo → mainnet flip — EXECUTED 2026-12-07

Status: LIVE on mainnet. `demo.paydlux.com` sells `/market/data` at
0.10 XLM from the mainnet vault (max 2/payment, 20/day). Acceptance loop
settled on the public ledger: tx 3b4083458b15bd1f…4fff, memo pay_0002,
source GCJGF…VWUB, `successful: true` read back from horizon.stellar.org.
The flip exposed a real bug (vault-reuse probe checked desk/gateway ports
but not the showcase port demo.paydlux.com routes to); fixed same day.
Everything below is the runbook, kept current for future flips.

What this is: demo.paydlux.com runs on **testnet** (play money). The flip
starts the same demo against the **mainnet vault** (`paydlux-mainnet.json`,
the vault check.paydlux.com already earns on). Real visitors then pay real
XLM. This document is the runbook; nothing here has been run.

## Preconditions (stop on any red)

1. **CI green on the release commit.** One `gh run rerun <id> --failed` after
   the horizon-testnet 504 storm passes. Do not flip on an unverified build —
   that is exactly the day the bug ships.
2. **Mainnet vault healthy:**
   `paydlux status --file paydlux-mainnet.json`
   — XLM balance covers the demo budget plus rent headroom; signers 2/2/2
   verified at boot; today's spent counters known.
3. **Budget reality (this one is easy to miss):** the demo and the check
   service (0.08 XLM/check) share ONE vault, so they share the daily budget.
   Price the demo small (0.10 XLM) and keep the demo daily ceiling far below
   what the check service needs, or a viral afternoon on demo starves the
   paying service. The demo preset raises the daily ceiling when it is spent
   — with real money, watch that it is raising it on purpose.
4. **Phone pairing:** the mainnet vault's `desk.portalKey` exists (verified
   2026-12-07), but the flip must end with the phone approving for the
   MAINNET vault specifically. The loop-check below forces a real approval,
   so a mis-paired phone fails loudly instead of silently.

## The flip (exact)

```bash
cd /Users/project1 && git pull && npm ci        # pinned source
paydlux demo --file paydlux-mainnet.json --price 0.10
```

That is the whole mechanism: the network, vault, approver and policies all
come from `paydlux-mainnet.json`; the cloudflared tunnel already routes
demo.paydlux.com to the local ports, and `demo` stops (naming) whatever
testnet demo holds those ports. It prints the desk + phone links — open the
phone link on the approving device.

## Acceptance (prove money really moved)

```bash
npx tsx stellar/mainnet-loop-check.ts                  # dry: 402 + terms, pays nothing
npx tsx stellar/mainnet-loop-check.ts --yes            # completes ONE real loop, costs 0.10 XLM
```

The dry pass must show the showcase demanding payment (402) with parsed
terms. The `--yes` pass pays, waits for your phone Approve, and verifies the
receipt against the **mainnet** ledger. Green here = the flip is real. Then:
- grep the process output for `paydlux audit ` (redacted audit lines) and
  `ALERT` — the usual two greps cover ops (DEPLOYMENT.md).
- watch tomorrow: `paydlux status --file paydlux-mainnet.json`.

## Landing-page copy (do not skip)

If any site copy says the demo runs on testnet, flip the copy in the SAME
change — a page advertising play money while charging real XLM is a trust
event waiting to happen. site/ is additive-only: minimal text edits, hash
local vs live before `npm run site:deploy`, pin compat_date as-is.

## Rollback (one command, tested by being trivial)

Stop the demo process, then:

```bash
paydlux demo                      # default file = paydlux-vault.json = testnet
```

The tunnel re-points by whoever answers the ports. Payments already received
stay received (mainnet is mainnet; there is no demo-side refund button).
For a full money freeze across surfaces, the emergency-stop file gates MCP
purchases (`stop_file` config / `PAYDLUX_STOP_FILE`); for the demo the kill
switch is simply stopping the process.

## What flipping does NOT claim

Single instance on this machine (DEPLOYMENT.md), no multi-machine budget
safety, and the external review (P1.5) still pending. That is acceptable at
0.10 XLM demo prices with the daily ceiling watched — it would not be at
higher prices without the audit.
