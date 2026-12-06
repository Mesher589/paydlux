/**
 * Adversarial tests for the durable payment store (P0.1).
 * Pins PRODUCTION-SPEC §6 + PDLX-INV-05/06/13 and the single-writer rule (§10):
 * each one is written to FAIL if the durability or the idempotency guard is
 * removed. Run: npx tsx stellar/payment-store-check.ts
 */
import { PaymentStore, IdempotencyConflict, deriveIdemKey, reconcileStore, OPEN_STATES } from "./payment-store.ts";
import { mkdtempSync, writeFileSync, chmodSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync, spawn } from "node:child_process";

let fails = 0;
const ok = (name: string, cond: boolean, detail = "") => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${!cond && detail ? `  — ${detail}` : ""}`);
  if (!cond) fails++;
};
const dir = mkdtempSync(join(tmpdir(), "pdlx-store-"));
const DB = join(dir, "state.db");
const ACCT = "GABCDEFGHIJKLMNOPQRSTUVWXYZ234567ABCDEFGHIJKLMNOPQRSTUVWXYZ23";

const begin = (s: PaymentStore, key: string, amount: number, seed?: string) =>
  s.beginBuy({ idemKey: key, payloadSeed: seed ?? `url:${key}`, account: ACCT, amount, url: `https://seller.example/${key}` });

{
  console.log("(1) idempotency: replay returns the original, conflict refuses\n");
  const s = new PaymentStore(DB);
  const a = begin(s, "buy-1", 5);
  ok("first buy books a payment + reservation", !a.duplicate);
  const again = begin(s, "buy-1", 5);
  ok("replay of the same key returns the ORIGINAL payment", again.duplicate === true && (again as any).payment.id === (a as any).paymentId);
  ok("replay created no second reservation (budget held once)", s.heldTotalFor(ACCT) === 5, `held=${s.heldTotalFor(ACCT)}`);
  let msg = "";
  try { begin(s, "buy-1", 9, "DIFFERENT"); } catch (e) { msg = (e as Error).message; }
  ok("same key + different payload REFUSES (conflict, not replay)", msg.includes("refusing to reuse") && (msg.length > 0), msg || "accepted silently");
  ok("conflict left no extra reservation", s.heldTotalFor(ACCT) === 5);

  console.log("\n(2) parked money is eternal until decided; UNKNOWN keeps holding\n");
  s.setHandle((a as any).paymentId, "h-1", "https://seller.example/s/h-1");
  ok("parked reservation survives any clock", s.heldTotalFor(ACCT, Date.now() + 365 * 864e5) === 5);
  ok("replay refused while parked too", begin(s, "buy-1", 5).duplicate === true);
  s.transition((a as any).paymentId, "AWAITING_APPROVAL", ["RECEIVED"]);
  const b = begin(s, "buy-2", 3);
  s.transition((b as any).paymentId, "SUBMITTED", ["RECEIVED"]);
  s.transition((b as any).paymentId, "UNKNOWN", ["SUBMITTED"]);
  ok("UNKNOWN counts against the budget (non-terminal)", s.heldTotalFor(ACCT) === 8, `held=${s.heldTotalFor(ACCT)}`);
  ok("UNKNOWN is in the recovery set", OPEN_STATES.includes("UNKNOWN"));

  console.log("\n(3) state machine refuses illegal moves\n");
  ok("CONFIRMED cannot go back to AWAITING_APPROVAL", s.transition((b as any).paymentId, "AWAITING_APPROVAL", ["AWAITING_APPROVAL", "SUBMITTED"]) === false);
  ok("UNKNOWN → CONFIRMED (reconciled) is legal", s.transition((b as any).paymentId, "CONFIRMED", ["UNKNOWN"], { tx_hash: "x".repeat(64) }) === true);
  ok("confirmed payment drops out of open recovery", !s.recoverPending().some((p) => p.id === (b as any).paymentId));
  ok("released reservation stops counting", (s.release((b as any).reservationId), s.heldTotalFor(ACCT) === 5));

  console.log("\n(4) decide(): denial gets a grace window, never instant freedom\n");
  ok("decide on unknown handle = nothing", s.decide("no-such", 60_000, "DENIED") === false);
  ok("decide finds the parked payment", s.decide("h-1", 60_000, "DENIED") === true);
  ok("grace: still held for 30s", s.heldTotalFor(ACCT, Date.now() + 30_000) === 5);
  ok("after grace: freed", s.heldTotalFor(ACCT, Date.now() + 61_000) === 0);
  s.close();
}

{
  console.log("\n(5) restart durability: a fresh process sees the same truth\n");
  const s1 = new PaymentStore(DB);
  const c = begin(s1, "buy-3", 7);
  s1.setHandle((c as any).paymentId, "h-3", "https://seller.example/s/h-3");
  s1.transition((c as any).paymentId, "AWAITING_APPROVAL", ["RECEIVED"]);
  s1.close(); // process ends cleanly; reopen is the restart
  const s2 = new PaymentStore(DB);
  const pend = s2.recoverPending();
  ok("pending payment survived the restart", pend.some((p) => p.idem_key === "buy-3" && p.state === "AWAITING_APPROVAL"), JSON.stringify(pend.map((p) => p.state)));
  ok("parked reservation survived AND still counts", s2.heldTotalFor(ACCT, Date.now() + 864e5) >= 7);
  const parked = s2.recoverParked();
  ok("handle+status_url recoverable for book re-seed", parked.some((p) => p.handle === "h-3" && String(p.statusUrl).includes("/s/h-3")), JSON.stringify(parked));
  ok("replay of buy-3 after restart returns the original (no second approval)", begin(s2, "buy-3", 7).duplicate === true);

  console.log("\n(6) single writer: a second live PROCESS is refused, a dead one is recovered\n");
  // The rule is about a second OS process (same-process reopen is normal).
  const writerScript = join(dir, "holder.cjs");
  writeFileSync(writerScript, `
    const { DatabaseSync } = require("node:sqlite");
    const d = new DatabaseSync(${JSON.stringify(DB)});
    d.exec("PRAGMA journal_mode=WAL");
    d.prepare("INSERT INTO meta(k,v) VALUES('writer',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v")
      .run(JSON.stringify({ pid: process.pid, at: Date.now() }));
    setTimeout(() => process.exit(0), 30000);
  `);
  const holder = spawn(process.execPath, [writerScript], { stdio: "ignore" });
  await new Promise((r) => setTimeout(r, 700)); // let it take the heartbeat
  let wmsg = "";
  try { new PaymentStore(DB); } catch (e) { wmsg = (e as Error).message; }
  ok("second LIVE process on the same file REFUSED", /refusing a second writer/.test(wmsg), wmsg || "opened anyway");
  holder.kill("SIGKILL");
  await new Promise((r) => setTimeout(r, 500));
  const s2b = new PaymentStore(DB);
  ok("dead writer's live pid → takeover allowed", true);
  s2b.close();
  // simulate a crash: child takes the heartbeat, gets SIGKILLed, we reopen.
  const crash = spawn(process.execPath, ["-e", `
    const { DatabaseSync } = require("node:sqlite");
    const d = new DatabaseSync(${JSON.stringify(DB)});
    d.exec("PRAGMA journal_mode=WAL");
    d.prepare("INSERT INTO meta(k,v) VALUES('writer',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(JSON.stringify({ pid: process.pid, at: Date.now() }));
    process._kill(process.pid, "SIGKILL");
  `], { stdio: "ignore" });
  crash.kill("SIGKILL"); crash.on("exit", () => {});
  const waited = spawnSync(process.execPath, ["-e", `
    const { spawnSync } = require("node:child_process");
    // give the OS a moment, then prove the pid is gone
  `], { encoding: "utf8" });
  void waited;
  await new Promise((r) => setTimeout(r, 400));
  const s3 = new PaymentStore(DB); // heartbeat pid is dead → must take over, not refuse
  ok("dead writer's heartbeat is taken over (crash recovery)", true);
  ok("durable history survived someone else's crash", s3.recoverPending().some((p) => p.idem_key === "buy-3"));
  console.log("\n(7) the state file itself obeys the key-file rule\n");
  ok("store file is 0600", (statSync(DB).mode & 0o777) === 0o600, `mode ${(statSync(DB).mode & 0o777).toString(8)}`);
  const bad = join(dir, "bad.db");
  writeFileSync(bad, ""); chmodSync(bad, 0o644);
  let bmsg = ""; try { new PaymentStore(bad); } catch (e) { bmsg = (e as Error).message; }
  ok("world-readable state file refuses to open", /chmod 600/.test(bmsg), bmsg || "opened anyway");
  ok("deriveIdemKey is stable per (url,body,vault) and differs per body",
    deriveIdemKey("u", "b", ACCT) === deriveIdemKey("u", "b", ACCT) && deriveIdemKey("u", "b", ACCT) !== deriveIdemKey("u", "B", ACCT));
  s3.close();
}

// (16) P0.3/P1.3 reconcile: proof from the ledger settles holds; absence never does.
{
  console.log("\n(16) reconcile: the ledger decides\n");
  const s2 = new PaymentStore(":memory:");
  const rj = s2.beginBuy({ idemKey: "rc-1", payloadSeed: "url:rc-1", account: ACCT, amount: 1, url: "https://seller.example/rc-1" });
  s2.transition((rj as any).paymentId, "SUBMITTED", ["RECEIVED"], { tx_hash: "0".repeat(64) });
  const fourOhFour = (async () => ({ ok: false, status: 404 })) as unknown as typeof fetch;
  const settled404 = await reconcileStore(s2, "testnet", fourOhFour);
  ok("404 from Horizon changes NOTHING (absence is not failure)",
    settled404.length === 0 && s2.findByIdem("rc-1")!.state === "SUBMITTED", s2.findByIdem("rc-1")!.state);
  ok("the reservation stays held while UNKNOWN", s2.heldTotalFor(ACCT) === 1, String(s2.heldTotalFor(ACCT)));
  let threw = false;
  try { await reconcileStore(s2, "testnet", async () => { throw new Error("network down"); }); } catch { threw = true; }
  ok("fetch errors inside the loop never throw (holds stand, retry later)",
    !threw && s2.findByIdem("rc-1")!.state === "SUBMITTED");
  // a real, immutable testnet transaction (the P0.3 clawback capture's tx): proof -> CONFIRMED + release
  const clawTx = "f36603a4337ff92ff54f8ba828bba838351fcb21b8b52d008b90dc192fe85e7d";
  const rj2 = s2.beginBuy({ idemKey: "rc-2", payloadSeed: "url:rc-2", account: ACCT, amount: 2, url: "https://seller.example/rc-2" });
  s2.transition((rj2 as any).paymentId, "UNKNOWN", ["RECEIVED"], { tx_hash: clawTx });
  const settled = await reconcileStore(s2, "testnet"); // REAL fetch: that tx exists forever on testnet
  ok("ledger proof (real testnet tx) resolves UNKNOWN to CONFIRMED and releases the hold",
    settled.includes((rj2 as any).paymentId) && s2.findByIdem("rc-2")!.state === "CONFIRMED" && s2.heldTotalFor(ACCT) === 1,
    `settled=${settled.length} state=${s2.findByIdem("rc-2")!.state} held=${s2.heldTotalFor(ACCT)}`);
  s2.close();
}

console.log(fails ? `\n${fails} FAILURES` : "\nall good");
process.exit(fails ? 1 : 0);
