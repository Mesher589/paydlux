# Gate-4 drill evidence log

One section per run. Every line written WHILE it happens. "Typed by Hermes"
marks the lines that do not count toward "I can do this" (see the ground
rules in GATE4-DRILL.md). If a box cannot be ticked honestly, it stays
unticked and the reason goes in the deviation list — a filled-in box that is
not true is worse than an empty one.

---

## Run 1 — operator rehearsal, IN PROGRESS

- Date: 2026-12-08, 18:55 → in progress (~19:40). Start clock taken from the
  first seller boot: **18:55**.
- Operator (who typed): **Sebastian** (all commands typed by the operator;
  the one exception: SDK buyer attempts, planned but not reached — none
  typed by Hermes this run). Scribe: Hermes.
- Version: `@paydlux/agent` **0.1.37** (installed this run, fresh).
- Seller machine + OS: Mac mini, macOS.
- Drill setup: `paydlux setup` testnet, token AGPAY, max 10 / daily 10;
  live seller already squatted 4021/4022 → drill on **4121/4122** (guard
  named the PID and suggested the move — good behavior, logged as correct).

### Exercise 1 — backup — PASSED
- Backups in two places: `~/paydlux-drill-backup-2026-12-08/` and
  `~/Desktop/paydlux-drill-backup-2026-12-08/` (honest note: same physical
  machine; a real deployment must keep one copy off-box).
- Sizes verified identical: vault.json 1049 = 1049, caps.json 194 = 194.
- Seller restarted clean after backup.

### Exercise 2 — laptop-wipe rehearsal — PASSED (seller-only shape)
- `~/laptop-is-ash/` created; files copied ONLY from the Desktop backup;
  `chmod 600` applied.
- Restored boot: same price (2 AGPAY), same policy (10/10), and the SAME
  approval key `k=tMm5Yj3…` — the capability survived the "wipe" because it
  lives in the caps registry, not in process memory.
- Desk from outside the process: 200 with key, 403 without.
- Not exercised (this config has no state DB): the `export --verify`
  ledger-answer step. It belongs to the full sell+mcp deployment — see the
  sheet fix under Deviations.
- Timing: not stopwatched (see Deviations).

### Exercise 3 — phone lost — PASSED
- `caps list`: one live row `legacy`, no secrets in output.
- House rule held: `caps issue --label "DRILL replacement" --ttl-days 7`
  BEFORE revoking. New link opened on the restored desk: 200.
- `caps revoke legacy` → old link **403**. Stronger than planned: the seller
  restarted in between (operator Ctrl-C mishap, finding 6), and the revived
  desk still refused the revoked key on its FIRST request — the kill is
  durable, not cached.

### Exercise 4 — agent key rotation — NOT YET RUN THIS EVENING
### Exercise 5 — STOP file — NOT RUN: NOT EXERCISABLE IN THIS SHAPE
  The stop file gates `paydlux_buy` and signing-time authorize — BUY-side
  paths. A sell-only deployment never reads it; touching it proves nothing.
  The drill must add a buyer leg (`paydlux mcp` + PAYDLUX_STATE_DB + a
  throwaway funded buyer) before E5 and the export steps are honest.

### Deviations & failures

1. **`npm install -g` landed the command where the shell can't see it.**
   Fresh install succeeded; `paydlux` → `command not found`. Global bin was
   inside the assistant's runtime folder, absent from PATH. Fixed for this
   machine: npm prefix → `~/.npm-global`, PATH line appended to `.zshrc`,
   new shell verified. DEPLOYMENT.md must say "install Node, then verify
   `which paydlux`" — a stranger hits this first.
2. **The operator's Mac has no Node it owns** — borrowed from the assistant
   folder since October. Customer-grade backlog: official Node install
   instructions written for a non-programmer.
3. **`setup`'s token prompt invited a secret.** Operator, with no hint what
   a "token" is, pasted a key-shaped string (harmless: testnet dev seed;
   validation rejected it, `Asset code is invalid`, fail-closed, nothing
   transmitted). Product fix: prompts must name their content ("token code,
   e.g. USDC — Enter for the demo") and the CLI must warn never to paste
   seeds into prompts.
4. **Drill sheet wording**: boot line expected `vault G… verified on-chain`
   belongs to split/mcp shapes; plain `sell` prints the both-keys WARNING +
   policy lines instead. Sheet adjusted to what the product actually prints.
5. **`caps issue` printed `<desk-url>` verbatim.** An operator who doesn't
   know the desk address is stranded with an unusable link. Product fix:
   accept/pass the base URL (or print the localhost URL the desk is
   actually bound to).
6. **Two uncontrolled seller stops during the run** — commands were typed
   into the seller's window; the operator had to Ctrl-C to get them to
   run. Sheet fix: separate "seller window (never types)" from "command
   window", one line of words per step, and each command re-stating which
   window it belongs to. (Also proves: Ctrl-C mid-thought is a SAFE stop —
   no corruption, clean restart every time.)
7. **Exercise 5 + export/verify not exercisable seller-only** (see above).
   Sheet must grow a buyer leg; roadmap gate-4 wording should say the drill
   covers the full deployment shape.
8. **Timing discipline lost** — stopwatch never used; intervals are upper
   bounds, not measurements. Next run: one timestamp line per exercise.

### What I could NOT do without help (→ customer backlog)

1. Nothing tonight's exercises needed help *completing*, but findings 1, 2,
   3, 5 are precisely the places where a customer alone at 3am stops.

### Verdict

Rehearsal IN PROGRESS: E1–E3 passed with evidence. E4/E5 + buyer leg
scheduled for run 1b. The gate remains OPEN regardless of rehearsal
result —
gate 4 needs a CUSTOMER-operated deployment; this run's honest label is
"operator rehearsal, evidence attached".
