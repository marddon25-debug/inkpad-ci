// What INK's bridge asks for, and what an answer looks like once it was read and checked. Types and small keys only.
import type { Addr } from "./chains";

export type Hex = `0x${string}`;
/** Who carries it over. "own" = Ink's own bridge, a contract on Ethereum with no company in between. */
export type By = "across" | "relay" | "lifi" | "own";
export const BY_NAME: Record<By, string> = { across: "Across", relay: "Relay", lifi: "LI.FI", own: "Ink bridge" };

/** One transfer as a person asks for it. Every answer is checked against this and nothing else. */
export interface Ask {
  from: number; coin: Addr; to: number; get: Addr;
  amount: bigint;
  owner: Addr; recipient: Addr;
}

/** The ask as one line. An answer counts only for the ask it was given for: chains, coins, amount, wallet and recipient. */
export const keyOf = (a: Ask): string => [a.from, a.coin, a.to, a.get, a.amount, a.owner, a.recipient].join("|").toLowerCase();

export interface Tx { to: Addr; data: Hex; value: bigint }

/** A checked answer. */
export interface Route {
  by: By;
  /** what the person reads: "Across", "LI.FI, Stargate" */
  via: string;
  key: string;
  /** what is expected to arrive */
  out: bigint;
  /** the least that arrives, read out of what the wallet signs */
  least: bigint;
  seconds: number;
  tx: Tx;
  /** who has to be allowed to take the coin; null for a chain's own coin */
  spender: Addr | null;
  gas: bigint | null;
  /** what the transfer costs in dollars by the provider's own prices for both coins, its gas left out; null = not said */
  feeUsd: number | null;
  /** how the provider finds the transfer again (Relay's request) */
  ref: string | null;
  /** a number that only this transfer carries on the chain it leaves from */
  mark: Hex | null;
  /** it has to be filled by then (seconds, the chain's own clock); null = not said */
  till: number | null;
}

/** Why there is no route from one provider. `busy` = it did not answer or was over its limit: ask again. */
export type Why = "none" | "busy" | "small" | "large" | "bad";
export interface Refusal { by: By; why: Why; key: string; note?: string; limit?: bigint }
export const isRoute = (x: Route | Refusal): x is Route => "tx" in x;
