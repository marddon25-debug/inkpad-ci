// LI.FI, asked from the visitor's browser: 75 questions in two hours for one address, so only when it is wanted (race.ts
// counts them). It keeps 0.25%. What goes to its contract always begins with the same block: which bridge, which coin, how
// much at least, to whom, on which chain. Behind it stands what the bridge itself is told, and that can be read to the end for
// two of them: Across, and Circle's own way for USDC (named Polymer here). LI.FI is asked for these two only. The others are
// told no more than the number of an order kept elsewhere, which could be anybody's, or want ETH on top of the amount.
import { decodeAbiParameters, parseAbiParameters } from "viem";
import { chainOf, coinOf, covers, isNative, sameAddr } from "./chains";
import { isAddr, isBusy, isHex, low20, num, obj, plainName, refuse, units } from "./read";
import { keyOf, type Ask, type Hex, type Refusal, type Route } from "./types";

export const LIFI_API = "https://li.quest/v1";
const BLOCK = "struct BridgeData { bytes32 transactionId; string bridge; string integrator; address referrer; address sendingAssetId; address receiver; uint256 minAmount; uint256 destinationChainId; bool hasSourceSwaps; bool hasDestinationCall; }";
const SWAP = "struct SwapData { address callTo; address approveTo; address sendingAssetId; address receivingAssetId; uint256 fromAmount; bytes callData; bool requiresDeposit; }";
const PLAIN_ARGS = parseAbiParameters(["BridgeData b", BLOCK]), SWAP_ARGS = parseAbiParameters(["BridgeData b, SwapData[] s", BLOCK, SWAP]);
const ACROSS = "struct AcrossData { bytes32 receiver; bytes32 refund; bytes32 input; bytes32 output; uint256 amount; uint128 share; bytes32 relayer; uint32 quoted; uint32 deadline; uint32 exclusivity; bytes message; }";
const CIRCLE = "struct CircleData { uint256 fee; uint256 most; bytes32 other; bytes32 account; uint32 finality; address refund; bytes hook; }";
/** The calls that are read, each with a step before (LI.FI's own share, or a trade) and without one. */
const TOLD = {
  "0xa1f1ce43": parseAbiParameters(["BridgeData b, AcrossData x", BLOCK, ACROSS]), "0x1794958f": parseAbiParameters(["BridgeData b, SwapData[] s, AcrossData x", BLOCK, SWAP, ACROSS]),
  "0xf434d6ca": parseAbiParameters(["BridgeData b, CircleData x", BLOCK, CIRCLE]), "0x17917a4e": parseAbiParameters(["BridgeData b, SwapData[] s, CircleData x", BLOCK, SWAP, CIRCLE]),
} as const;
const READABLE = ["across", "polymer", "polymerStandard"];

export const lifiServes = (a: Ask): boolean => !!chainOf(a.from)?.lifi && !!chainOf(a.to)?.lifi;
export function lifiUrl(a: Ask): string {
  const q = new URLSearchParams({
    fromChain: String(a.from), toChain: String(a.to), fromToken: a.coin, toToken: a.get, fromAmount: String(a.amount), fromAddress: a.owner, toAddress: a.recipient,
    slippage: "0.005", order: "FASTEST",
  });
  for (const name of READABLE) q.append("allowBridges", name);
  return `${LIFI_API}/quote?${q}`;
}

/** What the bridge behind LI.FI is told: the least that arrives, or in words what is wrong with it. */
function told(a: Ask, data: Hex, sends: string, sure: bigint): bigint | string {
  const what = data.slice(0, 10).toLowerCase(), rest: Hex = `0x${data.slice(10)}`, here = chainOf(a.from)!, there = chainOf(a.to)!;
  if (what === "0xa1f1ce43" || what === "0x1794958f") {
    const x = what === "0xa1f1ce43" ? decodeAbiParameters(TOLD[what], rest)[1] : decodeAbiParameters(TOLD[what], rest)[2];
    if (!sameAddr(low20(x.receiver), a.recipient) || x.message !== "0x") return "another recipient";
    if (!sameAddr(low20(x.refund), a.owner)) return "a refund would go to somebody else";
    if (!sameAddr(low20(x.input), isNative(sends) ? here.wrapped : sends)) return "another coin is sent";
    // (the pool pays wrapped ETH out as ETH: somebody who asked for the wrapped coin would not get it)
    if (!sameAddr(low20(x.output), isNative(a.get) ? there.wrapped : a.get) || (!isNative(a.get) && sameAddr(a.get, there.wrapped))) return "another coin arrives";
    // with a step before, the bridge is told a share of what that step brings
    const least = what === "0xa1f1ce43" ? x.amount : (sure * x.share) / 10n ** 18n;
    return covers(a.from, low20(x.input), sure, a.to, low20(x.output), least) ? least : "less goes in than should arrive";
  }
  if (what === "0xf434d6ca" || what === "0x17917a4e") {
    const x = what === "0xf434d6ca" ? decodeAbiParameters(TOLD[what], rest)[1] : decodeAbiParameters(TOLD[what], rest)[2], from = coinOf(a.from, sends), to = coinOf(a.to, a.get);
    if (from?.symbol !== "USDC" || to?.symbol !== "USDC" || from.decimals !== 6 || to.decimals !== 6) return "another coin arrives";
    if (!/^0x0{64}$/.test(x.other) || !/^0x0{64}$/.test(x.account) || x.hook !== "0x") return "another recipient";
    if (!sameAddr(x.refund, a.owner)) return "a refund would go to somebody else";
    return sure - x.fee - x.most;
  }
  return "a transaction we do not know";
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
    const out = units(e.toAmount), said = units(e.toAmountMin), sec = num(e.executionDuration), least = told(a, data, x.sendingAssetId, x.minAmount);
    if (typeof least === "string") return no(least);
    if (!out || !said || least <= 0n) return no("nothing arrives");
    // the least is read out of the transaction; the words around it may be off by the bridge's own small change, not by more
    if (least < said - said / 1000n || out < least || out > least + (least * 5n) / 100n) return no("an odd figure");
    const inUsd = num(e.fromAmountUSD), outUsd = num(e.toAmountUSD), gas = units(t.gasLimit), name = plainName(obj(b.toolDetails).name ?? b.tool).replace(/V\d$/, "");
    return {
      by: "lifi", via: name && name !== "Relay" ? `LI.FI, ${name}` : "LI.FI", key: keyOf(a), out, least, seconds: sec !== null && sec >= 0 ? Math.max(1, sec) : 600,
      tx: { to, data, value }, spender: native ? null : to, gas: gas && gas > 21_000n ? gas : null,
      feeUsd: inUsd !== null && outUsd !== null ? inUsd - outUsd : null, ref: null, mark: x.transactionId, till: null,
    };
  } catch { return no("it does not read"); }
}
