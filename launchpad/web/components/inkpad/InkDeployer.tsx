"use client";
// Deployer tools (owner 2026-12-22: "bundler needs to be shown to a section where it shows, deployers tools"): what somebody
// who launches a token works with, the Bundler first and largest. The home has them as a section of its own; the Tools page
// opens with them and with the wallet's own launches, each one tap away from every tool that works on it.
import { useEffect, useMemo } from "react";
import Link from "next/link";
import { useAccount } from "wagmi";
import type { TokenSummary } from "@/components/TokenCard";
import { ConnectNetworkButton } from "@/components/wallet/WalletButton";
import { Skeleton } from "@/components/ui";
import { inkBurnerFactory } from "@/lib/inkpad/burn";
import { launchedBy, toolsOn } from "@/lib/inkpad/deployer";
import { INKPAD, inkTokenHref } from "@/lib/inkpad/site";
import type { SolidName } from "@/lib/inkpad/motion/solid";
import { InkChange } from "./inkBits";
import { InkIcon } from "./InkStage";
import { InkTile, type InkFaceKind } from "./InkTile";
import { InkFace, capOf, changeOf, useInkTokens } from "./InkToken";

const AIRDROP_ON = /^0x[0-9a-fA-F]{40}$/.test(String(process.env.NEXT_PUBLIC_INK_AIRDROP ?? "").trim());
const ON = { sender: AIRDROP_ON, burner: !!inkBurnerFactory() };

type Kit = { name: string; href: string; icon: SolidName; face?: InkFaceKind; chips: string[] };
/** The tools, in order. `venue`: where a launch opens its pool, as read from the chain. */
export function deployerKit(venue: string): Kit[] {
  const h = INKPAD.home;
  return [
    { name: "Bundler", href: `${h}/bundle`, icon: "stack", chips: ["Up to 300 wallets", "Buy and sell together", "1% on buys and sells"] },
    { name: "Launch a token", href: `${h}/launch`, icon: "rocket", face: "lit", chips: [venue, "ETH pair", "Opens at $5K, adjustable", "1B fixed supply"] },
    ...(AIRDROP_ON ? [{ name: "Multisender", href: `${h}/airdrop`, icon: "plane" as const, face: "pale" as const, chips: ["Up to 500 wallets", "Network fee only"] }] : []),
    { name: "Your launches", href: `${h}/tools#yours`, icon: "coin", face: "deep", chips: ["Creator tax", ...(ON.burner ? ["Buyback and burn"] : [])] },
  ];
}

/** The home's section. */
export function InkDeployer({ venue }: { venue: string }) {
  const kit = deployerKit(venue), last = kit.length % 2 ? "w12 side" : "w6 side";
  return (
    <section className="lq-sec" aria-labelledby="ink-deployer-h" data-ink-deployer>
      <div className="lq-head lq-head-row !mb-[clamp(20px,3vw,40px)]">
        <h2 id="ink-deployer-h" className="lq-h2 lq-rise">Deployer <span className="lq-wet">tools.</span></h2>
        <Link href={`${INKPAD.home}/tools`} prefetch={false} className="lq-more">All tools</Link>
      </div>
      <div className="lq-well">
        {kit.map((k, i) => <InkTile key={k.name} data-ink-bento={k.name} href={k.href} name={k.name} icon={k.icon} face={k.face} chips={k.chips} picture={i === 0 ? "fleet" : undefined} trail={k.icon === "rocket" || k.icon === "plane"} className={i === 0 ? "w7 tall" : i === 1 ? "w5 tall" : i === kit.length - 1 ? last : "w6 side"} />)}
      </div>
    </section>
  );
}

const PILL = "tap inline-flex min-h-[40px] items-center gap-1.5 rounded-full bg-white/[0.10] py-1 pl-1.5 pr-3.5 text-[12.5px] font-semibold text-fg shadow-[inset_0_0_0_1px_rgb(255_255_255/0.12)] hover:bg-white/[0.18] [@media(pointer:coarse)]:min-h-[44px]";
function Yours({ t }: { t: TokenSummary }) {
  const page = inkTokenHref(t.address), to = toolsOn(t, ON);
  if (!page) return null;
  return (
    <li className="lq-card p-3 sm:p-3.5" data-ink-yours-token={t.address.toLowerCase()}>
      <Link href={page} prefetch={false} className="lq-own flex items-center gap-3" data-fill>
        <InkFace address={t.address} symbol={t.symbol} logo={t.logo} size={42} />
        <span className="min-w-0 flex-1"><span className="block truncate text-[15.5px] font-bold leading-tight">{t.name || "-"}</span><span className="lq-soft mt-0.5 block truncate text-[13px]"><bdi dir="ltr">${t.symbol || "-"}</bdi></span></span>
        <span className="shrink-0 text-right"><span className="lq-num block text-[17px] leading-tight">{capOf(t).text}</span><InkChange pct={changeOf(t)} title="24 hours" className="!bg-transparent !px-0 !py-0 !text-[12px]" dash /></span>
      </Link>
      <div className="mt-2.5 flex flex-wrap gap-2 px-1 pb-0.5">
        {to.map((x) => <Link key={x.name} href={x.href} prefetch={false} className={PILL} data-ink-yours-tool={x.name}><InkIcon name={x.icon} size={28} />{x.name}</Link>)}
      </div>
    </li>
  );
}

/** On a token's page, for the wallet that launched it: the tools that work on this token. */
export function InkMaker({ t }: { t: TokenSummary }) {
  const to = toolsOn(t, ON);
  return (
    <section className="card !order-2 space-y-3 p-4" aria-labelledby="ink-maker-h" data-ink-maker>
      <h2 id="ink-maker-h" className="px-1 text-[15px] font-semibold text-fg">Deployer tools</h2>
      <div className="grid grid-cols-2 gap-2">
        {to.map((x, i) => (
          <Link key={x.name} href={x.href} prefetch={false} data-ink-maker-tool={x.name} {...(x.name === "Bundler" ? { "data-ink-bundle-link": "" } : {})}
            className={`ink-maker-go tap flex min-h-[54px] items-center gap-2 rounded-full bg-white/[0.08] py-1.5 pl-2 pr-3 text-[13px] font-semibold leading-tight text-fg shadow-[inset_0_0_0_1px_rgb(255_255_255/0.12)] hover:bg-white/[0.16] ${i === to.length - 1 && to.length % 2 ? "col-span-2" : ""}`}>
            <InkIcon name={x.icon} size={38} />{x.name}
          </Link>
        ))}
      </div>
    </section>
  );
}
/** A link that names a part of the page (…#creator-tax) goes there once that part has been drawn; not after the reader has
 *  begun to scroll by hand. */
export function useInkStop(ready: boolean) {
  useEffect(() => {
    const id = window.location.hash.slice(1);
    if (!ready || !/^[a-z][a-z-]{2,24}$/.test(id)) return;
    let n = 0;
    const by = ["wheel", "touchstart", "keydown"] as const, stop = () => { clearInterval(t); by.forEach((k) => window.removeEventListener(k, stop)); };
    const t = setInterval(() => { const e = document.getElementById(id); if (e && e.offsetHeight > 0) { e.scrollIntoView({ block: "start" }); stop(); } else if (++n > 40) stop(); }, 250);
    by.forEach((k) => window.addEventListener(k, stop, { passive: true }));
    return stop;
  }, [ready]);
}

/** The tokens this wallet launched, newest first, with the tools that work on each. */
export function InkYours() {
  const { address, isConnected } = useAccount(), { tokens, error } = useInkTokens(true);
  const mine = useMemo(() => (tokens && address ? launchedBy(tokens, address) : null), [tokens, address]);
  return (
    <div id="yours" className="scroll-mt-24 space-y-3" data-ink-yours>
      <h3 className="lq-h3 px-1 !text-[21px]">Your launches</h3>
      {!isConnected || !address ? (
        <div className="lq-card flex flex-col gap-4 p-5 sm:flex-row sm:items-center sm:justify-between">
          <p className="text-[14px] text-mut [text-wrap:balance]">Connect a wallet to see the tokens it launched.</p>
          <div className="shrink-0 sm:w-[240px]"><ConnectNetworkButton network="evm" label="Connect a wallet" fullWidth /></div>
        </div>
      ) : !mine ? (
        error ? <p role="alert" className="px-1 text-[13px] text-mut">The tokens could not be read just now. Retrying.</p> : <Skeleton className="h-[116px] !rounded-[34px]" />
      ) : mine.length ? (
        <ul className="grid gap-3 md:grid-cols-2">{mine.map((t) => <Yours key={t.address} t={t} />)}</ul>
      ) : (
        <div className="lq-card flex flex-col gap-4 p-5 sm:flex-row sm:items-center sm:justify-between">
          <p className="text-[14px] text-mut">No token was launched from this wallet yet.</p>
          <Link href={`${INKPAD.home}/launch`} prefetch={false} className="btn-primary inline-flex min-h-[48px] shrink-0 items-center justify-center px-6">Launch a token</Link>
        </div>
      )}
    </div>
  );
}
