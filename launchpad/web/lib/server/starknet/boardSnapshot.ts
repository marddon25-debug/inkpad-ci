import "server-only";
import fs from "node:fs";
import path from "node:path";

// The STARKPad board's last good build, kept on disk (2026-12-08 load pass). After a restart the board's in-memory copy
// is empty, and the first build waits on chain reads (measured: up to the 25 s build deadline while the host was
// starved, logged "[board] build still waiting on launchStatus, quoteUsd"), so every board visitor waited on it. Now the
// route serves the last build from disk at once, marked with its real build time, and rebuilds behind it (the route's
// usual stale-while-revalidate). A copy older than MAX_AGE_MS is not used: past that the build is awaited as before.
// Only where the site keeps local files (the self-host: LOCAL_KV=1; dev). Never on Vercel; a failed read or write is
// ignored (the board works exactly as before without it).

export const SNAPSHOT_MAX_AGE_MS = 30 * 60_000;
const SAVE_EVERY_MS = 60_000;
const ON = !process.env.VERCEL && (process.env.NODE_ENV !== "production" || process.env.LOCAL_KV === "1");
const FILE = path.join(process.cwd(), ".data", "sn-board-snapshot.json");

type Snap = { at: number; v: unknown };
let savedAt = 0;
let saving = false;

/** The last saved board if it is at most `maxAgeMs` old, else null. Read once per process (the route keeps it in memory). */
export function loadBoardSnapshot(now = Date.now(), maxAgeMs = SNAPSHOT_MAX_AGE_MS): Snap | null {
  if (!ON) return null;
  try {
    const s = JSON.parse(fs.readFileSync(FILE, "utf8")) as Snap;
    if (!s || typeof s.at !== "number" || !s.v || typeof s.v !== "object") return null;
    if (!(now - s.at <= maxAgeMs) || s.at > now + 60_000) return null;
    savedAt = s.at;
    return s;
  } catch {
    return null;
  }
}

/** Saves a fresh build, at most once a minute, off the request path (async write + rename: never a half file). */
export function saveBoardSnapshot(at: number, v: unknown): void {
  if (!ON || saving || at - savedAt < SAVE_EVERY_MS) return;
  saving = true;
  savedAt = at;
  const tmp = `${FILE}.${process.pid}.tmp`;
  void fs.promises.mkdir(path.dirname(FILE), { recursive: true })
    .then(() => fs.promises.writeFile(tmp, JSON.stringify({ at, v })))
    .then(() => fs.promises.rename(tmp, FILE))
    .catch(() => { fs.promises.unlink(tmp).catch(() => {}); })
    .finally(() => { saving = false; });
}
