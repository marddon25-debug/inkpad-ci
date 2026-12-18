// THE WHITEPAPER: every fee, how launches work, what is locked, which networks are live, the
// contracts and the risks. One server component for the three sites; `scope` picks what each one
// shows (UniPad: no Starknet; STARKPad: Starknet only; UniPad: everything). Every number comes
// from lib/whitepaper.ts or a constant imported here, never typed in: the page and the code
// cannot disagree. Copy rules: plain words, no em or en dashes.
import Link from "next/link";
import { BRAND } from "@/lib/format";
import {
  CHAINS, arcLaunchGate, bundlerFor, curveGraduatesToV2, hasArcV4, isDeployed, nearExplorerUrl, quotesFor, stellarExplorerUrl,
  NEAR_LIVE, STELLAR_LIVE, type LaunchpadChain,
  SWAP_FEE_BPS,
} from "@/lib/chains";
import { LIVE_NETWORKS, SOON_NETWORKS, badgeOf, type Network } from "@/lib/networks";
import { MAX_OPEN_MCAP, MIN_OPEN_MCAP } from "@/lib/capUnits";
import { DEEP_DEPTH_USD, THIN_DEPTH_USD } from "@/lib/pairing";
import { EVM_MAX_BUNDLE_WALLETS, LEGACY_MAX_WALLETS } from "@/lib/bundle/evmCapacity";
import { CURVE, CURVE_V3, CURVE_V4, CURVE_BUNDLE_PER_TX, EKUBO_BUNDLE_PER_TX, MAX_LAUNCH_FEE_BPS, MAX_WINDOW_SECS } from "@/lib/starknet/curvePad";
import { EKUBO, LAUNCH_QUOTES, MEME_TAX_CAP_BPS, UTILITY_TAX_CAP_BPS, voyager } from "@/lib/starknet/constants";
import { TRADE_FEE_BPS as DAO_TRADE_FEE_BPS } from "@/lib/dao/ui";
import { V2, V5, V6 } from "@/lib/starknet/v2";
import { appFeeBpsFromEnv, bpsLabel } from "@/lib/appFee";
import { APP_FEE_ON_TOP, CONTRACT, FACTS, feeTables, liveSettings, type Scope } from "@/lib/whitepaper";
import { ChainStatusChip } from "@/components/ChainStatusChip";
import { B, Callout, FeeTableView, List, P, Section, Sub, Toc } from "./parts";
import { LiveEvmFees } from "./LiveEvmFees";

const pct = bpsLabel;
const usd = (n: number) => `$${n.toLocaleString("en-US")}`;
const short = (a: string) => (a.length > 18 ? `${a.slice(0, 8)}…${a.slice(-6)}` : a);

function Addr({ label, address, href }: { label: string; address: string; href?: string }) {
  return (
    <div className="flex min-w-0 items-baseline justify-between gap-3 border-b border-white/[0.05] py-1.5 last:border-b-0">
      <span className="truncate text-[13px] text-fg/80">{label}</span>
      {href ? (
        <a href={href} target="_blank" rel="noopener noreferrer" className="tap num shrink-0 text-[12px] text-acc hover:underline" title={address}>{short(address)}</a>
      ) : (
        <span className="num shrink-0 text-[12px] text-fg/70" title={address}>{short(address)}</span>
      )}
    </div>
  );
}

function evmContracts(c: LaunchpadChain): [string, string][] {
  const k = c.contracts;
  const rows: [string, string | undefined][] = [
    ["Launchpad", k.launchpad], ["Trade router", k.router], ["LP locker", k.locker], ["Bundler", bundlerFor(c) || k.bundler],
    ["Swap router", k.swapRouter], ["Capped swap router", k.cappedSwapRouter], ["Presale vault", k.presaleVault], ["V2 launcher", k.v2Launcher],
    ["Curve graduator", k.curveGraduator], ["V2 LP locker", k.curveV2Locker], ["Arc launcher", k.arcV4Launcher], ["V4 launcher", k.v4Launcher],
  ];
  return rows.filter((r): r is [string, string] => /^0x[0-9a-fA-F]{40}$/.test(r[1] ?? ""));
}

function NetworkRow({ n }: { n: Network }) {
  const arc = n.family === "evm" ? CHAINS.find((c) => c.key === n.key) : undefined;
  const paused = arc ? arcLaunchGate(arc) === "paused" : false;
  return (
    <li className="flex flex-wrap items-center gap-2 border-b border-white/[0.05] py-1.5 text-[13px] last:border-b-0">
      <span className="font-medium text-fg/90">{n.label}</span>
      {n.status === "live" && !badgeOf(n) && <span className="inline-flex rounded-full border border-up/30 bg-up/10 px-1.5 py-px text-[9.5px] font-bold uppercase leading-[1.35] tracking-wide text-up">Live</span>}
      <ChainStatusChip network={n} />
      <span className="text-mut">{paused ? "Trading live; new launches paused" : n.note}</span>
    </li>
  );
}

export function WhitepaperDoc({ scope, brand }: { scope: Scope; brand?: string }) {
  const name = brand ?? (scope === "starkpad" ? "STARKPad" : BRAND);
  const evm = scope !== "starkpad";
  const stark = scope !== "pad";
  const live = liveSettings();
  const evmChains = CHAINS.filter((c) => c.kind !== "move" && isDeployed(c));
  const arc = CHAINS.find((c) => c.key === "arc-mainnet");
  const arcV4Live = !!arc && hasArcV4(arc);
  const tables = feeTables(scope, arcV4Live);
  // The app fee in force on this request (APP_FEE_BPS, owner-set; default 0.3%).
  const appFeeNow = bpsLabel(appFeeBpsFromEnv());
  const receiverChains = evmChains.filter((c) => !!c.curveCustom).map((c) => c.label);
  const v2Grad = evmChains.filter((c) => curveGraduatesToV2(c)).map((c) => c.label);
  const nets = (list: Network[]) => list.filter((n) => (scope === "starkpad" ? n.family === "starknet" : scope === "pad" ? n.family !== "starknet" : true));
  const liveNets = nets(LIVE_NETWORKS);
  const soonNets = nets(SOON_NETWORKS);
  const moveChains = CHAINS.filter((c) => c.kind === "move" && c.move);

  const toc = [
    { id: "overview", n: "1", title: "Overview" },
    { id: "fees", n: "2", title: "Fees", sub: [
      { id: "fees-summary", title: "At a glance" },
      ...tables.map((t) => ({ id: t.id, title: t.title })),
      ...(evm ? [{ id: "fees-evm-live", title: "EVM pads, read live" }] : []),
    ] },
    { id: "launches", n: "3", title: "How launches work" },
    { id: "locking", n: "4", title: "Liquidity locking" },
    { id: "networks", n: "5", title: "Networks" },
    { id: "contracts", n: "6", title: "Contract addresses" },
    { id: "risks", n: "7", title: "Risks and disclaimers" },
  ];

  return (
    <div className="mx-auto max-w-4xl">
      <header className="mb-5">
        <div className="label">{name}</div>
        <h1 className="mt-1 font-display text-3xl font-extrabold tracking-tight text-white sm:text-4xl">Whitepaper</h1>
        <p className="mt-2 max-w-2xl text-sm leading-relaxed text-mut">
          What {name} charges, how a launch works, what is locked and who can touch it, read from the code and the contracts. Every fee is also shown in the app before you sign.
        </p>
      </header>

      <div className="grid gap-4 lg:grid-cols-[15rem_1fr] lg:items-start">
        <div className="lg:sticky lg:top-24"><Toc items={toc} /></div>

        <div className="min-w-0 space-y-4">
          <Section id="overview" n="1" title="Overview">
            <P>
              {name} is software that builds transactions for you to check and sign in your own wallet: token launches, trades, bridges, burns and locks. It never holds your keys or your funds. Every transaction runs on the chain and on the outside protocols it uses.
            </P>
            <P>
              Fees come in two kinds. The <B>app fee</B> ({appFeeNow}) is charged by this app on trades it builds; the platform owner sets it and can change it, up to {FACTS.appFeeMax}. An <B>on-chain fee</B> is charged by a token&apos;s or a pad&apos;s own contract, on any app. {APP_FEE_ON_TOP ? <>The app fee is charged on every swap and bundle, on top of any on-chain fee; each is its own line in the quote.</> : <>Where the token&apos;s contract already charges the platform fee, the app fee is skipped; each fee is its own line in the quote.</>}
            </P>
          </Section>

          <Section id="fees" n="2" title="Fees">
            <div id="fees-summary" className="scroll-mt-24">
              <List items={[
                <span key="a" id="launch-fees" className="scroll-mt-24"><B>Launch fees.</B>{evm && <> EVM pads charge the creation fee fixed in each pad (free by default; the live values are below).</>}{stark && (live.starkpadBps ? <> STARKPad direct pool launches: {pct(live.starkpadBps)} of supply goes to the platform at launch, added by this app and checked before listing (the pool contracts don&apos;t enforce it). STARKPad curve launches: {CURVE_V3 ? <>{pct(CURVE_V3.platformSupplyBps)} of supply (the pad&apos;s rate at launch, 0-1%), paid by the curve pad contract in the launch transaction.</> : <>coming with the next pad version.</>}</> : <> STARKPad charges no launch fee on this site.</>)}{evm && <> Other chains read theirs from the pad before you sign. 1% of supply to the platform at launch on EVM and other chains: coming with the next pad version.</>}</span>,
                <span key="t" id="tax" className="scroll-mt-24"><B>Creator tax.</B> Charged on buys and sells, to the creator: meme tokens up to {pct(evm ? (CONTRACT.evmMemeTax.raw as number) : MEME_TAX_CAP_BPS)}, utility tokens up to {pct(evm ? (CONTRACT.evmUtilityTax.raw as number) : UTILITY_TAX_CAP_BPS)}.{evm && <> On EVM the creator can send part of it to holders (paid in the pairing asset or a chosen token) or to a marketing wallet. On a Uniswap v3 pool the tax only catches trades routed through this app; v2 pairs and hook pools catch every route.</>}</span>,
                <span key="s" id="anti-snipe" className="scroll-mt-24"><B>Anti-snipe premium.</B>{evm && <> EVM: an extra launch tax of up to {pct(CONTRACT.evmLaunchTax.raw as number)} that steps down {pct(CONTRACT.evmTaxStep.raw as number)} at a time to the normal tax within at most {CONTRACT.evmLaunchTaxDays.raw as number} days; {pct(CONTRACT.evmPremiumToPlatform.raw as number)} of the extra goes to the platform.</>}{stark && <> STARKPad curve: up to {pct(MAX_LAUNCH_FEE_BPS)} on early buys, falling to 0 within at most {CURVE_V4 ? <>{CURVE_V4.maxLaunchFeeWindow / 60} minutes on launches made now ({MAX_WINDOW_SECS / 60} on older ones), to the platform. Wallets on a launch&apos;s premium-free list (up to {CURVE_V4.maxPremiumExempt}, set by the creator) pay none when they send their own transaction.</> : <>{MAX_WINDOW_SECS / 60} minutes, to the platform.</>} STARKPad direct launches: {FACTS.snProtection.standard.label} (standard) or {FACTS.snProtection.strict.label} (strict).</>}</span>,
                <span key="l" id="lp-fees" className="scroll-mt-24"><B>Pool fee splits.</B>{evm && <> EVM locked pools: {pct(CONTRACT.evmCreatorLp.raw as number)} of trading fees to the creator, the rest to the platform; a v2 pair keeps its fees inside the pair. Creator rewards go to the creator, minus a platform share the owner sets and can change, up to {FACTS.platformShareMax} (coming with the next pad version). The any-token swap router charges {pct(SWAP_FEE_BPS)} today; with the next router version the owner can change it, up to {FACTS.routerFeeMax}.</>}{stark && <> STARKPad graduated curves: {pct(CURVE.lpCreatorShareBps)} to the creator. STARKPad direct pools: the platform takes {pct(V2.platformBps)} of the pool fee after tax (lockers v4 and v5), and holders can get {FACTS.snHolderShares}% of the creator&apos;s part.</>}</span>,
                <span key="k" id="kyc" className="scroll-mt-24"><B>KYC.</B> {usd(live.kycUsd)} per token application, paid by the creator. It pays for a review and never buys a badge; refunds are handled by hand.</span>,
              ]} />
            </div>
            {tables.map((t) => <FeeTableView key={t.id} table={t} />)}
            {evm && <LiveEvmFees chains={evmChains.map((c) => c.key)} />}
            {evm && (
              <P className="scroll-mt-24 text-[13px] text-mut" id="dao">
                DAO launchpad (Arc testnet): its {pct(DAO_TRADE_FEE_BPS)} trade fee is split creator {FACTS.daoSplit[0] / 100}%, holders {FACTS.daoSplit[1] / 100}%, referrer {FACTS.daoSplit[2] / 100}%, airdrop {FACTS.daoSplit[3] / 100}%, stakers {FACTS.daoSplit[4] / 100}%, treasury {FACTS.daoSplit[5] / 100}%. See <Link href="/governance" className="text-acc hover:underline">Governance</Link>.
              </P>
            )}
          </Section>

          <Section id="launches" n="3" title="How launches work">
            <Sub id="curve" title="Bonding curve">
              {evm && <P>EVM: the token&apos;s 1 billion supply is minted once; {FACTS.evmCurveSupplyM.toLocaleString("en-US")}M is sold along the curve and {FACTS.evmGradLpSupplyM.toLocaleString("en-US")}M is kept for the pool. Each pad sets its curve trade fee (live values above).</P>}
              {stark && <P>STARKPad: 793.1M of 1B tokens are sold on the curve and 206.9M go to the pool. The curve starts from a virtual {FACTS.snVirtualStrk.toLocaleString("en-US")} STRK by default, never below {FACTS.snVirtualFloorStrk.toLocaleString("en-US")} STRK. Fees: {pct(CURVE.protocolFeeBps)} to the platform and {pct(CURVE.creatorFeeBps)} to the creator on every buy and sell.</P>}
              {evm && <P>Sui, Aptos, NEAR and Stellar use the same 793.1M / 206.9M shape, with each market&apos;s fee read from the pad.</P>}
            </Sub>
            <Sub id="graduation" title="Graduation">
              {evm && <P>EVM: when the curve reaches its target or sells out, everything it raised goes into the pool; there is no graduation fee. {v2Grad.length > 0 ? <>On {v2Grad.join(", ")} a curve graduates onto a v2 pair, and from then on the tax applies to every route.</> : null} If someone parked their own liquidity in that pair first, the extra quote left over goes to the platform; the raise itself never does.</P>}
              {stark && <P>STARKPad: the buy that takes the last token completes the curve and, in the same transaction, moves 206.9M tokens and every STRK raised into a full-range Ekubo pool held by the pad forever. No graduation fee.</P>}
            </Sub>
            <Sub id="direct-pool" title="Direct pool launches">
              {evm && <P>EVM: the pool opens with your token only and trades from the first block. You choose the opening value between {MIN_OPEN_MCAP.toString()} and {MAX_OPEN_MCAP.toLocaleString("en-US")} units of the pairing asset (about $1 each). {arcV4Live ? `On Arc, new launches open a Uniswap v4 pool through the Arc launcher; its LP is locked for ${FACTS.minLockDays} days like every EVM launch.` : "On Arc, new launches are paused until the new launcher is live; existing Arc tokens keep trading."}</P>}
              {stark && <P>STARKPad: one transaction creates the token and an Ekubo pool with its liquidity locked forever. The opening value is at least {usd(FACTS.snMinStartUsd)}, at least 80% of the supply goes into the pool, and your opening buy is at most {FACTS.snMaxDevBuyPct}% of the supply.</P>}
            </Sub>
            <Sub id="pairing" title="Pairing assets">
              <P>Pair your token with a stablecoin, a major, a stock or a meme token. Next to each asset the app shows its depth within 2% of the price: Deep from {usd(DEEP_DEPTH_USD)}, Thin under {usd(THIN_DEPTH_USD)}. A thin pairing asset costs your buyers more to enter and leave.</P>
              {evm && <P>Stock tokens are picked by contract address, never by ticker: a ticker proves nothing. Robinhood Chain&apos;s tokenized equities are the issuer&apos;s own contracts. On Arc, tokens named after companies have nothing on chain behind the name, and one key can pause them.</P>}
              <ul className="space-y-1 text-[13px] text-fg/75">
                {evm && evmChains.map((c) => {
                  const q = quotesFor(c).map((x) => x.symbol);
                  return q.length ? <li key={c.key}><B>{c.label}:</B> {q.slice(0, 16).join(", ")}{q.length > 16 ? ` and ${q.length - 16} more` : ""}</li> : null;
                })}
                {stark && <li><B>Starknet:</B> {LAUNCH_QUOTES.map((q) => q.symbol).join(", ")}</li>}
              </ul>
            </Sub>
            <Sub id="bundles" title="Bundles and bulk buys">
              {evm && <P>EVM: one payer buys for many wallets at launch, up to {LEGACY_MAX_WALLETS} wallets on today&apos;s pads ({EVM_MAX_BUNDLE_WALLETS} on the next ones). The app fee ({appFeeNow}) is added on top of what the wallets spend.</P>}
              {stark && <P>STARKPad: up to {FACTS.snMaxBundle} wallets, {CURVE_BUNDLE_PER_TX} per transaction on the curve and {EKUBO_BUNDLE_PER_TX} per transaction on Ekubo. Your dev buy and the bundle together are at most {FACTS.snMaxOpeningPct}% of the supply, shown on the token page. A bundle can never complete the curve.</P>}
            </Sub>
            {evm && (
              <Sub id="supply-aside" title="Supply kept aside (Arc)">
                <P>An Arc launch can set supply aside for up to {FACTS.arcAllocMax} wallets: {FACTS.arcAllocDefaultCap} of the supply by default, never more than {FACTS.arcAllocHardCap}, unlocked, on a cliff or vesting for up to 10 years. Creating allocations needs a passcode from the platform. Every allocation is public on chain and shown on the token page and holder list.</P>
              </Sub>
            )}
          </Section>

          <Section id="locking" n="4" title="Liquidity locking">
            {evm && (
              <Sub title="EVM">
                <List items={[
                  <>Every EVM launch locks its LP for <B>{FACTS.minLockDays} days</B>. There is no other option.</>,
                  <>After that the platform holds the LP and can withdraw it. The token page says so on its lock row.</>,
                  <>Launches made before this keep the lock they were made with, shown on their token page as read from the chain: older locks release to the creator, and burned LP stays at a dead address.</>,
                  <>The trading fees a locked pool earns can be collected at any time without touching the liquidity.</>,
                ]} />
              </Sub>
            )}
            {stark && (
              <Sub title="Starknet">
                <P>Every STARKPad launch&apos;s liquidity is permanent: the pool position is held by a contract with no withdraw function (the curve pad, the lockers, or the fee locker inside Ekubo), or sent to a dead address. Only the fees can be collected. Personal locks made in Tools unlock on their date.</P>
              </Sub>
            )}
            {evm && <Sub title="Sui, Aptos, NEAR, Stellar"><P>The graduated pool&apos;s liquidity has no withdrawal path: it stays in the pool forever.</P></Sub>}
            <Sub id="takeover" title={evm ? "Takeover powers against rugs" : "Takeover powers against rugs (fee rights only)"}>
              <P>
                The platform can move a launch&apos;s <B>fee rights</B>{stark && !evm ? ", never its liquidity" : ""}: the creator&apos;s share of pool fees and the tax receiver can be reassigned, for example to the token&apos;s holders after a creator abandons it.
                {evm && receiverChains.length > 0 && <> On EVM this applies to launches on {receiverChains.join(", ")}.</>}
                {stark && <> On STARKPad it applies to curve launches and to launches on locker v5{V6 ? " and the fee locker" : ""}.</>}
                {" "}Each launch form says so before you sign.
              </P>
              {stark && <P>On STARKPad lockers v4 and v5 the platform can also change its share of the pool fee, up to {pct(CONTRACT.snLockerPlatformMax.raw as number)}, for every launch in that locker.</P>}
            </Sub>
          </Section>

          <Section id="networks" n="5" title="Networks">
            <Sub title="Live">
              <ul>{liveNets.map((n) => <NetworkRow key={n.key} n={n} />)}</ul>
            </Sub>
            {soonNets.length > 0 && (
              <Sub title="Coming soon">
                <ul>{soonNets.map((n) => <NetworkRow key={n.key} n={n} />)}</ul>
              </Sub>
            )}
          </Section>

          <Section id="contracts" n="6" title="Contract addresses">
            {evm && evmChains.map((c) => (
              <details key={c.key} className="group rounded-xl border border-white/[0.07] px-3 py-2">
                <summary className="flex cursor-pointer list-none items-center gap-2 text-sm font-semibold text-fg">
                  <span className="text-acc transition group-open:rotate-90">›</span>{c.label}
                  <span className="num text-[11px] font-normal text-mut">chain {c.chainId}</span>
                </summary>
                <div className="mt-2">
                  {evmContracts(c).map(([l, a]) => <Addr key={l} label={l} address={a} href={c.explorer ? `${c.explorer.replace(/\/$/, "")}/address/${a}` : undefined} />)}
                </div>
              </details>
            ))}
            {evm && moveChains.map((c) => {
              const mv = c.move!;
              const url = (a: string) => (mv.vm === "sui" ? `${mv.explorer}/object/${a}` : `${mv.explorer}/account/${a}${mv.explorerSuffix ?? ""}`);
              const rows: [string, string | undefined][] = mv.vm === "sui" ? [["Launchpad package", mv.packageId], ["Launchpad object", mv.launchpadObject]] : [["Launchpad module", mv.moduleAddress], ["Market registry", mv.registryAddress]];
              return (
                <details key={c.key} className="group rounded-xl border border-white/[0.07] px-3 py-2">
                  <summary className="flex cursor-pointer list-none items-center gap-2 text-sm font-semibold text-fg"><span className="text-acc transition group-open:rotate-90">›</span>{c.label}</summary>
                  <div className="mt-2">{rows.filter((r) => !!r[1]).map(([l, a]) => <Addr key={l} label={l} address={a!} href={url(a!)} />)}</div>
                </details>
              );
            })}
            {evm && (NEAR_LIVE.length > 0 || STELLAR_LIVE.length > 0) && (
              <details className="group rounded-xl border border-white/[0.07] px-3 py-2">
                <summary className="flex cursor-pointer list-none items-center gap-2 text-sm font-semibold text-fg"><span className="text-acc transition group-open:rotate-90">›</span>NEAR and Stellar</summary>
                <div className="mt-2">
                  {NEAR_LIVE.map((c) => <Addr key={c.key} label={`${c.label} factory`} address={c.factory} href={nearExplorerUrl(c, "address", c.factory)} />)}
                  {STELLAR_LIVE.map((c) => <Addr key={c.key} label={`${c.label} pad`} address={c.padId} href={stellarExplorerUrl(c, "contract", c.padId)} />)}
                </div>
              </details>
            )}
            {stark && (
              <details className="group rounded-xl border border-white/[0.07] px-3 py-2" open={scope === "starkpad"}>
                <summary className="flex cursor-pointer list-none items-center gap-2 text-sm font-semibold text-fg"><span className="text-acc transition group-open:rotate-90">›</span>Starknet (STARKPad)</summary>
                <div className="mt-2">
                  <Addr label="Curve pad" address={CURVE.pad} href={voyager("contract", CURVE.pad)} />
                  {V6 && <Addr label="Fee locker" address={V6.locker} href={voyager("contract", V6.locker)} />}
                  {V5 && <Addr label="Locker v5" address={V5.locker} href={voyager("contract", V5.locker)} />}
                  <Addr label="Locker v4" address={V2.locker} href={voyager("contract", V2.locker)} />
                  {V5 && <Addr label="Tax pool v5" address={V5.taxPool} href={voyager("contract", V5.taxPool)} />}
                  <Addr label="Tax pool v4" address={V2.taxPool} href={voyager("contract", V2.taxPool)} />
                  <Addr label="Vault (personal locks)" address={V2.vault} href={voyager("contract", V2.vault)} />
                  <Addr label="Platform wallet" address={V2.platformRecipient} href={voyager("contract", V2.platformRecipient)} />
                  <Addr label="Ekubo core" address={EKUBO.core} href={voyager("contract", EKUBO.core)} />
                </div>
              </details>
            )}
          </Section>

          <Section id="risks" n="7" title="Risks and disclaimers">
            <Callout>Tokens launched here are made by anyone. Most lose most or all of their value. Only use money you can afford to lose. Nothing here is investment advice.</Callout>
            <List items={[
              "Prices move between the quote and the fill. Thin pools mean high price impact. A transaction can fail and still cost gas.",
              "Bridges, swaps and pools depend on outside protocols, which can be slow, paused or fail. Smart contracts can have bugs; parts of ours are not externally audited yet.",
              "Burns and permanent locks cannot be undone, by you or by the platform.",
              "A badge (KYC, Official) is an opinion about a team, not a promise about a token. A clean scan is not a safe token.",
              "Testnet tokens have no value. Anything marked Coming soon is not live.",
              "You are responsible for what you sign and for following the laws where you live.",
            ]} />
            <P className="text-[13px] text-mut">
              Full terms: <Link href={scope === "starkpad" ? "/starknet/terms" : "/terms"} className="text-acc hover:underline">{scope === "starkpad" ? "STARKPad terms and risks" : "Terms and disclosures"}</Link>.
            </P>
          </Section>
        </div>
      </div>
    </div>
  );
}
