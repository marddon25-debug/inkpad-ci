// Relay, asked straight from the visitor's browser: no key, no fee of ours. (The site's own server also asks Relay, but does
// not hand on the order itself, and without the order nobody can tell who would be paid.) Relay ends questions without a key
// on 2027-02-23: from then on it simply has no answer here, and the other bridges carry on.
//
// Its deposit carries nothing but a number, and that number is the hash of the whole order: who gets what, how much at least,
// on which chain. So the order is hashed again here and must give the number in the transaction. (The hashing is the one of
// Relay's published kit, @relay-protocol/settlement-sdk 0.0.165, checked against its answers.)
import { decodeAbiParameters, hashStruct, parseAbiParameters } from "viem";
import { chainOf, isNative, sameAddr } from "./chains";
import { isAddr, isBusy, isHash, isHex, num, obj, refuse, units } from "./read";
import { keyOf, type Ask, type Hex, type Refusal, type Route } from "./types";

export const RELAY_API = "https://api.relay.link";
export const RELAY_NATIVE = "0x49290c1c", RELAY_COIN = "0xe8017952";
const NATIVE_ARGS = parseAbiParameters("address depositor, bytes32 id"), COIN_ARGS = parseAbiParameters("address depositor, address token, uint256 amount, bytes32 id");
/** Relay's own names for the chains, as its orders carry them. */
export const RELAY_NAME: Record<number, string> = {
  57073: "ink", 1: "ethereum", 8453: "base", 42161: "arbitrum", 10: "optimism", 130: "unichain", 137: "polygon", 56: "bnb", 4663: "robinhood", 43114: "avalanche",
  480: "worldchain", 59144: "linea", 324: "zksync", 4326: "megaeth", 143: "monad", 999: "hyperevm", 9745: "plasma",
};
const fields = (s: string) => s.split(", ").map((x) => { const [type, name] = x.split(" "); return { name, type }; });
const ORDER = {
  Order: fields("string version, string solverChainId, address solver, uint256 salt, Input[] inputs, Output output, Fee[] fees"),
  Input: fields("InputPayment payment, InputRefund[] refunds"),
  InputPayment: fields("string chainId, bytes currency, uint256 amount, uint256 weight"),
  InputRefund: fields("string chainId, bytes recipient, bytes currency, uint256 minimumAmount, uint32 deadline, bytes extraData"),
  Output: fields("string chainId, OutputPayment[] payments, uint32 deadline, bytes[] calls, bytes extraData"),
  OutputPayment: fields("bytes recipient, bytes currency, uint256 minimumAmount, uint256 expectedAmount"),
  Fee: fields("string recipientChainId, bytes recipient, string currencyChainId, bytes currency, uint256 amount"),
};
const lower = (x: unknown): unknown => (Array.isArray(x) ? x.map(lower) : x && typeof x === "object" ? Object.fromEntries(Object.entries(x).map(([k, v]) => [k, lower(v)])) : typeof x === "string" && /^0x[0-9a-fA-F]*$/.test(x) ? x.toLowerCase() : x);
export const orderId = (order: unknown): Hex => hashStruct({ types: ORDER, primaryType: "Order", data: lower(order) as never });

export const relayServes = (a: Ask): boolean => !!chainOf(a.from)?.relay && !!chainOf(a.to)?.relay;
export const RELAY_URL = `${RELAY_API}/quote`;
export const relayBody = (a: Ask, looseBps: number) => ({
  user: a.owner, recipient: a.recipient, originChainId: a.from, destinationChainId: a.to, originCurrency: a.coin, destinationCurrency: a.get,
  amount: String(a.amount), tradeType: "EXACT_INPUT", refundTo: a.owner, slippageTolerance: String(looseBps),
});

interface Order {
  inputs?: { payment?: { chainId?: string; currency?: string; amount?: string }; refunds?: { chainId?: string; recipient?: string }[] }[];
  output?: { chainId?: string; payments?: { recipient?: string; currency?: string; minimumAmount?: string }[]; calls?: unknown[]; deadline?: number };
  fees?: unknown[];
}

export function readRelay(a: Ask, status: number, body: unknown): Route | Refusal {
  const b = obj(body), no = (note: string) => refuse("relay", a, "bad", note);
  if (isBusy(status)) return refuse("relay", a, "busy");
  if (status !== 200) {
    const code = `${String(b.errorCode ?? "")} ${String(b.message ?? "")}`;
    return refuse("relay", a, /TOO_LOW|too (low|small)/i.test(code) ? "small" : /LIQUIDITY|CAPACITY|TOO_HIGH/i.test(code) ? "large" : /RATE|TIMEOUT|try again/i.test(code) ? "busy" : "none");
  }
  const here = chainOf(a.from)!, native = isNative(a.coin);
  try {
    const steps = Array.isArray(b.steps) ? (b.steps as Record<string, unknown>[]) : [];
    let tx: { to: string; data: Hex; value: bigint; gas: bigint | null } | null = null, ref = "";
    for (const s of steps) {
      if (s.kind !== "transaction" || !Array.isArray(s.items) || s.items.length !== 1) return no("a step we do not know");
      const d = obj(obj(s.items[0]).data);
      if (num(d.chainId) !== a.from || !isAddr(d.to) || !isHex(d.data)) return no("another chain");
      if (s.id === "approve") continue; // (approvals are made here, for exactly the amount)
      if (tx) return no("more than one transaction");
      const value = units(d.value ?? "0");
      if (value === null) return no("another amount");
      tx = { to: d.to, data: d.data, value, gas: units(d.gas) }; ref = String(s.requestId ?? "");
    }
    if (!tx || !isHash(ref)) return no("no transaction");
    if (!sameAddr(tx.to, here.relay)) return no("another contract");
    if (tx.value !== (native ? a.amount : 0n)) return no("another amount");
    const what = tx.data.slice(0, 10).toLowerCase(), rest: Hex = `0x${tx.data.slice(10)}`;
    let id: Hex, depositor: string;
    if (native && what === RELAY_NATIVE) [depositor, id] = decodeAbiParameters(NATIVE_ARGS, rest);
    else if (!native && what === RELAY_COIN) {
      const [who, coin, amount, n] = decodeAbiParameters(COIN_ARGS, rest);
      if (!sameAddr(coin, a.coin) || amount !== a.amount) return no("another amount");
      depositor = who; id = n;
    } else return no("a transaction we do not know");
    if (!sameAddr(depositor, a.owner)) return no("a refund would go to somebody else");
    const order = obj(obj(b.protocol).v2).orderData as Order | undefined;
    if (!order || orderId(order).toLowerCase() !== id.toLowerCase()) return no("the order is not the one being paid");
    const pays = order.output?.payments ?? [], paid = order.inputs?.length === 1 ? order.inputs[0] : null;
    if (order.output?.chainId !== RELAY_NAME[a.to] || pays.length !== 1 || (order.output?.calls ?? []).length) return no("it goes to another chain");
    if (!sameAddr(pays[0].recipient, a.recipient)) return no("another recipient");
    if (!sameAddr(pays[0].currency, a.get)) return no("another coin arrives");
    if (!paid || paid.payment?.chainId !== RELAY_NAME[a.from] || !sameAddr(paid.payment?.currency, a.coin) || units(paid.payment?.amount) !== a.amount) return no("another amount");
    if ((order.fees ?? []).length) return no("a fee we did not ask for");
    if (!(paid.refunds ?? []).every((r) => (r.chainId === RELAY_NAME[a.from] && sameAddr(r.recipient, a.owner)) || (r.chainId === RELAY_NAME[a.to] && sameAddr(r.recipient, a.recipient)))) return no("a refund would go to somebody else");
    const least = units(pays[0].minimumAmount), details = obj(b.details), said = units(obj(details.currencyOut).amount);
    if (!least || !said) return no("nothing arrives");
    if (said < least || said > least + (least * 5n) / 100n) return no("an odd figure");
    const inUsd = num(obj(details.currencyIn).amountUsd), outUsd = num(obj(details.currencyOut).amountUsd), sec = num(details.timeEstimate);
    return {
      by: "relay", via: "Relay", key: keyOf(a), out: said, least, seconds: sec !== null && sec > 0 ? sec : 5,
      tx: { to: tx.to as Route["tx"]["to"], data: tx.data, value: tx.value }, spender: native ? null : here.relay!, gas: tx.gas && tx.gas > 21_000n ? tx.gas : null,
      feeUsd: inUsd !== null && outUsd !== null ? inUsd - outUsd : null, ref, mark: id, till: num(order.output?.deadline),
    };
  } catch { return no("it does not read"); }
}
