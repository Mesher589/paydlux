// A KEY FILE is any JSON holding signing seeds (paydlux-*.json, agent
// configs, fund wallets). The rule has always existed — three times, in
// three wordings, in three files, and every new script quietly forgot it.
// P0.5 collapses it to ONE module: read through readKeyFile, write through
// writeKeyFileAtomic, and every path in the codebase inherits both.
//
//   read:  mode & 0o077 !== 0  ->  refuse. A key file other users can read
//          is not a key file; no amount of care inside the process matters
//          if the filesystem already handed the seed away.
//   write: tmp file (never wider than 0600 — openSync's mode is masked by
//          the umask, so it can only come out tighter) -> fsync -> rename.
//          The old writeFileSync(path)+chmod left a window where a fresh
//          key sat 0644-by-umask until chmod caught up, and a crash between
//          write and chmod truncated the old file mid-JSON. A reader now
//          sees either the whole old file or the whole new file, at 0600.

import { chmodSync, closeSync, constants, lstatSync, fsyncSync, openSync, readSync, renameSync, statSync, writeFileSync } from "node:fs";

// O_NOFOLLOW: the file we read must be the FILE, not a pointer to one.
// A world-writable directory plus a vault path someone else can symlink is
// the classic "your chmod 600 checks someone else's file" attack; a vault
// write that RENDERS through a symlink overwrites someone else's file with
// fresh seeds. Platforms without the flag fall back to lstat below.
const NOFOLLOW = typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0;

export function assertKeyFileMode(path: string): void {
  const st = lstatSync(path);
  if (st.isSymbolicLink())
    throw new Error(`${path} is a SYMLINK — a key file must be a real file (a symlink lets whoever owns the target directory decide what "600" protects)`);
  const mode = st.mode & 0o777;
  if (mode & 0o077)
    throw new Error(`${path} is readable/writable by others (mode ${mode.toString(8)}). Fix it first:  chmod 600 ${path}`);
}

/** Parse a key file, refusing one the group or the world can read. */
export function readKeyFile(path: string): any {
  assertKeyFileMode(path);
  // read through a no-follow fd: between the lstat and the read nobody can
  // swap the file for a symlink (TOCTOU) — the kernel refuses to follow.
  const fd = openSync(path, constants.O_RDONLY | NOFOLLOW);
  try {
    const chunks: Buffer[] = [];
    const buf = Buffer.alloc(65536);
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      chunks.push(Buffer.from(buf.subarray(0, n)));
      if (chunks.reduce((a, c) => a + c.length, 0) > 4 * 1024 * 1024)
        throw new Error(`${path} is >4MB — no key file is that big; refusing to parse it`);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch (e) {
    if ((e as any)?.code === "ELOOP") throw new Error(`${path} is a symlink (or resolves through one) — a key file must be a real file`);
    throw e;
  } finally {
    closeSync(fd);
  }
}

/** Atomic, never-wider-than-0600 replace of a key file. */
export function writeKeyFileAtomic(path: string, data: unknown): void {
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  // O_EXCL: the tmp must be OURS (a pre-existing tmp of a guessed name is
  // someone else's file or an attack); O_NOFOLLOW: never write through a link.
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW, 0o600);
  try {
    writeFileSync(fd, JSON.stringify(data, null, 2));
    fsyncSync(fd); // the bytes are on disk before the name changes hands
  } finally {
    closeSync(fd);
  }
  chmodSync(tmp, 0o600); // belt and braces against a hostile umask story
  renameSync(tmp, path); // atomic replace: no torn states, no mode window
}
