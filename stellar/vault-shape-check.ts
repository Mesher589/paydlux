// P0.5: vault identity verification — pure tests of verifyVaultShape.
// No network: these account records are shaped EXACTLY like the two real
// shapes the function receives (the Horizon JSON record and the stellar-sdk
// Account model — probed live, see the accountId()/account duality below).
// The live end-to-end refusals (boot on a tampered fixture) live in
// mcp-check; this file proves the auditor itself cannot be sweet-talked.

import { Asset, Keypair } from "@stellar/stellar-sdk";
import { verifyVaultShape } from "./vault.ts";
// real-shaped account ids (throwaway random keys — public halves only; the
// seeds are never used for anything and are not written anywhere)
const K = () => Keypair.random().publicKey();

let fails = 0;
const ok = (cond: unknown, msg: string) => { if (cond) console.log(`  ✅ ${msg}`); else { fails++; console.log(`  ❌ ${msg}`); } };

const M = K(); // vault master (address)
const P = K(); // human principal
const A = K(); // approver (optional)
const G = K(); // a stranger
const USDC_ISS = K();
const usdc = new Asset("USDC", USDC_ISS);

// Horizon JSON record shape (.account string) — and the SDK Account model
// shape (.accountId() method). Both must verify; callers differ.
const rec = (signers: any[], thresholds: any, balances: any[] = [{ asset_type: "native", balance: "1000" }]) => ({
  account: M, signers, thresholds, balances,
});
const model = (signers: any[], thresholds: any, balances?: any[]) => {
  const r = rec(signers, thresholds, balances);
  return { ...r, account: undefined, accountId: () => M };
};

const t222 = { low_threshold: 2, med_threshold: 2, high_threshold: 2 };
const w = (key: string, weight: number, type = "ed25519_public_key") => ({ key, weight, type });
const expect2of2 = {
  address: M,
  signers: { [M]: 1, [P]: 1 },
  optional: { [A]: 1 },
  maxSigners: 3,
  thresholds: { low: 2, med: 2, high: 2 },
  token: Asset.native(),
};

// 1. exact match verifies — in BOTH caller shapes
{
  const acc = rec([w(M, 1), w(P, 1)], t222);
  ok(verifyVaultShape(acc, expect2of2).length === 0, "a chain that matches the config verifies clean (Horizon record shape)");
  ok(verifyVaultShape(model([w(M, 1), w(P, 1)], t222), expect2of2).length === 0, "…and the SDK Account model shape (accountId() method)");
}

// 2. the auditor's default posture is REFUSE: an empty signer list is not "nothing wrong", it is "your principal is gone"
{
  const f = verifyVaultShape(rec([], t222), expect2of2);
  ok(f.some((x) => x.includes("NOT on the account")) && f.length >= 2, "an account with NO signers produces faults for every configured signer, not silence");
}

// 3. a stranger co-signer is a hard fault even when everything else matches
{
  const f = verifyVaultShape(rec([w(M, 1), w(P, 1), w(G, 1)], t222), expect2of2);
  ok(f.some((x) => x.includes("UNEXPECTED signer") && x.includes(G.slice(0, 6))), `stranger ${G.slice(0, 6)}… at weight 1 is refused`);
  ok(verifyVaultShape(rec([w(M, 1), w(P, 1), w(G, 0)], t222), expect2of2).some((x) => x.includes("UNEXPECTED")), "a stranger at weight 0 is STILL refused — we do not vouch for keys we cannot name, even harmless-looking ones");
}

// 4. weights: every drift faults, including "more harmless than expected"
{
  ok(verifyVaultShape(rec([w(M, 0), w(P, 1)], t222), expect2of2).some((x) => x.includes("weight 0 on-chain, config expects 1")), "master weight LOWERED 1→0 faults (the config's promise is exact)");
  ok(verifyVaultShape(rec([w(M, 1), w(P, 2)], t222), expect2of2).some((x) => x.includes("weight 2 on-chain")), "principal weight RAISED 1→2 faults (a key that got stronger is a different key)");
  ok(verifyVaultShape(rec([w(M, 1), w(P, 1), w(A, 2)], t222), { ...expect2of2, optional: { [A]: 1 } }).some((x) => x.includes("optional signer")), "an optional signer present at the WRONG weight faults");
  ok(verifyVaultShape(rec([w(M, 1), w(P, 1)], t222), { ...expect2of2, optional: { [A]: 1 } }).length === 0, "…and an optional signer simply ABSENT is fine (2-of-2 shape)");
}

// 5. thresholds: any movement faults; unreadable thresholds fault (fail closed)
{
  ok(verifyVaultShape(rec([w(M, 1), w(P, 1)], { low_threshold: 1, med_threshold: 2, high_threshold: 2 }), expect2of2).some((x) => x.includes("low threshold is 1")), "low threshold 2→1 faults: one key could now sign for 'low' operations");
  ok(verifyVaultShape(rec([w(M, 1), w(P, 1)], { med_threshold: 2, high_threshold: 2 }), expect222_ish()).some((x) => x.includes("low threshold is not a number")), "a MISSING threshold number is a fault, never an implicit 0 or 2");
  ok(verifyVaultShape(rec([w(M, 1), w(P, 1)], { low_threshold: "2", med_threshold: 2, high_threshold: 2 }), expect2of2).length === 0, "a string-typed but numerically EXACT threshold still verifies (Horizon types drift, values may not)");
}

// 6. master alone can never act: the rule is the FLOOR of the verifier, not the config
{
  const f = verifyVaultShape(rec([w(M, 2), w(P, 1)], t222), { ...expect2of2, signers: { [M]: 2, [P]: 1 } });
  ok(f.some((x) => x.includes("could act alone")), "master weight 2 == low threshold 2 faults EVEN when the config asked for weight 2 — the seed-in-a-file may never reach a threshold");
  const zero = verifyVaultShape(rec([w(M, 0), w(P, 1)], t222), { ...expect2of2, signers: { [M]: 0, [P]: 1 } });
  ok(zero.length === 0, "master weight 0 (canonical mainnet vault) verifies — the seed holds no power at all");
}

// 7. the token: a vault that cannot hold what the agent spends is a lie
{
  const f = verifyVaultShape(rec([w(M, 1), w(P, 1)], t222, [{ asset_type: "native", balance: "1" }]), { ...expect2of2, token: usdc });
  ok(f.some((x) => x.includes("no trustline")), "USDC spend configured, no USDC trustline → fault (the vault could never hold the money)");
  const has = verifyVaultShape(rec([w(M, 1), w(P, 1)], t222, [
    { asset_type: "native", balance: "1" },
    { asset_type: "asset4", asset_code: "USDC", asset_issuer: USDC_ISS, balance: "5" },
  ]), { ...expect2of2, token: usdc });
  ok(has.length === 0, "the same vault with the trustline verifies");
  const wrong = verifyVaultShape(rec([w(M, 1), w(P, 1)], t222, [
    { asset_type: "asset4", asset_code: "USDC", asset_issuer: K(), balance: "5" },
  ]), { ...expect2of2, token: usdc });
  ok(wrong.some((x) => x.includes("no trustline")), "a trustline to a DIFFERENT issuer's USDC is not our USDC");
}

// 8. signer count: more named keys than the config allows is drift, whoever added them
{
  const f = verifyVaultShape(rec([w(M, 1), w(P, 1), w(A, 1), w(G, 0)], t222), { ...expect2of2, signers: { [M]: 1, [P]: 1, [A]: 1 }, maxSigners: 3 });
  ok(f.length >= 1, "4 named co-signers with maxSigners 3 faults (count alone is drift)");
}

// 9. protocol signers (mandate preauth / sha256) are not co-signers and never count as strangers
{
  const f = verifyVaultShape(rec([w(M, 1), w(P, 1), w("SHA256HASHDUMMY", 1, "sha256_hash"), w("PREAUTHDUMMY", 1, "preauth_tx")], t222), expect2of2);
  ok(f.length === 0, "live mandate signers (preauth/sha256) pass without being named — they ARE the mandate system, bounded by their preimage");
}

// 10. the account record must name the address we asked about
{
  const f = verifyVaultShape({ account: K(), signers: [w(M, 1), w(P, 1)], thresholds: t222 }, expect2of2);
  ok(f.some((x) => x.includes("names")), "a record naming a DIFFERENT account faults — we never vouch for a mix-up");
}

function expect222_ish() { return { ...expect2of2, signers: { [M]: 1, [P]: 1 } }; }

console.log(fails === 0 ? "\nall good" : `\nFAILURES: ${fails}`);
process.exit(fails === 0 ? 0 : 1);
