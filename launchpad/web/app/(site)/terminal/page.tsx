"use client";
import { useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { useChain } from "@/components/ChainProvider";
import { withBase } from "@/lib/basePath";
import { usePoll } from "@/lib/client/poll";
import type { TokenSummary } from "@/components/TokenCard";
import { Avatar } from "@/components/ui";
import { Bolt, ArrowRight } from "@/components/icons";
import Link from "next/link";
import clsx from "clsx";
import { isStarknetAddress } from "@/lib/terminalGt";
import { LearnMore } from "@/components/LearnMore";
import { isSolanaAddress } from "@/lib/terminalSol";
import { isMoveCoinType, moveAddr } from "@/lib/terminalMove";
import { INDEXED_EVM_CHAINS, indexedChain, isTonAddress, isTronAddress } from "@/lib/terminalChains";
import { CHAINS, geckoTerminalNetwork } from "@/lib/chains";
import { StarknetTerminalExamples } from "@/components/starknet/ChainEntries";
import { ChainLogo } from "@/components/ChainLogo";
import { TokenAvatar } from "@/components/TokenAvatar";

// Solana, Starknet and Sui/Aptos MAINNET have no launchpad here, so they are not app chains: the
// terminal serves them directly from indexers. (The app's own sui/aptos chains are the testnet
// launchpads; their tokens keep their own pages.)
// "evm" = the app's active EVM chain; any other string is an indexed chain key (lib/terminalChains).
type Target = string;

const EXAMPLES: { target: Target; label: string; tokens: { symbol: string; name: string; address: string }[] }[] = [
  { target: "ethereum", label: "Ethereum", tokens: [
    { symbol: "PEPE", name: "Pepe", address: "0x6982508145454Ce325dDbE47a25d4ec3d2311933" },
    { symbol: "LINK", name: "Chainlink", address: "0x514910771AF9Ca656af840dff83E8264EcF986CA" },
  ] },
  { target: "arbitrum", label: "Arbitrum", tokens: [
    { symbol: "ARB", name: "Arbitrum", address: "0x912CE59144191C1204E64559FE8253a0e49E6548" },
    { symbol: "GMX", name: "GMX", address: "0xfc5A1A6EB076a2C7aD06eD22C90d7E710E35ad0a" },
  ] },
  { target: "solana", label: "Solana", tokens: [
    { symbol: "JUP", name: "Jupiter", address: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN" },
    { symbol: "BONK", name: "Bonk", address: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263" },
  ] },
  { target: "sui-mainnet", label: "Sui", tokens: [
    { symbol: "DEEP", name: "DeepBook", address: "0xdeeb7a4662eec9f2f3def03fb937a663dddaa2e215b8078a284d026b7946c270::deep::DEEP" },
    { symbol: "CETUS", name: "Cetus", address: "0x06864a6f921804860930db6ddbe2e16acdf8504495ea7481637a1c8b9a8fe54b::cetus::CETUS" },
  ] },
  { target: "aptos-mainnet", label: "Aptos", tokens: [
    { symbol: "APT", name: "Aptos Coin", address: "0x1::aptos_coin::AptosCoin" },
    { symbol: "USDt", name: "Tether USD (Aptos)", address: "0x357b0b74bc833e95a115ad22604854d6b0fca151cecd94111770e5d6ffc9dc2b" },
  ] },
  { target: "ton", label: "TON", tokens: [
    { symbol: "USDT", name: "Tether USD (TON)", address: "EQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_sDs" },
  ] },
  { target: "tron", label: "Tron", tokens: [
    { symbol: "SUN", name: "Sun", address: "TSSMHYeV2uE9qYH95DqyoCuNCzEL1NvU3S" },
  ] },
  { target: "starknet", label: "Starknet", tokens: [
    { symbol: "STRK", name: "Starknet Token", address: "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d" },
    { symbol: "ETH", name: "Ether (Starknet)", address: "0x049d36570d4e46f48e99674bd3fcc84644ddd6b96f7c741b1562b82f9e004dc7" },
  ] },
];

const href = (target: Target, address: string) =>
  target === "evm" ? `/terminal/${address}` : `/terminal/${encodeURIComponent(address)}?chain=${target}`;

/** Which chains an address can belong to, best guess first. */
function candidates(addr: string, moveDefault: "sui-mainnet" | "aptos-mainnet", appEvm: boolean, appChain: string): Target[] {
  const a = addr.trim();
  // The same 20-byte address can exist on every EVM chain: the app's chain first, then its other
  // EVM chains (opened via ?chain=, which the chain provider follows), then the indexed ones.
  if (/^0x[0-9a-fA-F]{40}$/.test(a)) {
    const app = CHAINS.filter((c) => c.kind !== "move" && c.key !== appChain).map((c) => c.key);
    // An indexed chain this app also SERVES (zkSync Era since its pad went live) is the same
    // network twice: offer the app chain, whose page also knows our launches.
    const served = new Set(CHAINS.filter((c) => c.kind !== "move").map((c) => geckoTerminalNetwork(c.chainId)).filter(Boolean));
    return [...(appEvm ? ["evm"] : []), ...app, ...INDEXED_EVM_CHAINS.filter((c) => !served.has(c.gt)).map((c) => c.key)];
  }
  if (isTonAddress(a)) return ["ton"];
  if (isMoveCoinType(a)) return moveDefault === "aptos-mainnet" ? ["aptos-mainnet", "sui-mainnet"] : ["sui-mainnet", "aptos-mainnet"];
  // A 64-digit hex id is a Starknet token or an Aptos fungible asset: the shape cannot tell.
  if (isStarknetAddress(a)) return moveAddr(a) ? ["starknet", "aptos-mainnet"] : ["starknet"];
  // A Tron address (T + 33 base58) is also a valid Solana address shape.
  if (isTronAddress(a)) return ["tron", "solana"];
  if (isSolanaAddress(a)) return ["solana"];
  return [];
}

/** Terminal landing: paste ANY token address - launchpad or not, on any chain it serves. */
export default function TerminalIndex() {
  const router = useRouter();
  const { chain, cfg } = useChain();
  const [addr, setAddr] = useState("");
  // ?address= from the site search: an address no index knew, so the chain is picked here
  useEffect(() => { const a = new URLSearchParams(window.location.search).get("address"); if (a) setAddr(a.slice(0, 200)); }, []);
  const [picked, setPicked] = useState<Target | null>(null);
  const moveDefault = cfg.move?.vm === "aptos" ? "aptos-mainnet" : "sui-mainnet";
  const options = useMemo(() => candidates(addr, moveDefault, cfg.kind !== "move", chain), [addr, moveDefault, cfg.kind, chain]);
  const target = picked && options.includes(picked) ? picked : options[0] ?? null;
  const ok = target !== null;
  const labelOf = (t: Target) =>
    t === "evm" ? cfg.label : t === "solana" ? "Solana" : t === "starknet" ? "Starknet" : t === "sui-mainnet" ? "Sui" : t === "aptos-mainnet" ? "Aptos"
      : indexedChain(t)?.label ?? CHAINS.find((c) => c.key === t)?.label ?? t;
  /** The logo key for a target ("evm" = the app's own chain). */
  const keyOf = (t: Target) => (t === "evm" ? cfg.key : t);

  // our own launches double as one-click examples
  const feed = usePoll<{ tokens: TokenSummary[] }>(cfg.kind === "move" ? null : withBase(`/api/tokens?chain=${chain}&listed=1`), { every: 30000, persist: true });
  const examples = (feed.data?.tokens ?? []).slice(0, 6);

  function open() {
    if (ok && target) router.push(href(target, addr.trim()));
  }

  return (
    <div className="mx-auto max-w-2xl">
      <div className="mb-1 flex items-center gap-2">
        <Bolt size={18} className="text-acc" />
        <h1 className="font-display text-2xl font-extrabold">Terminal</h1>
      </div>
      <p className="mb-5 text-sm text-mut">
        Price, liquidity, chart, trades and holders for <b className="text-fg">any token</b> on any chain. <LearnMore to="networks" />
      </p>

      <div className="glass p-4">
        <label className="label mb-1.5 block" htmlFor="terminal-address">Token address</label>
        <div className="flex gap-2">
          <input
            id="terminal-address"
            spellCheck={false}
            value={addr}
            onChange={(e) => { setAddr(e.target.value); setPicked(null); }}
            onKeyDown={(e) => e.key === "Enter" && open()}
            placeholder="0x…, a Solana mint, or a Move coin type 0x…::coin::COIN"
            className="input h-11 min-w-0 flex-1 font-mono text-[13px]"
          />
          <button onClick={open} disabled={!ok} className="btn-primary h-11 shrink-0 px-4">
            Open <ArrowRight size={13} />
          </button>
        </div>
        {addr.trim() && !options.length && (
          <p className="hint mt-1.5 text-warn">That isn&apos;t a token address: paste a 0x… EVM address, a Solana mint, a Sui/Aptos coin type (0x…::module::NAME) or a Starknet address.</p>
        )}

        {/* One chip per chain, each with its logo (a native <select> cannot show one); a long
            EVM list scrolls inside its own box instead of pushing the page down. */}
        {options.length > 1 && (
          <div className={clsx("mt-2 flex flex-wrap items-center gap-1.5 text-xs", options.length > 4 && "max-h-[6.5rem] overflow-y-auto pr-1")} role="radiogroup" aria-label="Chain">
            <span className="text-mut">{options.length > 4 ? "Chain:" : "This address shape exists on:"}</span>
            {options.map((o) => (
              <button
                key={o}
                type="button"
                role="radio"
                aria-checked={target === o}
                onClick={() => setPicked(o)}
                className={clsx("inline-flex items-center gap-1.5 rounded-full border py-0.5 pl-1 pr-2.5", target === o ? "border-acc text-acc" : "border-line text-mut hover:text-fg")}
              >
                <ChainLogo bare chainKey={keyOf(o)} label={labelOf(o)} size={14} />
                {labelOf(o)}
              </button>
            ))}
          </div>
        )}
        {options.length === 1 && target !== "evm" && <p className="hint mt-1.5 inline-flex items-center gap-1">Opens on <ChainLogo bare chainKey={keyOf(target!)} label={labelOf(target!)} size={13} /> {labelOf(target!)}.</p>}
      </div>

      {examples.length > 0 && (
        <div className="mt-4">
          <div className="label mb-2">Launched here</div>
          <div className="grid gap-1.5 sm:grid-cols-2">
            {examples.map((t) => (
              <Link key={t.address} prefetch={false} href={`/terminal/${t.address}`} className="tile group flex min-h-[44px] items-center gap-2.5 transition hover:-translate-y-px hover:border-acc/40 hover:bg-white/[0.04]">
                <Avatar address={t.address} symbol={t.symbol} size={28} logo={t.logo} />
                <span className="truncate text-sm font-semibold">{t.name}</span>
                <span className="ml-auto font-mono text-[11px] text-mut">${t.symbol}</span>
              </Link>
            ))}
          </div>
        </div>
      )}

      <StarknetTerminalExamples />

      {EXAMPLES.map((g) => (
        <div key={g.target} className="mt-4">
          <div className="label mb-2 flex items-center gap-1.5"><ChainLogo bare chainKey={g.target} label={g.label} size={13} /> {g.label}</div>
          <div className="grid gap-1.5 sm:grid-cols-2">
            {g.tokens.map((t) => (
              <Link key={t.address} prefetch={false} href={href(g.target, t.address)} className="tile group flex min-h-[44px] items-center gap-2.5 transition hover:-translate-y-px hover:border-acc/40 hover:bg-white/[0.04]">
                <TokenAvatar symbol={t.symbol} address={t.address} size={28} square />
                <span className="truncate text-sm font-semibold">{t.name}</span>
                <span className="ml-auto font-mono text-[11px] text-mut">${t.symbol}</span>
              </Link>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}
