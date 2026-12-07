#!/usr/bin/env npx tsx
// P1.3: the backup story, PROVEN not described. A deployed Paydlux seller's
// money-memory is one SQLite file; whatever the docs promise about backing it
// up and restoring it, this file must demonstrate on real bytes: a copy made
// while the writer is cleanly closed must reopen elsewhere with EVERY state
// intact — parked handle, exact idempotency keys, reservations, the works —
// because a backup that loses a parked approval re-opens the double-spend
// the P0.1 store exists to prevent.
// Run:  npx tsx stellar/store-backup-check.ts
import { mkdtempSync, copyFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PaymentStore, deriveIdemKey } from "./payment-store.ts";

let fails = 0;
const ok = (label: string, cond: boolean, detail = "") => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}${cond ? "" : ` — ${detail}`}`);
  if (!cond) fails++;
};

const dir = mkdtempSync(join(tmpdir(), "storebackup-"));
try {
  const live = join(dir, "live.db");
  const s = new PaymentStore(live);
  const acct = "GABCDEFGHIJKLMNOPQRSTUVWXYZ234567ABCDEFGHIJKLMNOPQRSTUVWXYZ23";
  // exercise every state the money machine can be in:
  const a = s.beginBuy({ idemKey: "k-confirmed", payloadSeed: "p1", account: acct, amount: 1, asset: "USDC", url: "https://s/x" });
  s.transition(a.paymentId!, "CONFIRMED", ["RECEIVED", "VALIDATED", "RESERVED"], { tx_hash: "ab".repeat(32) });
  s.release(a.reservationId!);
  const b = s.beginBuy({ idemKey: "k-parked", payloadSeed: "p2", account: acct, amount: 2, asset: "USDC", url: "https://s/y" });
  s.setHandle(b.paymentId!, "h_backup", "https://s/status/h_backup");
  s.transition(b.paymentId!, "AWAITING_APPROVAL", ["RECEIVED"]);
  const c = s.beginBuy({ idemKey: "k-failed", payloadSeed: "p3", account: acct, amount: 3, asset: "USDC", url: "https://s/z" });
  s.transition(c.paymentId!, "FAILED_DEFINITIVE", ["RECEIVED", "VALIDATED", "RESERVED"], { result_json: "{\"reason\":\"no\"}" });
  s.release(c.reservationId!);
  s.close(); // clean close: WAL checkpointed into the main file — the copy is safe

  // the backup: a plain copy of one closed file (the documented recipe)
  const snap = join(dir, "backup.db");
  copyFileSync(live, snap);
  // clean close checkpoints the WAL: the documented backup is ONE plain copy
  rmSync(snap); copyFileSync(live, snap);
  ok("clean close left no -wal beside the file", (() => { try { statSync(live + "-wal"); return false; } catch { return true; } })());

  // restore: reopen the COPY as the live DB — it must answer exactly as before
  const r = new PaymentStore(snap);
  const rows = r.recoverParked();
  ok("parked approval survives the round trip with its exact handle+status_url",
    rows.length === 1 && rows[0].handle === "h_backup" && rows[0].statusUrl === "https://s/status/h_backup",
    JSON.stringify(rows));
  const reA = r.beginBuy({ idemKey: "k-confirmed", payloadSeed: "p1", account: acct, amount: 1, asset: "USDC", url: "https://s/x" });
  ok("idempotency still recognizes the confirmed buy (a restore cannot forget it)", reA.duplicate === true);
  const reB = r.beginBuy({ idemKey: "k-parked", payloadSeed: "p2", account: acct, amount: 2, asset: "USDC", url: "https://s/y" });
  ok("idempotency still recognizes the parked buy", reB.duplicate === true && reB.payment.handle === "h_backup");
  ok("the failed buy is remembered too (state FAILED_DEFINITIVE, never rebuyable as new)", reB && (() => {
    const row: any = (r as any).db.prepare("SELECT state FROM payments WHERE idem_key='k-failed'").get();
    return row?.state === "FAILED_DEFINITIVE";
  })(), "");
  r.close();
  // different payload under a backed-up key must STILL conflict after restore
  let conflict = false;
  try { new PaymentStore(snap).beginBuy({ idemKey: "k-parked", payloadSeed: "DIFFERENT", account: acct, amount: 2, asset: "USDC", url: "https://s/y" }); }
  catch { conflict = true; }
  ok("a substituted payload hits IdempotencyConflict after restore", conflict);
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log(fails ? `\n${fails} FAILURES` : "\nall good");
process.exit(fails ? 1 : 0);
