/**
 * P0.1 end-to-end: a REAL MCP server boots against a state store that holds
 * a parked payment written by a PREVIOUS process, and must:
 *   1. say it recovered it (stderr line),
 *   2. keep the budget-hold contract (parked = no expiry — asserted at the
 *      store the next process would reuse),
 *   3. still accept paydlux_payment_status for that handle with the exact
 *      status_url — before the reboot, polling a handle the new process
 *      "never issued" was refused (PDX-14's exact-match rule); durable
 *      re-seeding is what makes restart-safe polling legal.
 *
 * The buy side (beginBuy/duplicate) is proven by payment-store-check.ts (28
 * adversarial cases); a live buy through this harness would need a publicly
 * resolvable seller — the SSRF guard deliberately forbids loopback sellers,
 * and this suite does not bend the guard for convenience.
 *
 * Run: PAYDLUX_CHECK_VAULT=<agent-config> npx tsx stellar/payment-store-e2e-check.ts
 */
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PaymentStore } from "./payment-store.ts";

let fails = 0;
const ok = (name: string, cond: boolean, detail = "") => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${!cond && detail ? `  — ${detail}` : ""}`);
  if (!cond) fails++;
};

const ROOT = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const VAULT_FILE = process.env.PAYDLUX_CHECK_VAULT ?? "";
if (!VAULT_FILE) {
  console.log("FAIL  set PAYDLUX_CHECK_VAULT to an agent-config (build one: npx tsx stellar/ci-fixture.ts) — a legacy seed vault refuses buy mode, and this suite needs buy mode");
  process.exit(1);
}
const TSX = join(ROOT, "node_modules", ".bin", "tsx");
const dir = mkdtempSync(join(tmpdir(), "pdlx-e2e-"));
const DB = join(dir, "state.db");

// "Previous process": write a parked approval, exactly the shape paydlux_buy
// leaves behind for a human, then end the process (close = clean exit; a
// crash is covered by payment-store-check's SIGKILL case).
const ACCT = "GA3HORS72CZYHJTTNGPNBBXWWN5Q7S5F2XG6SYYBQX2Q6T7S6Q7Q6T7Q";
{
  const s = new PaymentStore(DB);
  // The vault in the config file is the account the hold must attach to.
  const cfg = JSON.parse(readFileSync(VAULT_FILE, "utf8"));
  const acct: string = cfg.vault ?? cfg.address ?? ACCT;
  const b = s.beginBuy({ idemKey: "e2e-parked", payloadSeed: `https://seller.example/api\n\n` + acct, account: acct, amount: 1, asset: "PDX:testnet", url: "https://seller.example/api" });
  if (!b.duplicate) {
    s.setHandle(b.paymentId, "e2e-handle", "https://seller.example/s/e2e-handle");
    s.transition(b.paymentId, "AWAITING_APPROVAL", ["RECEIVED"]);
  }
  // Audit round-2 P0: a crash between beginBuy and setHandle — durable
  // reservation, NO handle. The old recoverParked() filtered these out and
  // the restart silently re-admitted their money.
  const h = s.beginBuy({ idemKey: "e2e-crashed", payloadSeed: "crash-window", account: acct, amount: 2, asset: "PDX:testnet", url: "https://seller.example/api2" });
  ok("crashed mid-buy hold is durable in the store", s.heldTotalFor(acct, Date.now() + 365 * 864e5) >= 3 && !h.duplicate);
  s.close();
}

// --allow-legacy-vault here is deliberate: PAYDLUX_CHECK_VAULT is the CI
// fixture — freshly generated throwaway keys, no human seed anywhere near it.
const child = spawn(TSX, ["stellar/mcp.ts", "--file", VAULT_FILE, "--allow-legacy-vault"], {
  cwd: ROOT, stdio: ["pipe", "pipe", "pipe"],
  env: { ...process.env, PAYDLUX_STATE_DB: DB },
});
let err = "";
child.stderr.on("data", (c) => (err += c.toString()));

// Drive the already-spawned child over stdio with raw JSON-RPC (line-delimited).
const send = (id: number, method: string, params?: any) =>
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
const lines = new Map<number, any>();
let buf = "";
child.stdout.on("data", (c) => {
  buf += c.toString();
  let i: number;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
    if (!line) continue;
    try { const j = JSON.parse(line); if (j.id !== undefined) lines.set(j.id, j); } catch { /* notifications */ }
  }
});
const call = async (id: number, method: string, params?: any, ms = 30_000) => {
  send(id, method, params);
  const t0 = Date.now();
  while (!lines.has(id)) { if (Date.now() - t0 > ms) throw new Error(`timeout on ${method}`); await new Promise((r) => setTimeout(r, 50)); }
  return lines.get(id);
};

await call(1, "initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "e2e", version: "0" } });
send(2, "notifications/initialized");
await new Promise((r) => setTimeout(r, 300));

ok("server booted against the durable store", /paydlux mcp:/.test(err), err.slice(0, 160));
ok("it RECOVERED both durable payments written by the dead process — parked AND the handle-less crashed hold",
  /recovered 2 open payment\(s\)/.test(err), err.slice(0, 300));

// Exact-match status rule: the SAME handle/status_url that the old process
// issued must now be accepted (fetch of an unreachable seller → pending, but
// crucially NOT the refusal), while any other URL stays refused.
const good: any = await call(3, "tools/call", { name: "paydlux_payment_status", arguments: { status_url: "https://seller.example/s/e2e-handle", handle: "e2e-handle" } });
const goodTxt = JSON.stringify(good?.result ?? good);
ok("polling the recovered handle works after the reboot", !/refusing status_url/.test(goodTxt), goodTxt.slice(0, 200));
const bad: any = await call(4, "tools/call", { name: "paydlux_payment_status", arguments: { status_url: "https://seller.example/OTHER", handle: "e2e-handle" } });
ok("a substituted path is still refused", /refusing status_url/.test(JSON.stringify(bad?.result ?? bad)));

// ---- P1.3: emergency stop, end to end. The default stop file sits next to
// the vault config; touching it must refuse NEW buys instantly (before the
// seller is even contacted), and removing it must resume them.
writeFileSync(VAULT_FILE + ".STOP", "");
const stopped: any = await call(5, "tools/call", { name: "paydlux_buy", arguments: { url: "https://seller.example/api", purchase_key: "stop-test-1" } });
ok("emergency stop: touching the STOP file refuses new buys", /emergency_stop/.test(JSON.stringify(stopped?.result ?? stopped)), JSON.stringify(stopped).slice(0, 160));
ok("the refusal is audited", /"ev":"stop\.active"/.test(err), err.slice(-200));
rmSync(VAULT_FILE + ".STOP", { force: true });
const resumed: any = await call(6, "tools/call", { name: "paydlux_buy", arguments: { url: "https://seller.example/api", purchase_key: "stop-test-2" } });
ok("removing the file resumes buying (any later refusal is the seller, not the stop)", !/emergency_stop/.test(JSON.stringify(resumed?.result ?? resumed)));

child.kill("SIGTERM");
console.log(fails ? `\n${fails} FAILURES` : "\nall good");
process.exit(fails ? 1 : 0);
