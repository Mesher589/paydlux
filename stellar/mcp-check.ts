// The MCP server has to speak MCP to a real client, not just typecheck.
//
// A server that imports cleanly can still fail the handshake, register tools
// with schemas a client rejects, or leak the vault's secret seeds into a tool
// result that a model then summarises into a public answer. This check drives
// the server the way a client does — spawn over stdio, initialize, list tools,
// call them — against the testnet vault, and asserts the safety stance holds:
//
//   * every tool result is free of secret seeds
//   * --read-only removes the tools that touch money
//   * a key file that other users can read is refused, not read
//
// Nothing here moves money: the buying tools are only listed, never called.
//
// Run:  npx tsx stellar/mcp-check.ts
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const ROOT = resolve(new URL("..", import.meta.url).pathname);
const SERVER = join(ROOT, "stellar", "mcp.ts");
const TSX = join(ROOT, "node_modules", ".bin", "tsx");
const VAULT_FILE = process.env.PAYDLUX_CHECK_VAULT ?? join(ROOT, "paydlux-vault.json");

let fails = 0;
const ok = (label: string, cond: boolean, detail = "") => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}${cond ? "" : ` — ${detail}`}`);
  if (!cond) fails++;
};

function connect(args: string[], env: Record<string, string> = {}): Client {
  const client = new Client({ name: "paydlux-check", version: "1.0.0" });
  const transport = new StdioClientTransport({
    command: TSX, args: [SERVER, ...args], cwd: ROOT, stderr: "ignore",
    env: { ...process.env, ...env } as Record<string, string>,
  });
  // connect() is async; callers await the returned promise via `ready`.
  (client as any).ready = client.connect(transport);
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const r: any = await client.callTool({ name, arguments: args });
  const raw = (r.content ?? []).map((c: any) => (typeof c?.text === "string" ? c.text : "")).join("\n");
  let json: any = null;
  try { json = JSON.parse(raw); } catch { /* asserted below */ }
  return { raw, json, isError: !!r.isError };
}

if (!existsSync(VAULT_FILE)) {
  console.log(`FAIL  vault file missing: ${VAULT_FILE} (set PAYDLUX_CHECK_VAULT to a testnet vault)`);
  process.exit(1);
}
const VAULT_JSON = JSON.parse(readFileSync(VAULT_FILE, "utf8"));
if (VAULT_JSON.network !== "testnet") {
  console.log(`FAIL  vault ${VAULT_FILE} is on '${VAULT_JSON.network}', not testnet — ` +
    `this check must never drive a real vault. Set PAYDLUX_CHECK_VAULT to a testnet vault.`);
  process.exit(1);
}

// Startup preflight: spawn the server once with stdin closed and see if it comes up.
// A server that refuses to boot (on-chain shape mismatch, unreadable key file) closes
// the transport and the client only ever sees "MCP error -32000: Connection closed" —
// the real reason dies in stderr, which the MCP transport here ignores on purpose.
// Run it once, loudly, first; then the MCP session below only tests MCP.
{
  const probeDir = mkdtempSync(join(tmpdir(), "pdlx-mcpprobe-"));
  const probe = spawnSync(TSX, [SERVER, "--file", VAULT_FILE, "--allow-legacy-vault"], {
    cwd: ROOT, encoding: "utf8", input: "",
    env: { ...process.env, PAYDLUX_STATE_DB: join(probeDir, "probe.db") },
  });
  if (probe.status !== 0) {
    const reason = (probe.stderr ?? "").split("\n").filter((l) => l.trim()).slice(-4).join("\n");
    console.log(`FAIL  server refused to start (exit ${probe.status}):\n${reason}`);
    process.exit(1);
  }
  rmSync(probeDir, { recursive: true, force: true });
}

const client = connect(["--file", VAULT_FILE, "--allow-legacy-vault"], { PAYDLUX_STATE_DB: join(mkdtempSync(join(tmpdir(), "pdlx-mcpchk-")), "state.db") });
await (client as any).ready;

// 1. Handshake.
const info: any = (client as any).getServerVersion?.() ?? {};
ok("handshake names the paydlux server", String(info.name ?? "").includes("paydlux"), JSON.stringify(info));

// 2. Tools are listed, with descriptions a model can act on.
const tools: any = await client.listTools();
const names: string[] = tools.tools.map((t: any) => t.name);
const want = [
  "paydlux_status", "paydlux_payment_rules", "paydlux_check_payment",
  "paydlux_recent_payments", "paydlux_escrow_status", "paydlux_pending_escrows",
  "paydlux_buy", "paydlux_payment_status",
  "paydlux_escrow_create", "paydlux_escrow_release", "paydlux_escrow_refund",
];
ok("all tools listed", want.every((n) => names.includes(n)), names.join(", "));
ok("every tool has a description", tools.tools.every((t: any) => (t.description ?? "").length > 40),
  tools.tools.filter((t: any) => !(t.description ?? "").length).map((t: any) => t.name).join(", "));
ok("input schemas are objects", tools.tools.every((t: any) => t.inputSchema?.type === "object" || !t.inputSchema));

// 2a. PDX-09 (Dec 2026 audit): a tool that moves money must ANNOTATE itself
// as destructive. Clients and UIs route on these hints; a payment marked
// non-destructive gets the same caution as a search. Pin it forever.
const buyTool = tools.tools.find((t: any) => t.name === "paydlux_buy");
ok("paydlux_buy is annotated destructive", buyTool?.annotations?.destructiveHint === true,
  JSON.stringify(buyTool?.annotations ?? {}));
ok("paydlux_buy is not marked read-only", buyTool?.annotations?.readOnlyHint === false,
  JSON.stringify(buyTool?.annotations ?? {}));
// The escrow tools move money too — same annotation law (PDX-09), and the
// dead-end fix (Dec 2026): a stranger's review said the advertised escrow
// workflow had no way to complete; these three are the completion, and they
// must stay listed-with-teeth only when money CAN move.
for (const tName of ["paydlux_escrow_create", "paydlux_escrow_release", "paydlux_escrow_refund"]) {
  const t = tools.tools.find((x: any) => x.name === tName);
  ok(`${tName} is annotated destructive`, t?.annotations?.destructiveHint === true, JSON.stringify(t?.annotations ?? {}));
}

// 2b. Prompts: not only what an agent may call, but the order it should call in.
const prompts: any = await client.listPrompts();
const pNames: string[] = prompts.prompts.map((p: any) => p.name);
ok("both prompts listed",
  ["paydlux_budget_review", "paydlux_buy_safely"].every((n) => pNames.includes(n)), pNames.join(", "));
ok("every prompt has a description", prompts.prompts.every((p: any) => (p.description ?? "").length > 40),
  prompts.prompts.filter((p: any) => !(p.description ?? "").length).map((p: any) => p.name).join(", "));
const pr: any = await client.getPrompt({ name: "paydlux_buy_safely", arguments: { url: "https://seller.example.com/api/data", amount: "1" } });
const prText = JSON.stringify(pr);
ok("buy prompt orders the safe sequence",
  /paydlux_check_payment/.test(prText) && /once/.test(prText) && /needs_approval/.test(prText), prText.slice(0, 200));
ok("buy prompt keeps the desk out of the agent's hands", /Never open the desk link yourself/.test(prText), prText.slice(0, 200));

// 3. The instructions carry the human-in-the-loop rule and the homepage.
const init: any = (client as any).getInstructions ? (client as any).getInstructions() : "";
ok("instructions point at paydlux.com", String(init).includes("paydlux.com"), String(init).slice(0, 80));

// 4. Read-only tools answer with live ledger data.
const status = await call(client, "paydlux_status");
ok("status returns JSON", !!status.json && !status.isError, status.raw.slice(0, 120));
ok("status names the vault from the file", status.json?.vault === VAULT_JSON.vault, status.json?.vault);
ok("status reports the 2-of-2 threshold", status.json?.thresholds?.low === 2, JSON.stringify(status.json?.thresholds));

const rules = await call(client, "paydlux_payment_rules");
const filePolicy = VAULT_JSON.policy ?? {};
ok("rules echo the human's ceilings",
  rules.json?.daily_budget === filePolicy.dailyBudget && rules.json?.max_per_payment === filePolicy.maxPerPayment,
  JSON.stringify({ got: [rules.json?.daily_budget, rules.json?.max_per_payment], want: [filePolicy.dailyBudget, filePolicy.maxPerPayment] }));
ok("rules count today from the ledger", typeof rules.json?.spent_today_ledger === "number", String(rules.json?.spent_today_ledger));

// 5. A payment over the ceiling is refused, and names the rule it broke.
const over = await call(client, "paydlux_check_payment", { amount: (filePolicy.maxPerPayment ?? 10) * 100 });
ok("over-ceiling payment refused", over.json?.ok === false, JSON.stringify(over.json));
ok("refusal names the rule", typeof over.json?.rule === "string" && over.json.rule.length > 3, over.json?.rule);

const small = await call(client, "paydlux_check_payment", { amount: 0.01 });
ok("small payment allowed", small.json?.ok === true, JSON.stringify(small.json));

// 6. Ledger history and escrow reads answer.
const recent = await call(client, "paydlux_recent_payments", { limit: 3 });
ok("recent payments is an array", Array.isArray(recent.json?.payments), recent.raw.slice(0, 120));
const esc = await call(client, "paydlux_pending_escrows");
ok("pending escrows answers with a count", typeof esc.json?.count === "number", esc.raw.slice(0, 120));
const missing = await call(client, "paydlux_escrow_status", { balance_id: "BAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" });
ok("unknown escrow id answers instead of throwing", !missing.isError && missing.json?.escrow === null, missing.raw.slice(0, 120));

// 7. No secret seed may ever reach a model's context.
const allRaw = [status.raw, rules.raw, over.raw, small.raw, recent.raw, esc.raw, missing.raw].join("\n");
ok("no secret seed in any tool result", !/S[A-Z2-7]{55}/.test(allRaw), "a seed reached stdout");

// PDX-14 (round-3): a status URL must belong to an origin this server actually
// paid. On a fresh session NOTHING is paid, so an arbitrary URL is refused —
// the tool may not be a "fetch any public endpoint" primitive.
{
  const st: any = await client.callTool({ name: "paydlux_payment_status", arguments: { status_url: "https://evil-caller.example/x", handle: "h1" } });
  const txt = JSON.stringify(st);
  ok("payment_status refuses a URL from an origin never paid", /refusing status_url/.test(txt) && /paydlux_buy/.test(txt), txt.slice(0, 200));
}

client.close();

// 8. --read-only removes the tools that touch money.
const ro = connect(["--file", VAULT_FILE, "--read-only"]);
await (ro as any).ready;
const roNames: string[] = (await ro.listTools()).tools.map((t: any) => t.name);
ok("--read-only drops paydlux_buy", !roNames.includes("paydlux_buy"), roNames.join(", "));
ok("--read-only drops the escrow tools too (only --demo opens them, on fixture money)",
  !["paydlux_escrow_create", "paydlux_escrow_release", "paydlux_escrow_refund"].some((n) => roNames.includes(n)), roNames.join(", "));
ok("--read-only keeps the reading tools", roNames.includes("paydlux_payment_rules"), roNames.join(", "));
const roPrompts: string[] = (await ro.listPrompts()).prompts.map((p: any) => p.name);
ok("--read-only drops the buying prompt too", !roPrompts.includes("paydlux_buy_safely"), roPrompts.join(", "));
ok("--read-only keeps the budget review", roPrompts.includes("paydlux_budget_review"), roPrompts.join(", "));
ro.close();

// 8b. Audit round-2 P1: buy capability without durable state is REFUSED at
// boot — not warned. RAM reservations that die with the process are not
// reservations; only an explicit PAYDLUX_INSECURE_STATE=1 opts out, loudly.
const noStoreEnv: any = { ...process.env }; delete noStoreEnv.PAYDLUX_STATE_DB;
const noStore = spawnSync(TSX, [SERVER, "--file", VAULT_FILE, "--allow-legacy-vault"], {
  cwd: ROOT, encoding: "utf8", env: noStoreEnv, timeout: 30_000,
});
ok("buy-capable boot without PAYDLUX_STATE_DB is refused (exit 1, honest reason)",
  noStore.status === 1 && /REFUSING to expose buy tools/.test(noStore.stderr), `status=${noStore.status} ${noStore.stderr.slice(0, 140)}`);
const insecure = spawnSync(TSX, [SERVER, "--file", VAULT_FILE, "--allow-legacy-vault"], {
  cwd: ROOT, encoding: "utf8", env: { ...noStoreEnv, PAYDLUX_INSECURE_STATE: "1" }, timeout: 20_000,
});
ok("the explicit RAM opt-out starts (not exit 1) and ALERTS that it is opt-out, not the supported mode",
  insecure.status !== 1 && /ALERT — PAYDLUX_INSECURE_STATE=1/.test(insecure.stderr), `status=${insecure.status} ${insecure.stderr.slice(0, 140)}`);

// 9. A key file other users can read is refused.
const dir = mkdtempSync(join(tmpdir(), "paydlux-mcp-check-"));
const loose = join(dir, "loose.json");
copyFileSync(VAULT_FILE, loose);
chmodSync(loose, 0o644);
let refused = "";
try {
  execFileSync(TSX, [SERVER, "--file", loose], { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], input: "" });
} catch (e: any) { refused = `${e.stderr ?? ""}${e.stdout ?? ""}`; }
ok("world-readable key file refused", /chmod 600/.test(refused), refused.slice(0, 160) || "server started anyway");

// 10. Round-2 re-audit (Dec 2026): a legacy vault file holding the HUMAN seeds
// may no longer power a BUYING server on a warning. Refuse; offer agent-config.
// (spawnSync, not execFileSync: the human-facing lines go to stderr, and stdout
// is the JSON-RPC channel — a success-path capture must read both.)
const spawnMcp = (extra: string[]) => {
  // Give these runs a durable store: they exist to test the LEGACY-SEED rule,
  // and the durable-state gate (8b) has its own assertions. Tests must not
  // collide over which refusal fired.
  const r = spawnSync(TSX, [SERVER, "--file", VAULT_FILE, ...extra], {
    cwd: ROOT, encoding: "utf8", input: "",
    env: { ...process.env, PAYDLUX_STATE_DB: join(dir0, `spawn-${extra.join("_").replace(/[^a-z-]/gi, "") || "plain"}.db`) },
  });
  return `${r.stdout ?? ""}${r.stderr ?? ""}`;
};
const dir0 = mkdtempSync(join(tmpdir(), "paydlux-mcp-spawn-"));
const buyRefused = spawnMcp([]);
ok("legacy seed file refused in buy mode", /REFUSING to start in buy mode/.test(buyRefused) && /agent-config/.test(buyRefused), buyRefused.slice(0, 200) || "server started anyway");
const roOut = spawnMcp(["--read-only"]);
ok("legacy seed file still allowed read-only, loudly warned", !/REFUSING/.test(roOut) && /WARNING/.test(roOut) && /read-only mode/.test(roOut), roOut.slice(0, 200));
const forced = spawnMcp(["--allow-legacy-vault"]);
ok("--allow-legacy-vault overrides, with the warning still printed", !/REFUSING/.test(forced) && /WARNING/.test(forced) && /--allow-legacy-vault/.test(forced), forced.slice(0, 200));

// ---- P0.5: the vault is vouched for ON-CHAIN before any tool exists ----
// A config that disagrees with the chain cannot start a buyer. The two
// corruptions below are copies of THIS run's fixture file with the claim
// edited — the chain state is untouched, only what the file asserts about it.
{
  const base = JSON.parse(readFileSync(VAULT_FILE, "utf8"));
  const tamper = (name: string, shape: unknown) => {
    const f = join(ROOT, `.mcp-check-${name}`);
    writeFileSync(f, JSON.stringify({ ...base, vault_shape: shape }, null, 2));
    chmodSync(f, 0o600);
    return f;
  };
  const spawnFile = (file: string) => {
    const r = spawnSync(TSX, [SERVER, "--file", file, "--allow-legacy-vault"], { cwd: ROOT, encoding: "utf8", input: "" });
    return `${r.stdout ?? ""}${r.stderr ?? ""}`;
  };
  const clean = spawnFile(VAULT_FILE);
  ok("buy mode verifies the vault on-chain before exposing any tool", /verified on-chain/.test(clean), clean.slice(0, 250) || "server started without verifying");
  const wT = tamper("wtamper", { masterWeight: 0, thresholds: { low: 2, med: 2, high: 2 }, maxSigners: 3 });
  const wOut = spawnFile(wT);
  ok("a file claiming the WRONG master weight REFUSES to start", /REFUSING to start/.test(wOut) && /weight/.test(wOut), wOut.slice(0, 250) || "started anyway — the chain was never consulted");
  const fT = tamper("lowfloor", { masterWeight: 1, thresholds: { low: 1, med: 1, high: 1 }, maxSigners: 9 });
  const fOut = spawnFile(fT);
  ok("a file trying to LOWER the 2/2/2 floor is refused before the chain is even asked", /REFUSING to start/.test(fOut) && /cannot lower it/.test(fOut), fOut.slice(0, 250));
  for (const f of [wT, fT]) { try { rmSync(f); } catch { /* gone */ } }
}

// 11. --demo: a stranger's machine boots with NO vault at all. This is exactly
// what a directory sandbox (Glama's health probe) or a curious human on a bare
// laptop does — if this boot fails, we are invisible in every listing that
// health-checks servers. Demo generates its own testnet fixture, forces
// read-only, and touches no money, fixture or otherwise.
{
  const demoDir = mkdtempSync(join(tmpdir(), "pdlx-demo-"));
  const demoProbe = spawnSync(TSX, [SERVER, "--demo"], {
    cwd: demoDir, encoding: "utf8", input: "", timeout: 120_000,
    env: { ...process.env, PAYDLUX_VAULT_FILE: "", PAYDLUX_STATE_DB: join(demoDir, "d.db") },
  });
  const demoOut = `${demoProbe.stdout ?? ""}${demoProbe.stderr ?? ""}`;
  ok("--demo boots from an empty directory, announcing the testnet demo", demoProbe.status === 0 && /DEMO mode/.test(demoOut), demoOut.slice(0, 220) || `exit ${demoProbe.status}`);
  rmSync(demoDir, { recursive: true, force: true });
}
const demo = connect(["--demo"], { PAYDLUX_VAULT_FILE: "" });
await (demo as any).ready;
const demoTools: any = await demo.listTools();
const demoNames: string[] = demoTools.tools.map((t: any) => t.name);
ok("--demo lists the reading tools to a stranger", demoNames.includes("paydlux_status") && demoNames.includes("paydlux_payment_rules"), demoNames.join(", "));
ok("--demo never lists a payment tool", !["paydlux_buy", "paydlux_payment_status"].some((n) => demoNames.includes(n)), demoNames.join(", "));
ok("--demo lists the escrow loop (TESTNET fixture money only)",
  ["paydlux_escrow_create", "paydlux_escrow_release", "paydlux_escrow_refund"].every((n) => demoNames.includes(n)), demoNames.join(", "));
// End-to-end rehearsal of the exact loop a stranger's review said was a
// dead end — create, dedupe, refuse-early, refund — driven through the real
// MCP surface against the throwaway fixture. Testnet XLM; no setup.
{
  const orderId = `demo_${Date.now()}`;
  const made = await call(demo, "paydlux_escrow_create", { order_id: orderId, amount: "2", hold_minutes: 30 });
  ok("demo escrow_create locks testnet money", !made.isError && made.json?.ok === true && typeof made.json?.escrow_id === "string" && !/S[A-Z2-7]{50,}/.test(made.raw), made.raw.slice(0, 240));
  const dup = await call(demo, "paydlux_escrow_create", { order_id: orderId, amount: "2", hold_minutes: 30 });
  ok("demo escrow_create never double-locks the same order", dup.json?.duplicate === true && dup.json?.escrow_id === made.json?.escrow_id, dup.raw.slice(0, 240));
  const early = await call(demo, "paydlux_escrow_release", { order: orderId });
  ok("demo escrow_release refuses while the timer runs", early.json?.ok !== true && /release timer/.test(early.raw), early.raw.slice(0, 160));
  const back = await call(demo, "paydlux_escrow_refund", { escrow_id: orderId });
  ok("demo escrow_refund returns the money to the buyer", !back.isError && back.json?.ok === true && typeof back.json?.tx === "string" && !/S[A-Z2-7]{50,}/.test(back.raw), back.raw.slice(0, 240));
}
const demoStatus = await call(demo, "paydlux_status");
ok("--demo answers status from a live testnet vault", !demoStatus.isError && /testnet|G[A-Z2-7]{40,}/.test(demoStatus.raw), demoStatus.raw.slice(0, 160));
await (demo as any).close();

console.log(fails ? `\n${fails} check(s) failed` : "\nall MCP checks passed");
process.exit(fails ? 1 : 0);
