// merchant-id-check.ts — the binding protocol, pinned. Everything runs on
// injected transports: no check here touches the real DNS or a real domain
// (the fetch posture itself is net-guard-check's job; what's pinned here is
// what paydlux CONCLUDES from a response, never how the packets travel).
// Run: npx tsx stellar/merchant-id-check.ts
import { Keypair } from "@stellar/stellar-sdk";
import {
  normalizeDomain, bindingPayload, createBinding, checkBindingFile, verifyBinding, merchantLabel,
  WELL_KNOWN_PATH, type BindingFile,
} from "./merchant-id.ts";
import type { NetGuard } from "./net-guard.ts";

let fails = 0;
const ok = (name: string, cond: boolean, detail = "") => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${!cond && detail ? ` — ${detail}` : ""}`);
  if (!cond) fails++;
};

// ── 1. the domain gate: what we will even fetch ────────────────────────────
ok("typed ' Shop.Example. ' canonicalises to shop.example", normalizeDomain(" Shop.Example. ") === "shop.example");
ok("port-in-domain refused", normalizeDomain("shop.example:443") === null);
ok("path-in-domain refused", normalizeDomain("shop.example/.well-known") === null);
ok("v4 literal refused", normalizeDomain("1.2.3.4") === null);
ok("underscore refused (and _dmarc-style names are never accounts)", normalizeDomain("a_b.example") === null);
ok("'localhost' refused — no dot, nothing public to verify", normalizeDomain("localhost") === null);
ok("unicode homoglyphs refused in v1", normalizeDomain("exämple.com") === null);
ok("hyphen-led label refused", normalizeDomain("-shop.example") === null);

// ── 2. the payload is ONE string, golden-pinned ────────────────────────────
const kp = Keypair.random();
const G = kp.publicKey();
ok("golden payload shape",
  bindingPayload("testnet", G, "shop.example") === `paydlux-binding-v1|testnet|${G}|shop.example`);

// ── 3. create → check round trip, and the liars ────────────────────────────
const made = createBinding({ seed: kp.secret(), domain: "shop.example", network: "testnet" });
if (!("file" in made)) { console.log("FAIL  createBinding on a good seed — " + JSON.stringify(made)); process.exit(1); }
const file: BindingFile = made.file;
ok("a binding creates with the signing account's own address", file.account === G && file.domain === "shop.example");
ok("round trip: the merchant's own file verifies", checkBindingFile(file, "shop.example", "testnet").ok === true);

const tamper = { ...file, account: Keypair.random().publicKey() };
const t1 = checkBindingFile(tamper, "shop.example", "testnet");
ok("account field swapped AFTER signing → signature dies", t1.ok === false, JSON.stringify(t1));

const t2 = checkBindingFile(file, "evil.example", "testnet");
ok("the file cannot be COPIED to another domain (replay refused)",
  t2.ok === false && /copied binding proves nothing/.test((t2 as any).reason), JSON.stringify(t2));

const t3 = checkBindingFile(file, "shop.example", "public");
ok("testnet signature means nothing on public (and back)",
  t3.ok === false && /testnet signatures mean nothing/.test((t3 as any).reason), JSON.stringify(t3));

ok("version 2 from the future is refused, not guessed",
  checkBindingFile({ ...file, version: 2 }, "shop.example", "testnet").ok === false);
ok("missing signature refused", checkBindingFile({ ...file, signature: undefined }, "shop.example", "testnet").ok === false);
ok("63-byte signature refused",
  checkBindingFile({ ...file, signature: Buffer.from(file.signature, "base64").subarray(0, 63).toString("base64") }, "shop.example", "testnet").ok === false);
ok("account that is not a G… key refused",
  checkBindingFile({ ...file, account: "GNOTAVALIDKEY" }, "shop.example", "testnet").ok === false);
// A tamper class the naive implementation survives only by luck: signature
// field REPLACED with another real signature (over a different payload).
const other = Buffer.from(Keypair.random().sign(Buffer.alloc(32))).toString("base64");
ok("signature swapped for a different valid 64-byte signature dies",
  checkBindingFile({ ...file, signature: other }, "shop.example", "testnet").ok === false);

// ── 4. creation refusals ───────────────────────────────────────────────────
ok("create refuses a junk seed", "error" in createBinding({ seed: "SNOTAKEY", domain: "shop.example", network: "testnet" }));
ok("create refuses an IP-literal domain", "error" in createBinding({ seed: kp.secret(), domain: "10.0.0.1", network: "testnet" }));
ok("create refuses a third network", "error" in createBinding({ seed: kp.secret(), domain: "shop.example", network: "mainnet" }));

// ── 5. verifyBinding over fake wires ───────────────────────────────────────
const PUB = "93.184.216.34";
const wire = (resp: { status: number; text: string }) => {
  const calls: string[] = [];
  const guard: NetGuard = {
    resolve: async () => [PUB],
    transport: async (o) => { calls.push(`${o.host}${o.path}`); return { status: resp.status, headers: {}, text: resp.text }; },
  };
  return { guard, calls };
};

{
  const { guard, calls } = wire({ status: 200, text: JSON.stringify(file) });
  const v = await verifyBinding("shop.example", "testnet", { guard });
  ok("a published, signed binding verifies to its account",
    v.status === "bound" && v.account === G, JSON.stringify(v));
  ok("fetch went to https://<domain>" + WELL_KNOWN_PATH, calls[0] === `shop.example${WELL_KNOWN_PATH}`, calls[0]);
}
{
  const v = await verifyBinding("shop.example", "testnet", { guard: wire({ status: 404, text: "" }).guard });
  ok("no file = UNBOUND (a claim of absence, never a verdict on the merchant)", v.status === "unbound", JSON.stringify(v));
}
{
  const v = await verifyBinding("shop.example", "testnet", { guard: wire({ status: 200, text: "hello humans" }).guard });
  ok("non-JSON body is INVALID, never bound", v.status === "invalid");
}
{
  const v = await verifyBinding("shop.example", "testnet", { guard: wire({ status: 500, text: "" }).guard });
  ok("HTTP 500 is INVALID — we never read absence-of-error as presence-of-binding", v.status === "invalid", JSON.stringify(v));
}
{
  const w = wire({ status: 200, text: "x" });
  const v = await verifyBinding("shop:.example", "testnet", { guard: w.guard });
  ok("malformed domain is refused BEFORE any fetch", v.status === "refused" && w.calls.length === 0);
}
{
  // SSRF: a merchant "domain" that resolves into the house. The binding
  // endpoint must be as deaf to localhost as the buy path is.
  const guard: NetGuard = { resolve: async () => ["127.0.0.1"], transport: async () => ({ status: 200, headers: {}, text: JSON.stringify(file) }) };
  const v = await verifyBinding("shop.example", "testnet", { guard });
  ok("loopback-resolving domain REFUSED, transport never reached", v.status === "refused", JSON.stringify(v));
  const guardMeta: NetGuard = { resolve: async () => ["169.254.169.254"], transport: async () => ({ status: 200, headers: {}, text: JSON.stringify(file) }) };
  const vm = await verifyBinding("shop.example", "testnet", { guard: guardMeta });
  ok("cloud-metadata address REFUSED too", vm.status === "refused");
}
{
  // A binding over 16 KB is a download wearing a binding.
  const v = await verifyBinding("shop.example", "testnet", { guard: wire({ status: 200, text: JSON.stringify(file) + " ".repeat(20_000) }).guard });
  ok("oversized 'binding' never verifies", v.status === "invalid" || v.status === "refused", v.status);
}

// ── 6. the display line keeps its words honest ─────────────────────────────
{
  const bound = merchantLabel(G, { status: "bound", account: G, domain: "shop.example", network: "testnet" });
  ok("bound line: says verified, NEVER trusted", bound.includes("✓ domain-verified") && !/trust/i.test(bound), bound);
  ok("absent line: says not verified, hides nothing", merchantLabel(G, null).includes("domain not verified"));
  const badLine = merchantLabel(G, { status: "invalid", reason: "signature does NOT verify" });
  ok("failed line: the human sees the claim failed AND why", badLine.includes("FAILED") && badLine.includes("signature"));
}

// ── 7. the policy engine guards the record like it guards money rules ──────
{
  const { PolicyEngine, DEFAULT_POLICY } = await import("./policy.ts");
  const eng = new PolicyEngine({ ...DEFAULT_POLICY });
  const kept = eng.update({ merchantBindings: { [G]: "Shop.Example." , "not-an-account": "x.example", [Keypair.random().publicKey()]: "bad_domain!" } });
  ok("engine keeps a real binding, canonicalises it, drops junk entries",
    Object.keys(kept.merchantBindings ?? {}).length === 1 && kept.merchantBindings![G] === "shop.example",
    JSON.stringify(kept.merchantBindings));
  const garbage = eng.update({ merchantBindings: ["not", "an", "object"] as any });
  ok("a garbage bindings bag is IGNORED, never rebuilt empty (clearing stays explicit)",
    garbage.merchantBindings![G] === "shop.example");
  const allJunk = eng.update({ merchantBindings: { "nonsense": "also-nonsense" } });
  ok("a push with zero usable accounts cannot wipe the registry", allJunk.merchantBindings![G] === "shop.example");
  const cleared = eng.update({ merchantBindings: {} });
  ok("an explicit {} clears — the operator said so", Object.keys(cleared.merchantBindings ?? {}).length === 0);
}

console.log(fails ? `\n${fails} FAILURES` : "\nALL CHECKS PASSED");
process.exit(fails ? 1 : 0);
