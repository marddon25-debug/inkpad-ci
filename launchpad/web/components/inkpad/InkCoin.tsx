"use client";
// The logo of a coin a token can be paired with on Ink (lib/inkpad/coins.ts). A logo that fails to load, or a coin
// with none, shows the coin's first letter on a plain disc: never a broken image, never another asset's mark.
import { RemoteImg } from "@/components/TokenAvatar";
import { inkCoinLogo } from "@/lib/inkpad/coins";

export function InkCoin({ address, symbol, size = 20, className }: { address?: string | null; symbol?: string | null; size?: number; className?: string }) {
  const src = inkCoinLogo(address);
  const letter = (
    <span aria-hidden className={`ink-coin grid shrink-0 place-items-center rounded-full bg-white/[0.1] font-semibold text-fg/80 ${className ?? ""}`} style={{ width: size, height: size, fontSize: Math.max(9, Math.round(size * 0.48)) }}>
      {(symbol ?? "").replace(/[^A-Za-z0-9]/g, "").slice(0, 1).toUpperCase() || "?"}
    </span>
  );
  if (!src) return letter;
  return <RemoteImg src={src} alt="" size={size} sized fallback={letter} className={`ink-coin shrink-0 rounded-full ${className ?? ""}`} style={{ width: size, height: size }} />;
}
