// P0.5: keyfile.ts — the ONE permission rule, tested where it lives.
// If these ever fail, EVERY script that loads a seed file is exposed at once,
// which is exactly the point of collapsing three copies into one module.

import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertKeyFileMode, readKeyFile, writeKeyFileAtomic } from "./keyfile.ts";

let fails = 0;
const ok = (cond: unknown, msg: string) => { if (cond) console.log(`  ✅ ${msg}`); else { fails++; console.log(`  ❌ ${msg}`); } };

const dir = mkdtempSync(join(tmpdir(), "keyfile-check-"));
const p = join(dir, "paydlux-vault.json");

// read: a 0600 file parses; group-readable, other-readable, world-writable — all refused
writeFileSync(p, JSON.stringify({ hello: "vault" }), { mode: 0o600 });
ok((readKeyFile(p) as any).hello === "vault", "a 0600 key file reads normally");
for (const mode of [0o644, 0o606, 0o666, 0o620, 0o020]) {
  chmodSync(p, mode);
  let refused = "";
  try { readKeyFile(p); } catch (e) { refused = (e as Error).message; }
  ok(refused.includes("chmod 600") && refused.includes(mode.toString(8)),
    `mode ${mode.toString(8)} is refused, naming the mode and the fix`);
}
chmodSync(p, 0o600);
ok(assertKeyFileMode(p) === undefined, "assertKeyFileMode passes the clean file");

// write: atomic helper — clean 0600, exact content, no tmp litter, replace keeps it clean
const q = join(dir, "fresh.json");
writeKeyFileAtomic(q, { v: 1, seed: "S…" });
ok((readKeyFile(q) as any).v === 1, "writeKeyFileAtomic output passes the read guard (never wider than 0600)");
ok((statSync(q).mode & 0o077) === 0, "…and the mode on disk is 0600 exactly, not merely ≤0600 by luck");
writeKeyFileAtomic(q, { v: 2, seed: "S…", note: "replaced" });
ok(JSON.parse(readFileSync(q, "utf8")).v === 2 && JSON.parse(readFileSync(q, "utf8")).note === "replaced",
  "replacing the file keeps the rule (content is the NEW whole file, not a mix)");
ok(readdirSync(dir).filter((f) => f.includes(".tmp-")).length === 0, "no .tmp- litter survives the atomic replace");

// a pre-existing loose file is REPLACED into compliance, not inherited loose
chmodSync(q, 0o644);
writeKeyFileAtomic(q, { v: 3 });
ok((statSync(q).mode & 0o077) === 0, "an accidentally-loose key file is tightened by the next atomic write");

// symlinks are not key files: reading through one is refused, writing
// THROUGH one is structurally impossible (the rename replaces the link).
{
  const target = join(dir, "innocent bystander.json");
  writeFileSync(target, JSON.stringify({ mine: true }), { mode: 0o600 });
  const link = join(dir, "paydlux-vault-link.json");
  symlinkSync(target, link);
  let rmsg = "";
  try { readKeyFile(link); } catch (e) { rmsg = (e as Error).message; }
  ok(/SYMLINK|symlink/.test(rmsg), "reading a symlinked key file is refused, whatever the target's mode is");
  writeKeyFileAtomic(link, { now: "ours" });
  ok(JSON.parse(readFileSync(target, "utf8")).mine === true, "the symlink TARGET was not overwritten by a key-file write");
  ok(!statSync(link).isSymbolicLink() && JSON.parse(readFileSync(link, "utf8")).now === "ours",
    "the link itself was replaced by our real 0600 file — the write never rendered through it");
}

rmSync(dir, { recursive: true, force: true });
console.log(fails === 0 ? "\nall good" : `\nFAILURES: ${fails}`);
process.exit(fails === 0 ? 0 : 1);
