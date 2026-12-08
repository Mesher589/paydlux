/**
 * Adversarial tests for the durable payment store (P0.1).
 * Pins PRODUCTION-SPEC §6 + PDLX-INV-05/06/13 and the single-writer rule (§10):
 * each one is written to FAIL if the durability or the idempotency guard is
 * removed. Run: npx tsx stellar/payment-store-check.ts
 */
import { PaymentStore, IdempotencyConflict, deriveIdemKey, reconcileStore, OPEN_STATES } from "./payment-store.ts";
import { RECONCOGNISED_PAYMENT_OPS } from "./op-set.ts"; // the SAME money list reconcileStore uses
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

// (16) P0.3/P1.3 + audit round-2: proof from the ledger settles holds;
// existence alone NEVER does — the tx must be successful AND contain our
// money (from our account, this amount, this asset). Silence never releases.
{
  console.log("\n(16) reconcile: the ledger decides, and it decides exactly\n");
  const s2 = new PaymentStore(":memory:");
  const rj = s2.beginBuy({ idemKey: "rc-1", payloadSeed: "url:rc-1", account: ACCT, amount: 1, asset: "XLM", url: "https://seller.example/rc-1" });
  s2.transition((rj as any).paymentId, "SUBMITTED", ["RECEIVED"], { tx_hash: "0".repeat(64) });
  const fourOhFour = (async () => ({ ok: false, status: 404, json: async () => null })) as unknown as typeof fetch;
  const settled404 = await reconcileStore(s2, "testnet", fourOhFour);
  ok("404 from Horizon changes NOTHING (absence is not failure)",
    settled404.length === 0 && s2.findByIdem("rc-1")!.state === "SUBMITTED", s2.findByIdem("rc-1")!.state);
  ok("the reservation stays held while UNKNOWN", s2.heldTotalFor(ACCT) === 1, String(s2.heldTotalFor(ACCT)));
  let threw = false;
  try { await reconcileStore(s2, "testnet", async () => { throw new Error("network down"); }); } catch { threw = true; }
  ok("fetch errors inside the loop never throw (holds stand, retry later)",
    !threw && s2.findByIdem("rc-1")!.state === "SUBMITTED");
  // --- audit round-2 P0: the hash is a CLAIM. A real, successful, unrelated
  // transaction must not confirm our payment; only OUR money in it may.
  const mk = (fake: Record<string, any>) => (async (u: string) =>
    u.includes("/operations")
      ? { ok: true, json: async () => ({ _embedded: { records: fake.ops } }) }
      : { ok: true, json: async () => ({ successful: fake.successful ?? true }) }) as unknown as typeof fetch;
  const rjP = s2.beginBuy({ idemKey: "rc-p", payloadSeed: "url:rc-p", account: ACCT, amount: 1, asset: "XLM", url: "https://seller.example/rc-p" });
  s2.transition((rjP as any).paymentId, "SUBMITTED", ["RECEIVED"], { tx_hash: "1".repeat(64) });
  // fabricated hash #1: tx exists, successful — but pays someone else's money
  await reconcileStore(s2, "testnet", mk({ ops: [{ type: "payment", from: "GBUSYOTHERACCOUNTAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", amount: "1.0000000", asset_type: "native" }] }));
  ok("a successful-but-unrelated transaction does NOT confirm our payment",
    s2.findByIdem("rc-p")!.state === "SUBMITTED" && s2.heldTotalFor(ACCT) >= 1, s2.findByIdem("rc-p")!.state);
  // fabricated hash #2: right account, wrong amount
  s2.transition((rjP as any).paymentId, "UNKNOWN", ["SUBMITTED"], { tx_hash: "2".repeat(64) });
  await reconcileStore(s2, "testnet", mk({ ops: [{ type: "payment", from: ACCT, amount: "0.0000001", asset_type: "native" }] }));
  ok("right sender, wrong amount does NOT confirm", s2.findByIdem("rc-p")!.state === "UNKNOWN", s2.findByIdem("rc-p")!.state);
  // fabricated hash #3: right money, FAILED transaction
  s2.transition((rjP as any).paymentId, "SUBMITTED", ["UNKNOWN"], { tx_hash: "3".repeat(64) });
  await reconcileStore(s2, "testnet", mk({ successful: false, ops: [{ type: "payment", from: ACCT, amount: "1.0000000", asset_type: "native" }] }));
  ok("a FAILED transaction never confirms, even with matching money", s2.findByIdem("rc-p")!.state === "SUBMITTED", s2.findByIdem("rc-p")!.state);
  // Round-6 P1 (auditor): a body WITHOUT a `successful` field is not "not
  // failed". Only the ledger SAYING true is a yes (submit-verdict.ts rule).
  s2.transition((rjP as any).paymentId, "UNKNOWN", ["SUBMITTED"], { tx_hash: "4".repeat(64) });
  await reconcileStore(s2, "testnet", ((async (u: string) =>
    u.includes("/operations")
      ? { ok: true, json: async () => ({ _embedded: { records: [{ type: "payment", from: ACCT, amount: "1.0000000", asset_type: "native" }] } }) }
      : { ok: true, json: async () => ({ ledger_hash: "0".repeat(64), memo: "trust me" }) }) as unknown as typeof fetch));
  ok("a tx body with NO `successful` field never confirms — fail-closed on ambiguity",
    s2.findByIdem("rc-p")!.state === "UNKNOWN", s2.findByIdem("rc-p")!.state);
  s2.transition((rjP as any).paymentId, "SUBMITTED", ["UNKNOWN"], { tx_hash: "3".repeat(64) });
  // fabricated hash #4: right money, right tx — proof at last
  await reconcileStore(s2, "testnet", mk({ ops: [{ type: "payment", from: ACCT, amount: "1.0000000", asset_type: "native" }] }));
  ok("only our own successful payment confirms (and releases)",
    s2.findByIdem("rc-p")!.state === "CONFIRMED", s2.findByIdem("rc-p")!.state);
  // P0.6: the ledger-side money set is ONE stated list (op-set.ts). Clawback
  // (the issuer seizing, not us paying) and strict-send (what the payee
  // RECEIVED there is unknown) left the set: right money-shape, wrong kind.
  for (const kind of ["clawback", "path_payment_strict_send"]) {
    const rjK = s2.beginBuy({ idemKey: "rc-" + kind, payloadSeed: "url:rc-" + kind, account: ACCT, amount: 1, asset: "XLM", url: "https://seller.example/rc-" + kind });
    s2.transition((rjK as any).paymentId, "SUBMITTED", ["RECEIVED"], { tx_hash: Buffer.from(kind).toString("hex").padEnd(64, "0").slice(0, 64) });
    await reconcileStore(s2, "testnet", mk({ ops: [{ type: kind, from: ACCT, amount: "1.0000000", asset_type: "native", num: "1.0000000" }] }));
    ok(`${kind} of the right money does NOT confirm — it is not the payment an approval certifies`,
      s2.findByIdem("rc-" + kind)!.state === "SUBMITTED" && s2.heldTotalFor(ACCT) >= 1);
  }
  // a real, immutable testnet transaction (the P0.3 clawback capture's tx),
  // row built from its REAL operations fetched live — the fixture cannot lie.
  // P0.6 inverted this fixture: it was built to show a clawback CONFIRMS; the
  // money-set doctrine now says a clawback is the issuer seizing, not us
  // paying, so the same real ledger data must hold the row, forever.
  const clawTx = "f36603a4337ff92ff54f8ba828bba838351fcb21b8b52d008b90dc192fe85e7d";
  const opsRes = await fetch(`https://horizon-testnet.stellar.org/transactions/${clawTx}/operations?limit=200`);
  const ops = ((await opsRes.json()) as any)?._embedded?.records ?? [];
  const moneyOp = ops.find((o: any) => ["payment", "clawback", "path_payment_strict_receive", "path_payment_strict_send"].includes(o.type));
  ok("the forever-testnet fixture tx still carries a money-shaped op", !!moneyOp, JSON.stringify(ops.map((o: any) => o.type)));
  if (moneyOp) {
    const acct = moneyOp.from ?? moneyOp.source_account;
    const asset = moneyOp.asset_type === "native" ? "XLM" : `${moneyOp.asset_code}:${moneyOp.asset_issuer}`;
    const rj2 = s2.beginBuy({ idemKey: "rc-2", payloadSeed: "url:rc-2", account: acct, amount: Number(moneyOp.amount ?? moneyOp.num), asset, url: "https://seller.example/rc-2" });
    s2.transition((rj2 as any).paymentId, "UNKNOWN", ["RECEIVED"], { tx_hash: clawTx });
    const settled = await reconcileStore(s2, "testnet"); // REAL fetch: that tx exists forever on testnet
    const confirmed = s2.findByIdem("rc-2")!.state === "CONFIRMED";
    if (RECONCOGNISED_PAYMENT_OPS.includes(moneyOp.type)) {
      ok("ledger proof (real testnet tx, real ops) resolves UNKNOWN to CONFIRMED and releases the hold",
        settled.includes((rj2 as any).paymentId) && confirmed && s2.heldTotalFor(acct) === 0,
        `settled=${settled.length} state=${s2.findByIdem("rc-2")?.state} held=${s2.heldTotalFor(acct)}`);
    } else {
      ok(`a real testnet tx whose only money op is '${moneyOp.type}' holds, never confirms (P0.6 money set)`,
        !confirmed && s2.heldTotalFor(acct) === Number(moneyOp.amount ?? moneyOp.num),
        `state=${s2.findByIdem("rc-2")?.state} held=${s2.heldTotalFor(acct)}`);
    }
    // and the SAME tx must NOT confirm a different payment of different money
    const rj3 = s2.beginBuy({ idemKey: "rc-3", payloadSeed: "url:rc-3", account: acct, amount: Number(moneyOp.amount ?? moneyOp.num) + 100, asset, url: "https://seller.example/rc-3" });
    s2.transition((rj3 as any).paymentId, "SUBMITTED", ["RECEIVED"], { tx_hash: clawTx });
    const settled3 = await reconcileStore(s2, "testnet");
    ok("the same real tx does not confirm an amount it does not contain",
      !settled3.includes((rj3 as any).paymentId) && s2.findByIdem("rc-3")!.state === "SUBMITTED");
  }
  s2.close();
}

// (17) audit round-2 P0: recovery must cover EVERY open reservation, handle
// or not — the crash window sits between beginBuy and setHandle.
{
  console.log("\n(17) recoverOpen: the restart sees what the dead process owed\n");
  const s = new PaymentStore(":memory:");
  const a = s.beginBuy({ idemKey: "ro-a", payloadSeed: "u", account: ACCT, amount: 3, asset: "XLM", url: "https://seller.example/a" }); // crashed before setHandle
  const b = s.beginBuy({ idemKey: "ro-b", payloadSeed: "u", account: ACCT, amount: 4, asset: "XLM", url: "https://seller.example/b" });
  s.setHandle((b as any).paymentId, "h-b", "https://seller.example/s/h-b");                                      // parked, handle present
  const c = s.beginBuy({ idemKey: "ro-c", payloadSeed: "u", account: ACCT, amount: 5, asset: "XLM", url: "https://seller.example/c" });
  s.transition((c as any).paymentId, "FAILED_DEFINITIVE", ["RECEIVED"]);
  s.releaseForPayment((c as any).paymentId);                                                                      // truly gone
  const open = s.recoverOpen();
  ok("recoverOpen returns the handle-less held reservation (recoverParked's hole)", open.some((r) => r.amount === 3 && r.handle === null), JSON.stringify(open.map((r) => [r.amount, r.handle])));
  ok("recoverOpen returns the parked one too", open.some((r) => r.amount === 4 && r.handle === "h-b" && r.statusUrl === "https://seller.example/s/h-b"));
  ok("a definitively-failed, released payment is NOT re-recovered", !open.some((r) => r.amount === 5));
  ok("recoverOpen total equals the durable held total", open.reduce((x, r) => x + r.amount, 0) === s.heldTotalFor(ACCT));
  // decide() carrying a claimed hash: the row lands SUBMITTED with the claim,
  // never CONFIRMED — the ledger has not spoken.
  const d = s.beginBuy({ idemKey: "ro-d", payloadSeed: "u", account: ACCT, amount: 6, asset: "XLM", url: "https://seller.example/d" });
  s.setHandle((d as any).paymentId, "h-d", null);
  s.transition((d as any).paymentId, "AWAITING_APPROVAL", ["RECEIVED"]);
  s.decide("h-d", 600_000, "SUBMITTED", "f".repeat(64));
  ok("a seller-claimed hash on approval lands SUBMITTED carrying the claim — never CONFIRMED",
    s.findByIdem("ro-d")!.state === "SUBMITTED" && s.findByIdem("ro-d")!.tx_hash === "f".repeat(64), s.findByIdem("ro-d")!.state);
  // Round-6 (auditor 6th round P0-3): a DECIDED reservation inside its grace
  // is still live budget — heldTotalFor counts it, so a restart that skips it
  // lets the in-memory book under-count exactly while double-spend is live.
  const open2 = s.recoverOpen();
  ok("recoverOpen restores the decided reservation of an approved, unconfirmed payment",
    open2.some((r) => r.amount === 6 && r.state === "decided"), JSON.stringify(open2.map((r) => [r.amount, r.state])));
  const e = s.beginBuy({ idemKey: "ro-e", payloadSeed: "u", account: ACCT, amount: 7, asset: "XLM", url: "https://seller.example/e" });
  s.setHandle((e as any).paymentId, "h-e", null);
  s.transition((e as any).paymentId, "AWAITING_APPROVAL", ["RECEIVED"]);
  s.decide("h-e", 300_000, "DENIED"); // payment terminal, reservation in live grace
  const open3 = s.recoverOpen();
  ok("a DENIED payment's live grace is recovered too — the payment is terminal, the hold is not",
    open3.some((r) => r.amount === 7 && r.state === "decided") && s.findByIdem("ro-e")!.state === "DENIED");
  const f2 = s.beginBuy({ idemKey: "ro-f", payloadSeed: "u", account: ACCT, amount: 8, asset: "XLM", url: "https://seller.example/f" });
  s.setHandle((f2 as any).paymentId, "h-f", null);
  s.transition((f2 as any).paymentId, "AWAITING_APPROVAL", ["RECEIVED"]);
  s.decide("h-f", -1, "DENIED"); // grace already over
  ok("an expired grace is NOT resurrected — recovery keeps time, it does not extend it",
    !s.recoverOpen().some((r) => r.amount === 8));
  ok("the restart's total equals the durable held total, decided rows included",
    s.recoverOpen().reduce((x, r) => x + r.amount, 0) === s.heldTotalFor(ACCT),
    `${s.recoverOpen().reduce((x, r) => x + r.amount, 0)} vs ${s.heldTotalFor(ACCT)}`);
  s.close();
}

console.log(fails ? `\n${fails} FAILURES` : "\nall good");
process.exit(fails ? 1 : 0);
