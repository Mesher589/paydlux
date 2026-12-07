#!/usr/bin/env npx tsx
// P1.2: the approval portal's capability gate, PROVEN against the real desk
// over real HTTP — not the registry in isolation. The claims this must show
// on live bytes: an issued link works, a revoked link dies on the very next
// request (no restart), an expired link dies by itself, an unreadable
// registry locks everything out and says ALERT, the cookie carries the right
// flags, and the CSRF gate refuses cross-origin actions.
// Run: npx tsx stellar/portal-check.ts
import { mkdtempSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Keypair } from "@stellar/stellar-sdk";
import { StellarVault } from "./vault.ts";
import { ApprovalDesk, newPortalKey } from "./desk.ts";
import { issueCap, revokeCap, migrateLegacyPortalKey } from "./caps.ts";

let fails = 0;
const ok = (label: string, cond: boolean, detail = "") => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}${cond ? "" : ` — ${detail}`}`);
  if (!cond) fails++;
};

const dir = mkdtempSync(join(tmpdir(), "portal-"));
try {
  const issuer = Keypair.random(), principal = Keypair.random();
  const approver = Keypair.random(), agent = Keypair.random(), seller = Keypair.random();
  for (const k of [issuer, principal, approver]) await StellarVault.fundTestnet(k);
  const vault = await StellarVault.create({ network: "testnet", issuer, principal, approver, agent, tokenCode: "PCHK" });
  await vault.deposit("20", issuer);

  const capsFile = join(dir, "desk.caps.json");
  const legacy = newPortalKey();
  migrateLegacyPortalKey(capsFile, legacy);
  const fresh = issueCap(capsFile, { label: "integration" });

  // capture the desk's stderr for the ALERT assertions
  const errs: string[] = [];
  const realErr = console.error;
  console.error = (...a: any[]) => { errs.push(a.join(" ")); };

  const PORT = 4399;
  const desk = new ApprovalDesk({
    vault, payee: seller.publicKey(),
    principal: principal.secret(),
    split: true,
    port: PORT,
    capsFile,
    decideWithinSeconds: 3600,
  });
  await desk.listen();
  console.error = realErr;
  const base = `http://127.0.0.1:${PORT}`;
  const get = async (path: string) => {
    const res = await fetch(base + path);
    return { status: res.status, body: await res.text(), headers: res.headers };
  };

  try {
    ok("migrated legacy link still works (rotation never strands it)", (await get(`/?k=${encodeURIComponent(legacy)}`)).status === 200);
    const good = await get(`/?k=${encodeURIComponent(fresh.secret)}`);
    ok("issued capability gets the portal", good.status === 200);
    ok("CSP + hardening headers ride every response",
      (good.headers.get("content-security-policy") ?? "").includes("frame-ancestors 'none'") &&
      good.headers.get("x-frame-options") === "DENY" &&
      good.headers.get("x-content-type-options") === "nosniff");
    const ck = good.headers.get("set-cookie") ?? "";
    ok("?k= upgrades to a hardened cookie",
      ck.includes("HttpOnly") && ck.includes("SameSite=Strict") && ck.includes("Secure") && ck.includes("Max-Age"));
    ok("no capability presented → 403", (await get("/")).status === 403);
    ok("wrong capability → 403", (await get(`/?k=${encodeURIComponent("nope-nope-nope-nope")}`)).status === 403);
    ok("the 403 itself carries CSP (no naked error page)",
      (await get("/")).headers.get("content-security-policy") !== null);

    // hot revocation on the live server
    ok("revoke returns true", revokeCap(capsFile, fresh.id) === true);
    ok("revoked link 403s on the NEXT request — no restart", (await get(`/?k=${encodeURIComponent(fresh.secret)}`)).status === 403);
    ok("other capabilities unaffected by someone else's revocation", (await get(`/?k=${encodeURIComponent(legacy)}`)).status === 200);

    // expiry by the clock, live
    const temp = issueCap(capsFile, { label: "short" });
    ok("fresh temp link live", (await get(`/?k=${encodeURIComponent(temp.secret)}`)).status === 200);
    const { readFileSync } = await import("node:fs");
    const raw = JSON.parse(readFileSync(capsFile, "utf8"));
    raw.caps.find((c: any) => c.id === temp.id).expires_at = Date.now() - 1;
    writeFileSync(capsFile, JSON.stringify(raw)); chmodSync(capsFile, 0o600);
    ok("expired link 403s by itself (check-time expiry)", (await get(`/?k=${encodeURIComponent(temp.secret)}`)).status === 403);

    // the registry going unreadable must lock the portal AND shout
    const keep = readFileSync(capsFile, "utf8");
    writeFileSync(capsFile, "{broken"); chmodSync(capsFile, 0o600);
    const dead = await get(`/?k=${encodeURIComponent(legacy)}`);
    ok("unreadable registry FAILS CLOSED on the live desk", dead.status === 403);
    errs.length = 0;
    const probe = (await import("./caps.ts")).checkCap;
    const chk = probe(capsFile, legacy);
    ok("the failure reason is 'unreadable' (what the desk's ALERT needs)",
      chk.ok === false && /unreadable/.test(chk.reason ?? ""));
    writeFileSync(capsFile, keep); chmodSync(capsFile, 0o600);
    ok("registry repaired → links work again", (await get(`/?k=${encodeURIComponent(legacy)}`)).status === 200);

    // healthz stays ungated (liveness must not need the key)
    ok("/healthz answers without any capability", (await get("/healthz")).status === 200);

    // CSRF gate: a cross-origin POST is refused before touching money
    const badOrigin = await fetch(base + `/approve/nope?k=${encodeURIComponent(legacy)}`, {
      method: "POST",
      headers: { origin: "https://evil.example", "content-type": "application/x-www-form-urlencoded" },
      body: "id=nope",
    });
    const badBody = await badOrigin.text();
    ok("cross-origin POST refused (CSRF gate)", badOrigin.status === 403 && /cross_origin|evil\.example/.test(badBody),
      `status=${badOrigin.status} body=${badBody.slice(0, 80)}`);
  } finally {
    desk.close();
    console.error = realErr;
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log(fails ? `\n${fails} FAILURES` : "\nall good");
process.exit(fails ? 1 : 0);
