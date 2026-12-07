// Balance check for a Paydlux vault and its payee, straight off the ledger.
// Run:  npx tsx stellar/balances.ts [path/to/paydlux-vault.json]
import { Horizon } from "@stellar/stellar-sdk";
import { readKeyFile } from "./keyfile.ts";

const file = process.argv[2] ?? "paydlux-vault.json";
const d: any = readKeyFile(file); // P0.5: a seed file the world can read is refused HERE too — the rule is not per-script
const h = new Horizon.Server(d.network === "public"
  ? "https://horizon.stellar.org" : "https://horizon-testnet.stellar.org");

for (const [name, addr] of [["vault", d.vault], ["payee", d.payee?.address]]) {
  if (!addr) continue;
  const acc: any = await h.loadAccount(addr);
  const tok = acc.balances.find((b: any) => b.asset_code === d.token.code);
  const xlm = acc.balances.find((b: any) => b.asset_type === "native")?.balance ?? "0";
  console.log(`${name.padEnd(6)} ${addr}`);
  console.log(`       ${tok?.balance ?? "0"} ${d.token.code}   |   ${xlm} XLM`);
}
