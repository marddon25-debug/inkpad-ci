"use client";
// The one image-with-fallback primitive (RemoteImg) and the shared token avatar built on it.
// A logo that is missing, refused, or fails to load NEVER shows a broken-image icon: it is
// swapped for the fallback (our chain mark, or a deterministic gradient avatar from addrHues).
import { useEffect, useRef, useState, type ReactNode } from "react";
import { addrHues } from "@/lib/format";
import { logoSrc } from "@/lib/logoSrc";
import { sizedLogoSrc } from "@/lib/logoWidth";
import { builtinMark } from "@/lib/tokenLogos";
import { localTokenLogo } from "@/lib/coinLogos";

export function RemoteImg({ src, alt, size, className, fallback, style, sized = false }: {
  src?: string | null; alt: string; size: number; className?: string; fallback: ReactNode; style?: React.CSSProperties;
  /** a logo that goes through the proxy is asked at a width that fits `size` on a 2x screen (lib/logoWidth.ts), not as the original file */
  sized?: boolean;
}) {
  const url = sized ? sizedLogoSrc(logoSrc(src), size) : logoSrc(src);
  const [bad, setBad] = useState(false);
  const ref = useRef<HTMLImageElement>(null);
  useEffect(() => {
    setBad(false);
    // An image that already failed before hydration fired its error event with no listener.
    const el = ref.current;
    if (el && el.complete && el.naturalWidth === 0) setBad(true);
  }, [url]);
  if (!url || bad) return <>{fallback}</>;
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      ref={ref}
      src={url}
      alt={alt}
      width={size}
      height={size}
      loading="lazy"
      decoding="async"
      referrerPolicy="no-referrer"
      draggable={false}
      onError={() => setBad(true)}
      className={className}
      style={{ width: size, height: size, ...style }}
    />
  );
}

/** Deterministic gradient disc with the symbol's first letters (address-seeded hues). */
export function GeneratedAvatar({ seed, symbol, size, square = false }: { seed: string; symbol?: string; size: number; square?: boolean }) {
  const [h1, h2] = addrHues(seed.startsWith("0x") ? seed : `0x${seed}`);
  const letters = (symbol || "?").replace(/^\$/, "").slice(0, size >= 28 ? 2 : 1).toUpperCase();
  return (
    <span
      role="img"
      aria-label={symbol ? `${symbol} logo` : "token logo"}
      className="inline-grid shrink-0 place-items-center font-bold text-white ring-1 ring-black/10"
      style={{
        width: size,
        height: size,
        borderRadius: square ? Math.round(size * 0.27) : "9999px",
        background: `linear-gradient(135deg, hsl(${h1} 75% 55%), hsl(${h2} 70% 40%))`,
        fontSize: Math.max(7, size * (letters.length > 1 ? 0.36 : 0.46)),
        lineHeight: 1,
        textShadow: "0 1px 1px rgba(0,0,0,.25)",
      }}
    >
      {letters}
    </span>
  );
}

/**
 * A token's logo: its on-chain / metadata image when it has one (proxied same-origin for the
 * known CDNs), a built-in canonical mark (keyed by address), else the generated avatar.
 */
export function TokenAvatar({ src, symbol, address, chain, size = 20, square = false, className }: {
  src?: string | null; symbol?: string; address?: string; size?: number; square?: boolean; className?: string;
  /** the token's chain, needed only for a native coin (zero address / System Program) */ chain?: string;
}) {
  // a canonical coin's local file first (lib/coinLogos.ts, by address), then the list logo, then the fallback
  src = localTokenLogo(address, chain) ?? src;
  const seed = (address || symbol || "token").toLowerCase();
  const fallback = builtinMark(address, size) ?? <GeneratedAvatar seed={seed} symbol={symbol} size={size} square={square} />;
  return (
    <RemoteImg
      src={src}
      alt={symbol ? `${symbol} logo` : "token logo"}
      size={size}
      sized
      fallback={fallback}
      className={className ?? `shrink-0 bg-white/5 object-cover ${square ? "rounded-[27%]" : "rounded-full"}`}
    />
  );
}

/** RemoteImg over several URLs: each one's failure falls to the next, then to `fallback`. */
export function RemoteImgChain({ srcs, alt, size, className, fallback }: { srcs: string[]; alt: string; size: number; className?: string; fallback: ReactNode }) {
  return srcs.reduceRight<ReactNode>((fb, src) => <RemoteImg key={src} src={src} alt={alt} size={size} className={className} fallback={fb} />, fallback) as React.ReactElement;
}
