// What a wallet can spend here. Pure, no imports. Tested in scripts/inkpad-onestep.test.mjs.

/** ETH a wallet keeps for the network's fee: four times today's price for one trade, between 0.00002 and 0.001 ETH.
 *  (Measured on Ink on 2026-12-22: a trade costs 0.0000004 to 0.000005 ETH. The shared box keeps 0.001 ETH, which left a
 *  small wallet with nothing to spend.) */
export function gasRoom(gasPrice: bigint): bigint {
  const want = gasPrice * 350_000n * 4n, low = 2n * 10n ** 13n, high = 10n ** 15n;
  return want < low ? low : want > high ? high : want;
}

/** A typed amount in the coin's smallest unit, digits beyond it dropped; null when it is not a number yet. */
export function unitsOf(text: string, decimals: number): bigint | null {
  const m = /^(\d+)(?:\.(\d*))?$/.exec(text.trim());
  return m ? BigInt(m[1]) * 10n ** BigInt(decimals) + BigInt((m[2] ?? "").slice(0, decimals).padEnd(decimals, "0") || "0") : null;
}

/** Whether more is typed than the wallet holds. `held` null = not read, and then nothing is claimed. A sell is given a
 *  hair (1 in 10,000): "Max" is written with fewer digits than the balance has, and is cut to the balance when it is sent. */
export function tooMuch(text: string, held: bigint | null, decimals: number, side: "buy" | "sell"): boolean {
  const want = unitsOf(text, decimals);
  return held !== null && want !== null && want > 0n && want > held + (side === "sell" ? held / 10_000n : 0n);
}
