/** WHICH BUNDLER AND WHICH PRESALE VAULT SERVE A TOKEN. Both contracts are bound to ONE launchpad for ever
 *  (`LaunchBundler.pad`, `PresaleVault.launchpad` are immutable), so a token must be bundled through the bundler of
 *  the pad that launched it, exactly as it is traded through that pad's router (lib/padWiring.ts).
 *
 *  The chain config names the CURRENT pad's bundler and vault. A pad switch (lib/padNext.ts) writes the replaced
 *  pad's pair under `contracts.padTools`. A pad with no entry has NO known bundler or vault: the answer is "" (the
 *  feature is unavailable for that token), never another pad's address, which would revert on-chain.
 *
 *  Pure and isomorphic. With no `padTools` (every chain today) the current pad's values come back unchanged. */
export interface PadToolsChain {
  contracts: { launchpad: string; bundler?: string; presaleVault?: string; padTools?: Record<string, { bundler?: string; presaleVault?: string }> };
}
export interface PadTools { bundler: string; presaleVault: string }

const ADDR = /^0x[0-9a-fA-F]{40}$/;
const clean = (a: string | undefined) => { const t = (a ?? "").trim(); return ADDR.test(t) && !/^0x0{40}$/.test(t) ? t : ""; };

/** True when this chain has had a pad switch, i.e. when a token's pad must be looked up before naming a tool. */
export const hasReplacedPadTools = (c: PadToolsChain): boolean => !!c.contracts.padTools && Object.keys(c.contracts.padTools).length > 0;

export function toolsForPad(c: PadToolsChain, pad: string | null | undefined): PadTools {
  const current = { bundler: clean(c.contracts.bundler), presaleVault: clean(c.contracts.presaleVault) };
  // No pad named (the token's pad could not be told) on a chain with a single generation: the chain's own.
  if (!pad) return hasReplacedPadTools(c) ? { bundler: "", presaleVault: "" } : current;
  if (pad.trim().toLowerCase() === c.contracts.launchpad.trim().toLowerCase()) return current;
  const t = c.contracts.padTools?.[pad.trim().toLowerCase()];
  return { bundler: clean(t?.bundler), presaleVault: clean(t?.presaleVault) };
}
