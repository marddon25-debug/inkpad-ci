"use client";
// The shared coin logo with an optional chain badge (USDC on Solana vs USDC on Base), and a small logo image that
// never breaks. Logos resolve in order: the local file for a canonical coin / chain (lib/coinLogos.ts), the
// token-list or provider logo, then the generated letter avatar (TokenAvatar) or an empty disc for a chain.
import { RemoteImg, TokenAvatar } from "@/components/TokenAvatar";
import { localChainLogo } from "@/lib/coinLogos";

/** A chain (or any small) logo image: local file first, `src` next, an empty disc on failure. */
export function LogoImg({ chain, src, size, className = "rounded-full" }: { chain?: string; src?: string | null; size: number; className?: string }) {
  return (
    <RemoteImg
      src={localChainLogo(chain) ?? src}
      alt=""
      size={size}
      className={`shrink-0 object-cover ${className}`}
      fallback={<span aria-hidden className={`inline-block shrink-0 bg-white/10 ${className}`} style={{ width: size, height: size }} />}
    />
  );
}

/** A coin's logo; with `chain` (or `chainLogo`), a badge of that chain sits on its corner. */
export function CoinLogo({ src, symbol, address, chain, chainLogo, size = 28, ring = "#4319ba", square = false }: {
  src?: string | null; symbol?: string; address?: string; chain?: string; chainLogo?: string; size?: number; ring?: string; square?: boolean;
}) {
  const coin = <TokenAvatar src={src} symbol={symbol} address={address} chain={chain} size={size} square={square} />;
  if (!chain && !chainLogo) return coin;
  const b = Math.round(size * 0.45);
  return (
    <span className="relative inline-flex shrink-0" style={{ width: size, height: size }}>
      {coin}
      <span className="absolute -bottom-0.5 -right-0.5 inline-flex rounded-full" style={{ boxShadow: `0 0 0 2px ${ring}` }}>
        <LogoImg chain={chain} src={chainLogo} size={b} />
      </span>
    </span>
  );
}
