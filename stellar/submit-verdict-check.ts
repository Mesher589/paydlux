/**
 * Adversarial tests for the submission verdict module (P0.6).
 *
 * Rule the suite answers to: a test that passes for the wrong reason is a bug.
 * So: (a) the rejection fixtures are the shape Horizon ACTUALLY returns —
 * captured against testnet, not invented; (b) the ledger probe fixtures replay
 * the fabricated-hash cases from payment-store-check (a real, successful,
 * UNRELATED transaction must never confirm our payment); and (c) every "unknown
 * is held" case is asserted NON-terminal — the module may never hand a caller a
 * word that frees a hold on silence.
 *
 *   npx tsx stellar/submit-verdict-check.ts
 *
 * Section 7 runs against live Stellar testnet. Nothing here touches real money.
 */
import { Horizon, Keypair } from "@stellar/stellar-sdk";
import { classifySubmitRejection, probeTx, submitApprovedVerdict } from "./submit-verdict.ts";
import { createApprovalChallenge, signChallenge, submitApproved } from "./phone.ts";
import { StellarVault, StellarTxError } from "./vault.ts";

let pass = 0, fail = 0;
const ok = (cond: unknown, msg: string) => {
  if (cond) { pass++; console.log("  \u2705", msg); }
  else { fail++; console.log("  \u274c", msg); }
};
const step = (n: string) => console.log(`\n\u2014 ${n}`);
const errOf = (e: unknown) => (e instanceof StellarTxError ? e.code : (e as Error).message);

// Horizon 400, in the shape it really answers with: extras = { envelope_xdr,
// result_codes, result_xdr }, the transaction word in snake_case under
// result_codes.transaction. Every fixture keeps that shape.
const horizon400 = (resultCodes: Record<string, unknown>, extras: Record<string, unknown> = {}) => ({
  response: { data: { extras: { result_codes: resultCodes, ...extras } } },
});

const main = async () => {
  step("1. the codes the envelope CAN prove are definitive — never retried");
  for (const code of ["tx_bad_auth", "tx_bad_seq", "tx_too_late", "tx_no_account", "tx_missing_operation", "tx_bad_auth_extra"]) {
    const v = classifySubmitRejection(horizon400({ transaction: code }));
    ok(v.kind === "definitive" && v.code === code, `${code} \u2192 definitive for good (${JSON.stringify(v)})`);
  }

  step("2. the codes the network moved under us — retryable, fee only");
  for (const code of ["tx_insufficient_fee", "tx_insufficient_min_reserve"]) {
    const v = classifySubmitRejection(horizon400({ transaction: code }));
    ok(v.kind === "retryable" && v.code === code, `${code} \u2192 retryable, fee only (${JSON.stringify(v)})`);
  }

  step("3. applied-and-reversed is a LEDGER question, never a release");
  {
    const v = classifySubmitRejection(horizon400({ transaction: "tx_failed", results: ["op_underfunded"] }));
    ok(v.kind === "applied_failed" && v.code.includes("op_underfunded"),
      `tx_failed [op_underfunded] \u2192 applied_failed with the operation word kept (${v.code})`);
  }

  step("4. everything this module does not KNOW by name is held");
  {
    // An operation failed; money state is undecidable from an envelope.
    const inner = classifySubmitRejection(horizon400({ transaction: "tx_inner", results: ["op_not_supported"] }));
    ok(inner.kind === "unknown" && inner.code.includes("tx_inner") && inner.code.includes("op_not_supported"),
      `tx_inner \u2192 unknown, no op word swallowed (${inner.code})`);
    // Dropped from the ledger — our own vocabulary says NON-TERMINAL.
    const to = classifySubmitRejection(horizon400({ transaction: "tx_timeout" }));
    ok(to.kind === "unknown", `tx_timeout \u2192 unknown, holds stay (${to.code})`);
    // It can STILL land later. Must never reach NOT_LANDED.
    const te = classifySubmitRejection(horizon400({ transaction: "tx_too_early" }));
    ok(te.kind === "unknown", `tx_too_early \u2192 unknown, it can still land (${te.code})`);
    // tx_success on the wire while submit threw: the payment is IN — ask the ledger.
    const ts = classifySubmitRejection(horizon400({ transaction: "tx_success" }));
    ok(ts.kind === "unknown" && /tx_success/.test(ts.code), `tx_success-but-threw \u2192 unknown, ledger must be asked (${ts.code})`);
    // A code this module has never seen: unknown, guessed NEITHER way.
    const weird = classifySubmitRejection(horizon400({ transaction: "tx_soroban_invalid" }));
    ok(weird.kind === "unknown", `an unfamiliar code \u2192 unknown, no guessing either way (${weird.code})`);
    // No envelope at all (the network died before Horizon spoke): unknown.
    const raw = classifySubmitRejection(Object.assign(new Error("socket hang up"), { name: "ConnectionError" }));
    ok(raw.kind === "unknown" && /socket hang up/.test(raw.code), `no envelope at all \u2192 unknown (${raw.code})`);
    // Envelope present but the main word missing: unknown, not a guess.
    const gappy = classifySubmitRejection(horizon400({ results: ["op_bad_auth"] }));
    ok(gappy.kind === "unknown" && /unreadable/.test(gappy.code), `op codes without a main word \u2192 unknown (${gappy.code})`);
  }

  step("5. vocabulary: one language, whatever casing arrives");
  {
    const upper = classifySubmitRejection(horizon400({ transaction: "TX_BAD_AUTH" }));
    ok(upper.kind === "definitive" && upper.code === "tx_bad_auth", `TX_BAD_AUTH is read as tx_bad_auth (${upper.code})`);
    const mixed = classifySubmitRejection(horizon400({ transaction: "tx_failed", results: ["OP_UNDERFUNDED"] }));
    ok(mixed.kind === "applied_failed" && mixed.code.includes("op_underfunded"), `operation codes normalised too (${mixed.code})`);
  }

  step("6. the ledger probe: CONFIRMED means OUR money, nothing less");
  {
    const FROM = "GVAULTAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
    const mk = (fake: Record<string, any>) => (async (u: string) => {
      if (u.includes("/operations")) {
        if (fake.opsFail) return { ok: false, status: 500, json: async () => ({}) };
        return { ok: true, json: async () => ({ _embedded: { records: fake.ops } }) };
      }
      if (fake.tx404) return { ok: false, status: 404, json: async () => ({}) };
      if (fake.txTimeout) throw new TypeError("fetch failed");
      return { ok: true, json: async () => ({ successful: fake.successful ?? true }) };
    }) as unknown as typeof fetch;
    const base = { horizonUrl: "https://x.test", hash: "f".repeat(64), from: FROM, amount: "1.0000000", tokenCode: "XLM", tokenIssuer: null as string | null };

    const paid = await probeTx({ ...base, fetchFn: mk({ ops: [{ type: "payment", from: FROM, amount: "1.0000000", asset_type: "native" }] }) });
    ok(paid.kind === "CONFIRMED", `our payment, native \u2192 CONFIRMED (${paid.detail})`);

    const bigger = await probeTx({ ...base, fetchFn: mk({ ops: [{ type: "payment", from: FROM, amount: "3.0000000", asset_type: "native" }] }) });
    ok(bigger.kind === "UNCONFIRMED", `a LARGER native payment is not OUR payment (${bigger.kind})`);

    const other = await probeTx({ ...base, fetchFn: mk({ ops: [{ type: "payment", from: "GBUSYOTHERACCOUNTAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", amount: "1.0000000", asset_type: "native" }] }) });
    ok(other.kind === "UNCONFIRMED", `a successful-but-unrelated transaction does NOT confirm (${other.kind})`);

    const wrongAsset = await probeTx({ ...base, fetchFn: mk({ ops: [{ type: "payment", from: FROM, amount: "1.0000000", asset_type: "credit_alphanum4", asset_code: "USDC", asset_issuer: "GCIRCLE" }] }) });
    ok(wrongAsset.kind === "UNCONFIRMED", `same money, wrong asset \u2192 UNCONFIRMED (${wrongAsset.kind})`);

    const nonOp = await probeTx({ ...base, fetchFn: mk({ ops: [{ type: "create_account", account: FROM }] }) });
    ok(nonOp.kind === "UNCONFIRMED", `a settled tx with no payment operation \u2192 UNCONFIRMED (${nonOp.kind})`);

    const failed = await probeTx({ ...base, fetchFn: mk({ successful: false, ops: [] }) });
    ok(failed.kind === "NOT_LANDED", `the ledger says this hash FAILED \u2192 NOT_LANDED (${failed.detail})`);

    const zeroOps = await probeTx({ ...base, fetchFn: mk({ ops: [] }) });
    ok(zeroOps.kind === "UNCONFIRMED", `settled with ZERO readable operations \u2192 UNCONFIRMED, holding (${zeroOps.detail})`);

    const missing = await probeTx({ ...base, fetchFn: mk({ tx404: true }) });
    ok(missing.kind === "UNCONFIRMED", `404 \u2192 UNCONFIRMED, never NOT_LANDED (${missing.detail})`);

    const netDown = await probeTx({ ...base, fetchFn: mk({ txTimeout: true }) });
    ok(netDown.kind === "UNCONFIRMED", `network failure \u2192 UNCONFIRMED (${netDown.kind})`);

    const opsHttp = await probeTx({ ...base, fetchFn: mk({ opsFail: true }) });
    ok(opsHttp.kind === "UNCONFIRMED", `operations unreadable \u2192 UNCONFIRMED, settled is not enough (${opsHttp.detail})`);

    // Token money: exact issuer, or no deal.
    const tok = { ...base, tokenCode: "AGPAY", tokenIssuer: "GISSUERAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" };
    const tokHit = await probeTx({ ...tok, fetchFn: mk({ ops: [{ type: "payment", from: FROM, amount: "1.0000000", asset_type: "credit_alphanum4", asset_code: "AGPAY", asset_issuer: tok.tokenIssuer }] }) });
    ok(tokHit.kind === "CONFIRMED", `our token from our issuer \u2192 CONFIRMED (${tokHit.kind})`);
    const tokFake = await probeTx({ ...tok, fetchFn: mk({ ops: [{ type: "payment", from: FROM, amount: "1.0000000", asset_type: "credit_alphanum4", asset_code: "AGPAY", asset_issuer: "GEVIL" }] }) });
    ok(tokFake.kind === "UNCONFIRMED", `same code, different issuer \u2192 UNCONFIRMED (${tokFake.kind})`);

    // The escrow path (money IN): the honest ceiling is APPLIED, never CONFIRMED.
    const applied = await probeTx({ horizonUrl: "https://x.test", hash: "a".repeat(64), kind: "applied", fetchFn: mk({ ops: [] }) });
    ok(applied.kind === "UNCONFIRMED" && /applied/.test(applied.detail), `escrow-path probe \u2192 applied detail, never a fake CONFIRMED (${applied.kind})`);
    const appliedFail = await probeTx({ horizonUrl: "https://x.test", hash: "a".repeat(64), kind: "applied", fetchFn: mk({ successful: false, ops: [] }) });
    ok(appliedFail.kind === "NOT_LANDED", `escrow-path probe still sees a failed hash (${appliedFail.kind})`);
  }

  step("7. LIVE testnet: the phone flow keeps its promise under the new verdict");
  const issuer = Keypair.random(), principal = Keypair.random();
  const approver = Keypair.random(), agent = Keypair.random(), seller = Keypair.random();
  for (const k of [issuer, principal, approver, seller]) await StellarVault.fundTestnet(k);
  const vault = await StellarVault.create({ network: "testnet", issuer, principal, approver, agent, tokenCode: "AGPAY" });
  await vault.deposit("20", issuer);
  await vault.trustToken(seller.publicKey(), "1000", seller);
  const horizon = new Horizon.Server("https://horizon-testnet.stellar.org");
  // The proof carries the HUMAN's words — "4.50" is what the approval screen
  // showed, "4.5000000" is what the ledger's operations say. Both must
  // confirm the same payment: the probe compares money, never strings.
  const proof = { kind: "payment" as const, from: vault.address, amount: "4.50", tokenCode: "AGPAY", tokenIssuer: issuer.publicKey() };
  const base = {
    vaultAddress: vault.address, principal, payee: seller.publicKey(),
    tokenCode: "AGPAY", tokenIssuer: issuer.publicKey(), network: "testnet" as const, horizon,
  };

  // (a) half-signed: definitive by protocol — and no probe is needed.
  const challenge = await createApprovalChallenge({ ...base, amount: "4.50", id: "pay_0001", decideWithinSeconds: 3600 });
  let e1 = "";
  try { await submitApproved(challenge.xdr, "testnet", horizon, proof); } catch (e) { e1 = errOf(e); }
    // The module surfaces the ledger's code verbatim through StellarTxError.
  // The ledger's OWN word, live-captured, is "tx_bad_auth" — the snake_case
  // vocabulary every table in submit-verdict.ts speaks. A test that demanded
  // "BAD_AUTH" would be grading the wrong language, so assert the real one.
  ok(/bad_auth/.test(e1), `half-signed bytes refused for good, ledger's own word (${e1})`);
  ok(await vault.balance(seller.publicKey()) === "0.0000000", "seller unchanged by the refusal");

  // (b) the human-approved bytes settle: exact-hash binding on the happy path.
  const signed = signChallenge(challenge, approver.secret());
  const res = await submitApproved(signed, "testnet", horizon, proof);
  ok(!!res.hash && res.hash.length === 64, `approved bytes settled (${res.hash.slice(0, 12)}\u2026)`);
  ok(await vault.balance(seller.publicKey()) === "4.5000000", "seller got exactly 4.50 AGPAY");

  // (c) the ledger probe, asked about the payment we JUST settled, must say
  // CONFIRMED. Asked with the human's "4.50" against the ledger's canonical
  // "4.5000000" it must say the SAME thing — the comparison is money, not
  // strings; the ledger is never re-parsed to fit our formatting.
  const settledHash = res.hash;
  const canonical = { ...proof, amount: "4.5000000" };
  const pCanon = await probeTx({ horizonUrl: "https://horizon-testnet.stellar.org",
    hash: settledHash, ...canonical });
  ok(pCanon.kind === "CONFIRMED", `the probe confirms our settled payment by exact money (${pCanon.detail})`);
  const pHuman = await probeTx({ horizonUrl: "https://horizon-testnet.stellar.org",
    hash: settledHash, ...proof });
  ok(pHuman.kind === "CONFIRMED", `"4.50" (the human's words) confirms the same ledger payment (${pHuman.detail})`);
  const pShort = await probeTx({ horizonUrl: "https://horizon-testnet.stellar.org",
    hash: settledHash, ...proof, amount: "4.49" });
  ok(pShort.kind === "UNCONFIRMED", `4.49 is NOT our payment — the probe refuses a near-match (${pShort.detail})`);

  // (c2) replay of the SAME approved bytes: the network's answer cannot be
  // trusted to be one shape, so submitApprovedVerdict must reach the ledger
  // question and answer "settled: true" — the caller's idempotent success.
  // Whatever the envelope said, money moved exactly once.
  const out3 = await submitApprovedVerdict(signed, "testnet", horizon, proof);
  const settled = out3.ok === true || (!out3.ok && out3.settled);
  const doublePaid = out3.ok === true && out3.hash !== settledHash;
  ok(settled && !doublePaid,
    `replay answers settled, never a second ok under a new hash (ok=${out3.ok}${"settled" in out3 ? `, settled=${out3.settled}` : ""})`);
  ok(await vault.balance(seller.publicKey()) === "4.5000000", "the replay moved nothing — seller still at 4.50");

  // (d) submitApproved itself: replay must NOT throw a scary error — the
  // ledger says these exact bytes are settled, so it returns that hash.
  let e4 = "";
  let r4 = "";
  try { r4 = (await submitApproved(signed, "testnet", horizon, proof)).hash; } catch (e) { e4 = errOf(e); }
  ok(e4 === "" && r4.length === 64, `submitApproved replay returns the settled hash (${e4 || r4.slice(0, 12) + "…"})`);

  // (e) hash binding: presenting a proof bound to a hash the human never
  // approved is refused BEFORE any ledger round trip.
  const proofForged = { ...proof, binding: "ab".repeat(32) };
  let e5 = "";
  try { await submitApproved(challenge.xdr, "testnet", horizon, proofForged); } catch (e) { e5 = errOf(e); }
  ok(/approval hash mismatch/.test(e5), `a forged hash binding is refused (${e5})`);
  ok(await vault.balance(seller.publicKey()) === "4.5000000", "still 4.50 — the forged binding moved nothing");

  console.log(`\n${fail === 0 ? "ALL CHECKS PASSED" : `FAILURES: ${fail}`} (${pass}/${pass + fail}) — approved bytes keep their verdict.`);
  process.exit(fail === 0 ? 0 : 1);
};

main().catch((e) => { console.error("SUITE CRASHED:", e); process.exit(1); });
