// LI.FI, asked from the visitor's browser: 75 questions in two hours for one address, so only when it is wanted (race.ts
// counts them). It keeps 0.25%. What goes to its contract always begins with the same block: which bridge, which coin, how
// much, to whom, on which chain. That block is read; the least that arrives is only in its answer, not in the transaction.
import { decodeAbiParameters, parseAbiParameters } from "viem";
import { chainOf, isNative, sameAddr } from "./chains";
import { isAddr, isBusy, isHex, num, obj, plainName, refuse, units } from "./read";
import { keyOf, type Ask, type Hex, type Refusal, type Route } from "./types";

export const LIFI_API = "https://li.quest/v1";
const BLOCK = "struct BridgeData { bytes32 transactionId; string bridge; string integrator; address referrer; address sendingAssetId; address receiver; uint256 minAmount; uint256 destinationChainId; bool hasSourceSwaps; bool hasDestinationCall; }";
const SWAP = "struct SwapData { address callTo; address approveTo; address sendingAssetId; address receivingAssetId; uint256 fromAmount; bytes callData; bool requiresDeposit; }";
const PLAIN_ARGS = parseAbiParameters(["BridgeData b", BLOCK]), SWAP_ARGS = parseAbiParameters(["BridgeData b, SwapData[] s", BLOCK, SWAP]);

export const lifiServes = (a: Ask): boolean => !!chainOf(a.from)?.lifi && !!chainOf(a.to)?.lifi;
export function lifiUrl(a: Ask): string {
  const q = new URLSearchParams({
    fromChain: String(a.from), toChain: String(a.to), fromToken: a.coin, toToken: a.get, fromAmount: String(a.amount), fromAddress: a.owner, toAddress: a.recipient,
    slippage: "0.005", order: "FASTEST",
  });
  return `${LIFI_API}/quote?${q}`;
}

export function readLifi(a: Ask, status: number, body: unknown): Route | Refusal {
  const b = obj(body), no = (note: string) => refuse("lifi", a, "bad", note);
  if (isBusy(status)) return refuse("lifi", a, "busy");
  if (status !== 200) {
    const text = JSON.stringify(b.errors ?? "").slice(0, 20_000);
    return refuse("lifi", a, /AMOUNT_TOO_LOW/.test(text) ? "small" : /AMOUNT_TOO_HIGH/.test(text) ? "large" : "none");
  }
  const t = obj(b.transactionRequest), e = obj(b.estimate), here = chainOf(a.from)!, native = isNative(a.coin);
  const to = t.to, data = t.data, value = units(t.value ?? "0x0");
  if (!isAddr(to) || !isHex(data) || value === null) return no("no transaction");
  if (num(t.chainId) !== a.from) return no("another chain");
  if (!sameAddr(to, here.lifi)) return no("another contract");
  if (value !== (native ? a.amount : 0n)) return no("another amount");
  try {
    const rest: Hex = `0x${data.slice(10)}`, [x] = decodeAbiParameters(PLAIN_ARGS, rest);
    if (!sameAddr(x.receiver, a.recipient) || x.hasDestinationCall) return no("another recipient");
    if (x.destinationChainId !== BigInt(a.to)) return no("it goes to another chain");
    if (x.integrator && x.integrator !== "lifi-api") return no("a fee we did not ask for");
    // what it takes out of the wallet: this coin, this amount
    if (x.hasSourceSwaps) {
      const [, swaps] = decodeAbiParameters(SWAP_ARGS, rest), taken = swaps.filter((s) => s.requiresDeposit);
      if (!taken.length || !taken.every((s) => sameAddr(s.sendingAssetId, a.coin)) || taken.reduce((n, s) => n + s.fromAmount, 0n) !== a.amount) return no("another amount");
    } else if (!sameAddr(x.sendingAssetId, a.coin) || x.minAmount !== a.amount) return no("another amount");
    const out = units(e.toAmount), least = units(e.toAmountMin), sec = num(e.executionDuration);
    if (!out || !least) return no("nothing arrives");
    if (out < least || out > least + (least * 5n) / 100n) return no("an odd figure");
    const inUsd = num(e.fromAmountUSD), outUsd = num(e.toAmountUSD), gas = units(t.gasLimit), name = plainName(obj(b.toolDetails).name ?? b.tool).replace(/V\d$/, "");
    return {
      by: "lifi", via: name && name !== "Relay" ? `LI.FI, ${name}` : "LI.FI", key: keyOf(a), out, least, seconds: sec !== null && sec >= 0 ? Math.max(1, sec) : 600,
      tx: { to, data, value }, spender: native ? null : to, gas: gas && gas > 21_000n ? gas : null,
      feeUsd: inUsd !== null && outUsd !== null ? inUsd - outUsd : null, ref: null, mark: x.transactionId, till: null,
    };
  } catch { return no("it does not read"); }
}
