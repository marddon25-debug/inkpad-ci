import "server-only";
import { CHAINS } from "../../chains";
import { suiGraphql } from "../../move/suiLaunchpad";
import { canonical, type DevWallets } from "../../devWallets";
import { recipientsOf, type SuiTxBalances as Res } from "../../sui/insiders";
import { moveTrades, suiConfigOf } from "../moveRead";
import type { TokenSummary } from "../read";

/**
 * Sui insiders: the creator (DEV) plus every wallet that RECEIVED this token in a transaction the
 * creator sent (the launch PTB's bundle legs, a later one-PTB bundle buy, plain transfers bundled
 * into a buy). Sui buys are made by the sender, so the trade tape alone shows only the creator; the
 * recipients come from each creator transaction's balance changes (one GraphQL read per digest,
 * at most 40, read in parallel and memoised: a transaction never changes).
 */
const txMemo = new Map<string, string[]>();
const MAX_TX = 40;
const Q = `query($d:String!){transaction(digest:$d){sender{address} effects{balanceChanges(first:50){nodes{owner{address} coinType{repr} amount}}}}}`;
export async function suiDevWallets(chain: string, t: TokenSummary): Promise<DevWallets> {
  const base = { chain, token: t.address, creator: t.creator, linked: [] as string[], linkedRead: false, source: "creator only" };
  const cfg = suiConfigOf(CHAINS.find((c) => c.key === chain)?.move);
  if (!cfg || !t.coinType) return base;
  const creator = canonical(t.creator);
  const trades = await moveTrades(chain, t.address).catch(() => null);
  if (!trades) return base;
  const digests = [...new Set(trades.filter((x) => x.side === "buy" && canonical(x.trader) === creator).map((x) => x.txHash))].slice(0, MAX_TX);
  let ok = true;
  const lists = await Promise.all(digests.map(async (d) => {
    const hit = txMemo.get(d);
    if (hit) return hit;
    try {
      const r = await suiGraphql<Res>(cfg, Q, { d });
      const v = recipientsOf(r, t.coinType!);
      txMemo.set(d, v);
      if (txMemo.size > 5000) txMemo.delete(txMemo.keys().next().value!);
      return v;
    } catch { ok = false; return []; }
  }));
  const linked = new Set(lists.flat());
  linked.delete(creator);
  linked.delete(canonical(t.address));
  return { ...base, linked: [...linked], linkedRead: ok, source: "wallets that received the token in the creator's buys" };
}
