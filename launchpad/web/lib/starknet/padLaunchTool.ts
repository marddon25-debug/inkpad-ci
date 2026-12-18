// StarkTools launch tools (components/starknet/starktools/PadLaunchTool.tsx, ExtLaunchTool.tsx): the small pure helpers
// both share. No imports, so node:test loads it directly (scripts/starknet-ext-launch.test.mjs).

/** Same Starknet address, any padding or case; false for anything unparseable or empty. */
export function sameWallet(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  try { return BigInt(a) === BigInt(b); } catch { return false; }
}

const fmt18 = (raw: bigint) => {
  const s = raw.toString().padStart(19, "0");
  const frac = s.slice(-18).replace(/0+$/, "");
  return s.slice(0, -18) + (frac ? "." + frac : "");
};

/** `total` STRK (a plain decimal, up to 18 places) split evenly over `wallets`, the remainder on the last one, as
 *  exact decimal strings; null when the amount isn't a positive plain number or there are no wallets. */
export function evenSplit(total: string, wallets: string[]): { to: string; strk: string }[] | null {
  const m = /^(\d{1,9})(?:\.(\d{1,18}))?$/.exec(String(total).trim());
  if (!m || !wallets.length) return null;
  const raw = BigInt(m[1] + (m[2] ?? "").padEnd(18, "0"));
  if (raw <= 0n) return null;
  const n = BigInt(wallets.length);
  const per = raw / n;
  if (per <= 0n) return null;
  return wallets.map((to, i) => ({ to, strk: fmt18(i === wallets.length - 1 ? raw - per * (n - 1n) : per) }));
}
