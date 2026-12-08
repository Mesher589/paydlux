// P0.6 — one allowed operation set, every verifier. This suite pins the
// module itself AND the seams that import it: if a verifier stops calling
// verifyOpSet, the forged-transaction cases here go red.
//
//   npx tsx stellar/op-set-check.ts
//
// Runs against live Stellar testnet for the submission seams only.
// Nothing here touches real money.
import {
  Asset, Horizon, Keypair, Networks, Operation, TransactionBuilder, xdr,
} from "@stellar/stellar-sdk";
import { StellarVault, passphrase } from "./vault.ts";
import { verifyOpSet, ALLOWED_OPERATION_SET, RECONCOGNISED_PAYMENT_OPS } from "./op-set.ts";
import { createApprovalChallenge, signChallenge, describeChallenge, submitApproved } from "./phone.ts";

let pass = 0, fail = 0;
const ok = (cond: unknown, msg: string) => {
  if (cond) { pass++; console.log("  \u2705", msg); }
  else { fail++; console.log("  \u274c", msg); }
};
const step = (n: string) => console.log(`\n\u2014 ${n}`);
const errOf = (e: unknown) => String((e as Error)?.message ?? e);

/** A tx built offline from a synthetic account — no network needed to decode. */
const srcKp = Keypair.random();
const seq = "1000";
function buildTx(ops: Operation[], destination = srcKp.publicKey()): any {
  const src = {
    accountId: () => srcKp.publicKey(),
    sequenceNumber: () => seq,
    incrementSequenceNumber: () => {},
  } as any;
  return new TransactionBuilder(src, { fee: "100", networkPassphrase: Networks.TESTNET })
    .addOperation(ops[0] as any)
    .setTimeout(300).build();
}

const main = async () => {
  const dest = Keypair.random().publicKey();
  const native = Asset.native();

  // ---------------------------------------------------------------- 1
  step("1. the module: each kind states its set in full");
  ok(ALLOWED_OPERATION_SET.payment.join() === "payment",
    `payment set is exactly [payment]: [${ALLOWED_OPERATION_SET.payment}]`);
  ok(ALLOWED_OPERATION_SET["escrow-release"].join() === "claimClaimableBalance",
    `escrow set is exactly [claimClaimableBalance]: [${ALLOWED_OPERATION_SET["escrow-release"]}]`);
  ok(!RECONCOGNISED_PAYMENT_OPS.includes("clawback") && !RECONCOGNISED_PAYMENT_OPS.includes("path_payment_strict_send"),
    "ledger-side money rule excludes clawback and strict-send (not the payment an approval certifies)");
  ok(RECONCOGNISED_PAYMENT_OPS.includes("payment"), "ledger-side money rule includes payment");

  // ---------------------------------------------------------------- 2
  step("2. static refusals — the shapes an approval must never sign");
  const goodPay = buildTx([Operation.payment({ destination: dest, asset: native, amount: "1.00" })], dest);
  ok(verifyOpSet(goodPay, "payment") === null, "a plain single payment passes");

  const CLAIM_ID = "00000000" + "1".repeat(64);
  const claim = buildTx([Operation.claimClaimableBalance({ balanceId: CLAIM_ID })]);
  ok(/claimClaimableBalance/.test(verifyOpSet(claim, "payment") ?? ""),
    `a claim shown as a payment is refused: ${verifyOpSet(claim, "payment")?.slice(0, 60)}`);
  ok(verifyOpSet(claim, "escrow-release") === null, "the same claim passes AS an escrow release");

  const merge = buildTx([Operation.accountMerge({ destination: dest })]);
  ok(/accountMerge/.test(verifyOpSet(merge, "payment") ?? ""),
    "an account merge (drain the vault!) is refused as a payment");

  const twoOps = new TransactionBuilder({
    accountId: () => srcKp.publicKey(), sequenceNumber: () => seq, incrementSequenceNumber: () => {},
  } as any, { fee: "200", networkPassphrase: Networks.TESTNET })
    .addOperation(Operation.payment({ destination: dest, asset: native, amount: "1.00" }))
    .addOperation(Operation.payment({ destination: Keypair.random().publicKey(), asset: native, amount: "9.00" }))
    .setTimeout(300).build();
  ok(/exactly one/.test(verifyOpSet(twoOps, "payment") ?? ""),
    `two operations are refused WHOLE, not peeked at op[0]: ${verifyOpSet(twoOps, "payment")?.slice(0, 60)}`);

  // A payment with no amount at all (stroop 0). The SDK refuses to BUILD one,
  // so we patch the bytes of a real payment — exactly how a hostile XDR
  // arrives: valid envelope, zero money, decoded past the SDK's constructor.
  const payEnv = xdr.TransactionEnvelope.fromXDR(goodPay.toXDR("base64"), "base64");
  const payBytes = Buffer.from(payEnv.toXDR());
  const stroops = Buffer.alloc(8); stroops.writeBigUInt64BE(10_000_000n); // "1.00"
  const at = payBytes.indexOf(stroops);
  if (at < 0) throw new Error("could not find the amount bytes to zero out");
  stroops.fill(0); stroops.copy(payBytes, at);
  const zero = TransactionBuilder.fromXDR(
    xdr.TransactionEnvelope.fromXDR(payBytes.toString("base64"), "base64").toXDR("base64"), Networks.TESTNET);
  ok(/amount/.test(verifyOpSet(zero as any, "payment") ?? ""),
    `a zero-amount payment (forged past the SDK) is refused: ${verifyOpSet(zero as any, "payment")}`);

  // Cross-kind: a payment presented as an escrow release.
  ok(/payment/.test(verifyOpSet(goodPay, "escrow-release") ?? ""),
    "a payment cannot impersonate an escrow release");

  // ---------------------------------------------------------------- 3
  step("3. the phone display refuses a wrong-kind single operation (P0.6 seam)");
  // describeChallenge needs a challenge envelope; build a real one-shaped XDR.
  const claimTx = buildTx([Operation.claimClaimableBalance({ balanceId: "00000000" + "1".repeat(64) })]);
  const claimHash = Buffer.from(claimTx.hash()).toString("hex");
  try {
    describeChallenge({ id: "x", network: "testnet", xdr: claimTx.toXDR(), summary: {} as any, hash: claimHash } as any);
    ok(false, "display refused the claim-shaped challenge");
  } catch (e) {
    ok(/refusing to display/.test(errOf(e)), `display refused the claim-shaped challenge: ${errOf(e).slice(0, 70)}`);
  }

  // ---------------------------------------------------------------- 4
  step("4. submitApproved refuses BEFORE submit (live testnet, live vault)");
  const issuer = Keypair.random(), principal = Keypair.random();
  const approver = Keypair.random(), agent = Keypair.random(), seller = Keypair.random();
  for (const k of [issuer, principal, approver, seller]) await StellarVault.fundTestnet(k);
  const vault = await StellarVault.create({ network: "testnet", issuer, principal, approver, agent, tokenCode: "AGPAY" });
  await vault.deposit("10", issuer);
  const horizon = new Horizon.Server("https://horizon-testnet.stellar.org");

  // A CLAIM transaction signed by BOTH vault keys — the most dangerous bytes
  // that could ever carry the right shape of signatures. Self-consistent
  // binding (its own hash), wrong kind: must die at submitApproved.
  const claimForTheft = await (async () => {
    const a = await horizon.loadAccount(vault.address);
    const tx = new TransactionBuilder(a, { fee: "100", networkPassphrase: passphrase("testnet") })
      .addOperation(Operation.accountMerge({ destination: seller.publicKey() })) // drain the vault
      .setTimeout(300).build();
    tx.sign(principal); tx.sign(approver);
    return tx.toXDR();
  })();
  const forgedHash = Buffer.from(TransactionBuilder.fromXDR(claimForTheft, passphrase("testnet")).hash()).toString("hex");
  const balanceBefore = await vault.balance();
  try {
    await submitApproved(claimForTheft, "testnet", horizon, { kind: "payment",
      from: vault.address, amount: "1.00", tokenCode: "AGPAY", tokenIssuer: issuer.publicKey(),
      binding: forgedHash });
    ok(false, "a double-signed vault DRAIN was refused");
  } catch (e) {
    ok(/operation set violation/.test(errOf(e)), `a double-signed vault DRAIN refused pre-submit: ${errOf(e).slice(0, 70)}`);
  }
  ok(await vault.balance() === balanceBefore, `vault balance untouched (${balanceBefore})`);

  // The honest payment through the same seam still works — the guard does not
  // break the happy path.
  const challenge = await createApprovalChallenge({
    vaultAddress: vault.address, principal, payee: seller.publicKey(), amount: "1.00",
    tokenCode: "AGPAY", tokenIssuer: issuer.publicKey(), network: "testnet", horizon, id: "op_set_1",
    decideWithinSeconds: 1800,
  });
  await vault.trustToken(seller.publicKey(), "1000", seller);
  const signed = signChallenge(challenge, approver.secret());
  const res = await submitApproved(signed, "testnet", horizon, { kind: "payment",
    from: vault.address, amount: "1.00", tokenCode: "AGPAY", tokenIssuer: issuer.publicKey(),
    binding: challenge.hash });
  ok(!!res.hash && res.hash === challenge.hash, `the honest single payment still settles (${res.hash.slice(0, 12)}…)`);

  console.log(`\n${fail === 0 ? "ALL CHECKS PASSED" : "FAILURES"} (${pass} passed, ${fail} failed)`);
  process.exit(fail === 0 ? 0 : 1);
};

main().catch((e) => { console.error("FATAL:", e); process.exit(2); });
