#!/usr/bin/env npx tsx
// P1.2: the capability registry, adversarially. The claims under test:
//   the plaintext secret never lands on disk; revocation is a tombstone and
//   hot; expiry is enforced at check time; an unreadable/corrupt registry
//   refuses everything; the legacy static key migrates exactly once.
// Run: npx tsx stellar/caps-check.ts
import { mkdtempSync, rmSync, writeFileSync, chmodSync, statSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { issueCap, revokeCap, listCaps, checkCap, migrateLegacyPortalKey, describeCap, capsPathFor } from "./caps.ts";

let fails = 0;
const ok = (label: string, cond: boolean, detail = "") => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}${cond ? "" : ` — ${detail}`}`);
  if (!cond) fails++;
};

const dir = mkdtempSync(join(tmpdir(), "caps-"));
const file = join(dir, "desk.json.caps.json");
try {
  ok("capsPathFor puts the registry beside its desk file", capsPathFor("/x/paydlux.json") === "/x/paydlux.json.caps.json");
  ok("no registry yet = absent, not empty", listCaps(file).length === 0 && checkCap(file, "x").ok === false);

  // issue
  const a = issueCap(file, { label: "sebastian's phone", ttlDays: 30 });
  ok("issue returns id+secret once", /^[0-9a-f]{8}$/.test(a.id) && a.secret.length >= 20 && a.expiresAt !== null);
  ok("registry file is 0600", (statSync(file).mode & 0o777) === 0o600, `mode ${(statSync(file).mode & 0o777).toString(8)}`);
  const disk = readFileSync(file, "utf8");
  ok("the plaintext secret is NOT on disk, only its digest", !disk.includes(a.secret) && disk.includes("hash"));

  // check
  ok("issued capability verifies", checkCap(file, a.secret).ok === true);
  ok("check returns the row id for auditing", checkCap(file, a.secret).id === a.id);
  ok("wrong secret refused", checkCap(file, a.secret + "x").ok === false);
  ok("empty presented refused", checkCap(file, "").ok === false);
  ok("second capability coexists", (() => { const b = issueCap(file, { label: "ipad" }); return checkCap(file, b.secret).ok && checkCap(file, a.secret).ok; })());

  // expiry at check time
  const e = issueCap(file, { label: "temp" });
  const raw = JSON.parse(readFileSync(file, "utf8"));
  const row = raw.caps.find((c: any) => c.id === e.id);
  row.expires_at = Date.now() - 1000; // time-travel it dead
  writeFileSync(file, JSON.stringify(raw)); chmodSync(file, 0o600);
  ok("expired capability refuses (check-time, no sweeper needed)", checkCap(file, e.secret).ok === false);

  // revocation: hot + tombstone
  const b2 = checkCap(file, a.secret);
  ok("live before revoke", b2.ok === true);
  ok("revoke unknown id → false", revokeCap(file, "deadbeef") === false);
  ok("revoke known id → true", revokeCap(file, a.id) === true);
  ok("revoked capability refuses IMMEDIATELY (hot read)", checkCap(file, a.secret).ok === false);
  const tomb = listCaps(file).find((c) => c.id === a.id)!;
  ok("revoked row survives as a dated tombstone", typeof tomb.revoked_at === "number" && describeCap(tomb).includes("revoked"));
  ok("re-revoking is idempotent true", revokeCap(file, a.id) === true);
  ok("the other capability is unaffected", listCaps(file).some((c) => c.id !== a.id && !c.revoked_at));

  // fail-closed paths
  const keep = readFileSync(file, "utf8");
  const liveSecret = JSON.parse(keep).caps.find((c: any) => !c.revoked_at && c.id !== e.id);
  writeFileSync(file, "{not json"); chmodSync(file, 0o600);
  ok("corrupt registry FAILS CLOSED (reads as 'proves nothing')",
    checkCap(file, "whatever").ok === false && /unreadable/.test(checkCap(file, "whatever").reason ?? ""));
  void liveSecret;
  writeFileSync(file, JSON.stringify({ caps: [{ id: 1 }] })); chmodSync(file, 0o600);
  ok("malformed row fails closed", checkCap(file, "anything").ok === false && /malformed/.test(checkCap(file, "anything").reason ?? ""));
  writeFileSync(file, keep); chmodSync(file, 0o644);
  ok("world-readable registry refuses (key-file law applies here too)",
    checkCap(file, "anything").ok === false && /readable|mode/i.test(checkCap(file, "anything").reason ?? ""));
  chmodSync(file, 0o600);

  // legacy migration
  const legacy = "OLD-STATIC-KEY-aaaaaaaaaaaa";
  const m1 = migrateLegacyPortalKey(file, legacy);
  const m2 = migrateLegacyPortalKey(file, legacy);
  ok("legacy key imports and verifies", checkCap(file, legacy).ok === true);
  ok("migration is idempotent (one row, id 'legacy')",
    m1.id === "legacy" && listCaps(file).filter((c) => c.id === "legacy").length === 1);
  ok("legacy link revokes like any other", revokeCap(file, "legacy") && checkCap(file, legacy).ok === false);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log(fails ? `\n${fails} FAILURES` : "\nall good");
process.exit(fails ? 1 : 0);
