#!/usr/bin/env npx tsx
// Adversarial tests for the buyer-side escrow review (PDX-01, the Dec 2026
// repo audit's only direct-fund-loss finding):
//
//   The seller controls releaseSeconds in its HTTP 402 terms. The old agent
//   computed now + seller's number and signed the claimable balance — with
//   releaseSeconds: 0 the seller's claim predicate was satisfied the moment
//   the balance landed, and the buyer's refund predicate was already dead.
//   The seller also named the amount, the vault, and the asset, unbounded.
//
// Everything here runs against the REAL PaydluxAgent.get path with a scripted
// seller: the guard must refuse from the buyer's own policy, before any
// signature, for every poisoned variant — and a well-formed deal must still
// pass the guard and reach the ledger layer.
//
// Run:  npx tsx stellar/escrow-policy-check.ts
import { Keypair } from "@stellar/stellar-sdk";
import { PaydluxAgent } from "./agent.ts";
import { reviewSellerEscrowTerms, type BuyerEscrowPolicy } from "./escrow.ts";

let fails = 0;
const ok = (label: string, cond: boolean, detail = "") => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}${cond ? "" : ` — ${detail}`}`);
  if (!cond) fails++;
};

const SELLER_VAULT = Keypair.random().publicKey();
const FOREIGN_VAULT = Keypair.random().publicKey();
const USDC_ISSUER = Keypair.random().publicKey();

// A seller we script: always answers 402 with escrow terms, optionally poisoned.
function scriptedSeller(poison: { escrow?: any; top?: any } = {}, trace: string[] = []) {
  const header: any = {
    mode: "escrow", maxAmountRequired: "2.5", token: { code: "XLM" },
    vault: SELLER_VAULT, escrow: { vault: SELLER_VAULT, releaseSeconds: 3600 }, order: "ord_1",
    ...(poison.top ?? {}),
  };
  if (poison.escrow !== undefined) {
    header.escrow = poison.escrow === null ? undefined : { ...header.escrow, ...poison.escrow };
    if (poison.escrow === null) delete header.escrow;
  }
  return {
    header: JSON.stringify(header),
    fetch: (async (url: string, init?: any) => {
      trace.push(String(url));
      return {
        ok: false, status: 402,
        headers: { get: (n: string) => (n.toLowerCase() === "x-payment" ? JSON.stringify(header) : null) },
        json: async () => ({ order: "ord_1" }), text: async () => "",
      };
    }) as unknown as typeof fetch,
  };
}

const main = async () => {
  console.log("\nbuyer-side escrow review (PDX-01)\n");

  // ------------------------------------------------ pure validator, poisoned terms
  const base = {
    mode: "escrow", maxAmountRequired: "2.5", token: { code: "XLM" },
    vault: SELLER_VAULT, escrow: { vault: SELLER_VAULT, releaseSeconds: 3600 },
  };
  const bad = (label: string, reqs: any, policy: BuyerEscrowPolicy | undefined = { maxAmount: 100 }, whyRe: RegExp) => {
    const r = reviewSellerEscrowTerms(reqs, policy ?? {});
    ok(label, !r.ok && whyRe.test((r as any).reason ?? ""), r.ok ? "ACCEPTED — would have signed!" : (r as any).reason);
  };
  bad("releaseSeconds: 0 refused", { ...base, escrow: { vault: SELLER_VAULT, releaseSeconds: 0 } }, undefined, /floor|below/);
  bad("releaseSeconds: -3600 refused", { ...base, escrow: { vault: SELLER_VAULT, releaseSeconds: -3600 } }, undefined, /floor|below/);
  bad("releaseSeconds: \"soon\" refused", { ...base, escrow: { vault: SELLER_VAULT, releaseSeconds: "soon" } }, undefined, /not a number/);
  bad("missing releaseSeconds refused (no silent default)", { mode: "escrow", maxAmountRequired: "1", vault: SELLER_VAULT, escrow: { vault: SELLER_VAULT } }, undefined, /did not state/);
  bad("releaseSeconds: 10 years refused (lock forever)", { ...base, escrow: { vault: SELLER_VAULT, releaseSeconds: 10 * 365 * 86400 } }, undefined, /cap/);
  bad("amount above buyer ceiling refused", base, { maxAmount: 1 }, /ceiling/);
  bad("vault not on allowlist refused", base, { maxAmount: 100, allowedVaults: [FOREIGN_VAULT] }, /allowlist/);
  bad("garbage vault address refused", { ...base, escrow: { vault: "Gnotanaddress", releaseSeconds: 3600 } }, undefined, /not a valid Stellar account/);
  bad("attacker-issued asset named XLM refused (issuer required)", { ...base, token: { code: "XLM", issuer: USDC_ISSUER }, escrow: { vault: SELLER_VAULT, releaseSeconds: 3600 } }, undefined, /issuer|allowlist/);
  bad("asset outside allowlist refused", { ...base, token: { code: "EVIL", issuer: USDC_ISSUER } }, { maxAmount: 100, allowedAssets: ["XLM"] }, /allowlist/);
  bad("amount 0 refused", { ...base, maxAmountRequired: "0" }, undefined, /positive amount/);
  // Round-2 re-audit (Dec 2026): the empty policy used to mean "no ceiling".
  // It must now refuse — a bare SDK call may not lock an unlimited amount.
  bad("EMPTY policy refused — no ceiling means no deal (fail closed)", base, {}, /no escrow ceiling/);
  bad("policy without maxAmount (other limits set) still refused", base, { allowedVaults: [SELLER_VAULT] }, /no escrow ceiling/);
  // PDX-13 (round-3): policy VALUES must be numbers. `maxAmount: "invalid"`
  // used to sail past `amount > policy.maxAmount` because comparisons against
  // garbage are false — the ceiling silently vanished.
  bad('maxAmount: "invalid" refused (garbage never opens the gate)', base, { maxAmount: "invalid" as any }, /not a positive number/);
  bad('maxAmount: "NaN"-ish refused', base, { maxAmount: "2O" as any }, /not a positive number/);
  bad("maxAmount: -5 refused", base, { maxAmount: -5 }, /not a positive number/);
  bad("maxAmount: Infinity refused", base, { maxAmount: Infinity }, /not a positive number/);
  bad('minReleaseSeconds: "fast" refused', { ...base }, { maxAmount: 100, minReleaseSeconds: "fast" as any }, /minReleaseSeconds .*not a non-negative number/);
  bad('maxReleaseSeconds: {} refused', { ...base }, { maxAmount: 100, maxReleaseSeconds: {} as any }, /maxReleaseSeconds .*not a positive number/);
  bad("min > max window (unsatisfiable config) refused", { ...base }, { maxAmount: 100, minReleaseSeconds: 5000, maxReleaseSeconds: 3600 }, /no window can satisfy/);
  ok("numeric-string maxAmount still works (2 <= 2.5 caps it)", !reviewSellerEscrowTerms(base, { maxAmount: "2" as any }).ok && /ceiling/.test((reviewSellerEscrowTerms(base, { maxAmount: "2" as any }) as any).reason));
  ok("numeric-string maxAmount within ceiling passes", reviewSellerEscrowTerms(base, { maxAmount: "3" as any }).ok);
  ok("ceiling honoured at the exact limit (2.5 <= 2.5)", reviewSellerEscrowTerms(base, { maxAmount: 2.5 }).ok);
  const good = reviewSellerEscrowTerms(base, { maxAmount: 100 });
  ok("a well-formed deal passes and computes the window itself", good.ok && good.releaseAt > Math.floor(Date.now() / 1000) + 3500, JSON.stringify(good));

  // ------------------------------------------------ the real agent path
  // Every poisoned seller answer must be refused as a policy refusal, and the
  // SDK must not proceed past the refusal (no second request, no signing).
  const buyerKey = Keypair.random().secret();
  const cases: [string, any, RegExp][] = [
    ["seller releaseSeconds: 0 → agent refuses", { escrow: { vault: SELLER_VAULT, releaseSeconds: 0 } }, /buyer policy.*floor/s],
    ["seller releaseSeconds: -1 → agent refuses", { escrow: { vault: SELLER_VAULT, releaseSeconds: -1 } }, /buyer policy/s],
    ["seller omits releaseSeconds → agent refuses", { escrow: null }, /buyer policy.*did not state/s],
    ["seller vault not allowlisted → agent refuses", { top: {} }, /buyer policy.*allowlist/s],
  ];
  for (const [label, poison, re] of cases) {
    const isAllowlistCase = label.startsWith("seller vault not");
    const trace: string[] = [];
    const s = scriptedSeller(poison, trace);
    const agent = new PaydluxAgent({
      agentKey: Keypair.random().secret(), network: "testnet", fetch: s.fetch, checkHint: false,
      escrowPolicy: { maxAmount: 100, allowedVaults: isAllowlistCase ? [FOREIGN_VAULT] : undefined },
    });
    const res = await agent.get("https://seller.example/api", { buyerKey });
    ok(label, !res.ok && re.test(res.reason ?? ""), res.reason ?? "ACCEPTED");
    ok(`  ↳ exactly one request (no lock, no retry): ${label.split(" →")[0]}`, trace.length === 1, `${trace.length} requests`);
  }

  // The must-keep-working case: valid terms pass the guard and reach the
  // ledger. (Fails at Horizon for an unrelated reason — the random buyer has
  // no account — which proves the guard let it through to the signing layer.)
  {
    const s = scriptedSeller({}, []);
    const agent = new PaydluxAgent({
      agentKey: Keypair.random().secret(), network: "testnet", fetch: s.fetch, checkHint: false,
      escrowPolicy: { maxAmount: 100 },
    });
    const res = await agent.get("https://seller.example/api", { buyerKey });
    ok("valid deal passes the guard and reaches the ledger layer",
      !res.ok && /could not lock the escrow/.test(res.reason ?? "") && !/buyer policy/.test(res.reason ?? ""),
      res.reason ?? "accepted fully?");
  }

  // The round-2 gap, closed: a bare SDK call — no escrowPolicy at all — must
  // refuse BEFORE the ledger, not discover the missing ceiling in production.
  {
    const s = scriptedSeller({}, []);
    const agent = new PaydluxAgent({ agentKey: Keypair.random().secret(), network: "testnet", fetch: s.fetch, checkHint: false });
    const res = await agent.get("https://seller.example/api", { buyerKey });
    ok("bare SDK (no escrowPolicy) refuses escrow — fail closed", !res.ok && /no escrow ceiling/.test(res.reason ?? ""), res.reason ?? "ACCEPTED");
  }

  // ------------------------------------------------ authorize hook (PDX-04)
  {
    const trace: string[] = [];
    const header = JSON.stringify({ mode: "approval", maxAmountRequired: "900", vault: SELLER_VAULT });
    const sellerFetch = (async (url: string) => {
      trace.push(String(url));
      return { ok: false, status: 402, headers: { get: () => header }, json: async () => ({}), text: async () => "" };
    }) as unknown as typeof fetch;
    const agent = new PaydluxAgent({
      agentKey: Keypair.random().secret(), network: "testnet", fetch: sellerFetch, checkHint: false,
      authorize: async (t) => (t.amount ?? 0) > 100 ? `max_per_payment: seller asks ${t.amount}` : null,
    });
    const res = await agent.get("https://seller.example/api");
    ok("authorize hook fires before the intent is signed", !res.ok && /refused by buyer policy: max_per_payment/.test(res.reason ?? ""), res.reason ?? "");
    ok("refused approval never reaches the desk (one request only)", trace.length === 1, `${trace.length} requests`);
  }

  console.log(fails ? `\n${fails} FAILURES` : "\nall good");
  process.exit(fails ? 1 : 0);
};
main().catch((e) => { console.error(e); process.exit(1); });
