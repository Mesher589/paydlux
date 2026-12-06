#!/usr/bin/env npx tsx
// The divergence audit: can the transaction a human SEES ever differ from the
// bytes their key SIGNS? Every test here tries to make them differ, at the
// three layers where the product could lie to the approver:
//
//   1. the phone's hand-written XDR decoder — display fuzz vs the Stellar SDK
//      (random amounts, tokens, memos, destinations: the decoder must agree
//      with the SDK on every field, or a human approves one thing and the
//      ledger settles another);
//   2. the sign step — a payee-, memo-, amount- or ASSET-swapped transaction
//      can never be signed under another transaction's hash;
//   3. the asset-identity trap — a token literally named "XLM" issued by an
//      attacker must not display as the ledger's own XLM.
//
// Pure crypto/display tests: no ledger writes except one friendbot funding,
// because a challenge only needs a real source account to be BUILT.
//
//   npx tsx phone-app/divergence-check.ts
import { Keypair, Horizon, TransactionBuilder, Operation, Asset, Memo, xdr as Xdr } from "@stellar/stellar-sdk";
import { StellarVault, createApprovalChallenge, signChallenge } from "../stellar/index.ts";
import { passphrase } from "../stellar/vault.ts";
import { createRequire } from "node:module";
import crypto from "node:crypto";

const require = createRequire(import.meta.url);
require("./xdr.js");
const X: any = (globalThis as any).PaydluxXdr;

let pass = 0, fail = 0;
const ok = (c: unknown, m: string) => { c ? (pass++, console.log("  \u2705 " + m)) : (fail++, console.log("  \u274c " + m)); };
const step = (s: string) => console.log("\n\u2500\u2500 " + s);
const ri = (n: number) => crypto.randomInt(n);
const CODES = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
const randCode = () => (ri(2) ? CODES[ri(26)] + [...Array(ri(4))].map(() => CODES[ri(36)]).join("")
                              : [...Array(12)].map(() => CODES[ri(36)]).join("")).slice(0, ri(2) ? 4 : 12).padEnd(1, "X");
const stroopAmount = () => {   // every magnitude, edges included
  const edges = ["0.0000001", "922337203685.4775807", "1", "0.0000010", "2147483647.9999999"];
  if (ri(6) === 0) return edges[ri(edges.length)];
  const s = BigInt(ri(1e6)) * 10000000n + BigInt(ri(1e7)) + 1n;
  return (s / 10000000n).toString() + "." + (s % 10000000n).toString().padStart(7, "0");
};
const randMemo = () => {
  const kind = ri(3);
  if (kind === 0) { const n = 1 + ri(28); return Memo.text([...Array(n)].map(() => String.fromCodePoint(0x21 + ri(0x5E))).join("")); }
  if (kind === 1) return Memo.id(String(ri(2 ** 31)));
  return Memo.hash(crypto.randomBytes(32));
};

const main = async () => {
  console.log("\ndivergence audit \u2014 what you see is what you sign\n");
  const horizon = new Horizon.Server("https://horizon-testnet.stellar.org");

  // -------------------------------------------------------------- 1. fuzz
  step("1. the phone decoder vs the SDK \u2014 randomized (display fidelity)");
  let mismatches = 0, cases = 0;
  const firstBad: string[] = [];
  for (let i = 0; i < 220; i++) {
    const src = Keypair.random(), dst = Keypair.random(), iss = Keypair.random();
    const account = {
      key: () => src.publicKey(), accountId: () => src.publicKey(), sequence: () => String(1000 + i),
      sequenceNumber: () => String(1000 + i),
      incrementSequenceNumber: () => {},
    } as any;
    const native = ri(2) === 0;
    const code = randCode();
    const asset = native ? Asset.native() : new Asset(code, iss.publicKey());
    const amount = stroopAmount();
    const memoObj = randMemo();
    const tx = new TransactionBuilder(account, { fee: "100", networkPassphrase: passphrase("testnet") })
      .addOperation(Operation.payment({ destination: dst.publicKey(), asset, amount }))
      .addMemo(memoObj)
      .setTimeout(0)
      .build();
    tx.sign(src);
    const envXdr = tx.toXDR();
    // SDK's own view of the same bytes (canonical, post-round-trip)
    const sdkTx: any = TransactionBuilder.fromXDR(envXdr, "Test SDF Network ; September 2015");
    const sdkOp = sdkTx.operations[0];
    // the phone's view of the same bytes
    const env = X.parseEnvelope(envXdr);
    const op = env.tx.ops[0];
    cases++;
    const problems: string[] = [];
    if (X.formatAmount(op.amount) !== sdkOp.amount) problems.push(`amount ${X.formatAmount(op.amount)} vs SDK ${sdkOp.amount}`);
    if (X.encodeAccountEd25519(op.destination.pub) !== sdkOp.destination) problems.push(`destination ${X.encodeAccountEd25519(op.destination.pub)} vs SDK ${sdkOp.destination}`);
    if (!native && op.asset.issuer !== sdkOp.asset.issuer) problems.push(`issuer ${String(op.asset.issuer).slice(0,12)} vs SDK ${sdkOp.asset.issuer.slice(0,12)}`);
    if (native && op.asset.code !== "XLM") problems.push(`native asset reads as ${op.asset.code}`);
    if (!native && op.asset.code !== sdkOp.asset.code) problems.push(`code ${op.asset.code} vs SDK ${sdkOp.asset.code}`);
    // oracle: the memo WE put in is the memo the reader must see (text memos
    // are the human-readable kind; id/hash memos render as markers by design)
    if ((memoObj as any).constructor.name === "MemoText" && env.tx.memo !== (memoObj as any).value)
      problems.push(`memo "${env.tx.memo}" vs built "${(memoObj as any).value}"`);
    if ((memoObj as any).constructor.name === "MemoId" && !String(env.tx.memo).includes(String((memoObj as any).value)))
      problems.push(`memoId rendered "${env.tx.memo}" lacks id ${(memoObj as any).value}`);
    if ((memoObj as any).constructor.name === "MemoHash" && !String(env.tx.memo).startsWith("hash:"))
      problems.push(`memoHash rendered "${env.tx.memo}"`);
    if (problems.length) { mismatches++; if (firstBad.length < 3) firstBad.push(`case ${i} (${amount} ${native ? "XLM" : code}): ${problems.join("; ")}`); }
  }
  ok(mismatches === 0, `${cases} randomized transactions: the phone's decoder agreed with the SDK on ${cases - mismatches}; mismatches: ${mismatches}`);
  firstBad.forEach(b => console.log("     \u274e " + b));

  // -------------------------------------------------------------- 2. swaps
  step("2. swapped transactions \u2014 the phone refuses to sign under a foreign hash");
  const issuer = Keypair.random();
  const vault = Keypair.random(); // the "vault" only needs to EXIST on testnet to build challenges
  await StellarVault.fundTestnet(vault);
  const approver = Keypair.random(), sellerA = Keypair.random(), sellerB = Keypair.random();
  const trap = Keypair.random(); // attacker issuing a token literally called "XLM"
  const base = {
    vaultAddress: vault.publicKey(), principal: vault, network: "testnet" as const,
    horizon, id: "div_0001", amount: "2.50", tokenCode: "AGPAY", tokenIssuer: issuer.publicKey(),
    payee: sellerA.publicKey(), memo: "order ord_77", decideWithinSeconds: 3600,
  };
  const approved = await createApprovalChallenge(base);
  const signRefuses = (rival: any, label: string) => {
    let why = "";
    try { signChallenge({ ...rival, hash: approved.hash }, approver.secret()); ok(false, `${label}: signChallenge ACCEPTED a divergent tx!`); }
    catch (e) { why = (e as Error).message; ok(/hash does not match/i.test(why), `${label} refused: ${why.slice(0, 72)}`); }
  };
  signRefuses(await createApprovalChallenge({ ...base, payee: sellerB.publicKey() }), "payee swapped");
  signRefuses(await createApprovalChallenge({ ...base, amount: "250" }), "amount swapped");
  signRefuses(await createApprovalChallenge({ ...base, memo: "order ord_78" }), "memo swapped");
  signRefuses(await createApprovalChallenge({ ...base, tokenCode: "USDC" }), "asset swapped");

  // -------------------------------------------------------- 3. asset name
  step("3. the token-named-XLM trap \u2014 a name is not an asset");
  const nativeCh = await createApprovalChallenge({ ...base, native: true });
  const trapCh = await createApprovalChallenge({ ...base, tokenCode: "XLM", tokenIssuer: trap.publicKey() });
  ok(nativeCh.hash !== trapCh.hash, "native XLM and an attacker token NAMED XLM are different transactions");
  signRefuses(trapCh, "attacker token named XLM presented under the native approval");
  const trapOp: any = X.parseEnvelope(trapCh.xdr).tx.ops[0];
  const trapIssuer = String(trapOp.asset.issuer);
  ok(trapOp.asset.code === "XLM" && trapIssuer.length === 56 && trapIssuer.startsWith("G"),
     `the phone shows the trap token WITH its issuer (G\u2026${trapIssuer.slice(-4)}), so a reader sees whose "XLM" it is`);

  // the summary the desk generates and the signed bytes cannot disagree: same builder
  step("4. summary\u2194bytes binding at construction (single source of truth)");
  const parsed = X.parseEnvelope(approved.xdr).tx.ops[0];
  ok(X.formatAmount(parsed.amount) === Number(approved.summary.amount).toFixed(7)
     && X.encodeAccountEd25519(parsed.destination.pub) === approved.summary.payee
     && X.parseEnvelope(approved.xdr).tx.memo === approved.summary.memo,
     "summary.payee/amount/memo all equal the fields inside the signed bytes");

  step("5. look-alike memos: the decoder REFUSES non-ASCII text memos (policy)");
  {
    const account = { key: () => vault.publicKey(), accountId: () => vault.publicKey(), sequence: () => "1", sequenceNumber: () => "1", incrementSequenceNumber: () => {} } as any;
    const homoglyph = new TransactionBuilder(account, { fee: "100", networkPassphrase: passphrase("testnet") })
      .addOperation(Operation.payment({ destination: sellerA.publicKey(), asset: Asset.native(), amount: "1" }))
      .addMemo(Memo.text("pаydlux team"))   // Cyrillic а + thin space: reads like "paydlux"
      .setTimeout(0).build();
    homoglyph.sign(vault);
    let refused = ""; try { X.parseEnvelope(homoglyph.toXDR()); } catch (e) { refused = (e as Error).message; }
    ok(/printable/.test(refused), `a homoglyph memo ("pаydlux" with Cyrillic а) is refused at parse: ${refused}`);
  }

  console.log(`\n${pass}/${pass + fail} passed`);
  if (fail) process.exit(1);
};
main().catch(e => { console.error(e); process.exit(1); });
