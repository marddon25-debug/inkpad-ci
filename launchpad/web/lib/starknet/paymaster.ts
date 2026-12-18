// NETWORK FEE PAID IN ANOTHER TOKEN (pure: browser and node tests).
//
// A STARKPad account pays Starknet's network fee in STRK. An account without STRK (a new one that just received
// bridged USDC; one that sold its last STRK) could do nothing. This is the fallback: AVNU's public paymaster (SNIP-29)
// submits the account's calls as a SNIP-9 "outside execution" and is repaid by ONE transfer of a token the account
// holds, appended after the calls. An account that does not exist yet is created in the same transaction.
//
// What the account signs is built HERE, never taken from the service: our own calls, then one transfer of at most a
// fixed cap of the chosen token to AVNU's forwarder, executable only by that forwarder, inside a short time window.
// The service's own typed data is accepted only when it hashes to exactly that. So the service can refuse or fail,
// but it can never add a call, change one, raise its fee past the cap, or get a signature that anyone else can use.
//
// Measured 2026-12-08 (read-only probes, no transaction): endpoint keyless with open CORS; native USDC, USDC.e, USDT,
// ETH and STRK are accepted fee tokens; the account class (Ready v0.4) is accepted undeployed ("deploy_and_invoke",
// created through the UDC at the same address); the fee transfer is the LAST call and there is no balance pre-check,
// only a simulation, so tokens the calls bring in (a swap's output, a Circle mint) can pay it.
import { hash, OutsideExecutionTypesV2, typedData } from "starknet";

export const PAYMASTER_URL = "https://starknet.paymaster.avnu.fi";
/** AVNU's forwarder on Starknet mainnet: the only address that may execute what we sign, and the fee's recipient
 *  (it keeps the real fee and returns the rest to the account). docs.avnu.fi/resources/contracts */
export const PAYMASTER_FORWARDER = "0x0127021a1b5a52d3174c2ab077c2b043c80369250d29428cee956d76ee51584f";
/** How long a signature stays usable (seconds). Short: the service executes at once. */
export const PAYMASTER_WINDOW_S = 180;

export interface GasToken { address: string; symbol: string; decimals: number; /** the most ONE transaction may pay in this token, raw: about $1 */ maxFeeRaw: bigint }
/** Fee tokens, in the order they are tried. The caps are absolute: whatever the service quotes, the signed transfer
 *  can never exceed them (the service asks for 3x its estimate and returns what it didn't use; a swap is a few cents). */
export const GAS_TOKENS: GasToken[] = [
  { address: "0x033068f6539f8e6e6b131e6b2b814e6c34a5224bc66947c47dab9dfee93b35fb", symbol: "USDC", decimals: 6, maxFeeRaw: 1_000_000n },
  { address: "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d", symbol: "STRK", decimals: 18, maxFeeRaw: 20n * 10n ** 18n },
  { address: "0x049d36570d4e46f48e99674bd3fcc84644ddd6b96f7c741b1562b82f9e004dc7", symbol: "ETH", decimals: 18, maxFeeRaw: 7n * 10n ** 14n },
  { address: "0x068f5c6a61780768455de69077e07e89787839bf8166decfbf92b645209c0fb8", symbol: "USDT", decimals: 6, maxFeeRaw: 1_000_000n },
  { address: "0x053c91253bc9682c04929ca02ed00b3e423f6710d2ee7e0d5ebb06f3ecf368a8", symbol: "USDC.e", decimals: 6, maxFeeRaw: 1_000_000n },
];

export interface PmCall { contract_address: string; entry_point: string; calldata: string[] }
export interface PmDeployment { address: string; class_hash: string; salt: string; calldata: string[]; version: 1 }

const hx = (v: bigint | number | string) => "0x" + BigInt(v).toString(16);
const TRANSFER = hash.getSelectorFromName("transfer");
const selectorOf = (entry: string) => (/^0x[0-9a-fA-F]+$/.test(entry) ? hx(entry) : hash.getSelectorFromName(entry));
const MAX_FELT = 1n << 251n;

/** The exact message the account signs: our calls, then the fee transfer. Built from our own values only. */
export function outsideTypedData(p: { calls: PmCall[]; gasToken: string; feeRaw: bigint; nonce: bigint; after: number; before: number }) {
  if (!p.calls.length) throw new Error("nothing to send");
  if (p.feeRaw <= 0n || p.feeRaw >= 1n << 128n) throw new Error("bad fee");
  return {
    types: OutsideExecutionTypesV2,
    primaryType: "OutsideExecution",
    domain: { name: "Account.execute_from_outside", version: "2", chainId: "SN_MAIN", revision: "1" },
    message: {
      Caller: hx(PAYMASTER_FORWARDER),
      Nonce: hx(p.nonce),
      "Execute After": hx(p.after),
      "Execute Before": hx(p.before),
      Calls: [
        ...p.calls.map((c) => ({ To: hx(c.contract_address), Selector: selectorOf(c.entry_point), Calldata: c.calldata.map(hx) })),
        { To: hx(p.gasToken), Selector: TRANSFER, Calldata: [hx(PAYMASTER_FORWARDER), hx(p.feeRaw), "0x0"] },
      ],
    },
  };
}

const CHANGED = "The fee service answered with a different transaction than the one asked for. Nothing was signed and nothing was sent.";
const same = (a: unknown, b: unknown) => { try { return BigInt(a as string) === BigInt(b as string); } catch { return false; } };

/**
 * Checks the service's prepared transaction against what we asked for and returns OUR OWN typed data to sign.
 * Throws unless: the kind matches (and, for a new account, the deployment is ours field for field); the time window
 * is inside ours; the fee is positive and at most the token's cap; and the service's typed data hashes to exactly the
 * message built here (our calls + one capped fee transfer to the forwarder, forwarder-only).
 */
export function verifyPrepared(prepared: unknown, w: { account: string; calls: PmCall[]; gas: GasToken; nowSec: number; deployment?: PmDeployment | null; windowSec?: number }) {
  const p = prepared as { type?: string; typed_data?: { message?: Record<string, unknown> }; deployment?: Record<string, unknown> } | null;
  const wantType = w.deployment ? "deploy_and_invoke" : "invoke";
  if (!p || p.type !== wantType || !p.typed_data?.message) throw new Error(CHANGED);
  if (w.deployment) {
    const d = p.deployment, m = w.deployment;
    const cd = Array.isArray(d?.calldata) ? (d!.calldata as unknown[]) : null;
    if (!d || !same(d.address, m.address) || !same(d.class_hash, m.class_hash) || !same(d.salt, m.salt) || !cd || cd.length !== m.calldata.length || !cd.every((x, i) => same(x, m.calldata[i]))) throw new Error(CHANGED);
    if (!same(m.address, w.account)) throw new Error(CHANGED);
  }
  const msg = p.typed_data.message;
  let nonce: bigint, after: bigint, before: bigint, fee: bigint;
  try {
    const calls = msg.Calls as { Calldata?: unknown[] }[];
    nonce = BigInt(msg.Nonce as string);
    after = BigInt(msg["Execute After"] as string);
    before = BigInt(msg["Execute Before"] as string);
    fee = BigInt(calls[calls.length - 1].Calldata![1] as string);
  } catch { throw new Error(CHANGED); }
  const win = BigInt(w.windowSec ?? PAYMASTER_WINDOW_S), now = BigInt(w.nowSec);
  if (nonce <= 0n || nonce >= MAX_FELT) throw new Error(CHANGED);
  // usable now, for at least a few seconds, and never past our window (+30 s for clock drift)
  if (after > now || before <= now + 10n || before > now + win + 30n) throw new Error(CHANGED);
  if (fee <= 0n) throw new Error(CHANGED);
  if (fee > w.gas.maxFeeRaw) throw Object.assign(new Error(`The network fee asked in ${w.gas.symbol} is above the limit this app accepts. Nothing was sent.`), { overCap: true });
  const mine = outsideTypedData({ calls: w.calls, gasToken: w.gas.address, feeRaw: fee, nonce, after: Number(after), before: Number(before) });
  let a = "", b = "";
  try { a = typedData.getMessageHash(mine as never, w.account); b = typedData.getMessageHash(p.typed_data as never, w.account); } catch { throw new Error(CHANGED); }
  if (!a || a !== b) throw new Error(CHANGED);
  return { typedData: mine, feeRaw: fee, before: Number(before) };
}

export type PmFailure =
  | { kind: "fee" } // the fee transfer itself failed: not enough of this token left after the calls
  | { kind: "calls"; reason: string } // one of OUR calls would fail on chain
  | { kind: "price" } // the fee moved above what was signed: ask again
  | { kind: "uncertain" } // sent, answer unknown
  | { kind: "service"; reason: string };

/** A paymaster error, read. `nCalls` = how many calls are ours (the fee transfer is index nCalls). */
export function classifyPaymasterError(e: unknown, nCalls: number): PmFailure {
  const base = (e as { baseError?: { code?: number; data?: unknown } })?.baseError;
  const code = Number((e as { code?: unknown })?.code ?? base?.code ?? NaN);
  let text = String((e as Error)?.message ?? e);
  try { if (base?.data !== undefined) text += " " + (typeof base.data === "string" ? base.data : JSON.stringify(base.data)); } catch { /* unreadable data */ }
  if (code === 171 || /SUBMISSION_UNCERTAIN/i.test(text)) return { kind: "uncertain" };
  if (code === 154 || /MAX_AMOUNT_TOO_LOW/i.test(text)) return { kind: "price" };
  if (code === 156 || /TRANSACTION_EXECUTION_ERROR|multicall-failed/i.test(text)) {
    // "('argent/multicall-failed'), 0x1, ('Transfer amount exceeds balance'), ..." : the index of the call that failed
    const m = /multicall-failed'\),?\s*(0x[0-9a-fA-F]+|\d+)(?:,?\s*\(?'([^']{1,90})')?/.exec(text);
    if (m && Number(BigInt(m[1])) === nCalls) return { kind: "fee" };
    return { kind: "calls", reason: m?.[2]?.trim() ?? "" };
  }
  return { kind: "service", reason: text.slice(0, 160) };
}

/** A raw amount of a fee token as text ("0.0069 USDC"): at most 6 decimals, trailing zeros dropped. */
export function gasAmountText(raw: bigint, g: GasToken): string {
  const unit = 10n ** BigInt(g.decimals);
  const frac = ((raw % unit) * 1_000_000n) / unit;
  const s = `${raw / unit}.${frac.toString().padStart(6, "0")}`.replace(/\.?0+$/, "");
  return `${raw > 0n && s === "0" ? "<0.000001" : s} ${g.symbol}`;
}
