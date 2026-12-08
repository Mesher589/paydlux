#!/usr/bin/env npx tsx
// Adversarial tests for the round-3 spending findings (Dec 2026 re-audit):
//
//   PDX-11 — escrow is funded by the BUYER account, not the vault; the old
//            daily budget only ever counted the vault's own payments, so
//            escrow purchases drained money the budget never saw. The fix
//            counts payments AND create_claimable_balance operations, for
//            both accounts, through spentTodayFor().
//   PDX-12 — two simultaneous buys read the same ledger total before either
//            transaction lands, and both pass the same budget. The fix is a
//            ReservationBook: synchronous check-and-book before the ledger
//            can see anything.
//
// The auditor asked for a test proving that even 100 simultaneous purchase
// attempts cannot exceed the daily budget. That is test (3) below.
//
// Run:  npx tsx stellar/spend-account-check.ts
import { Asset, Keypair } from "@stellar/stellar-sdk";
import { spentTodayFor, keepReservation } from "./mcp.ts";
import { classifyStatusRecord } from "./agent.ts";
import { readFileSync } from "node:fs";
import { PolicyEngine, ReservationBook } from "./policy.ts";

let fails = 0;
const ok = (label: string, cond: boolean, detail = "") => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}${cond ? "" : ` — ${detail}`}`);
  if (!cond) fails++;
};

const VAULT = Keypair.random().publicKey();
const BUYER = Keypair.random().publicKey();
const SELLER = Keypair.random().publicKey();
const nowIso = (daysAgo = 0) => new Date(Date.now() - daysAgo * 86400_000).toISOString();
const native = new Asset("XLM");

/** Scripted Horizon: every URL answers from `feeds` by feed name. A cursor
 *  means "older than anything scripted" → empty page (end of history). */
function fakeHorizon(feeds: { payments?: Record<string, any[]>; operations?: Record<string, any[]> }): typeof fetch {
  return (async (url: any) => {
    const u = String(url);
    if (u.includes("cursor=")) return { ok: true, status: 200, json: async () => ({ _embedded: { records: [] } }) } as any;
    const addr = u.match(/\/accounts\/(G[A-Z2-7]{55})\//)?.[1] ?? "";
    const feed = u.includes("/operations") ? feeds.operations?.[addr] : feeds.payments?.[addr];
    return { ok: true, status: 200, json: async () => ({ _embedded: { records: feed ?? [] } }) } as any;
  }) as unknown as typeof fetch;
}

const main = async () => {
  console.log("\ndaily-budget accounting with escrow included (PDX-11)\n");

  // (1) vault payments alone
  {
    const f = fakeHorizon({ payments: { [VAULT]: [
      { type: "payment", from: VAULT, to: SELLER, amount: "1.5", asset_type: "native", created_at: nowIso(), paging_token: "1" },
      { type: "payment", from: VAULT, to: SELLER, amount: "9.9", asset_type: "native", created_at: nowIso(2), paging_token: "2" }, // yesterday: not counted
    ] } });
    const { total } = await spentTodayFor("testnet", VAULT, native, { fetchFn: f });
    ok("vault payments today only (yesterday excluded)", total === 1.5, `total=${total}`);
  }

  // (2) the PDX-11 core: an escrow lock created by the buyer account.
  //     PDX-18 (round-4): these records use the REAL Horizon operation schema
  //     — type `create_claimable_balance`, funder in `source_account`, amount
  //     in a top-level `amount`. The old mock shared the code's invented field
  //     names (claimable_balance_created / from / claimants[].amount), so the
  //     suite proved its own fiction and passed while real creates counted 0.
  {
    const f = fakeHorizon({
      payments: { [BUYER]: [
        { type: "payment", from: BUYER, to: SELLER, amount: "0.5", asset_type: "native", created_at: nowIso(), paging_token: "1" },
      ] },
      operations: { [BUYER]: [
        { type: "create_claimable_balance", source_account: BUYER, asset: "native", amount: "3.0000000", created_at: nowIso(), paging_token: "10",
          claimants: [{ destination: SELLER, predicate: { unconditional: true } }] },
        { type: "manage_buy_offer", source_account: BUYER, created_at: nowIso(), paging_token: "11" }, // irrelevant op
      ] },
    });
    const { total } = await spentTodayFor("testnet", BUYER, native, { fetchFn: f, includeEscrowCreates: true });
    ok("escrow lock counts against the funder (payments 0.5 + escrow 3.0)", Math.abs(total - 3.5) < 1e-9, `total=${total}`);
    const { total: without } = await spentTodayFor("testnet", BUYER, native, { fetchFn: f });
    ok("without includeEscrowCreates the lock is invisible (proves the old blind spot)", without === 0.5, `total=${without}`);
  }

  // (2b) PDX-18 pinned against reality: a genuine Horizon capture, verbatim.
  //      GET https://horizon.stellar.org/operations/282858179518791685
  //      (captured live 2026-12-06; tx 98357bb2…, truncated to the fields the
  //      counter reads). The round-4 auditor's rule: test the mock no more —
  //      test what Horizon actually sends.
  {
    const CAPTURE = {
      id: "282858179518791685", paging_token: "282858179518791685", transaction_successful: true,
      source_account: "GD3ZN2T6QQMKLAGKKMWHHY4FITANVJBTREEJERHTWGWF2GSBPOSHGCLU",
      type: "create_claimable_balance", type_i: 14, created_at: nowIso(),
      transaction_hash: "98357bb24c781a69bd61443759de3331a058f406a9592703360061f50fc093c6",
      sponsor: "GD3ZN2T6QQMKLAGKKMWHHY4FITANVJBTREEJERHTWGWF2GSBPOSHGCLU",
      asset: "STARDUST:GD3ZN2T6QQMKLAGKKMWHHY4FITANVJBTREEJERHTWGWF2GSBPOSHGCLU",
      amount: "3.7393037",
      claimants: [{ destination: "GAG7QUSAFJDDBSZUGXYKIQXACVEI7TNBMJTXVDWHMODHVNXHDJ3A34Q7", predicate: { unconditional: true } }],
    };
    const CAP = CAPTURE.source_account;
    const USDC_like = new Asset("STARDUST", "GD3ZN2T6QQMKLAGKKMWHHY4FITANVJBTREEJERHTWGWF2GSBPOSHGCLU");
    const f = fakeHorizon({ operations: { [CAP]: [CAPTURE] } });
    const { total } = await spentTodayFor("testnet", CAP, USDC_like, { fetchFn: f, includeEscrowCreates: true });
    ok("verbatim Horizon capture counts exactly its top-level amount", Math.abs(total - 3.7393037) < 1e-9, `total=${total}`);
    // And the same record read with the round-3 INVENTED names must count 0 —
    // the test now tells real from fictional schema apart, which it couldn't before.
    const FICTION = { ...CAPTURE, type: "claimable_balance_created", from: CAP, amount: undefined, claimants: [{ amount: "3.7393037", destination: CAP }] };
    const { total: zero } = await spentTodayFor("testnet", CAP, USDC_like, { fetchFn: fakeHorizon({ operations: { [CAP]: [FICTION] } }), includeEscrowCreates: true });
    ok("the old fictional field names contribute ZERO (mock can no longer lie)", zero === 0, `total=${zero}`);
  }

  // (3) an escrow lock in a FOREIGN asset cannot silently join the XLM budget,
  //     and an unclassifiable one MUST (fail closed, over-count).
  {
    const f = fakeHorizon({
      operations: { [BUYER]: [
        { type: "create_claimable_balance", source_account: BUYER, asset: "USDC:GABCDEFGHIJKLMNOPQRSTUVWXYZ234567ABCDEFGHIJKLMNO", amount: "50", created_at: nowIso(), paging_token: "1", claimants: [{ destination: SELLER, predicate: { unconditional: true } }] },
        { type: "create_claimable_balance", source_account: BUYER, amount: "1", created_at: nowIso(), paging_token: "2", claimants: [{ destination: SELLER, predicate: { unconditional: true } }] }, // no asset field → counted, unknown-asset never reads as free
      ] },
    });
    const { total } = await spentTodayFor("testnet", BUYER, native, { fetchFn: f, includeEscrowCreates: true });
    ok("foreign-asset escrow excluded; unclassifiable escrow counted (fail closed)", total === 1, `total=${total}`);
  }

  console.log("\nin-flight reservations (PDX-12): 100 simultaneous buys\n");

  // (4) THE headline test: budget has room for 10.0; fire 100 concurrent
  //     check-and-book attempts of 1.0. Only ten may be admitted.
  {
    const book = new ReservationBook();
    const room = 10;
    const attempts = await Promise.all(
      Array.from({ length: 100 }, () => Promise.resolve().then(() => book.tryReserve(VAULT, 1, room))),
    );
    const admitted = attempts.filter((x) => x !== null).length;
    ok("exactly 10 of 100 concurrent 1.0 buys fit a 10.0 room", admitted === 10, `admitted=${admitted}`);
    ok("reserved() reflects all ten", book.reserved(VAULT) === 10, `reserved=${book.reserved(VAULT)}`);
  }

  // (5) a failed payment releases its booking — the budget is not lost.
  {
    const book = new ReservationBook();
    const id = book.tryReserve(VAULT, 4, 5);
    ok("first reserve succeeds", id !== null);
    ok("second does not fit (4+4 > 5)", book.tryReserve(VAULT, 4, 5) === null);
    book.release(id);
    ok("after release, room is back", book.tryReserve(VAULT, 4, 5) !== null);
  }

  // (6) garbage amounts never reserve anything; TTL expiry returns the budget.
  {
    const book = new ReservationBook(1_000);
    ok("NaN amount refused", book.tryReserve(VAULT, NaN, 100) === null);
    ok("negative amount refused", book.tryReserve(VAULT, -5, 100) === null);
    book.tryReserve(VAULT, 5, 100);
    ok("live inside TTL", book.reserved(VAULT, Date.now() + 500) === 5);
    ok("expired after TTL", book.reserved(VAULT, Date.now() + 2_000) === 0);
  }

  // (7) reservations key per UTC day: yesterday's book never starves today.
  {
    const book = new ReservationBook(86400_000 * 2);
    const now = Date.now();
    book.tryReserve(VAULT, 7, 10, now);
    const dayMs = 86400_000;
    ok("same day counts", Math.abs(book.reserved(VAULT, now) - 7) < 1e-9);
    ok("next UTC day starts fresh", book.reserved(VAULT, now + dayMs + 60_000) === 0);
  }

  console.log("\nround-4 findings pinned (PDX-12 parked approvals, PDX-19 snapshot)\n");

  // (8) PDX-12 round-4: a PARKED approval (ok:false + handle) must keep its
  //     reservation, or two parked buys ride the same room and a double
  //     approval doubles the spend. Only a hard failure releases immediately.
  {
    // Round-6 (auditor P0-3): restart seeds are transcripts, not pardons.
    const rb = new ReservationBook(60_000);
    rb.reseed(VAULT, 2, Date.now() + 10_000);          // decided: 10 s of grace left, keep it
    rb.reseed(VAULT, 3, Infinity, "h-re");             // parked: the human's clock
    ok("reseed keeps the DEAD process's deadlines, not a fresh TTL", rb.reserved(VAULT) === 5, String(rb.reserved(VAULT)));
    rb.reseed(VAULT, 4, Date.now() - 1);               // grace already over
    ok("an expired grace is never resurrected on restart", rb.reserved(VAULT) === 5, String(rb.reserved(VAULT)));
    // The invariant that protects the budget: reseed puts a parked handle in
    // EXACTLY the state a decision needs (handle bound, expiry = Infinity —
    // the shape decide() matches on). What happens after a decision is
    // decide()'s own tested doctrine: a fresh grace TTL, never instant free.
    rb.reseed(VAULT, 3, Infinity, "h-re");
    ok("reseed reproduces the parked shape decide() matches",
      rb.reserved(VAULT) === 8 && rb.decide("h-re") === true && rb.reserved(VAULT) === 8); // grace restarted, nothing freed early

    ok("settled payment keeps the reservation", keepReservation({ ok: true, tx: "abc" }) === true);
    ok("parked approval (handle) keeps the reservation", keepReservation({ ok: false, handle: "h1" }) === true);
    ok("parked approval (statusUrl only) keeps the reservation", keepReservation({ ok: false, statusUrl: "https://seller.example/s/h1" }) === true);
    ok("hard failure releases the reservation", keepReservation({ ok: false }) === false);
    // Round-6 (auditor P0-2): a success WITHOUT a tx was releasing the
    // in-memory hold while the durable store held it UNKNOWN — two books,
    // two answers, and the purchase path consults the wrong one. Both books
    // must hold until the ledger settles it.
    ok("success without a tx KEEPS the reservation — the ledger decides, not the seller", keepReservation({ ok: true }) === true);

    // Round-6 (auditor P0-1): the ONE status-record vocabulary. A routine
    // poll's pending body must be indistinguishable from silence: no verdict.
    ok("pending stays waiting", classifyStatusRecord({ status: "pending" }) === "waiting");
    ok("awaiting_phone stays waiting", classifyStatusRecord({ status: "awaiting_phone" }) === "waiting");
    ok("an unrecognisable body stays waiting (fail-closed)", classifyStatusRecord({ data: "???" }) === "waiting");
    ok("denied is a denial", classifyStatusRecord({ status: "denied" }) === "denial");
    ok("expired is a denial", classifyStatusRecord({ status: "expired" }) === "denial");
    ok("approved-without-hash is affirmative, never a denial", classifyStatusRecord({ status: "approved" }) === "affirmative");
    ok("a claimed hash outranks every word", classifyStatusRecord({ status: "pending", tx: "abc" }) === "settled");
    ok("status casing never lies", classifyStatusRecord({ status: "DeNiEd" }) === "denial");
    // The scenario the auditor described, end to end on the book: room 5, two
    // parked 3.0 buys — the second must not get in while the first is pending.
    const book = new ReservationBook();
    const first = book.tryReserve(VAULT, 3, 5);
    ok("first parked buy books 3 of 5", first !== null);
    ok("second parked buy refused while first is pending", book.tryReserve(VAULT, 3, 5) === null);
  }

  // (9) PDX-19: repeated ledger seeds REPLACE, they never accumulate. The old
  //     append-on-every-check made one 10 XLM day read as 20 after two checks.
  {
    const p = new PolicyEngine({ dailyBudget: 15, maxPerPayment: 12 });
    p.seedFromLedger(10);
    p.seedFromLedger(10);
    p.seedFromLedger(10);
    ok("three seeds of 10 count as 10, not 30", Math.abs(p.spentToday() - 10) < 1e-9, `spentToday=${p.spentToday()}`);
    p.seedFromLedger(4);
    ok("a smaller refresh replaces the snapshot", Math.abs(p.spentToday() - 4) < 1e-9, `spentToday=${p.spentToday()}`);
    // Genuine in-process records survive a re-seed.
    p.seedFromLedger(10);
    p.record({ at: Date.now(), amount: 1, payee: SELLER });
    ok("real spend survives the replace", Math.abs(p.spentToday() - 11) < 1e-9, `spentToday=${p.spentToday()}`);
    const v = p.check({ amount: 3, payee: SELLER }); // 10+3 <= 15 → fits
    ok("budget check uses the single snapshot", v.ok === true, JSON.stringify(v));
  }

  console.log("\nround-5 roadmap items: parked lifecycle (1.1), boot validation (1.3)\n");

  // (10) 1.1: a PARKED approval must survive every TTL until decided.
  //     The scenario: 40 of 50 budget is parked for the human; the TTL clock
  //     runs out; a second 20.0 buy must STILL be refused; only the human's
  //     decision frees it (with grace, never instantly).
  {
    const book = new ReservationBook(1_000); // tiny TTL to emulate "minutes later"
    const id = book.tryReserve(VAULT, 40, 50)!;
    ok("big parked buy books first", id !== null);
    book.park(id, "h-40");
    ok("parked money survives well past the TTL", book.reserved(VAULT, Date.now() + 10 * 60_000) === 40,
      `reserved=${book.reserved(VAULT, Date.now() + 10 * 60_000)}`);
    ok("second buy refused while parked (40+20 > 50)", book.tryReserve(VAULT, 20, 50, Date.now() + 10 * 60_000) === null);
    ok("decide() on an unknown handle books nothing", book.decide("no-such-handle") === false);
    ok("decide() finds the parked reservation", book.decide("h-40") === true);
    ok("after decision, room returns once grace passes",
      book.reserved(VAULT, Date.now() + 10 * 60_000 + 2_000) === 0,
      `reserved=${book.reserved(VAULT, Date.now() + 10 * 60_000 + 2_000)}`);
  }

  // (11) 1.3: a malformed policy must STOP THE BOOT, not become a looser one.
  //     Constructor-level refusal — update() sanitizes a live rule-push; boot
  //     has no reason to accept a limit it cannot verify.
  {
    const refuses = (name: string, p: any, frag: string) => {
      let msg = "";
      try { new PolicyEngine(p); } catch (e) { msg = (e as Error).message; }
      ok(`boot refuses ${name}`, msg.includes(frag) && /refusing to start/.test(msg), msg || "started anyway");
    };
    refuses('{"dailyBudget":"invalid"}', { dailyBudget: "invalid" }, "policy.dailyBudget");
    refuses('{"maxPerPayment":-5}', { maxPerPayment: -5 }, "policy.maxPerPayment");
    refuses('{"maxPerPayment":true}', { maxPerPayment: true }, "policy.maxPerPayment");
    refuses("a typo'd limit name", { dailyyBudget: 10 }, "policy.dailyyBudget");
    refuses("allowlist with a non-account", { allowlist: ["not-an-account"] }, "policy.allowlist");
    refuses("category limit of Infinity", { categories: { infra: { dailyBudget: Infinity } } }, "policy.categories.infra.dailyBudget");
    refuses("escrow min > max", { escrow: { minReleaseSeconds: 5000, maxReleaseSeconds: 3600 } }, "no window can satisfy");
    // The valid shapes must keep booting — including the vault files' real one.
    let fine = true, err = "";
    try {
      new PolicyEngine({ maxPerPayment: 5, dailyBudget: 10, defaultPrice: "1", savedByOwner: true, escrow: { maxAmount: 2.5, minReleaseSeconds: 60, maxReleaseSeconds: 604800 }, payeeCategory: { [SELLER]: "infra" }, categories: { infra: { dailyBudget: 4 } } } as any);
    } catch (e) { fine = false; err = (e as Error).message; }
    ok("a real vault policy (defaultPrice, escrow, categories) still boots", fine, err);
  }

  console.log("\nround 6 (P0.3): path payments, clawbacks, merges, reconciliation — all from captured records\n");

  // (12) path payments leaving this account are spends. What we GAVE is
  //     source_amount/source_asset_*; `amount`/`asset` describe what the
  //     DESTINATION received — a different asset — and counting those is the
  //     fictional version of this test. Captures: stellar/cap_path_payment*.json.
  {
    const CAP_PP = { ...JSON.parse(readFileSync(new URL("./cap_path_payment.json", import.meta.url), "utf8")), created_at: nowIso() };
    const addr = CAP_PP.from;
    const yXLM = new Asset("yXLM", "GARDNV3Q7YGT4AKSDF25LT32YSCCW4EV22Y2TV3I2PU2MMXJTEDL5T55");
    const { total } = await spentTodayFor("testnet", addr, yXLM, { fetchFn: fakeHorizon({ payments: { [addr]: [CAP_PP] } }) });
    ok("verbatim path_payment_strict_send counts SOURCE amount given, not destination received",
      Math.abs(total - Number(CAP_PP.source_amount)) < 1e-9 && Math.abs(total - Number(CAP_PP.amount)) > 1e-9, `total=${total} gave=${CAP_PP.source_amount} got=${CAP_PP.amount}`);
    const CAP_PPR = { ...JSON.parse(readFileSync(new URL("./cap_path_payment_receive.json", import.meta.url), "utf8")), created_at: nowIso() };
    const { total: t2 } = await spentTodayFor("testnet", CAP_PPR.from, native, { fetchFn: fakeHorizon({ payments: { [CAP_PPR.from]: [CAP_PPR] } }) });
    ok("strict_receive with native source counts source_amount", Math.abs(t2 - Number(CAP_PPR.source_amount)) < 1e-9, `total=${t2}`);
    const { total: t3 } = await spentTodayFor("testnet", CAP_PPR.to, new Asset("ZZZ", CAP_PPR.asset_issuer ?? SELLER), { fetchFn: fakeHorizon({ payments: { [CAP_PPR.to]: [{ ...CAP_PPR, from: "G".padEnd(56, "A"), created_at: nowIso() }] } }) });
    ok("a path payment whose from is NOT us is not our spend", t3 === 0, `total=${t3}`);
    const FIC = { type: "path_payment", from: addr, to: SELLER, amount: "999.00", created_at: nowIso(), paging_token: "x" }; // invented type name
    const { total: t4 } = await spentTodayFor("testnet", addr, yXLM, { fetchFn: fakeHorizon({ payments: { [addr]: [FIC] } }) });
    ok("fictional 'path_payment' (no _strict_send/receive) contributes ZERO", t4 === 0, `total=${t4}`);
  }

  // (13) clawback: the issuer took it back — the token still left our balance,
  //      so it counts (conservative). Real capture: stellar/cap_clawback_testnet.json
  //      (a clawback we caused on testnet and read back from Horizon verbatim).
  {
    const CAP_CB = JSON.parse(readFileSync(new URL("./cap_clawback_testnet.json", import.meta.url), "utf8"));
    const holder = CAP_CB.from;
    const CK = new Asset("CKM8X", CAP_CB.asset_issuer);
    const { total } = await spentTodayFor("testnet", holder, CK, { fetchFn: fakeHorizon({ operations: { [holder]: [{ ...CAP_CB, created_at: nowIso() }] } }), includeEscrowCreates: true });
    ok("verbatim testnet clawback counts as spend", Math.abs(total - 12.3456789) < 1e-9, `total=${total}`);
    const { total: other } = await spentTodayFor("testnet", CAP_CB.asset_issuer, CK, { fetchFn: fakeHorizon({ operations: { [CAP_CB.asset_issuer]: [{ ...CAP_CB, created_at: nowIso() }] } }), includeEscrowCreates: true });
    ok("a clawback taken from SOMEONE ELSE is not our spend", other === 0, `total=${other}`);
    const FIC = { type: "claw_back", from: holder, amount: "99", asset_type: "credit_alphanum12", asset_code: "CKM8X", asset_issuer: CAP_CB.asset_issuer, created_at: nowIso(), paging_token: "x" };
    const { total: z } = await spentTodayFor("testnet", holder, CK, { fetchFn: fakeHorizon({ operations: { [holder]: [FIC] } }), includeEscrowCreates: true });
    ok("fictional 'claw_back' contributes ZERO", z === 0, `total=${z}`);
  }

  // (14) account_merge: protocol forbids merging a non-zero trustline balance,
  //      so a TOKEN budget is not mergeable — zero, pinned. A NATIVE budget is
  //      different: the merge sweeps every stroop and the record carries no
  //      amount — unverifiable native spend must REFUSE the budget answer.
  {
    const CAP_AM = JSON.parse(readFileSync(new URL("./cap_account_merge.json", import.meta.url), "utf8"));
    const tok = new Asset("TKN", CAP_AM.into);
    const { total } = await spentTodayFor("testnet", CAP_AM.source_account, tok, { fetchFn: fakeHorizon({ operations: { [CAP_AM.source_account]: [{ ...CAP_AM, created_at: nowIso() }] } }), includeEscrowCreates: true });
    ok("captured account_merge contributes zero to a token budget (protocol cannot merge token balances)", total === 0, `total=${total}`);
    let msg = "";
    try { await spentTodayFor("testnet", CAP_AM.source_account, native, { fetchFn: fakeHorizon({ operations: { [CAP_AM.source_account]: [{ ...CAP_AM, created_at: nowIso() }] } }), includeEscrowCreates: true }); } catch (e) { msg = (e as Error).message; }
    ok("a NATIVE budget REFUSES to answer across a merge (unverifiable sweep, fail closed)", /fail closed/.test(msg), msg || "answered anyway");
  }

  console.log(fails ? `\n${fails} FAILURES` : "\nall good");
  process.exit(fails ? 1 : 0);
};
main().catch((e) => { console.error(e); process.exit(1); });
