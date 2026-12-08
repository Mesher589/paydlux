// End-to-end demo on Stellar testnet. One command, no faucet, no config.
//
//   npx tsx stellar/demo.ts
//
// Proves, against the live testnet ledger:
//   1. a seller answers an agent's request with HTTP 402
//   2. a pre-authorised mandate pays the exact price and the body ships
//   3. a tampered envelope is refused by the ledger
//   4. an over-budget request is declined before anything is built
//   5. an approval-mode payment waits for a human, then settles on approval
import { Keypair } from "@stellar/stellar-sdk";
import { StellarVault } from "./vault.ts";
import { Gateway } from "./gateway.ts";
import { PaydluxAgent } from "./agent.ts";
import { PolicyEngine } from "./policy.ts";
import { ApprovalDesk, newPortalKey } from "./desk.ts";

import { createServer } from "node:net";

// The suite must not collide with a live `paydlux sell`/`demo` already owning
// 4021/4022: an explicit PAYDLUX_DEMO_PORT is honoured, otherwise the default
// is used only while it is free, else an ephemeral free port takes its place.
const portFree = (p: number) => new Promise<boolean>((res) => {
  const s = createServer();
  s.once("error", () => res(false));
  s.once("listening", () => s.close(() => res(true)));
  s.listen(p, "127.0.0.1");
});
const pickPort = async (env: string | undefined, preferred: number): Promise<number> => {
  if (env) return Number(env);
  if (await portFree(preferred)) return preferred;
  return new Promise<number>((res) => {
    const s = createServer();
    s.once("error", () => res(preferred));
    s.once("listening", () => {
      const p = (s.address() as { port: number } | null)?.port ?? preferred;
      s.close(() => res(p));
    });
    s.listen(0, "127.0.0.1");
  });
};
const ok = (m: string) => console.log("  ✅", m);
const bad = (m: string) => { console.error("  ❌", m); process.exit(1); };
const step = (m: string) => console.log("\n—", m);

const main = async () => {
  console.log("Paydlux — Stellar testnet end-to-end\n");

  step("1. keys and vault");
  const issuer = Keypair.random(), principal = Keypair.random();
  const approver = Keypair.random(), agent = Keypair.random(), seller = Keypair.random();
  for (const k of [issuer, principal, approver, seller]) await StellarVault.fundTestnet(k);
  const vault = await StellarVault.create({
    network: "testnet", issuer, principal, approver, agent, tokenCode: "AGPAY",
  });
  await vault.trustToken(seller.publicKey(), "1000", seller);
  await vault.deposit("50", issuer);
  console.log("  vault   ", vault.address);
  console.log("  balance ", await vault.balance());

  step("2. seller starts a gateway that answers 402");
  const GATEWAY_PORT = await pickPort(process.env.PAYDLUX_DEMO_PORT, 4021);
  const DESK_PORT = await pickPort(process.env.PAYDLUX_DEMO_DESK_PORT, 4022);
  const GUARDED_PORT = await pickPort(undefined, DESK_PORT + 2);
  const gw = new Gateway({
    vault, network: "testnet", payee: seller.publicKey(), deskPort: DESK_PORT,
    principal: principal.secret(), approver: approver.secret(),
    routes: [
      { uri: "/api/data", price: "2", mode: "preauth" },
      { uri: "/api/big", price: "40", mode: "approval", holdSeconds: 600 },
    ],
  });
  gw.agentKeys = [agent.publicKey()];
  await gw.listen(GATEWAY_PORT, (u) => `premium payload from ${u} at ${new Date().toISOString()}`);
  await gw.desk.listen(DESK_PORT);
  ok(`seller listening on :${GATEWAY_PORT}, approval desk on :${DESK_PORT}`);

  const buyer = new PaydluxAgent({ agentKey: agent.secret(), allowPrivateEndpoints: true }); // local demo gateway on 127.0.0.1

  step("3. agent asks for nothing — gets a 402 with terms");
  const bare = await buyer.get(`http://127.0.0.1:${GATEWAY_PORT}/api/data`);
  if (bare.status !== 402 || !bare.requirements?.maxAmountRequired) bad("expected 402 with terms");
  ok(`402: ${bare.requirements.maxAmountRequired} ${bare.requirements.token.code} to ${bare.requirements.payTo.slice(0, 8)}…`);

  step("4. human pre-authorises a mandate; agent executes it");
  const policy = new PolicyEngine({ maxPerPayment: 10, dailyBudget: 25, allowlist: [seller.publicKey()] });
  const v1 = policy.check({ amount: 2, payee: seller.publicKey(), ttl: 600 });
  if (!v1.ok) bad("policy wrongly refused a valid payment: " + v1.detail);
  const mandate = await gw.authorise("/api/data",
    { payee: seller.publicKey(), amount: "2", ttl: 600, memo: "order-1" }, principal, approver);
  policy.record({ at: Date.now(), amount: 2, payee: seller.publicKey(), uri: "/api/data", mandateHash: mandate.hash });
  const paid = await buyer.get(`http://127.0.0.1:${GATEWAY_PORT}/api/data`, { mandate });
  if (!paid.ok) bad("preauth payment failed: " + paid.reason);
  ok(`content served, tx ${paid.tx?.slice(0, 16)}…`);
  ok(`seller ${await vault.balance(seller.publicKey())}, vault ${await vault.balance()}`);

  step("5. replay the same mandate — money moves once, content ships once");
  const again = await buyer.get(`http://127.0.0.1:${GATEWAY_PORT}/api/data`, { mandate });
  if (again.ok) bad("mandate replayed and paid twice");
  ok(`refused: ${again.reason}`);
  if (await vault.balance(seller.publicKey()) !== "2.0000000") bad("balance moved twice");
  ok(`seller still at 2.0000000`);

  step("6. tamper with the envelope — the ledger refuses");
  const forged = await gw.authorise("/api/data",
    { payee: seller.publicKey(), amount: "2", ttl: 600 }, principal, approver);
  const tampered = { ...forged, envelope: swapAmount(forged.envelope) };
  const t = await buyer.get(`http://127.0.0.1:${GATEWAY_PORT}/api/data`, { mandate: tampered as any });
  if (t.ok) bad("a tampered envelope was accepted");
  ok(`refused: ${t.reason}`);

  step("7. over-budget request is declined before anything is built");
  const v2 = policy.check({ amount: 40, payee: seller.publicKey(), ttl: 600 });
  if (v2.ok) bad("over-budget payment should have been declined");
  else ok(`declined [${v2.rule}]: ${v2.detail}`);

  step("8. approval mode — a human decides");
  const ask = await buyer.get(`http://127.0.0.1:${GATEWAY_PORT}/api/big`);
  if (!ask.handle) bad("expected an approval handle");
  ok(`parked as ${ask.handle}, waiting for a person`);
  const pending = await fetch(`http://127.0.0.1:${DESK_PORT}/list`).then((r) => r.json());
  ok(`desk shows ${pending.length} item(s): ${pending.map((p: any) => `${p.id} ${p.price} ${p.status}`).join(", ")}`);
  const approved = await fetch(`http://127.0.0.1:${DESK_PORT}/approve/${ask.handle}`, { method: "POST" }).then((r) => r.json());
  if (approved.status !== "settled") bad("approval did not settle: " + approved.reason);
  ok(`human approved → settled on-chain, tx ${approved.tx?.slice(0, 16)}…`);
  ok(`seller ${await vault.balance(seller.publicKey())}, vault ${await vault.balance()}`);

  step("9. deny path — nothing moves");
  // A different body is a different request. The same body as step 8 would be
  // the same purchase, already paid for, and would be served free within the
  // collect window — which is the point of dedupe, not a bug.
  const before = await vault.balance(seller.publicKey());
  const ask2 = await buyer.get(`http://127.0.0.1:${GATEWAY_PORT}/api/big`, { body: "a second, different request" });
  if (!ask2.handle) bad("deny test did not park a payment: " + ask2.reason);
  const denied = await fetch(`http://127.0.0.1:${DESK_PORT}/deny/${ask2.handle}`, { method: "POST" }).then((r) => r.json());
  const after = await vault.balance(seller.publicKey());
  if (denied.status !== "denied" || before !== after) bad("deny path moved money");
  ok(`denied, balance unchanged at ${after}`);

  step("9b. a denied request is not re-parked on retry");
  // Without this the buyer could hammer the desk with the same request the
  // human already refused, and a tired human eventually taps Approve.
  const retry = await buyer.get(`http://127.0.0.1:${GATEWAY_PORT}/api/big`, { body: "a second, different request" });
  if (retry.reason !== denied.reason) bad("retry did not report the denial: " + retry.reason);
  const q1 = await fetch(`http://127.0.0.1:${DESK_PORT}/list`).then((r) => r.json());
  if (q1.filter((p: any) => p.status === "pending").length) bad("a denied request was re-parked as pending");
  if (q1.length !== 2) bad(`retry created ${q1.length - 2} new queue record(s); expected 0`);
  ok(`retry refused (${retry.reason}) and added nothing to the desk`);

  step("9c. an approved payment is collectable, then expires");
  // Step 8's payment bought /api/big. Retrying it must be free (that is how a
  // buyer collects after waiting) and must not park a second payment.
  const collect = await buyer.get(`http://127.0.0.1:${GATEWAY_PORT}/api/big`);
  if (!collect.ok || collect.status !== 200) bad("paid-for content was not served on retry: " + collect.reason);
  const queueAfter = await fetch(`http://127.0.0.1:${DESK_PORT}/list`).then((r) => r.json());
  const parked = queueAfter.filter((p: any) => p.status === "pending");
  if (parked.length !== 0) bad(`collecting a paid-for request parked ${parked.length} new payment(s)`);
  ok(`collected free within the window, no new payment parked (${queueAfter.length} total records)`);

  step("10. panic button");
  const rev = await vault.revokeAll(principal, approver);
  ok(`revoked ${rev?.revoked ?? 0} outstanding mandate(s)`);
  const afterRevoke = await buyer.get(`http://127.0.0.1:${GATEWAY_PORT}/api/data`, { mandate: forged });
  if (afterRevoke.ok) bad("revoked mandate still worked");
  ok(`refused: ${afterRevoke.reason}`);

  step("11. the approval portal renders for a human");
  // Enqueue a known record and look for *its* Approve button. Checking the page
  // for the word "Approve" in general used to pass on the text of an inline
  // <script> tag, which said nothing about whether a human could actually see a
  // row. Every earlier payment here is already settled or denied, so a real
  // button only appears if the row for this handle was rendered.
  const shown = gw.desk.enqueue("/api/visible", "7.00", "a payload the human should see", "x");
  const html = await fetch(`http://127.0.0.1:${DESK_PORT}/`).then((r) => r.text());
  if (!html.includes("Paydlux")) bad("portal did not render");
  if (!html.includes(`data-act="approve" data-id="${shown}"`))
    bad(`no Approve button rendered for ${shown} — a human would see an empty desk`);
  if (!html.includes("a payload the human should see")) bad("the request body was not shown");
  if (!html.includes("/api/visible")) bad("the request path was not shown");
  const rows = (html.match(/<tr>\n  <td>/g) ?? []).length;
  ok(`portal served at http://127.0.0.1:${DESK_PORT}/ (${html.length} bytes, ${rows} rows, ${shown} actionable)`);

  step("12. a public portal link is unguessable, not just obscure");
  // The portal has no login, so the URL is the credential. If a portalKey is
  // configured, every route without it must be refused — including approve.
  const key = newPortalKey();
  const guarded = new ApprovalDesk({
    vault, payee: seller.publicKey(), port: GUARDED_PORT, portalKey: key,
  });
  await guarded.listen(GUARDED_PORT);
  const base = `http://127.0.0.1:${GUARDED_PORT}`;
  for (const u of ["/", "/list", `/approve/pay_0001`]) {
    const r = await fetch(base + u, { method: u.startsWith("/approve") ? "POST" : "GET" });
    if (r.status !== 403) bad(`unguarded ${u} answered ${r.status}, wanted 403`);
  }
  const wrong = await fetch(base + "/?k=" + key.slice(0, -1) + "X");
  if (wrong.status !== 403) bad("a near-miss key was accepted");
  const right = await fetch(base + "/?k=" + key);
  if (right.status !== 200) bad("the issued key was refused");
  ok(`keyless and wrong-key requests got 403; the issued key (${key.length} chars) got 200`);

  console.log("\nALL CHECKS PASSED — Stellar-only flow works end to end on testnet.");
  console.log(`explorer: https://stellar.expert/explorer/testnet/account/${vault.address}`);
  if (process.argv.includes("--keep")) {
    console.log(`\nstaying up. open the approval portal: http://127.0.0.1:${DESK_PORT}/  (ctrl-c to stop)`);
    return; // leave the servers listening
  }
  process.exit(0);
};

/** Flip the payment amount inside the XDR without re-signing. */
function swapAmount(xdr: string) {
  const buf = Buffer.from(xdr, "base64");
  // an int64 amount of "2" is 20_000_000 stroops; write 9 into the low bytes
  for (let i = 0; i < buf.length - 8; i++) {
    if (buf.readUInt32BE(i) === 0 && buf.readUInt32BE(i + 4) === 20_000_000) {
      buf.writeUInt32BE(90_000_000, i + 4);
      return buf.toString("base64");
    }
  }
  throw new Error("amount not found in envelope");
}

main().catch((e) => bad(String((e as any)?.message ?? e)));
