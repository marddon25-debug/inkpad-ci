// Before a buy on Elysium: can this token be sold back to HYPE right now? Buy and sell back inside ONE eth_call
// (contracts/src/probe/RoundTripProbe.sol at a scratch address by state override, never deployed), so a KNTQ pair or a
// token whose sells revert is caught before any money moves (fork 2026-11-05: AGENT's sell leg fails, CHAMELEON 0.01
// HYPE comes back 0.0096).
import { decodeFunctionResult, encodeFunctionData, getAddress, type Address, type Hex } from "viem";
import { ROUND_TRIP_PROBE_ABI, ROUND_TRIP_PROBE_CODE } from "@/lib/generated/roundTripProbe";
import type { Caller } from "@/lib/elysium/pairRisk";

const SCRATCH: Address = "0x00000000000000000000000000000000000ba5e2";
/** A distinctive amount the probe overwrites in the sell calldata (its word's offset is found, not assumed). */
const PLACEHOLDER = 0x5e11ab1e5e11ab1en;

/** Round trip of `amountIn` HYPE through `router`: `buyCall(recipient)` / `sellCall(amount, recipient)` are the app's own
 *  router calls. Resolves { ok, back } (HYPE that came back), or { ok: false, leg } naming the leg that failed. */
export async function sellPreflight(pub: Caller, p: {
  router: Address; token: Address; amountIn: bigint;
  buyCall: (recipient: Address) => Hex; sellCall: (amount: bigint, recipient: Address) => Hex;
}): Promise<{ ok: true; back: bigint } | { ok: false; leg: "buy" | "sell" | "unknown" }> {
  const sell = p.sellCall(PLACEHOLDER, SCRATCH);
  const word = PLACEHOLDER.toString(16).padStart(64, "0");
  const at = sell.slice(2).indexOf(word);
  if (at < 0 || at % 2) return { ok: false, leg: "unknown" };
  const amountOffset = BigInt(at / 2);
  try {
    const r = await pub.call({
      to: SCRATCH, value: p.amountIn,
      data: encodeFunctionData({ abi: ROUND_TRIP_PROBE_ABI, functionName: "run", args: [getAddress(p.router), p.buyCall(SCRATCH), getAddress(p.token), sell, amountOffset] }),
      stateOverride: [{ address: SCRATCH, code: ROUND_TRIP_PROBE_CODE, balance: p.amountIn + 10n ** 18n }],
    });
    if (!r.data) return { ok: false, leg: "unknown" };
    const [, back] = decodeFunctionResult({ abi: ROUND_TRIP_PROBE_ABI, functionName: "run", data: r.data });
    return { ok: true, back };
  } catch (e) {
    const m = String((e as { shortMessage?: string; message?: string })?.shortMessage ?? (e as Error)?.message ?? "");
    return { ok: false, leg: /\bsell\b/.test(m) ? "sell" : /\bbuy\b/.test(m) ? "buy" : "unknown" };
  }
}
export const NO_SELL_ROUTE = "No way to sell this token back to HYPE right now: a test sale in simulation failed, so nothing was bought.";
