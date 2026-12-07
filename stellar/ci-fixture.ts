// CI fixture builder for the MCP contract suite (stellar/mcp-check.ts).
//
// mcp-check asserts what a REAL vault answers: status reads the vault account
// from Horizon, rules count today's spend from the ledger, thresholds come
// from the chain, not from the file. A random unfunded account makes every
// one of those "Not Found" — correct fail-closed behaviour, useless contract.
// So: generate a random-key vault, fund it via friendbot, and give it what a
// real paydlux vault has — a second signer and a 2-of-2 low threshold.
//
// Usage: PAYDLUX_CHECK_VAULT=/tmp/vault.json tsx stellar/ci-fixture.ts
// Writes { network, vault, keys: {vault, principal, approver, agent}, payee }
// with mode 0600. Every key is random; nothing here is, or can be, a real key.

import { writeFileSync, chmodSync } from "node:fs";
import { Keypair, Networks, Horizon, TransactionBuilder, Operation, Account } from "@stellar/stellar-sdk";

const HORIZON = "https://horizon-testnet.stellar.org";
const file = process.env.PAYDLUX_CHECK_VAULT;
if (!file) {
  console.error("PAYDLUX_CHECK_VAULT=<path> required");
  process.exit(2);
}

const vault = Keypair.random();
const principal = Keypair.random();
const approver = Keypair.random();
const agent = Keypair.random();
const payee = Keypair.random();

writeFileSync(file, JSON.stringify({
  network: "testnet",
  horizon: HORIZON,
  vault: vault.publicKey(),
  payee: { address: payee.publicKey() },
  policy: { maxPerPayment: 5, dailyBudget: 10 },
  // what the chain MUST show at boot (P0.5): this fixture is a 2-of-2 —
  // master 1 + principal 1, every threshold 2. The floor (thresholds >= 2,
  // master below them) still binds.
  vault_shape: { masterWeight: 1, thresholds: { low: 2, med: 2, high: 2 }, maxSigners: 3 },
  keys: { vault: vault.secret(), principal: principal.secret(), approver: approver.secret(), agent: agent.secret() },
}));
chmodSync(file, 0o600);

// Fund, then set 2-of-2: master (vault seed) weight 1, principal weight 1,
// low threshold 2 — money moves only with the human AND the designated
// principal together, which is exactly what paydlux_status reports.
await fetch(`https://friendbot.stellar.org?addr=${encodeURIComponent(vault.publicKey())}`);

const server = new Horizon.Server(HORIZON, { allowHttp: false });
const fa = await server.loadAccount(vault.publicKey());
const tx = new TransactionBuilder(new Account(vault.publicKey(), fa.sequence), { fee: "100", networkPassphrase: Networks.TESTNET })
  .addOperation(Operation.setOptions({
    source: vault.publicKey(),
    signer: { ed25519PublicKey: principal.publicKey(), weight: 1 },
    masterWeight: "1",
    lowThreshold: "2",
    medThreshold: "2",
    highThreshold: "2",
  }))
  .setTimeout(30)
  .build();
tx.sign(vault);
// NOT signed with the principal: adding a signer and raising the threshold in
// one operation is authorized by the CURRENT threshold (master alone, 1). The
// new signer's signature before it exists on the account is EXTRA, and Stellar
// fails transactions with unused signatures (tx_bad_auth_extra).
try {
  await server.submitTransaction(tx);
} catch (e: any) {
  console.error("fixture: set-options failed:", JSON.stringify(e?.response?.data?.extras ?? e?.response?.data ?? String(e)).slice(0, 600));
  process.exit(1);
}
console.log(`fixture vault funded + 2-of-2: ${vault.publicKey()}`);
