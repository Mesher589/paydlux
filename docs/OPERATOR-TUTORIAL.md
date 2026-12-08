# The operator tutorial — everything, in plain words

You do not need to be a programmer. You need: one computer, one phone,
patience, and the willingness to write things down on paper. If you can
follow a recipe, you can run this.

What this document is: the whole evening, start to finish — install, set up,
sell something, make backups, rehearse a disaster, survive a lost phone —
in the order you actually do it, with every screen explained. The technical
deep-dives live in the other docs; this one is the road. When this says
"copy exactly", copy exactly, including punctuation.

Little words, said once so we never have to stop:

- **key / seed** — a long secret password that controls money on the
  Stellar ledger. Format: starts with `S`, about 56 characters. It is not
  a password you type into websites. **You never paste a key into a
  question box that asks for a name, a code, or a number.** If a program
  wants a key, it reads it from a locked file — and paydlux tells you
  which file.
- **vault** — an account on the Stellar ledger that needs **two different
  signatures** to move any money. One key alone can never pay. That rule
  lives in the ledger, not in our software, so no update or bug changes it.
- **testnet vs mainnet** — testnet is the practice ledger. The money there
  is play money and free to hand out. We rehearse everything on testnet
  first. "Throwaway keys only — never practice with a key that holds real
  money."
- **the desk** — the web page where you approve or refuse payments. It
  opens on your machine at `http://127.0.0.1:…` ("this computer only").
  The link ending in `?k=…` is a password — treat the whole link like one.

---

## Step 0 — install Node once, properly

Paydlux runs on Node. Install it from **nodejs.org** (the big LTS button),
not from inside another program's folder. Then:

```
npm install -g @paydlux/agent
```

Now the honest part we learned the hard way on 2026-12-08: a global npm
install can put the program somewhere your Terminal can't see, and you get
`zsh: command not found: paydlux` right after a successful install. The
check that takes two seconds:

```
which paydlux
```

A real path (like `/Users/you/.npm-global/bin/paydlux`) = good, continue.
`not found` = your Node lives in the wrong neighborhood; the fix is one
pair of commands, and the full story is in `docs/DEPLOYMENT.md`. Do not
shrug and continue with "it's running somewhere" — at 3am you will need to
type this command, in this window, and it will work or it won't.

## Step 1 — the five-minute setup

Make a folder and go into it. Everything paydlux creates lands in the
folder you stand in, so **one job, one folder**:

```
mkdir -p ~/paydlux-drill && cd ~/paydlux-drill
paydlux setup
```

It asks three questions. The answers, in plain words:

1. **token CODE** — the *name* of the money you sell, like `USDC` or
   `XLM` or `AGPAY` (the practice token). Not a key. On testnet, just
   press Enter and take `AGPAY`.
2. **max per payment** — a number. The most any single payment can be.
3. **daily budget** — a number. The most the whole day can spend.

Set them small. They stop accidents, not a thief who owns your whole
machine — `docs/KEY-RESPONSIBILITY.md` is blunt about the difference.

Setup then does things for you: on testnet it funds the accounts from the
free faucet, and it builds the 2-signature vault. When it prints the
"next:" list, it worked.

One thing that *looks* like a disaster and isn't: if you answer a question
with a key-shaped string by mistake, paydlux refuses and says so — nothing
was stored or sent. Read the sentence, press the up-arrow, fix the answer.

## Step 2 — start selling, and read what it prints

```
paydlux sell
```

(If it complains that a port "is already in use by another Paydlux" and
names a pid — that's the guard rails: another seller is already running.
It prints the alternative ports; use them.)

It prints a screen. Read every line, because it is honest in a way most
software isn't:

- `selling /api/data for 2 AGPAY (approval)` — what it sells and for how
  much, and that payments wait for **you** to approve.
- `gateway` — the address a buyer's program pays.
- `approvals` / `phone` — the desk. The `?k=` part is a password that
  lives in your browser's address bar. Don't screenshot it to group chats.
- `paste into your bot:` — a ready-made snippet for the AI agent that
  buys. The `agentKey` in it is ONE of the two signatures — it cannot
  spend anything alone.
- `WARNING: this process holds BOTH human keys` — plain truth: right now
  this one machine can both propose and approve, which defeats the second
  signature. For practice that's fine. For anything real you complete the
  **two-device split**: `docs/DEPLOYMENT.md` → "two-device split", which
  ends with `paydlux approver --forget` and starting with `--split`.
  Until you've done that whole procedure, you are two-**key**, not
  two-**device**, and the banner keeps saying so on every start. That
  warning is the product being honest, not the product being broken.
- `policy: max 10 per payment, 10 per day` — your numbers from setup.
- `ctrl-c to stop` — yes, Control-C. It's a clean stop. We interrupted
  this seller twice by accident during a drill; nothing was corrupted,
  both restarts were clean.

## Step 3 — the backup (do this while everything is healthy)

Two folders — one in your home, one somewhere else if you can (a second
disk beats both folders on one disk, always):

```
mkdir -p ~/paydlux-backup-$(date +%F) ~/Desktop/paydlux-backup-$(date +%F)
cp paydlux-vault.json paydlux-vault.json.caps.json ~/paydlux-backup-$(date +%F)/
cp paydlux-vault.json paydlux-vault.json.caps.json ~/Desktop/paydlux-backup-$(date +%F)/
```

Then check the copies are *real* — sizes must match the originals:

```
wc -c paydlux-vault.json ~/paydlux-backup-*/paydlux-vault.json
```

Same number = same file. Different number = you backed up nothing; do it
again. Back up the `.caps.json` too: that's the registry that keeps your
approval links alive across a restore.

The files are 0600 — readable only by you — and paydlux **refuses** to
start with loose permissions. That refusal is a feature; macOS loosens
permissions when you copy things, so after any move:

```
chmod 600 paydlux-vault.json paydlux-vault.json.caps.json
```

## Step 4 — the laptop-wipe rehearsal (the 15 minutes that matter most)

People who never rehearse a restore discover, during the disaster, that
the restore doesn't work. Rehearse while calm:

1. Stop the seller: Control-C in its window.
2. Make a folder that *pretends* your laptop burned down:
   `mkdir -p ~/laptop-is-ash && cd ~/laptop-is-ash`
3. Copy the two files **from the backup folder only** — not from the
   original folder. (That's the entire point of the exercise.)
4. `chmod 600` them, then start: `paydlux sell` (same ports if you're
   on the same machine).
5. The screen that comes up should carry the **same price, the same
   policy, and the same `?k=` key** as before the "wipe". Same key means
   your desk and your phone link survived — that's what the caps registry
   is for. If the numbers match, you own your disaster. Stop here and
   breathe.

## Step 5 — lost phone, or a leaked approval link

The approval link is a password, and passwords leak. The drill:

```
paydlux caps list                 # what's alive? names only, no secrets
paydlux caps issue --label "replacement" --ttl-days 7
```

Read the output carefully: it gives you the **new desk link**. In versions
through 0.1.37 it prints `<desk-url>` where the address should be — that
is a placeholder, not a bug in you: replace `<desk-url>` with your desk's
address, exactly the one the seller printed at start (for a desk on this
machine: `http://127.0.0.1:4022`). Fixed in the next release: it will
print a real openable link. Open the link once to confirm the desk shows.
It has a built-in death date (yours says seven days) — that's deliberate:
forgotten links should rot.

**House rule, every time: issue the new one BEFORE revoking the old one.**
Then:

```
paydlux caps revoke <the-old-id>
```

Old link now gets `403` — refused — even after restarts, even by a fresh
seller process, because revocation lives in the caps file, not in a
running program's memory. We proved this live on 2026-12-08, restart
included. (If you also lost the *approver key itself*, not just a link,
that's `docs/VAULT-ROTATION.md` — a different, heavier page.)

## Step 6 — the panic button, honestly

`touch paydlux-vault.json.STOP` (the file next to your config) freezes
paydlux: buys refused at the door, and the signing step refuses too —
fail-closed, twice-checked, remove the file to resume.

The honest footnote we found during the drill: the STOP file gates the
**buying** side. If you only *sell*, your seller never reads it, so
touching it proves nothing on that machine. Know which side you run.

## Step 7 — what the key docs promise (read this once, really)

`docs/KEY-RESPONSIBILITY.md` is the customer guide for the four keys —
agent, principal, approver, master. Two sentences in it exist because a
legal review caught us on 2026-12-08, and they're worth knowing cold:

- **On the default setup, the master key was created and then thrown
  away** — today no one hands you the cold copy the old text told you to
  keep. The guide now says so, and shipping a setup that prints it once
  (paper-and-pencil style) is on the roadmap. Until then: your vault is a
  pure 2-of-2, and losing both human keys means losing the money. That's
  the price of "no backdoor, ever" — said out loud beats advertised away.
- **"The two signatures" is the vault. "Two devices" is something you
  finish**, via the split procedure in Step 2. Between setup and
  completion, one machine holds both human keys, and every start banner
  says exactly that.

## The habits that keep you solvent

1. Practice everything on testnet with throwaway keys first. (This whole
   tutorial *is* the testnet drill when you run it in `~/paydlux-drill`.)
2. Backups made while calm, sizes checked, one copy off the machine.
3. New approval link before old link dies. Links have expiry dates.
4. Small budgets. The policy stops accidents; the 2-signature vault stops
   the rest.
5. When something feels off: `touch …STOP` first, questions later.
6. Docs in the order you need them: this file (the road) →
   `DEPLOYMENT.md` (operations, the split, backups, revoking) →
   `KEY-RESPONSIBILITY.md` (what each key means and what *you* own) →
   `VAULT-ROTATION.md` (when a key is lost or stolen) →
   `LIMITATIONS.md` (what is NOT protected).

Every command here ran for real on a plain Mac on 2026-12-08, mistakes
included — the wrong-folder traps, the key-pasted-in-the-wrong-question,
the two accidental Ctrl-Cs. What broke was written down and fixed the same
day: `docs/GATE4-EVIDENCE.md` is that night's log, and it is longer and
more useful for the failures in it.
