// WHO IS "THE DEV" OF A LAUNCH - the shared, pure half (client + server, no I/O, no path aliases).
//
// Dev = the launch's creator address PLUS every wallet the creator funded in the launch
// transaction (bundle legs and launch allocations): the recipients of the token's transfers in that
// tx, minus the pad's own plumbing (pad, router, locker, vault, pool, token, zero/dead) and the
// platform's fee wallets. On Starknet the registry's non-fee allocations stand in for the launch-tx
// scan; on Sui/Aptos/NEAR/Stellar only the creator is known (`linkedRead: false`).
//
// The server resolves it (lib/server/devWallets.ts devWalletsFor, served at
// GET /api/dev-wallets?chain=&address=); the token stats use it for the "Dev sold" flag and the
// chart marks dev trades with it. STABLE API: DevWallets, devSet, isDev, canonical,
// linkedFromLaunchTransfers. Extend with optional fields only.

export interface DevWallets {
  chain: string;
  token: string;
  /** The launch creator, as the chain records it. */
  creator: string;
  /** Wallets the creator funded in the launch transaction (canonical, see `canonical`). */
  linked: string[];
  /** False when the launch transaction could not be read (or this network has no such scan):
   *  `linked` is then empty and only the creator is known to be the dev. */
  linkedRead: boolean;
  /** How `linked` was found ("launch tx", "registry allocations", "creator only"). */
  source: string;
}

/** Lowercase; a 0x hex value with leading zeros stripped, so a padded Starknet felt, an unpadded
 *  one and an EVM address in any case compare equal to themselves. */
export function canonical(a: string): string {
  const s = String(a ?? "").trim().toLowerCase();
  if (/^0x[0-9a-f]+$/.test(s)) return "0x" + (s.slice(2).replace(/^0+/, "") || "0");
  return s;
}

/** Every dev address, canonical. */
export function devSet(d: Pick<DevWallets, "creator" | "linked"> | null | undefined): Set<string> {
  if (!d) return new Set();
  return new Set([canonical(d.creator), ...d.linked.map(canonical)].filter((a) => a && a !== "0x0"));
}

/** Is `addr` (a trader, a holder) one of the dev wallets? Pass a `devSet` for hot loops. */
export function isDev(d: Pick<DevWallets, "creator" | "linked"> | ReadonlySet<string> | null | undefined, addr: string): boolean {
  if (!d || !addr) return false;
  const set = d instanceof Set ? d : devSet(d as Pick<DevWallets, "creator" | "linked">);
  return set.has(canonical(addr));
}

const DEAD = canonical("0x000000000000000000000000000000000000dead");

/** The non-infrastructure recipients of the token's transfers in the launch tx, minus the creator. */
export function linkedFromLaunchTransfers(
  transfers: readonly { from: string; to: string }[],
  creator: string,
  system: ReadonlySet<string>,
): string[] {
  const sys = new Set([...system].map(canonical));
  const me = canonical(creator);
  const out = new Set<string>();
  for (const t of transfers) {
    const to = canonical(t.to);
    if (!to || to === "0x0" || to === DEAD) continue;
    if (to === me || sys.has(to)) continue;
    out.add(to);
  }
  return [...out];
}
