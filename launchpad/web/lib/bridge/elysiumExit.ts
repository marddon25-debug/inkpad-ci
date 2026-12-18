// What each way out of Elysium (99901) to HyperEVM (999) costs, stated before signing. Owner 2026-11-11: "for elysium to
// hyperevm, must be the cheapest way to bridge, layerzero or whatever.. find me the best".
//
// Measured live 2026-11-11 (shared notes: elysium-exit-routes.md):
//   - Relay direct is the cheapest INSTANT route at every size: 1 / 10 / 100 HYPE cost 6.7 / 6.6 / 6.7%, $50 / $500 /
//     $5,000 USDC cost 5.2 / 5.1 / 5.1% (almost all of it Relay's relayer-service fee; it priced 2.7% on 11-09 and moves
//     with exit demand). LI.FI's only HYPE path is Relay plus LI.FI's 0.25%, so it can't win for HYPE; its own USDC
//     intents ran ~0.2 points behind Relay.
//   - Not on Elysium at all: LayerZero / Stargate (no endpoint), Circle CCTP (Elysium USDC is the gateway-bridged
//     token), Across, deBridge, Gas.zip, Meson, Mayan, Symbiosis, Rhino, Squid. Hyperlane has a mailbox there but no
//     HYPE / USDC route to HyperEVM, and a messaging bridge would still need HYPE sitting on HyperEVM to pay out.
//   - The canonical exit costs only gas (~$0.004 measured: 85.5k L2 gas at 0.5 gwei + the claim at 0.1 gwei) and waits
//     the rollup's challenge period (read at runtime).
// Relay's % is flat across sizes, so one reference quote per token states it honestly; the Relay card below then quotes
// the user's exact amount. PURE (no imports): node tests load it as is.

export type ElysiumExitSymbol = "HYPE" | "USDC";

/** Reference sizes for the live cost line: 1 HYPE, 100 USDC (raw units). */
export const ELYSIUM_EXIT_REF: Record<ElysiumExitSymbol, bigint> = { HYPE: 10n ** 18n, USDC: 100_000_000n };

/** A neutral address for the reference quote when no wallet is connected (a quote only; nothing is signed). */
export const QUOTE_ONLY_USER = "0x000000000000000000000000000000000000dEaD";

/** The native exit's network cost, in words (measured ~$0.004 for HYPE; a USDC gateway exit is a little more gas). */
export const NATIVE_EXIT_COST = "gas only, under $0.01";

/** Cost of a same-token transfer in percent: (in - out) / in. Negative when the solver pays a bonus. null when unusable. */
export function exitCostPct(inRaw: bigint, outRaw: bigint): number | null {
  if (inRaw <= 0n || outRaw < 0n) return null;
  // basis points of a basis point (1e-6) so a bigint stays exact, then one division
  const ppm = ((inRaw - outRaw) * 1_000_000n) / inRaw;
  return Number(ppm) / 10_000;
}

/** "6.7%", "0.4%", "under 0.1%", "a 0.9% bonus"; "-" while unknown. */
export function costLabel(pct: number | null): string {
  if (pct === null || !Number.isFinite(pct)) return "-";
  if (pct < 0) return `a ${Math.abs(pct).toFixed(1)}% bonus`;
  if (pct < 0.1) return "under 0.1%";
  return `${pct.toFixed(1)}%`;
}

/** The Instant option's one-line note. */
export function instantNote(pct: number | null): string {
  return pct === null ? "Seconds · Relay's own fee, shown below · UniPad adds none" : `Seconds · Relay's own fee ${costLabel(pct)} now · UniPad adds none`;
}

/** What waiting for the free exit saves, in plain numbers ("per 10 HYPE" / "per 1,000 USDC"); null when it isn't worth saying. */
export function waitSaves(pct: number | null, symbol: ElysiumExitSymbol, waitLabel: string): string | null {
  if (pct === null || !Number.isFinite(pct) || pct < 0.5) return null;
  const per = symbol === "HYPE" ? 10 : 1000;
  const saved = (pct / 100) * per;
  const amount = symbol === "HYPE" ? `${saved.toFixed(2)} HYPE per 10 HYPE` : `${saved.toFixed(0)} USDC per 1,000 USDC`;
  return `Instant costs ${costLabel(pct)} right now. Waiting ${waitLabel} with Elysium's own bridge costs ${NATIVE_EXIT_COST}: it saves about ${amount}.`;
}
