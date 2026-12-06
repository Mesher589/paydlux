// dev-time ground-truth capture (run once, capture saved, file deleted):
// a REAL clawback on testnet read back from Horizon, to pin the spend counter's
// clawback branch to the genuine record shape instead of an invented one.
import { Keypair, Networks, Operation, TransactionBuilder, Asset } from "@stellar/stellar-sdk";
import { Horizon } from "@stellar/stellar-sdk";
import { writeFileSync } from "node:fs";

const S = new Horizon.Server("https://horizon-testnet.stellar.org");
const friendbot = async (pk: string) => {
  const r = await fetch(`https://friendbot.stellar.org?addr=${encodeURIComponent(pk)}`);
  if (!r.ok) throw new Error("friendbot " + r.status);
  await new Promise((res) => setTimeout(res, 1500));
};
const AMT = "12.3456789";
const issuer = Keypair.random(), holder = Keypair.random();
await friendbot(issuer.publicKey()); await friendbot(holder.publicKey());
const code = "CK" + Math.floor(Math.random() * 90000 + 10000).toString(36).toUpperCase().slice(0, 6);
const asset = new Asset(code, issuer.publicKey());

const submit = async (kp: Keypair, ops: any[]) => {
  const acc = await S.loadAccount(kp.publicKey());
  const tx = new TransactionBuilder(acc, { fee: "200", networkPassphrase: Networks.TESTNET });
  for (const o of ops) tx.addOperation(o);
  tx.setTimeout(300);
  const built = tx.build();
  built.sign(kp);
  try {
    const res: any = await S.submitTransaction(built);
    console.log("tx ok", res.hash);
    return res;
  } catch (e: any) {
    console.log("SUBMIT FAIL:", JSON.stringify(e?.response?.data?.extras?.result_codes ?? e?.message));
    throw e;
  }
};

// issuer: AUTH_REQUIRED(1) | AUTH_CLAWBACK_ENABLED(8)
// Protocol-23 testnet: AUTH_REQUIRED path op_malformed'd; try issuer-level
// revocable+clawback flags and an ordinary trustline (no auth gating needed).
await submit(issuer, [Operation.setOptions({ setFlags: 2 | 8 /* revocable is REQUIRED for clawback */ })]);
await submit(holder, [Operation.changeTrust({ asset, limit: "1000" })]);
await submit(issuer, [Operation.payment({ destination: holder.publicKey(), asset, amount: "50" })]);
await submit(issuer, [Operation.clawback({ from: holder.publicKey(), asset, amount: AMT } as any)]);

// read the holder's operations back from Horizon — the genuine record shape
await new Promise((r) => setTimeout(r, 2500));
let cur = "", rec: any = null;
for (let i = 0; i < 10 && !rec; i++) {
  const url = `https://horizon-testnet.stellar.org/accounts/${holder.publicKey()}/operations?order=desc&limit=50${cur ? `&cursor=${cur}` : ""}`;
  const recs: any[] = (await (await fetch(url)).json())?._embedded?.records ?? [];
  rec = recs.find((r) => r.type === "clawback") ?? null;
  if (!rec) break;
}
if (!rec) throw new Error("no clawback record seen");
writeFileSync(new URL("./cap_clawback_testnet.json", import.meta.url).pathname, JSON.stringify(rec, null, 1));
console.log("captured clawback:", JSON.stringify(rec, null, 1));
