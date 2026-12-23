"use client";
// The trade box's two questions about paying from another network: does Relay deliver on this one, and how would this wallet pay
// by default. (The shared "Pay with" card answers them too, but it brings the whole card, its recipient check and a list of a
// thousand published wallets with it: 45 KB for two answers.)
import { useEffect, useState } from "react";
import { payerFor, relayPadChains } from "@/lib/client/relay";
import { evmCovers } from "@/lib/client/wallets/core";
import { useHub } from "@/lib/client/wallets/useWallets";
import { originKey, RELAY_ORIGINS } from "@/lib/relayBuy";

/** Does Relay deliver on this network? null while that is not known: a question that did not get through is asked again, it is
 *  no "no". */
export function useRelayServes(chainId: number): boolean | null {
  const [serves, setServes] = useState<boolean | null>(null);
  useEffect(() => {
    let alive = true, again: ReturnType<typeof setTimeout> | undefined;
    const ask = (n: number) => { relayPadChains().then((l) => { if (alive) setServes(l.some((c) => c.chainId === chainId && c.relay)); }, () => { if (alive && n < 5) again = setTimeout(() => ask(n + 1), 3_000 * n); }); };
    ask(1);
    return () => { alive = false; clearTimeout(again); };
  }, [chainId]);
  return serves;
}

/** "direct" when the connected wallet can sign here, else the first network it can pay from. */
export function useDefaultSource(chainId: number, relayOk: boolean | null): string {
  const evm = useHub().conns.evm;
  if (!relayOk || (evm && evmCovers(evm.brand, chainId))) return "direct";
  const o = RELAY_ORIGINS.find((x) => x.chainId !== chainId && !!payerFor(x));
  return o ? originKey(o) : "direct";
}
