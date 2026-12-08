// P2 — customer-facing transaction export and audit evidence.
// `paydlux export` must: read the state book READ-ONLY (a live seller keeps
// its lock), never invent a settlement the ledger doesn't support, stamp
// 0600 on its output (purchase history), refuse to overwrite, and keep our
// claim and the ledger's answer in separate columns forever.
//
//   npx tsx stellar/export-check.ts
//
// One live-testnet read (the forever-immutable fixture tx). No money moves.
import { PaymentStore } from "./payment-store.ts";
import { RECONCOGNISED_PAYMENT_OPS } from "./op-set.ts";
import { spawnSync } from "node:child_process";
import { mkdtempSync, existsSync, statSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let pass = 0, fail = 0;
const ok = (c: unknown, m: string) => {
  if (c) { pass++; console.log("  \u2705", m); } else { fail++; console.log("  \u274c", m); }
};
const step = (n: string) => console.log(`\n\u2014 ${n}`);

const CLI = new URL("./cli.ts", import.meta.url).pathname;
const run = (args: string[], env: Record<string, string> = {}) =>
  spawnSync("npx", ["tsx", CLI, ...args], { encoding: "utf8", timeout: 120_000, env: { ...process.env, ...env } });

const main = async () => {
  const dir = mkdtempSync(join(tmpdir(), "pd-export-"));
  const dbPath = join(dir, "state.sqlite");
  const clawTx = "f36603a4337ff92ff54f8ba828bba838351fcb21b8b52d008b90dc192fe85e7d";

  // what the fixture tx ACTUALLY contains on the live ledger — the fixture
  // cannot lie, and neither can our expectation derived from it.
  const ops = ((await (await fetch(`https://horizon-testnet.stellar.org/transactions/${clawTx}/operations?limit=200`)).json()) as any)?._embedded?.records ?? [];
  const moneyOp = ops.find((o: any) => ["payment", "clawback", "path_payment_strict_receive", "path_payment_strict_send"].includes(o.type));
  ok(!!moneyOp, "fixture tx still carries a money-shaped op on live testnet");
  const acct = moneyOp.from ?? moneyOp.source_account;
  const asset = moneyOp.asset_type === "native" ? "XLM" : `${moneyOp.asset_code}:${moneyOp.asset_issuer}`;
  const amount = Number(moneyOp.amount ?? moneyOp.num);
  const expectSettled = RECONCOGNISED_PAYMENT_OPS.includes(moneyOp.type);

  step("1. the store stamps its ledger, and refuses to change its mind");
  let s = new PaymentStore(dbPath, { network: "testnet" });
  const r1 = s.beginBuy({ idemKey: "e-1", payloadSeed: "p1", account: acct, amount, asset, url: "https://seller.example/e1" });
  s.transition((r1 as any).paymentId, "SUBMITTED", ["RECEIVED"], { tx_hash: clawTx });
  const r2 = s.beginBuy({ idemKey: "e-2", payloadSeed: "p2", account: acct, amount: 1, asset: "XLM", url: "https://seller.example/e2" });
  s.transition((r2 as any).paymentId, "UNKNOWN", ["RECEIVED"], { tx_hash: "1".repeat(64) });
  const r3 = s.beginBuy({ idemKey: "e-3", payloadSeed: "p3", account: acct, amount: 1, asset: "XLM", url: "https://seller.example/e3" });
  s.transition((r3 as any).paymentId, "AWAITING_APPROVAL", ["RECEIVED"], { handle: "pay_h3" });
  s.close();
  let mixed = "";
  try { new PaymentStore(dbPath, { network: "public" }).close(); } catch (e) { mixed = (e as Error).message; }
  ok(/refusing to mix ledgers/.test(mixed), `a testnet book handed '--mainnet' is refused: ${mixed.slice(0, 60)}`);

  step("2. export runs against a CLOSED book; files are 0600; overwrite refused");
  let out = run(["export", "--db", dbPath, "--out", join(dir, "x1")]);
  ok(out.status === 0, `export exits 0 (stderr: ${out.stderr.slice(0, 80)})`);
  ok(existsSync(join(dir, "x1.csv")) && existsSync(join(dir, "x1.json")), "both x1.csv and x1.json written");
  const mode = (p: string) => statSync(p).mode & 0o777;
  ok(mode(join(dir, "x1.csv")) === 0o600 && mode(join(dir, "x1.json")) === 0o600,
    `outputs are 0600 (${(mode(join(dir, "x1.csv"))).toString(8)}, ${(mode(join(dir, "x1.json"))).toString(8)}) — purchase history obeys the key-file law`);
  const csv = readFileSync(join(dir, "x1.csv"), "utf8");
  ok((r1 as any).paymentId && csv.includes((r1 as any).paymentId) && csv.includes((r3 as any).paymentId), "every payment row is in the CSV");
  ok(csv.includes("our_state") && csv.includes("ledger"), "CSV keeps OUR claim and the LEDGER's answer as separate columns");
  const out2 = run(["export", "--db", dbPath, "--out", join(dir, "x1")]);
  ok(out2.status !== 0 && /already exist/.test(out2.stderr), "a second export to the same name REFUSES (no silent overwrite)");
  ok(run(["export", "--db", dbPath, "--out", join(dir, "x1"), "--force"]).status === 0, "--force overrides that refusal");

  step("3. --verify: the ledger answers for itself, in its own words");
  out = run(["export", "--db", dbPath, "--out", join(dir, "x2"), "--verify"]);
  ok(out.status === 0, `export --verify exits 0 (stderr: ${out.stderr.slice(0, 100)})`);
  const j = JSON.parse(readFileSync(join(dir, "x2.json"), "utf8"));
  const byId = Object.fromEntries(j.payments.map((p: any) => [p.id, p]));
  const v1 = byId[(r1 as any).paymentId], v2 = byId[(r2 as any).paymentId], v3 = byId[(r3 as any).paymentId];
  ok(v1.ledger === (expectSettled ? "SETTLED" : "ON_LEDGER_NOT_OUR_MONEY"),
    `real fixture tx verdicts honestly (op kind '${moneyOp.type}'): ${v1.ledger} — ${v1.ledger_detail}`);
  ok(v2.ledger === "NOT_SEEN", `a fabricated hash is NOT_SEEN, never 'failed' and never settled: ${v2.ledger_detail}`);
  ok(v3.ledger === "NOT_ASKED" && v3.tx_hash === null, "a hashless parked payment is NOT_ASKED — nothing claimed, nothing asked");
  ok(typeof v1.explorer === "string" && v1.explorer.includes(clawTx) && v1.explorer.includes("/testnet/"),
    "the hash carries a working explorer link on the right network");
  ok(j.summary.network === "testnet" && j.summary.payments === 3, "JSON summary names the ledger and counts the rows");
  ok(Array.isArray(j.summary.open_reservations) && j.summary.open_reservations.length >= 1,
    "open holds (parked approvals) travel with the export, labelled as holds");

  step("4. read-only is real: a LIVE writer exports anyway, and is unbothered");
  const s2 = new PaymentStore(dbPath, { network: "testnet" }); // holds the writer lock
  out = run(["export", "--db", dbPath, "--out", join(dir, "x3"), "--force"]);
  ok(out.status === 0, "export succeeds WHILE a live seller holds the store (read-only never takes the lock)");
  const r4 = s2.beginBuy({ idemKey: "e-4", payloadSeed: "p4", account: acct, amount: 2, asset: "XLM", url: "https://seller.example/e4" });
  ok(existsSync(join(dir, "x3.csv")) && !readFileSync(join(dir, "x3.csv"), "utf8").includes((r4 as any).paymentId),
    "a payment written AFTER the export does not haunt the finished file (the read was a snapshot, and says so)");
  s2.close();

  step("5. no book, no bluff");
  out = run(["export", "--db", join(dir, "nothing.sqlite")]);
  ok(out.status !== 0 && /no state book/.test(out.stderr), "a missing book is a refusal, not an empty 'export'");

  console.log(`\n${fail === 0 ? "ALL CHECKS PASSED" : "FAILURES"} (${pass} passed, ${fail} failed)`);
  process.exit(fail === 0 ? 0 : 1);
};

main().catch((e) => { console.error("FATAL:", e); process.exit(2); });
