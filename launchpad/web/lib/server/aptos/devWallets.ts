import "server-only";
import { CHAINS } from "../../chains";
import { canonical, type DevWallets } from "../../devWallets";
import { aptosBundleRecipients } from "../../move/aptosLive";
import { aptosConfigOf, moveTrades } from "../moveRead";
import type { TokenSummary } from "../read";

/**
 * Aptos insiders: the creator (DEV) plus every wallet the creator bought tokens FOR: the BundleBuy legs of the launch
 * (create_v3 bundled buys) and of any later bundle_buy the creator paid. Those legs trade as the creator on the tape,
 * so the recipients come from each creator buy transaction's own BundleBuy events (one REST read per hash, at most
 * 40, in parallel, memoised: a committed transaction never changes).
 */
const txMemo = new Map<string, string[]>();
const MAX_TX = 40;
export async function aptosDevWallets(chain: string, t: TokenSummary): Promise<DevWallets> {
  const base = { chain, token: t.address, creator: t.creator, linked: [] as string[], linkedRead: false, source: "creator only" };
  const m = CHAINS.find((c) => c.key === chain)?.move;
  const cfg = aptosConfigOf(m, t.moveModule);
  if (!cfg || !m) return base;
  const creator = canonical(t.creator);
  const trades = await moveTrades(chain, t.address).catch(() => null);
  if (!trades) return base;
  const hashes = [...new Set(trades.filter((x) => x.side === "buy" && canonical(x.trader) === creator).map((x) => x.txHash))].slice(0, MAX_TX);
  const urls = (m.readRpcUrls?.length ? m.readRpcUrls : [m.rpcUrl]).map((u) => u.replace(/\/$/, ""));
  let ok = true;
  const lists = await Promise.all(hashes.map(async (h) => {
    const hit = txMemo.get(h);
    if (hit) return hit;
    for (const u of urls) {
      try {
        const r = await fetch(`${u}/transactions/by_hash/${h}`, { cache: "no-store", signal: AbortSignal.timeout(6000) });
        if (!r.ok) continue;
        const v = aptosBundleRecipients(cfg, t.address, await r.json()).filter((x) => canonical(x.payer) === creator).map((x) => canonical(x.recipient));
        txMemo.set(h, v);
        if (txMemo.size > 5000) txMemo.delete(txMemo.keys().next().value!);
        return v;
      } catch { /* next endpoint */ }
    }
    ok = false;
    return [];
  }));
  const linked = new Set(lists.flat());
  linked.delete(creator);
  linked.delete(canonical(t.address));
  return { ...base, linked: [...linked], linkedRead: ok, source: "wallets the creator bought for (bundle legs)" };
}
