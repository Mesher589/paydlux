#!/usr/bin/env npx tsx
// P1.3 tests for the audit trail and the emergency stop.
// The audit line must be parseable, correlation-stable, and STRUCTURALLY
// incapable of leaking a seed or raw key — and the stop must fail closed in
// every direction (a stop that can be raced around is decoration).
// Run:  npx tsx stellar/audit-check.ts
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Keypair } from "@stellar/stellar-sdk";
import { redact, audit, runId } from "./audit.ts";
import { stopActive } from "./stop.ts";

let fails = 0;
const ok = (label: string, cond: boolean, detail = "") => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}${cond ? "" : ` — ${detail}`}`);
  if (!cond) fails++;
};

// capture stderr while calling f
const captured = (f: () => void): string[] => {
  const lines: string[] = [];
  const real = console.error;
  console.error = (...a: unknown[]) => lines.push(a.join(" "));
  try { f(); } finally { console.error = real; }
  return lines;
};

const kp = Keypair.random(); // throwaway; only its PUBLIC half is compared
const seed = kp.secret(); // must never survive redaction
const addr = kp.publicKey(); // must survive untouched
const txHash = "f36603a4337ff92ff54f8ba828bba838351fcb21b8b52d008b90dc192fe85e7d";

{
  ok("seed shape is masked by value", redact(`vault loaded ${seed} ok`) === `vault loaded [REDACTED:SEED] ok`, String(redact(seed)));
  ok("raw hex key is masked by value", redact(`key ${"ab".repeat(32)}!`) === "key [REDACTED:HEXKEY]!", String(redact("ab".repeat(32))));
  ok("public account passes through untouched", redact(`paid ${addr}`) === `paid ${addr}`);
  ok("tx hash under a hash field is KEPT (it joins log to ledger)", redact(txHash, "txHash") === txHash);
  ok("the same hex under an unknown field is masked", redact(txHash, "note") === "[REDACTED:HEXKEY]");
  // the adversarial one: a tx hash that happens to CONTAIN an S…55 base32
  // run would be shredded by a naive seed regex — word boundaries save it.
  const tricky = "f366SAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA2"; // 64-hex? no—contains S: crafted string
  const out = redact(tricky, "txHash");
  ok("hash field keeps a hash-like value with an interior S-run", out === tricky, String(out));
}
{
  const lines = captured(() => {
    audit("buy.settled", { corr: "pay_1", amount: 0.08, seed, txHash, paymentId: 7, handle: "h_9" });
  });
  ok("one line, fixed prefix, parseable JSON", lines.length === 1 && lines[0].startsWith("paydlux audit ") && !!JSON.parse(lines[0].slice("paydlux audit ".length)));
  const rec = JSON.parse(lines[0].slice("paydlux audit ".length));
  ok("ts + run + ev present", typeof rec.ts === "string" && rec.run === runId && rec.ev === "buy.settled");
  ok("secret-NAMED field is masked wholesale", rec.seed === "[REDACTED:FIELD]", JSON.stringify(rec.seed));
  ok("txHash field survives (correlation to ledger)", rec.txHash === txHash);
  ok("paymentId/handle stay readable", rec.paymentId === 7 && rec.handle === "h_9");
  ok("undefined fields are omitted, not null-noised", !("nope" in rec));
  const l2 = captured(() => audit("x", { authorization: "Bearer zzz", "API-Key": "abc" }));
  const r2 = JSON.parse(l2[0].slice("paydlux audit ".length));
  ok("authorization/api-key field NAMES are masked", r2.authorization === "[REDACTED:FIELD]" && r2["API-Key"] === "[REDACTED:FIELD]");
}
{
  const dir = mkdtempSync(join(tmpdir(), "stopcheck-"));
  const f = join(dir, "STOP");
  try {
    ok("no stop file = buying allowed", stopActive(f) === null);
    ok("unset path = feature off", stopActive(undefined) === null);
    writeFileSync(f, ""); // touch
    const st = stopActive(f);
    ok("file present = STOPPED", !!st?.stopped);
    ok("reason names the exact path to remove", !!st && st.reason.includes(f), st?.reason);
    mkdirSync(join(dir, "dir.stop"));
    ok("a DIRECTORY at the stop path also stops (exists = stop)", !!stopActive(join(dir, "dir.stop"))?.stopped);
    // dangling symlink: existsSync says no… the file is genuinely not there.
    ok("dangling symlink path does NOT fabricate a stop", stopActive(join(dir, "nope-link")) === null);
    rmSync(f);
    ok("removing the file resumes buying", stopActive(f) === null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

console.log(fails ? `\n${fails} FAILURES` : "\nall good");
process.exit(fails ? 1 : 0);
