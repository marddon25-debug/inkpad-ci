"use client";
// Solana to Ink and back. Its wallets and its signing are other ones, so the site's own Relay card does the work here, and
// it is loaded only when somebody picks Solana.
import { useState } from "react";
import { ArrowLeft } from "@/components/icons";
import { RelayBridge } from "@/components/RelayBridge";
import type { RelayQuote } from "@/lib/client/relay";
import { findOrigin, RELAY_SOLANA, type RelayOrigin } from "@/lib/relayBuy";
import { INK, INK_ID, NATIVE } from "@/lib/inkpad/bridge/chains";
import { lostBy } from "@/lib/inkpad/bridge/lost";
import { usePrices } from "./hooks";
import { OlderOpen } from "./OlderOpen";
import { Bead } from "./parts";

const FAR = { SOL: "11111111111111111111111111111111", USDC: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v" } as const;
const NEAR = { ETH: NATIVE, USDC: INK.coins.find((c) => c.symbol === "USDC")!.address } as const;

export function Sol({ out: first, onBack, onHistory }: { out: boolean; onBack: () => void; onHistory: () => void }) {
  const [out, setOut] = useState(first), [far, setFar] = useState<keyof typeof FAR>("SOL"), [near, setNear] = useState<keyof typeof NEAR>("ETH");
  const sol = findOrigin(RELAY_SOLANA, FAR[far]), ink = findOrigin(INK_ID, NEAR[near]), prices = usePrices([INK_ID], ["SOL"]);
  // what of the money is gone on the way: by this site's prices of the two coins, and by Relay's
  const worth = (o: RelayOrigin, raw: string) => { const one = o.symbol === "USDC" ? 1 : prices[o.symbol]; return one ? (Number(raw) / 10 ** o.decimals) * one : null; };
  const weigh = (q: RelayQuote) => lostBy([worth(out ? ink! : sol!, q.in.amount), worth(out ? sol! : ink!, q.out.amount)], [q.in.usd, q.out.usd]);
  const pick = <T extends string>(name: string, all: readonly T[], at: T, set: (v: T) => void) => (
    <div className="ib-solrow"><span>{name}</span><div className="ib-chips" role="group" aria-label={`Coin on ${name}`}>{all.map((c) => <button key={c} type="button" className="ink-pick" aria-pressed={c === at} onClick={() => set(c)}>{c}</button>)}</div></div>
  );
  const rows = [pick("Solana", ["SOL", "USDC"] as const, far, setFar), pick("Ink", ["ETH", "USDC"] as const, near, setNear)];
  return (
    <div className="ib-stack">
      <section className="glass ib-card" aria-label="Solana" data-ink-bridge-solana>
        <button type="button" className="btn-ghost ib-back" onClick={onBack}><ArrowLeft size={15} aria-hidden />All networks</button>
        <Bead name="Direction" value={out ? "out" : "in"} options={[["in", "Into Ink"], ["out", "Out of Ink"]]} onChange={(v) => setOut(v === "out")} />
        {out ? <>{rows[1]}{rows[0]}</> : <>{rows[0]}{rows[1]}</>}
        {sol && ink ? <RelayBridge key={`${out}`} embedded fromOrigin={out ? ink : sol} toOrigin={out ? sol : ink} weigh={weigh} /> : null}
      </section>
      <OlderOpen onHistory={onHistory} />
    </div>
  );
}
