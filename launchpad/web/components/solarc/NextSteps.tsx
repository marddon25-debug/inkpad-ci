"use client";
// After a multisend lands: what the funded wallets can do next, one tap each. Arc wallets go to the bundler with
// their keys handed over in this tab's memory (lib/client/walletHandoff), so they trade without pasting anything.
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef } from "react";
import type { Hex } from "viem";
import { handWallets } from "@/lib/client/walletHandoff";

export interface Finished { chain: string; chainName: string; landed: number; failed: number; amount: string; unit: string; evmKeys: Hex[]; solana: boolean }

type Card = { title: string; sub: string; href?: string; onClick?: () => void; primary?: boolean };

export function NextSteps({ done, onAgain, onGather, onExport }: { done: Finished; onAgain: () => void; onGather: () => void; onExport: () => void }) {
  const router = useRouter();
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => { ref.current?.scrollIntoView({ behavior: "smooth", block: "start" }); }, []);
  const n = done.evmKeys.length;
  const cards: Card[] = [
    ...(done.chain === "arc" && n ? [{
      title: `Trade a token from all ${n} wallets`, sub: "Bundler: every wallet buys or sells the same token at once. Your wallets come with you.", primary: true,
      onClick: () => { handWallets({ keys: done.evmKeys, chain: "arc", note: `${n} wallet${n === 1 ? "" : "s"} from your multisend are ready.` }); router.push("/bundle"); },
    }] : []),
    { title: "Gather it back", sub: "Send everything from these wallets to one address.", onClick: onGather },
    { title: "Send again", sub: "Another multisend, same wallets or new ones.", onClick: onAgain },
    { title: "Download the keys", sub: "A CSV of every wallet and its key, to use anywhere.", onClick: onExport },
    { title: "Check balances", sub: "Paste the addresses and see what each one holds.", href: "/tools?tool=balances" },
    { title: "Swap", sub: "Trade any token at the best price on its chain.", href: "/swap" },
    ...(done.chain === "arc" ? [{ title: "Buy stocks", sub: "Tokenized stocks on Arc, 1:1 backed.", href: "/stocks" }] : []),
    ...(done.solana ? [{ title: "Copytrade", sub: "Copy a pump.fun wallet's trades automatically.", href: "/copytrade" }] : []),
    { title: "Airdrop pool", sub: "Let a list of wallets claim tokens themselves.", href: "/tools?tool=airdrop" },
    { title: "Lock tokens", sub: "Lock or vest tokens with a public proof page.", href: "/tools?tool=locker" },
  ];
  return (
    <div ref={ref} className="scroll-mt-24 space-y-4 rounded-2xl border border-up/30 bg-up/[0.04] p-4 sm:p-5">
      <div>
        <div className="text-[12px] font-semibold uppercase tracking-wider text-up">Done</div>
        <h2 className="mt-1 font-display text-2xl font-extrabold leading-tight">{done.landed} wallet{done.landed === 1 ? "" : "s"} funded on {done.chainName}</h2>
        <p className="mt-1 text-[14px] text-mut">{done.amount} {done.unit} arrived{done.failed ? `. ${done.failed} did not; they are listed in the progress below and nothing was lost.` : "."} Balances above are already updated.</p>
      </div>
      <div className="text-[13px] font-semibold text-fg">What next?</div>
      <div className="grid gap-2 sm:grid-cols-2">
        {cards.map((c) => {
          const cls = "flex flex-col gap-1 rounded-xl border p-3 text-left transition " + (c.primary ? "border-acc/50 bg-acc/10 hover:bg-acc/15 sm:col-span-2" : "border-white/[0.08] bg-white/[0.02] hover:border-acc/40");
          const body = <><span className="text-[14px] font-semibold text-fg">{c.title} →</span><span className="text-[12px] leading-snug text-mut">{c.sub}</span></>;
          return c.href ? <Link key={c.title} href={c.href} className={cls}>{body}</Link> : <button key={c.title} type="button" className={cls} onClick={c.onClick}>{body}</button>;
        })}
      </div>
    </div>
  );
}
