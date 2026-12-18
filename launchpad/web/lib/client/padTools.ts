// The bundler for ONE token, in the browser: the bundler of the pad that launched it (lib/padTools.ts).
// On a chain with no pad switch this is the chain's bundler and costs no read at all.
import type { LaunchpadChain } from "@/lib/chains";
import { hasReplacedPadTools, toolsForPad } from "@/lib/padTools";

export async function bundlerForToken(cfg: LaunchpadChain, token: string): Promise<string> {
  if (!hasReplacedPadTools(cfg)) return (cfg.contracts.bundler ?? "").trim();
  const { tokenPad } = await import("@/lib/client/tokenPad");
  const owner = await tokenPad(cfg, token);
  if (!owner) throw new Error("Could not tell which launchpad this token belongs to, so its bundler is unknown. Try again.");
  const b = toolsForPad(cfg, owner.wiring.pad).bundler;
  if (!b) throw new Error("This token was launched on an earlier launchpad that has no bundler on record.");
  return b;
}
