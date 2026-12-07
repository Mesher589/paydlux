// Independent emergency stop for new purchases (roadmap P1.3).
//
// The point of a stop that is *independent*: it does not live in the agent
// config, the policy file, or any state the buying process wrote. It is one
// file on disk. `touch` it and no new purchase can go out — from the MCP
// server, the desk gateway, or any future entry point that shares this
// module — until the file is gone. No restart, no key, no config edit.
//
// Fail closed, in every direction:
//   - path exists (file, dir, socket, anything)  -> STOPPED
//   - path exists but is unreadable/unstatable   -> STOPPED
//   - path is unset                                -> NOT stopped (feature off)
// The reason string always names the path, so whoever gets refused knows
// exactly which file to remove — a stop nobody can lift is an outage.
import { existsSync, statSync } from "node:fs";

export type StopState = { stopped: true; path: string; reason: string } | null;

export function stopActive(stopFilePath: string | undefined): StopState {
  if (!stopFilePath) return null;
  let present = false;
  try {
    present = existsSync(stopFilePath);
    if (present) statSync(stopFilePath); // unreadable-but-there still counts: fail closed
  } catch {
    present = true; // could not even look — treat as stopped
  }
  if (!present) return null;
  return {
    stopped: true,
    path: stopFilePath,
    reason: `emergency stop is ACTIVE (${stopFilePath} exists) — no new purchases until it is removed`,
  };
}
