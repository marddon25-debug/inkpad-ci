"use client";
// Past transfers: the ones made here, and behind a fold everything the site knew before this page: Solana, transfers of the
// old bridge, and a USDC transfer by Circle that still has to be finished.
import dynamic from "next/dynamic";
import { useState } from "react";
import { CaretDown } from "@/components/icons";
import { useBook } from "./hooks";
import { Rows } from "./Track";
import { part } from "@/lib/inkpad/parts";

const Older = dynamic(() => part(() => import("./Older")).then((m) => m.Older), { ssr: false, loading: () => <div className="ib-hold" aria-hidden /> });

export function Past({ onOpen }: { onOpen: (id: string) => void }) {
  const all = useBook(), [older, setOlder] = useState(!all.length);
  return (
    <div className="ib-stack" data-ink-bridge-history>
      <section className="glass ib-card" aria-label="Your transfers">
        {all.length ? <Rows list={all} label="Your transfers" onOpen={onOpen} /> : <div className="ib-none">No transfers yet</div>}
      </section>
      <button type="button" className="ink-fold" aria-expanded={older} onClick={() => setOlder((v) => !v)} data-ink-bridge-older><b>Solana and older transfers</b><span className="ink-fold-dot"><CaretDown size={16} aria-hidden /></span></button>
      {older ? <Older /> : null}
    </div>
  );
}
