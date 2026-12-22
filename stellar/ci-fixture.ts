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
// Imported by stellar/mcp.ts --demo, which boots a server on a fresh fixture in a
// throwaway file — the same builder, no CLI, no human seeds anywhere.
// Writes { network, vault, keys: {vault, principal, approver, agent}, payee }
// with mode 0600. Every key is random; nothing here is, or can be, a real key.

import { chmodSync, existsSync, realpathSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { Keypair, Networks, Horizon, TransactionBuilder, Operation, Account } from "@stellar/stellar-sdk";

const HORIZON = "https://horizon-testnet.stellar.org";
/**
 * Build a throwaway TESTNET vault at `file` (mode 0600) and return its address.
 * Random keys generated now, friendbot funds, 2-of-2 shape — nothing here is,
 * or can be, real money. This is what --demo boots on, so a directory sandbox
 * or a curious stranger can run the server before anyone owns a vault.
 */
export async function buildFixtureVault(file: string): Promise<{ vault: string; buyerSecret: string }> {
  const vault = Keypair.random();
  const principal = Keypair.random();
  const approver = Keypair.random();
  const agent = Keypair.random();
  const payee = Keypair.random();
  // The buyer: a plain funded account, not a vault. --demo opens the TESTNET
  // escrow tools with this key handed to the server env, so a stranger can
  // lock and refund testnet money end-to-end without ever holding a secret.
  const buyer = Keypair.random();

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
  await fetch(`https://friendbot.stellar.org?addr=${encodeURIComponent(buyer.publicKey())}`);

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
  return { vault: vault.publicKey(), buyerSecret: buyer.secret() };
}

// Run only when this file is the entry point (realpath discipline, as in mcp.ts):
// PAYDLUX_CHECK_VAULT=<path> tsx stellar/ci-fixture.ts behaves exactly as before.
// Imported (mcp.ts --demo), nothing here runs.
const invoked = process.argv[1]
  ? pathToFileURL(existsSync(process.argv[1]) ? realpathSync(process.argv[1]) : process.argv[1]).href
  : undefined;
if (invoked === import.meta.url) {
  const target = process.env.PAYDLUX_CHECK_VAULT;
  if (!target) {
    console.error("PAYDLUX_CHECK_VAULT=<path> required");
    process.exit(2);
  }
  await buildFixtureVault(target);
}
