// Which machine runs the jobs that ACT (2026-11-12, owner: a second Fly machine for zero-downtime deploys).
// Leader = this Fly machine's id (FLY_MACHINE_ID, set by Fly) equals the app-wide secret KEEPER_MACHINE_ID. A secret,
// not per-machine env: `fly deploy` rewrites every machine's config, so `fly machine update -e` would be lost on the
// next deploy. Unset (today's single machine) or not on Fly (local dev, tests) = leader, so nothing changes until the
// secret is set.
//
// Only the leader runs: the conditional-order watchers (EVM / Starknet / Sui: they flag fills and send pushes, so two
// would double-notify), the holder-dividend keeper (sends transactions), the ops-wallet alerts and the pump.fun
// leaderboard stream. Both machines run the trade indexer (a reader: each keeps its own complete SQLite store, so the
// many routes that read it answer the same everywhere) and the cache warmer.
//
// What only the leader can answer (its in-process live bus, its copytrade snapshots) is sent there with Fly's
// `fly-replay` header (leaderReplay below). Pure (no Next imports): tested in scripts/leader.test.mjs.

type Env = Record<string, string | undefined>;

export function isLeader(env: Env = process.env): boolean {
  const want = env.KEEPER_MACHINE_ID?.trim();
  const me = env.FLY_MACHINE_ID?.trim();
  if (!want || !me) return true;
  return me === want;
}

/** On a non-leader, a response that makes Fly's proxy replay this request on the leader machine; null on the leader.
 *  The leader is a validated Fly machine id (hex), so the header can never carry anything else. */
export function leaderReplay(env: Env = process.env): Response | null {
  if (isLeader(env)) return null;
  const leader = env.KEEPER_MACHINE_ID!.trim();
  if (!/^[0-9a-f]{8,32}$/i.test(leader)) return null; // a malformed secret: serve here rather than replay into nowhere
  return new Response(null, { status: 409, headers: { "fly-replay": `instance=${leader}`, "cache-control": "no-store" } });
}
