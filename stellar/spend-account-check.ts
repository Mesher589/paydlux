#!/usr/bin/env npx tsx
// Adversarial tests for the round-3 spending findings (Dec 2026 re-audit):
//
//   PDX-11 — escrow is funded by the BUYER account, not the vault; the old
//            daily budget only ever counted the vault's own payments, so
//            escrow purchases drained money the budget never saw. The fix
//            counts payments AND claimable_balance_created operations, for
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
import { spentTodayFor } from "./mcp.ts";
import { ReservationBook } from "./policy.ts";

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

  // (2) the PDX-11 core: an escrow lock created by the buyer account
  {
    const f = fakeHorizon({
      payments: { [BUYER]: [
        { type: "payment", from: BUYER, to: SELLER, amount: "0.5", asset_type: "native", created_at: nowIso(), paging_token: "1" },
      ] },
      operations: { [BUYER]: [
        { type: "claimable_balance_created", from: BUYER, asset: "native", created_at: nowIso(), paging_token: "10",
          claimants: [{ amount: "2.25", destination: SELLER }, { amount: "0.75", destination: BUYER }] },
        { type: "manage_buy_offer", from: BUYER, created_at: nowIso(), paging_token: "11" }, // irrelevant op
      ] },
    });
    const { total } = await spentTodayFor("testnet", BUYER, native, { fetchFn: f, includeEscrowCreates: true });
    ok("escrow lock counts against the funder (payments 0.5 + escrow 3.0)", Math.abs(total - 3.5) < 1e-9, `total=${total}`);
    const { total: without } = await spentTodayFor("testnet", BUYER, native, { fetchFn: f });
    ok("without includeEscrowCreates the lock is invisible (proves the old blind spot)", without === 0.5, `total=${without}`);
  }

  // (3) an escrow lock in a FOREIGN asset cannot silently join the XLM budget,
  //     and an unclassifiable one MUST (fail closed, over-count).
  {
    const f = fakeHorizon({
      operations: { [BUYER]: [
        { type: "claimable_balance_created", from: BUYER, asset: "USDC:GABCDEFGHIJKLMNOPQRSTUVWXYZ234567ABCDEFGHIJKLMNO", created_at: nowIso(), paging_token: "1", claimants: [{ amount: "50", destination: SELLER }] },
        { type: "claimable_balance_created", from: BUYER, created_at: nowIso(), paging_token: "2", claimants: [{ amount: "1", destination: SELLER }] }, // no asset field → counted, unknown-asset never reads as free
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

  console.log(fails ? `\n${fails} FAILURES` : "\nall good");
  process.exit(fails ? 1 : 0);
};
main().catch((e) => { console.error(e); process.exit(1); });
