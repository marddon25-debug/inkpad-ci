// Across, asked straight from the visitor's browser: no key, no fee of ours. Its answer is a transaction; everything that
// matters is read out of that transaction and not out of the words around it.
//
// Three shapes were seen (2026-12-22): the chain's own coin through Across's front contract, a coin put straight into the
// chain's pool, and a coin that is changed first (then the pool is told to pay a helper on the other chain, with the list of
// what the helper does: unwrap, and hand everything to the recipient). Any other shape is refused.
import { decodeAbiParameters, parseAbiParameters } from "viem";
import { acrossFront, chainOf, covers, isNative, sameAddr, NATIVE, type Addr } from "./chains";
import { isAddr, isBusy, isHex, low20, num, obj, refuse, units } from "./read";
import { keyOf, type Ask, type Hex, type Refusal, type Route } from "./types";

export const ACROSS_API = "https://app.across.to/api";
export const ACROSS_NATIVE = "0x609ea081", ACROSS_DEPOSIT = "0xad5425c6", ACROSS_SWAP = "0x110560ad";
const NATIVE_ARGS = parseAbiParameters("address spokePool, address depositor, bytes32 recipient, address inputToken, uint256 inputAmount, bytes32 outputToken, uint256 outputAmount, uint256 destinationChainId, bytes32 exclusiveRelayer, uint32 quoteTimestamp, uint32 fillDeadline, uint32 exclusivityParameter, bytes message");
const DEPOSIT_ARGS = parseAbiParameters("bytes32 depositor, bytes32 recipient, bytes32 inputToken, bytes32 outputToken, uint256 inputAmount, uint256 outputAmount, uint256 destinationChainId, bytes32 exclusiveRelayer, uint32 quoteTimestamp, uint32 fillDeadline, uint32 exclusivityParameter, bytes message");
const SWAP_ARGS = parseAbiParameters([
  "SwapAndDepositData d",
  "struct Fees { uint256 amount; address recipient; }",
  "struct BaseDepositData { address inputToken; bytes32 outputToken; uint256 outputAmount; address depositor; bytes32 recipient; uint256 destinationChainId; bytes32 exclusiveRelayer; uint32 quoteTimestamp; uint32 fillDeadline; uint32 exclusivityParameter; bytes message; }",
  "struct SwapAndDepositData { Fees submissionFees; BaseDepositData depositData; address swapToken; address exchange; uint8 transferType; uint256 swapTokenAmount; uint256 minExpectedInputTokenAmount; bytes routerCalldata; bool enableProportionalAdjustment; address spokePool; uint256 nonce; }",
]);
const MESSAGE = parseAbiParameters(["Instructions i", "struct Call { address target; bytes callData; uint256 value; }", "struct Instructions { Call[] calls; address fallbackRecipient; }"]);
const DRAIN = "0xef8738d3", DRAIN_ARGS = parseAbiParameters("address token, address destination");
const WITH_BALANCE = "0xc41e8295", WITH_BALANCE_ARGS = parseAbiParameters(["address target, bytes callData, uint256 value, Replacement[] replacement", "struct Replacement { address token; uint256 offset; }"]);
const UNWRAP = "0x2e1a7d4d";
/** Across notes a swap here. It is told figures only: no coin and no permission goes to it. */
const NOTEBOOK: Addr = "0xBF75133b48b0a42AB9374027902E83C5E2949034", NOTE = "0xd836083e";

export const acrossServes = (a: Ask): boolean => !!chainOf(a.from)?.across && !!chainOf(a.to)?.across;
export function acrossUrl(a: Ask): string {
  const q = new URLSearchParams({
    tradeType: "exactInput", amount: String(a.amount), inputToken: a.coin, originChainId: String(a.from), outputToken: a.get, destinationChainId: String(a.to),
    depositor: a.owner, recipient: a.recipient, refundAddress: a.owner, refundOnOrigin: "true",
  });
  return `${ACROSS_API}/swap/approval?${q}`;
}

/** What the deposit says, whichever way it is written. */
interface Deposit { pool: Addr | null; depositor: Addr | null; recipient: Addr | null; input: Addr | null; output: Addr | null; paid: bigint; out: bigint; to: bigint; quoted: number; deadline: number; message: Hex }
const args = (data: Hex): Hex => `0x${data.slice(10)}`;

function readDeposit(to: Addr, data: Hex): { d: Deposit; swapped: { coin: Addr; amount: bigint; feeToOthers: bigint } | null } | null {
  switch (data.slice(0, 10).toLowerCase()) {
    case ACROSS_NATIVE: {
      const [pool, depositor, recipient, input, paid, output, out, dest, , quoted, deadline, , message] = decodeAbiParameters(NATIVE_ARGS, args(data));
      return { d: { pool, depositor, recipient: low20(recipient), input, output: low20(output), paid, out, to: dest, quoted, deadline, message }, swapped: null };
    }
    case ACROSS_DEPOSIT: {
      const [depositor, recipient, input, output, paid, out, dest, , quoted, deadline, , message] = decodeAbiParameters(DEPOSIT_ARGS, args(data));
      return { d: { pool: to, depositor: low20(depositor), recipient: low20(recipient), input: low20(input), output: low20(output), paid, out, to: dest, quoted, deadline, message }, swapped: null };
    }
    case ACROSS_SWAP: {
      const [x] = decodeAbiParameters(SWAP_ARGS, args(data)), y = x.depositData;
      return {
        d: { pool: x.spokePool, depositor: y.depositor, recipient: low20(y.recipient), input: y.inputToken, output: low20(y.outputToken), paid: x.minExpectedInputTokenAmount, out: y.outputAmount, to: y.destinationChainId, quoted: y.quoteTimestamp, deadline: y.fillDeadline, message: y.message },
        swapped: { coin: x.swapToken, amount: x.swapTokenAmount, feeToOthers: x.submissionFees.amount },
      };
    }
    default: return null;
  }
}

/** Who ends up with the money on the other chain. "" = the recipient, and nobody else; otherwise what is wrong. */
function lands(a: Ask, d: Deposit): string {
  const there = chainOf(a.to)!, wants = isNative(a.get) ? there.wrapped : a.get;
  if (!sameAddr(d.output, wants)) return "another coin arrives";
  if (d.message === "0x") {
    if (!sameAddr(d.recipient, a.recipient)) return "another recipient";
    // (the pool pays wrapped ETH out as ETH: somebody who asked for the wrapped coin would not get it)
    return isNative(a.get) || !sameAddr(a.get, there.wrapped) ? "" : "arrives unwrapped";
  }
  const helper = there.across?.handler;
  if (!helper || !sameAddr(d.recipient, helper)) return "another recipient";
  const [{ calls, fallbackRecipient }] = decodeAbiParameters(MESSAGE, d.message);
  if (!sameAddr(fallbackRecipient, NATIVE) && !sameAddr(fallbackRecipient, a.recipient)) return "another fallback";
  // the coin the pool pays has to leave the helper as a whole: what stays in it belongs to whoever comes next
  let inside: Addr = wants, paid = false;
  for (const c of calls) {
    const what = c.callData.slice(0, 10).toLowerCase();
    if (c.value !== 0n) return "money leaves on the way";
    if (sameAddr(c.target, NOTEBOOK) && what === NOTE) continue;
    if (!sameAddr(c.target, helper)) return "a call to a contract we do not know";
    if (what === DRAIN) {
      const [coin, who] = decodeAbiParameters(DRAIN_ARGS, args(c.callData));
      if (!sameAddr(who, a.recipient)) return "another recipient";
      if (sameAddr(coin, inside)) { if (!sameAddr(coin, a.get)) return "it arrives in another form"; paid = true; }
    } else if (what === WITH_BALANCE) {
      const [target, inner, value, replacement] = decodeAbiParameters(WITH_BALANCE_ARGS, args(c.callData));
      if (!sameAddr(target, there.wrapped) || inner.slice(0, 10).toLowerCase() !== UNWRAP || value !== 0n) return "a step we do not know";
      // (its amount is filled in on the way with all the helper holds: one place, right behind the name of the call)
      if (inner.length !== 74 || replacement.length !== 1 || !sameAddr(replacement[0].token, there.wrapped) || replacement[0].offset !== 4n) return "not all of it is unwrapped";
      if (sameAddr(inside, there.wrapped)) inside = NATIVE;
    } else return "a step we do not know";
  }
  return paid ? "" : "nothing is handed to the recipient";
}

export function readAcross(a: Ask, status: number, body: unknown): Route | Refusal {
  const b = obj(body), no = (note: string) => refuse("across", a, "bad", note);
  if (isBusy(status)) return refuse("across", a, "busy");
  if (status !== 200) {
    const code = String(b.code ?? ""), text = String(b.message ?? "");
    if (/TOO_LOW/.test(code)) return refuse("across", a, "small");
    if (/TOO_HIGH/.test(code)) {
      const m = /Max amount is ([0-9]+)(?:\.([0-9]+))?/.exec(text), dec = chainOf(a.from)?.coins.find((c) => sameAddr(c.address, a.coin))?.decimals ?? 18;
      return refuse("across", a, "large", "", m ? BigInt(m[1]) * 10n ** BigInt(dec) + BigInt((m[2] ?? "").slice(0, dec).padEnd(dec, "0") || "0") : undefined);
    }
    return refuse("across", a, /UPSTREAM|TIMEOUT|RATE/.test(code) ? "busy" : "none");
  }
  const t = obj(b.swapTx), here = chainOf(a.from)!, native = isNative(a.coin);
  const to = t.to, data = t.data, value = t.value === undefined ? 0n : units(t.value);
  if (!isAddr(to) || !isHex(data) || value === null) return no("no transaction");
  if (num(t.chainId) !== a.from) return no("another chain");
  if (value !== (native ? a.amount : 0n)) return no("another amount");
  try {
    const r = readDeposit(to, data);
    if (!r) return no("a transaction we do not know");
    const { d, swapped } = r, direct = data.slice(0, 10).toLowerCase() === ACROSS_DEPOSIT;
    if (direct ? !sameAddr(to, here.across?.pool) : !acrossFront(a.from).some((x) => sameAddr(x, to))) return no("another contract");
    if (!sameAddr(d.pool, here.across?.pool)) return no("another pool");
    if (!sameAddr(d.depositor, a.owner)) return no("a refund would go to somebody else");
    if (d.to !== BigInt(a.to)) return no("it goes to another chain");
    if (swapped) {
      if (!sameAddr(swapped.coin, native ? here.wrapped : a.coin) || swapped.amount !== a.amount || swapped.feeToOthers !== 0n) return no("another amount");
      // the contract promises only that so much of the pool's coin comes out of the change: that has to pay for what should arrive
      if (!covers(a.from, d.input, d.paid, a.to, d.output, d.out)) return no("less goes in than should arrive");
    } else if (!sameAddr(d.input, native ? here.wrapped : a.coin) || d.paid !== a.amount) return no("another amount");
    const wrong = lands(a, d);
    if (wrong) return no(wrong);
    if (d.out <= 0n) return no("nothing arrives");
    // a swap brings what it brings, at least `d.out`; more than 3% over that is not a figure to show
    const said = units(b.expectedOutputAmount), out = swapped && said !== null && said > d.out ? said : d.out;
    if (out > d.out + (d.out * 3n) / 100n) return no("an odd figure");
    const seconds = num(b.expectedFillTime), gas = units(t.gas), fee = num(obj(obj(b.fees).total).amountUsd);
    return {
      by: "across", via: "Across", key: keyOf(a), out, least: d.out, seconds: seconds !== null && seconds > 0 ? seconds : 5,
      tx: { to, data, value }, spender: native ? null : to, gas: gas && gas > 21_000n ? gas : null, feeUsd: fee, ref: null,
      mark: `0x${d.quoted.toString(16).padStart(8, "0")}${d.deadline.toString(16).padStart(8, "0")}`, till: d.deadline,
    };
  } catch { return no("it does not read"); }
}
