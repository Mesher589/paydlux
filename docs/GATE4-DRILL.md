# Gate-4 drill — restore and key recovery, run it like you lost everything

Roadmap release gate 4: "A customer-operated deployment has completed a
restore and key-recovery drill." No customer exists yet, so this is run
**operator-first**: Sebastian drives, Hermes scribes, every line is written
down while it happens, not after. When a real customer runs it, the box
flips fully; until then the roadmap records "operator-run drill, evidence
attached" — that is the most the words honestly mean.

Ground rules for every exercise:

- **Run it on testnet with throwaway keys.** Never touch a mainnet key file
  during a drill. The money rule applies to rehearsal too.
- **Type the commands yourself.** The point is that YOU can do this at 3am
  without a builder in the room. If Hermes runs a command, that line of the
  log says "typed by Hermes" — and it doesn't count toward "I can do this".
- **Write the evidence as you go**: timestamps, exact terminal output where
  it matters, a photograph of anything on paper.
- A drill that reveals something broken is a SUCCESS. Log the failure,
  fix it, re-run that exercise.

Where results get written: `docs/GATE4-EVIDENCE.md`, created fresh per run.

---

## Before you start (10 min, once)

- [ ] Tell someone when the drill starts. Not a drill requirement — a
      "why is everything frozen for 40 minutes?"-avoider.
- [ ] Devices present: the laptop (seller machine), the phone (approver).
- [ ] Your password manager open (1Password/Apple Notes locked — whatever
      you actually use for the master key).
- [ ] A second location for copies ready: cloud drive folder or a USB stick.
- [ ] Rough clock start: ______ : ______

You will need one testnet seller set up and running. If you do not have one,
run (this creates throwaway keys in `~/paydlux-drill/`, nothing mainnet):

```
mkdir -p ~/paydlux-drill && cd ~/paydlux-drill
npm install -g @paydlux/agent   # the version printed in RELEASES.md
paydlux setup                   # testnet by default; writes ./paydlux-vault.json (0600)
paydlux sell                    # testnet funding (friendbot) happens on its own
```

Record the seller version (`npm ls -g @paydlux/agent`) and the state DB path
(the `sell` boot output prints it) in the evidence log.

---

## Exercise 1 — make the backup you will pretend to restore from (10 min)

The whole money-memory is the state DB file plus the key files; a file copy
of a cleanly-stopped DB is a complete backup (proven by
`store-backup-check.ts`).

- [ ] Stop the seller: `Ctrl-C` in its terminal window (clean stop).
- [ ] Copy all three things to a folder named with today's date, in BOTH
      backup locations:
      - the state DB file (path printed at boot; `$PAYDLUX_STATE_DB`)
      - the seller config (e.g. `paydlux-vault.json`)
      - the caps registry (e.g. `paydlux-vault.json.caps.json`)
- [ ] Check the copies read back (open each from the backup location once).
- [ ] Restart the seller. Boot line depends on shape: `--split`/mcp prints
      `vault G… verified on-chain`; plain `paydlux sell` (holds both human
      keys) prints the both-keys WARNING + the policy line instead. Either is
      correct — the point is the process came back with the SAME price,
      policy and desk key as before the stop.

Evidence: folder names in both locations, file sizes, time spent.

## Exercise 2 — the laptop-wipe rehearsal (15 min, the big one)

Pretend the laptop is ash. Everything that follows happens from a place that
never had paydlux. Cheapest real rehearsal: a second macOS user account on
any Mac you own (System Settings → Users), or a second machine.

- [ ] New account: install Node (the same way you first installed it), then
      `npm install -g @paydlux/agent@<the version in RELEASES.md>`.
- [ ] Pull the key files + state DB **from the backup location**, not from
      the original folder (this is what "from backup" means).
- [ ] Lock down permissions immediately — macOS silently loosens them on
      copy and paydlux refuses loose key files:
      `chmod 600 paydlux-drill/*.json` (this refusal is deliberate:
      `paydlux-vault.json` mode must be 0600, see KEY-RESPONSIBILITY.md).
- [ ] Start the seller pointing at the restored DB:
      `PAYDLUX_STATE_DB=<path-to-restored-file> paydlux sell --file paydlux-drill/paydlux-vault.json`
- [ ] The boot output must show: `vault <address> verified on-chain`
      (split/mcp shape) OR the both-keys WARNING + policy line (plain sell
      shape — see Exercise 1 note); a recovered-parked count matching what
      was open when you stopped it, and the desk URL. **Write the numbers
      down.**
- [ ] Ask the ledger, not the file, for the truth — read-only:
      `paydlux export --db <restored-file> --out /tmp/drill --verify --force`
      Every row must carry OUR claim AND the ledger's answer; no row may say
      a payment is ours that the ledger does not confirm (ON_LEDGER_NOT_OUR_
      MONEY lines are expected for others' transactions and are the point —
      that column never lies).
- [ ] Open the desk URL in a browser: purchases visible, rules page
      renders, approval links still work (open one — approve test, deny test).
- [ ] Time from "new account, nothing installed" to "desk working": ______

Pass: restored machine answers with the ledger, not from memory, and the
timer is under an hour for a non-programmer. Over an hour → the fix goes in
the log, and DEPLOYMENT.md gets clearer words.

## Exercise 3 — the phone is gone (10 min)

Model the worst ordinary loss. All of it is reversible here because the
phone you "lost" is in your pocket and testnet money is fake.

- [ ] `paydlux caps list` — every issued link, labelled, dated.
- [ ] `paydlux caps revoke <the phone's link id>`.
- [ ] Open that old approval link → it must 403 **on the spot**, no restart.
- [ ] `paydlux caps issue --label "DRILL replacement" --ttl-days 7` — the
      secret prints ONCE; put it wherever the phone would get it.
- [ ] A purchase attempt on the drill seller → approve with the NEW link →
      payment proceeds. Revoke the drill link, re-issue the real one if your
      real phone's link was the one you practised on (rule from
      DEPLOYMENT.md: issue the new first, revoke the old after — you are
      never mid-decision with a dead link).

Evidence: caps list before/after (secrets are never in this output — they
are stored as digests, that's by design).

## Exercise 4 — the stolen-laptop half: rotate the agent key (15 min,
testnet drill vault only)

This is the VAULT-ROTATION.md "routine rotation" path, run exactly as the
doc says, on the **throwaway drill vault**. Master key comes from your
backup location — reading it from backup is the exercise.

- [ ] Read `docs/VAULT-ROTATION.md` top to bottom first. If any sentence is
      unclear to you, that is a drill FAILURE — log it, we rewrite the doc.
- [ ] Generate a NEW agent keypair, fund nothing (the agent key signs, the
      vault holds money).
- [ ] Add the new agent to the drill vault with the master, then drop the
      old agent — the doc's additive-then-drop order, never reversed.
- [ ] Prove the old key is dead: start a seller pointed at the OLD key file
      → it must refuse or fail its boot verification. **Write down which.**
- [ ] New agent key: buy flow works on the drill seller.
- [ ] Cold-master sanity: confirm the master key is stored offline and that
      a *different person* could find it if you were hit by a bus — no
      masterless vault (the doc is blunt about why).

## Exercise 5 — the panic button (2 min, any time)

**Shape check first (drill finding 2026-12-08):** the STOP file gates the
BUY side — `paydlux_buy` at the door and authorize at signing. A sell-only
deployment (just `paydlux sell`) never reads it, so touching it there proves
nothing. To exercise this you need a buyer leg: a funded throwaway buyer
plus `paydlux mcp` (or an SDK `PaydluxAgent`) pointed at your seller with
`PAYDLUX_STATE_DB` set. Run E5 only against that full shape.

- [ ] `touch <buyer-config>.STOP` (the config the BUYER signs from)
- [ ] Try a purchase → refused at the door. Try it again → still refused.
- [ ] Remove the STOP file → buying resumes (testnet, one throwaway buy).

## Closing the run (10 min)

The evidence log, `docs/GATE4-EVIDENCE.md`, closes with:

- [ ] total elapsed time per exercise, and the biggest single wait;
- [ ] every deviation from this sheet (including "the sheet said X and
      reality did Y" — that sentence is worth more than ten green boxes);
- [ ] what you could NOT do without help, honestly — that list is the real
      product backlog for "customer-operated";
- [ ] signature and date: the drill counts for whoever typed the commands.

Then the roadmap line under gate 4 gains a pointer to this file. Nothing
else changes: the gate stays open until a customer runs the same sheet, and
until then we say so plainly.
