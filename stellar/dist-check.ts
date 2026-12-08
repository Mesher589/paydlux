// The published CLI must run from dist/, not just from tsx.
//
// tsx resolves extensionless relative imports ("./tunnel"); Node's ESM loader does
// not. A file that typechecks and runs under tsx can still be a broken package:
// 0.1.19 shipped with three such imports in cli.ts and the CLI died on startup
// with ERR_MODULE_NOT_FOUND for every user. This check runs the built output the
// way a user does, so the class of bug cannot come back.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const DIST = new URL("../dist/", import.meta.url).pathname;

function run(args: string[]): string {
  return execFileSync(process.execPath, [join(DIST, "cli.js"), ...args], {
    encoding: "utf8",
    timeout: 30_000,
  });
}

let fails = 0;
const ok = (label: string, cond: boolean, detail = "") => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}${cond ? "" : ` — ${detail}`}`);
  if (!cond) fails++;
};

if (!existsSync(join(DIST, "cli.js"))) {
  console.log("FAIL  dist/cli.js missing — run `npm run build` first");
  process.exit(1);
}

// 0. One bin, and the MCP server must be in the build.
//
// npx cannot choose between two bins: with `paydlux` and `paydlux-mcp` both
// declared, `npx -y @paydlux/agent mcp` dies with "could not determine
// executable to run" — the exact command the README tells people to paste. The
// MCP server is a subcommand of the one CLI, not a second entry point.
const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const bins = Object.keys(pkg.bin ?? {});
ok("exactly one bin so npx can resolve it", bins.length === 1, bins.join(", "));
ok("dist/mcp.js is built", existsSync(join(DIST, "mcp.js")));
ok("dist/mcp.js has a shebang", readFileSync(join(DIST, "mcp.js"), "utf8").startsWith("#!/usr/bin/env node"));
ok("`mcp` is a subcommand of the one bin", readFileSync(join(DIST, "cli.js"), "utf8").includes('cmd === "mcp"'));

// 1. Every emitted relative import must carry an extension, or Node cannot load it.
const offenders: string[] = [];
for (const f of readdirSync(DIST).filter((f) => f.endsWith(".js"))) {
  const src = readFileSync(join(DIST, f), "utf8");
  for (const m of src.matchAll(/from "(\.[^"]*)"/g)) {
    if (!/\.(js|json)$/.test(m[1])) offenders.push(`${f} -> ${m[1]}`);
  }
}
ok("no extensionless relative imports in dist/", offenders.length === 0, offenders.join(", "));

// 2. The CLI must actually start. This is the check that 0.1.19 would have failed.
let started = true, startErr = "";
try {
  run(["--help"]);
} catch (e: any) {
  started = false;
  startErr = String(e.stderr || e.message).split("\n").slice(0, 3).join(" | ");
}
ok("dist/cli.js --help runs", started, startErr);

// 3. Subcommands a user reaches for must be wired, not silently missing.
let help = "";
try {
  help = run(["--help"]);
} catch {}
for (const cmd of ["donate", "setup", "sell", "escrow", "status", "approver", "withdraw", "usdc"]) {
  ok(`subcommand '${cmd}' listed`, help.includes(cmd));
}

// 3b. A command printed in the help text must be dispatched, or the user gets
// "unknown command" from the tool's own documentation. This is how a published
// product lies about itself: the help says `paydlux escrow`, the switch has no
// case for it, and the seller types it once and gives up.
for (const m of help.matchAll(/^  paydlux ([a-z][a-z-]*)/gm)) {
  const cli = readFileSync(new URL("../stellar/cli.ts", import.meta.url), "utf8");
  ok(`'${m[1]}' is dispatched`, new RegExp(`cmd === "${m[1]}"`).test(cli));
}

// 4. donate must know about USDC, the thing this release is about.
let donateHelp = "";
try {
  donateHelp = run(["donate", "--help"]);
} catch (e: any) {
  donateHelp = String(e.stdout || "") + String(e.stderr || "");
}
ok("donate --help mentions --usdc", donateHelp.includes("--usdc"), donateHelp.slice(0, 120));

// 4b. Drill findings 2026-12-08, pinned so they cannot ship again.
// (a) `caps issue` must print a URL the operator can OPEN. A literal
//     <desk-url> stranded the operator mid-drill.
{
  const dir = mkdtempSync(join(tmpdir(), "paydlux-distcaps-"));
  const vf = join(dir, "paydlux-vault.json");
  writeFileSync(vf, "{}", { mode: 0o600 });
  const out = execFileSync(process.execPath, [join(DIST, "cli.js"), "caps", "issue", "--file", vf, "--label", "dist"], { encoding: "utf8", timeout: 30_000 });
  ok("caps issue prints an openable URL, never <desk-url>", !out.includes("<desk-url>") && out.includes("http://127.0.0.1:4022/?k="), out.slice(0, 200));
  const out2 = execFileSync(process.execPath, [join(DIST, "cli.js"), "caps", "issue", "--file", vf, "--desk-url", "https://desk.example", "--label", "dist2"], { encoding: "utf8", timeout: 30_000 });
  ok("caps issue honours --desk-url", out2.includes("https://desk.example/?k="), out2.slice(0, 200));
}
// (b) setup must NAME a key-shaped answer as a key and stop — fail-closed at
//     the prompt, before any file or network. The operator pasted a seed into
//     the token prompt and got an SDK error string instead of a warning.
{
  const dir = mkdtempSync(join(tmpdir(), "paydlux-distsetup-"));
  let refused = "";
  try {
    execFileSync(process.execPath, [join(DIST, "cli.js"), "setup", "--file", join(dir, "v.json"),
      "--token", "S" + "A".repeat(55), "--max", "10", "--daily", "10"], { encoding: "utf8", timeout: 30_000 });
    ok("setup refuses a key-shaped token", false, "exit 0 — it ACCEPTED a seed-shaped token");
  } catch (e: any) {
    refused = String(e.stdout || "") + String(e.stderr || "");
    ok("setup refuses a key-shaped token", /KEY-shaped/.test(refused), refused.slice(0, 160));
  }
  ok("refusal happens before any vault file is written", !existsSync(join(dir, "v.json")));
}

console.log(fails === 0 ? "\nALL CHECKS PASSED" : `\n${fails} CHECK(S) FAILED`);
process.exit(fails === 0 ? 0 : 1);
