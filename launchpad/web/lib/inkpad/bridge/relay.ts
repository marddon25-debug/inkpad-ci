// Relay, asked straight from the visitor's browser: no key, no fee of ours. Relay ends questions without a key on 2027-02-23:
// from then on it simply has no answer here, and the other bridges carry on.
//
// Two questions. "/price" says what would arrive, as often as a page wants to know: it is what stands on the page. "/quote"
// says the same with the transaction in it, but since 2026-12-11 only about five times a minute for one address: it is kept
// for the press of the button. (Both gave the same figures to the last digit, 2026-12-24.)
//
// Its deposit carries nothing but a number, and that number is the hash of the whole order: who gets what, how much at least,
// on which chain. So the order is hashed again here and must give the number in the transaction. (The hashing is the one of
// Relay's published kit, @relay-protocol/settlement-sdk 0.0.165, checked against its answers.)
import { decodeAbiParameters, hashStruct, parseAbiParameters } from "viem";
import { b58decode } from "@/lib/otc/b58";
import { chainOf, isNative, NOBODY, sameAddr } from "./chains";
import { isAddr, isBusy, isHash, isHex, num, obj, refuse, units } from "./read";
import { keyOf, type Ask, type Hex, type Offer, type Refusal, type Route } from "./types";

export const RELAY_API = "https://api.relay.link";
export const RELAY_NATIVE = "0x49290c1c", RELAY_COIN = "0xe8017952";
const NATIVE_ARGS = parseAbiParameters("address depositor, bytes32 id"), COIN_ARGS = parseAbiParameters("address depositor, address token, uint256 amount, bytes32 id");
/** Relay's own names for the chains, as its orders carry them. */
export const RELAY_NAME: Record<number, string> = {
  57073: "ink", 1: "ethereum", 8453: "base", 42161: "arbitrum", 10: "optimism", 130: "unichain", 137: "polygon", 56: "bnb", 4663: "robinhood", 43114: "avalanche",
  480: "worldchain", 59144: "linea", 324: "zksync", 4326: "megaeth", 143: "monad", 999: "hyperevm", 9745: "plasma", 792703809: "solana",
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
/** Solana's addresses stand in an order as people write them; what is hashed are their bytes. */
const bytes = (x: string): string => `0x${Array.from(b58decode(x), (n) => n.toString(16).padStart(2, "0")).join("")}`;
const lower = (x: unknown, key = ""): unknown => (Array.isArray(x) ? x.map((v) => lower(v)) : x && typeof x === "object" ? Object.fromEntries(Object.entries(x).map(([k, v]) => [k, lower(v, k)]))
  : typeof x !== "string" ? x : /^0x[0-9a-fA-F]*$/.test(x) ? x.toLowerCase() : key === "recipient" || key === "currency" ? bytes(x) : x);
export const orderId = (order: unknown): Hex => hashStruct({ types: ORDER, primaryType: "Order", data: lower(order) as never });

export const relayServes = (a: Ask): boolean => !!chainOf(a.from)?.relay && !!chainOf(a.to)?.relay;
export const RELAY_URL = `${RELAY_API}/quote`, RELAY_LOOK = `${RELAY_API}/price`;
export const relayBody = (a: Ask, looseBps: number) => ({
  user: a.owner, recipient: a.recipient, originChainId: a.from, destinationChainId: a.to, originCurrency: a.coin, destinationCurrency: a.get,
  amount: String(a.amount), tradeType: "EXACT_INPUT", refundTo: a.owner, slippageTolerance: String(looseBps),
});

export interface Order {
  inputs?: { payment?: { chainId?: string; currency?: string; amount?: string }; refunds?: { chainId?: string; recipient?: string; currency?: string }[] }[];
  output?: { chainId?: string; payments?: { recipient?: string; currency?: string; minimumAmount?: string }[]; calls?: unknown[]; deadline?: number };
  fees?: unknown[];
}
/** What was asked for, as an order has to say it. */
export interface Asked {
  from: number; to: number; amount: bigint; owner: string; recipient: string; get: string; /** null: it is changed into another coin on the way in */ coin: string | null;
  /** who is paid; the receiver, or on a buy Relay's own contracts, which run it */ paid: readonly string[]; /** the buy itself is checked elsewhere */ calls?: boolean; /** a fee was asked for */ fee?: boolean;
}
const LONGEST = 8 * 86_400; // (Relay's own orders stay open for seven days)
const same = (x: string | undefined, want: string): boolean => (want.startsWith("0x") ? sameAddr(x, want) : x === want);
const at = (name: string | undefined, id: number): boolean => (RELAY_NAME[id] ? name === RELAY_NAME[id] : !!name && !Object.values(RELAY_NAME).includes(name));
/** What an order says that was not asked for; null when it says exactly that. */
export function misfit(order: Order, w: Asked): string | null {
  const out = order.output, pays = out?.payments ?? [], paid = order.inputs?.length === 1 ? order.inputs[0] : null, back = paid?.refunds ?? [], till = num(out?.deadline);
  if (!at(out?.chainId, w.to) || pays.length !== 1 || (!w.calls && (out?.calls ?? []).length)) return "it goes to another chain";
  if (!w.paid.some((p) => same(pays[0].recipient, p))) return "another recipient";
  if (!same(pays[0].currency, w.get)) return "another coin arrives";
  if (!paid || !at(paid.payment?.chainId, w.from) || (w.coin !== null && (!same(paid.payment?.currency, w.coin) || units(paid.payment?.amount) !== w.amount))) return "another amount";
  if (!w.fee && (order.fees ?? []).length) return "a fee we did not ask for";
  const home = (r: { chainId?: string; recipient?: string }) => at(r.chainId, w.from) && same(r.recipient, w.owner);
  if (!back.every((r) => home(r) || (at(r.chainId, w.to) && same(r.recipient, w.recipient)))) return "a refund would go to somebody else";
  // (for the stand-in of a page without a wallet Relay names no refund on the sending chain, and nobody can pay for that order)
  if (!sameAddr(w.owner, NOBODY) && !back.some((r) => home(r) && (w.coin === null || same(r.currency, w.coin)))) return "nothing would come back";
  if (till === null || till > Date.now() / 1000 + LONGEST) return "it stays open too long";
  return null;
}

/** Why Relay gave no figure, from either question; null when it gave one. */
function refused(a: Ask, status: number, b: Record<string, unknown>): Refusal | null {
  if (isBusy(status)) return refuse("relay", a, "busy");
  if (status === 200) return null;
  const code = `${String(b.errorCode ?? "")} ${String(b.message ?? "")}`;
  return refuse("relay", a, /TOO_LOW|too (low|small)/i.test(code) ? "small" : /LIQUIDITY|CAPACITY|TOO_HIGH/i.test(code) ? "large" : /RATE|TIMEOUT|try again/i.test(code) ? "busy" : "none");
}
/** The least may stand this far under what is expected, in hundredths: further apart, one of the two is wrong. */
const FAR = 5n;
const costOf = (details: Record<string, unknown>): { feeUsd: number | null; seconds: number } => {
  const inUsd = num(obj(details.currencyIn).amountUsd), outUsd = num(obj(details.currencyOut).amountUsd), sec = num(details.timeEstimate);
  return { feeUsd: inUsd !== null && outUsd !== null ? inUsd - outUsd : null, seconds: sec !== null && sec > 0 ? sec : 5 };
};

/** Relay's price: a figure for the page, for exactly these coins, this amount and this recipient. There is nothing to sign in it. */
export function lookRelay(a: Ask, status: number, body: unknown): Offer | Refusal {
  const b = obj(body), no = (note: string) => refuse("relay", a, "bad", note), why = refused(a, status, b);
  if (why) return why;
  const d = obj(b.details), i = obj(d.currencyIn), o = obj(d.currencyOut), is = (x: Record<string, unknown>, id: number, coin: string) => ((c) => num(c.chainId) === id && sameAddr(String(c.address ?? ""), coin))(obj(x.currency));
  if (!is(i, a.from, a.coin) || units(i.amount) !== a.amount) return no("another amount");
  if (!is(o, a.to, a.get)) return no("another coin arrives");
  if (d.recipient !== undefined && !sameAddr(String(d.recipient), a.recipient)) return no("another recipient");
  const out = units(o.amount), least = units(o.minimumAmount);
  if (!out || !least) return no("nothing arrives");
  if (out < least || out > least + (least * FAR) / 100n) return no("an odd figure");
  return { by: "relay", via: "Relay", key: keyOf(a), out, least, ...costOf(d), spender: isNative(a.coin) ? null : chainOf(a.from)!.relay!, gas: null, fuel: units(obj(obj(b.fees).gas).amount) || null };
}

export function readRelay(a: Ask, status: number, body: unknown): Route | Refusal {
  const b = obj(body), no = (note: string) => refuse("relay", a, "bad", note), why = refused(a, status, b);
  if (why) return why;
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
    const wrong = misfit(order, { from: a.from, to: a.to, amount: a.amount, owner: a.owner, recipient: a.recipient, get: a.get, coin: a.coin, paid: [a.recipient] });
    if (wrong) return no(wrong);
    const least = units(order.output!.payments![0].minimumAmount), details = obj(b.details), said = units(obj(details.currencyOut).amount);
    if (!least || !said) return no("nothing arrives");
    if (said < least || said > least + (least * FAR) / 100n) return no("an odd figure");
    return {
      by: "relay", via: "Relay", key: keyOf(a), out: said, least, ...costOf(details),
      tx: { to: tx.to as Route["tx"]["to"], data: tx.data, value: tx.value }, spender: native ? null : here.relay!, gas: tx.gas && tx.gas > 21_000n ? tx.gas : null,
      ref, mark: id, till: num(order.output?.deadline),
    };
  } catch { return no("it does not read"); }
}
